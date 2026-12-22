// Bot credential derivation.
//
// We never store bot passwords on disk in plaintext. Each bot's
// password is HMAC-SHA256(BOT_MASTER_KEY, username), and only the
// bcrypt of that password goes into users.password_hash (the same
// column real users have). The runner re-derives the password at
// startup; losing BOT_MASTER_KEY means losing every bot's login.

const crypto = require('crypto');
const bcrypt = require('bcrypt');

function masterKey() {
  const k = process.env.BOT_MASTER_KEY;
  if (!k) throw new Error('BOT_MASTER_KEY is not set in environment');
  if (k.length < 32) throw new Error('BOT_MASTER_KEY is too short (need at least 32 chars)');
  return k;
}

function derivePassword(username) {
  return crypto.createHmac('sha256', masterKey()).update(username).digest('hex');
}

async function deriveHash(username) {
  return bcrypt.hash(derivePassword(username), 10);
}

module.exports = { derivePassword, deriveHash };
