// Ensure the @adam account exists. He's a real Obi user, but a plain one — no
// bot_personas row — so the generic bot scheduler never drives him. He never
// logs in with a password; his process authes by minting a JWT for his own
// user id. Private/owner-only (Adam 1.3): visibility (system_account, etc.)
// is set by the bootstrap in src/index.js, not here — this only creates the
// row.
const crypto = require('crypto');
const { query } = require('../src/db');
const { USERNAME, DISPLAY_NAME, OBI_EMAIL, BIO } = require('./config');

async function ensureAccount() {
  const existing = await query('SELECT id FROM users WHERE lower(username) = lower($1)', [USERNAME]);
  if (existing.rows.length) return existing.rows[0].id;

  const pw = crypto.randomBytes(32).toString('hex'); // unusable for login by design
  const r = await query(
    `INSERT INTO users (username, email, obi_email, password_hash, display_name, bio, is_verified)
     VALUES ($1,$2,$3,$4,$5,$6,true) RETURNING id`,
    [USERNAME, 'adam@system.obi.local', OBI_EMAIL, pw, DISPLAY_NAME, BIO]
  );
  return r.rows[0].id;
}

module.exports = { ensureAccount };
