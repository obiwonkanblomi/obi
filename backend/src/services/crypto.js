// At-rest encryption for sensitive columns (Phase 2 of the privacy pass).
//
// AES-256-GCM with a key read from a VPS-only file (ENC_KEY_FILE, default
// ./.enc_key — never in git, never synced by deploy.sh). Protects against a
// stolen DB dump: the server holds the key (it must, to render content), so
// this is breach protection, NOT operator-blind (that's Phase 3 / E2E DMs).
//
// Format: `enc:v1:<iv_b64>:<tag_b64>:<ciphertext_b64>` (base64 has no ':',
// so a plain split is safe). maybeDecrypt() passes plaintext through
// unchanged, so the same code reads both encrypted and not-yet-migrated
// rows — letting us deploy first and migrate existing rows separately.
//
// If the key file is absent (e.g. local dev), encryption is DISABLED:
// encrypt() returns plaintext and a one-time warning fires. Prod always
// has the key. ⚠ If the prod key is ever lost, enc: columns are unreadable.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'enc:v1:';
const KEY_FILE = process.env.ENC_KEY_FILE || path.join(process.cwd(), '.enc_key');

let key = null;
try {
  const raw = fs.readFileSync(KEY_FILE, 'utf8').trim();
  const buf = Buffer.from(raw, 'base64');
  if (buf.length === 32) key = buf;
  else console.warn(`[crypto] ${KEY_FILE} is not a 32-byte base64 key; at-rest encryption DISABLED.`);
} catch {
  console.warn(`[crypto] no key at ${KEY_FILE}; at-rest encryption DISABLED (dev/passthrough).`);
}

const isEnabled = !!key;

function isEncrypted(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

// Encrypt a string. No-ops on null/empty and when disabled (returns input).
function encrypt(plaintext) {
  if (!isEnabled || plaintext == null || plaintext === '') return plaintext;
  if (isEncrypted(plaintext)) return plaintext; // already encrypted
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(String(plaintext), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return PREFIX + [iv, tag, ct].map(b => b.toString('base64')).join(':');
}

function decrypt(stored) {
  if (!isEncrypted(stored)) return stored;          // plaintext / not-yet-migrated
  if (!isEnabled) return stored;                    // can't decrypt without the key
  try {
    const [ivB64, tagB64, ctB64] = stored.slice(PREFIX.length).split(':');
    const iv = Buffer.from(ivB64, 'base64');
    const tag = Buffer.from(tagB64, 'base64');
    const ct = Buffer.from(ctB64, 'base64');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString('utf8');
  } catch (e) {
    console.error('[crypto] decrypt failed:', e.message);
    return stored;
  }
}

// Convenience alias — same as decrypt(), reads as intent at call sites.
const maybeDecrypt = decrypt;

// Keyed blind index for equality lookups WITHOUT storing plaintext — e.g.
// dedup a waitlist email behind a UNIQUE constraint. HMAC-SHA256(value, key)
// is deterministic (so it can back an index) but one-way (a leak reveals
// nothing, and the keyed HMAC also defeats rainbow tables on common emails).
// Normalizes (trim + lowercase) so case/whitespace variants collapse. Falls
// back to a plain SHA-256 when no key (dev) so dedup still works locally.
function blindIndex(value) {
  if (value == null || value === '') return null;
  const norm = String(value).trim().toLowerCase();
  return key
    ? crypto.createHmac('sha256', key).update(norm).digest('hex')
    : crypto.createHash('sha256').update(norm).digest('hex');
}

module.exports = { isEnabled, isEncrypted, encrypt, decrypt, maybeDecrypt, blindIndex };
