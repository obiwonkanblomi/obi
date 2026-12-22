#!/usr/bin/env node
//
// One-time backfill: encrypt existing internal-email subjects + bodies at
// rest. Idempotent — encrypt() leaves already-encrypted (enc:v1:) values
// untouched, so re-running is safe.
//
// Run ON THE VPS (needs .enc_key + DATABASE_URL):
//   cd /opt/obi/backend
//   node scripts/encrypt-existing-emails.js --dry
//   node scripts/encrypt-existing-emails.js
//
// Back up /opt/obi/backend/.enc_key BEFORE running — without it these
// columns become unreadable.

require('dotenv').config();
const { query, pool } = require('../src/db');
const { encrypt, isEnabled } = require('../src/services/crypto');

async function main() {
  const dry = process.argv.includes('--dry');
  if (!isEnabled) {
    console.error('✗ At-rest encryption DISABLED (no/invalid .enc_key). Aborting.');
    process.exit(1);
  }

  const { rows } = await query(
    `SELECT id, subject, body FROM emails
      WHERE (subject IS NOT NULL AND subject NOT LIKE 'enc:v1:%')
         OR (body    IS NOT NULL AND body    NOT LIKE 'enc:v1:%')`
  );
  console.log(`${rows.length} email(s) with plaintext to encrypt${dry ? '  (DRY RUN — no writes)' : ''}.`);
  if (dry) { await pool.end().catch(() => {}); process.exit(0); }

  let n = 0;
  for (const e of rows) {
    await query(
      'UPDATE emails SET subject = $1, body = $2 WHERE id = $3',
      [encrypt(e.subject), encrypt(e.body), e.id]  // encrypt() no-ops on already-encrypted
    );
    if (++n % 500 === 0) console.log(`  …${n}`);
  }
  console.log(`✓ Encrypted ${n} email(s) at rest.`);
  await pool.end().catch(() => {});
  process.exit(0);
}

main().catch(async (e) => {
  console.error('Fatal:', e);
  await pool.end().catch(() => {});
  process.exit(1);
});
