#!/usr/bin/env node
//
// Migrate legacy R2 channel videos onto Cloudflare Stream (adaptive HLS).
//
// For each channel video still served from R2 (media_type='video',
// media_url set, no stream_uid), we hand Cloudflare a presigned R2 GET URL
// and let Stream pull + transcode the file itself — the bytes never proxy
// through this box. On success we set posts.stream_uid / stream_status and
// NULL out media_url so the player treats it as a Stream video (see
// project-cloudflare-stream). The old R2 object is left in place (orphaned,
// cheap) — clean up later if desired.
//
// Run ON THE VPS from the backend dir so .env (DATABASE_URL + CF creds) loads:
//   cd /opt/obi/backend
//   node scripts/migrate-video-to-stream.js --dry      # preview, no writes
//   node scripts/migrate-video-to-stream.js            # migrate all
//   node scripts/migrate-video-to-stream.js --id=<post-uuid>   # just one
//
// Idempotent: already-migrated posts (stream_uid set) are skipped. Re-runs
// after a partial failure only pick up the ones still on R2.

require('dotenv').config();
const { query, pool } = require('../src/db');
const r2 = require('../src/services/r2');
const streamSvc = require('../src/services/stream');

async function main() {
  const dry = process.argv.includes('--dry');
  const idArg = (process.argv.find(a => a.startsWith('--id=')) || '').split('=')[1] || null;

  if (!streamSvc.isConfigured) {
    console.error('✗ Cloudflare Stream is not configured (CF_STREAM_TOKEN / CF_ACCOUNT_ID). Aborting.');
    process.exit(1);
  }
  if (!r2.isConfigured) {
    console.error('✗ R2 is not configured. Aborting.');
    process.exit(1);
  }

  const { rows } = await query(
    `SELECT id, user_id, media_url, caption
       FROM posts
      WHERE media_type = 'video'
        AND stream_uid IS NULL
        AND media_url IS NOT NULL
        AND deleted_at IS NULL
        ${idArg ? 'AND id = $1' : ''}
      ORDER BY created_at ASC`,
    idArg ? [idArg] : []
  );

  console.log(`Found ${rows.length} R2 video(s) to migrate${dry ? '  (DRY RUN — no changes)' : ''}.\n`);

  let migrated = 0, failed = 0, skipped = 0;
  for (const p of rows) {
    const key = p.media_url.replace(/^\/api\/media\//, '');
    const label = `${p.id} (${(p.caption || 'untitled').slice(0, 40)})`;

    if (!r2.isR2Key(key)) {
      // Old MinIO-era key with no r2/ prefix — presign would miss it.
      console.warn(`  ⚠ ${label}: media_url isn't an R2 key (${key}); skipping.`);
      skipped++;
      continue;
    }

    if (dry) { console.log(`  • would migrate ${label}  [key ${key}]`); continue; }

    try {
      const signedUrl = await r2.presignDownload(key); // 24h — ample for CF to pull
      console.log(`  → ${label}: handing to Cloudflare Stream…`);
      const result = await streamSvc.copyFromUrl({
        url: signedUrl,
        name: p.caption || 'broadcast',
        requireSignedURLs: true,
        creatorId: p.user_id,
      });
      await query(
        'UPDATE posts SET stream_uid = $1, stream_status = $2, media_url = NULL WHERE id = $3',
        [result.uid, result.status?.state || 'queued', p.id]
      );
      console.log(`    ✓ uid ${result.uid}  (status ${result.status?.state || 'queued'})`);
      migrated++;
    } catch (e) {
      console.error(`    ✗ ${label}: ${e.message}`);
      failed++;
    }
  }

  console.log(`\nDone. migrated=${migrated} failed=${failed} skipped=${skipped}`);
  console.log('Migrated videos will show "Processing…" until Cloudflare finishes transcoding, then play as adaptive HLS.');
  await pool.end().catch(() => {});
  process.exit(failed ? 1 : 0);
}

main().catch(async (e) => {
  console.error('Fatal:', e);
  await pool.end().catch(() => {});
  process.exit(1);
});
