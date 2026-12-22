// Privacy middleware: hash every incoming client IP at the entrance
// of the middleware chain so no downstream code — rate limiters,
// audit logs, login-attempt logs, error handlers — ever sees the
// raw address.
//
// Algorithm: HMAC-SHA256(rawIp, IP_HASH_SECRET + ':' + YYYY-MM-DD).
// The daily-rotating salt means:
//   • Same IP within one calendar day → same hash, so rate limits
//     bucket consistently and per-day audit grouping still works.
//   • Same IP across days → completely different hashes, so logs
//     can't be correlated to a single user over time.
//   • Without IP_HASH_SECRET, even brute-forcing IPv4 (2^32) would
//     have to be redone for every single day's hash space.
//
// Note for production: if Obi runs behind a reverse proxy (nginx,
// Cloudflare), set `app.set('trust proxy', true)` BEFORE installing
// this middleware so req.ip resolves through X-Forwarded-For to the
// real client. Without trust proxy, every request looks like it
// came from the proxy and the hash is useless.

const crypto = require('crypto');

const IP_HASH_SECRET = process.env.IP_HASH_SECRET || (() => {
  console.warn(
    '[anonymize-ip] IP_HASH_SECRET not set in env — using an insecure ' +
    'default. Set IP_HASH_SECRET in backend/.env to a high-entropy value ' +
    '(e.g. `openssl rand -hex 32`) before deploying.'
  );
  return 'obi-default-dev-only-please-set-IP_HASH_SECRET';
})();

function dailySalt() {
  return new Date().toISOString().slice(0, 10);  // YYYY-MM-DD
}

// Truncate an IP to its routing prefix BEFORE hashing. This collapses
// every host inside the same /24 (IPv4) or /64 (IPv6) to a single
// hash — even an attacker with the secret can only narrow down to a
// 256-host block (IPv4) or a 64-bit-wide subnet (IPv6), never the
// exact address. Standard practice for privacy-preserving access logs.
// Trade-off: rate-limit granularity drops by 256× for IPv4, but
// that's still ~16M buckets globally — plenty.
function truncate(rawIp) {
  if (!rawIp) return '';
  let ip = String(rawIp).trim();
  // Strip IPv6-mapped-IPv4 prefix (::ffff:1.2.3.4 → 1.2.3.4) so the
  // truncation path picks the IPv4 case below.
  if (ip.toLowerCase().startsWith('::ffff:')) ip = ip.slice(7);
  if (ip.includes('.')) {
    // IPv4 — zero the last octet.
    const parts = ip.split('.');
    if (parts.length === 4) {
      parts[3] = '0';
      return parts.join('.');
    }
    return ip;
  }
  if (ip.includes(':')) {
    // IPv6 — expand :: shortform first, then keep the first 4 hextets
    // (= /64). Naive split-and-slice doesn't work because '2001:db8::ff'
    // splits to ['2001','db8','','ff'] which corrupts the prefix.
    const [head, tail] = ip.split('::', 2);
    const headParts = head ? head.split(':') : [];
    const tailParts = tail !== undefined ? (tail ? tail.split(':') : []) : [];
    const fill = tail !== undefined
      ? Array(Math.max(0, 8 - headParts.length - tailParts.length)).fill('0')
      : [];
    const full = [...headParts, ...fill, ...tailParts];
    if (full.length < 4) return ip;  // malformed — bail
    return full.slice(0, 4).map(p => p || '0').join(':') + '::';
  }
  return ip;
}

function hashIp(rawIp) {
  if (!rawIp) return 'ip:none';
  // Truncation happens BEFORE hashing — so the hash is of the /24
  // (or /64) prefix, not the full address. Brute-forcing the hash
  // with the secret returns the subnet, not the host.
  const prefix = truncate(rawIp);
  return 'ip:' + crypto
    .createHmac('sha256', IP_HASH_SECRET + ':' + dailySalt())
    .update(prefix)
    .digest('hex')
    .slice(0, 24);  // 96 bits — enough entropy for a bucket key, keeps logs tight
}

function anonymizeIp(req, res, next) {
  // The raw IP is read ONCE here. Anywhere else in the codebase that
  // does `req.ip` will pick up the shadowed hashed value instead.
  const raw = req.ip || (req.socket && req.socket.remoteAddress) || '';
  const hashed = hashIp(raw);
  // Shadow the Express prototype getter so req.ip returns the hash
  // for any downstream reader (express-rate-limit included). The
  // configurable:true makes the property removable if some test
  // harness needs to restore the original behavior.
  try {
    Object.defineProperty(req, 'ip', { value: hashed, configurable: true });
  } catch { /* readonly env — fall through; req.hashedIp still set below */ }
  req.hashedIp = hashed;
  next();
}

module.exports = { anonymizeIp, hashIp };
