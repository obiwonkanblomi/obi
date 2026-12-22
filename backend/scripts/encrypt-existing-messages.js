#!/usr/bin/env node
//
// One-time backfill: encrypt existing plaintext DM bodies at rest.
// Idempotent — already-encrypted rows (content LIKE 'enc:v1:%') are skipped,
// so it's safe to re-run after a partial pass.
//
// Run ON THE VPS (needs .enc_key + DATABASE_URL):
//   cd /opt/obi/backend
//   node scripts/encrypt-existing-messages.js --dry   # count only
//   node scripts/encrypt-existing-messages.js         # encrypt
//
// Reversible only with the key — make sure /opt/obi/backend/.enc_key is
// backed up somewhere safe BEFORE running.

require('dotenv').config();
const { query, pool } = require('../src/db');
const { encrypt, isEncrypted, isEnabled } = require('../src/services/crypto');

async function main() {
  const dry = process.argv.includes('--dry');
  if (!isEnabled) {
    console.error('✗ At-rest encryption is DISABLED (no/invalid .enc_key). Aborting — refusing to run without a key.');
    process.exit(1);
  }

  const { rows } = await query(
    "SELECT id, content FROM messages WHERE content IS NOT NULL AND content NOT LIKE 'enc:v1:%'"
  );
  console.log(`${rows.length} plaintext message(s) to encrypt${dry ? '  (DRY RUN — no writes)' : ''}.`);
  if (dry) { await pool.end().catch(() => {}); process.exit(0); }

  let n = 0;
  for (const m of rows) {
    if (isEncrypted(m.content)) continue; // belt + suspenders
    await query('UPDATE messages SET content = $1 WHERE id = $2', [encrypt(m.content), m.id]);
    if (++n % 500 === 0) console.log(`  …${n}`);
  }
  console.log(`✓ Encrypted ${n} message(s) at rest.`);
  await pool.end().catch(() => {});
  process.exit(0);
}

main().catch(async (e) => {
  console.error('Fatal:', e);
  await pool.end().catch(() => {});
  process.exit(1);
});
