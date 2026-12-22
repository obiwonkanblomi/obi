#!/usr/bin/env node
// Add a game to the arcade from a local .pk3 (normalize → R2 → DB row).
// Run where R2 creds + DATABASE_URL are available (the VPS). Usage:
//   node scripts/arcade-add.js <file.pk3> --title "Name" [--iwad freedoom2] [--desc "…"] [--creator <username>] [--cover cover.png]
require('dotenv').config();
const fs = require('fs');
const { query } = require('../src/db');
const { objectStore, R2_KEY_PREFIX } = require('../src/services/r2');
const { normalizePk3 } = require('../src/services/pk3-normalize');
let sharp = null; try { sharp = require('sharp'); } catch (_) {}
const BUCKET = process.env.R2_BUCKET || 'obi-media';
const PLAY_ORIGIN = process.env.ARCADE_PLAY_ORIGIN || 'https://live-origin.obi.lat';
const arg = (name, def) => { const i = process.argv.indexOf('--' + name); return i >= 0 ? process.argv[i + 1] : def; };

(async () => {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) { console.error('usage: node scripts/arcade-add.js <file.pk3> --title "Name"'); process.exit(2); }
  const title = arg('title'); if (!title) { console.error('--title required'); process.exit(2); }
  const iwad = arg('iwad', 'freedoom2') === 'freedoom1' ? 'freedoom1' : 'freedoom2';

  let creatorId;
  const cu = arg('creator');
  if (cu) { const r = await query('SELECT id FROM users WHERE username = $1', [cu]); creatorId = r.rows[0]?.id; }
  if (!creatorId) { const r = await query('SELECT id FROM users WHERE is_admin = TRUE ORDER BY created_at LIMIT 1'); creatorId = r.rows[0]?.id; }
  if (!creatorId) { console.error('no creator (pass --creator <username> or create an admin)'); process.exit(1); }

  console.log(`normalizing ${file} (${(fs.statSync(file).size / 1048576).toFixed(1)} MB)…`);
  const { buffer, report } = await normalizePk3(fs.readFileSync(file), { onProgress: (m) => process.stdout.write('  · ' + m + '        \r'), verify: true });
  console.log(`\nnormalized: ${report.converted.length} lumps converted, ${report.remaining ?? 0} still unsafe`);

  const b = `arcade/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const pk3Key = `${R2_KEY_PREFIX}${b}.pk3`;
  console.log(`uploading pk3 → R2 (${(buffer.length / 1048576).toFixed(1)} MB) ${pk3Key}…`);
  await objectStore.putObject(BUCKET, pk3Key, buffer, buffer.length, { 'Content-Type': 'application/octet-stream' });

  let coverKey = null;
  const cover = arg('cover');
  if (cover && sharp && fs.existsSync(cover)) {
    const webp = await sharp(fs.readFileSync(cover)).resize(640, 360, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
    coverKey = `${R2_KEY_PREFIX}${b}-cover.webp`;
    await objectStore.putObject(BUCKET, coverKey, webp, webp.length, { 'Content-Type': 'image/webp' });
    console.log('cover uploaded');
  }

  const ins = await query(
    `INSERT INTO arcade_games (creator_id, title, description, iwad, pk3_key, pk3_bytes, cover_key, visibility)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'public') RETURNING id`,
    [creatorId, title, arg('desc') || null, iwad, pk3Key, buffer.length, coverKey]);
  const id = ins.rows[0].id;
  console.log(`\n✅ added "${title}"  id=${id}`);
  console.log(`   play: ${PLAY_ORIGIN}/play/?g=${id}`);
  process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
