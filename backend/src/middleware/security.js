const rateLimit = require('express-rate-limit');
const helmet   = require('helmet');
const jwt      = require('jsonwebtoken');
const { body, validationResult } = require('express-validator');
const { query } = require('../db');

// ── Rate limiters ──────────────────────────────────────────────────────────
//
// CRITICAL: behind the Cloudflare tunnel every request hits the backend from
// the same local socket IP, so the default per-IP key would lump the ENTIRE
// platform into one shared counter (one busy user — or a dev hammering curl —
// would 429 everyone). Key on the real client IP from Cloudflare's
// CF-Connecting-IP header instead, falling back to req.ip locally.
const ipKey = (req) => req.headers['cf-connecting-ip'] || req.ip || 'unknown';

// Owner-operated accounts are EXEMPT from every limiter. The operator stress-
// tests the product and runs maintenance — the limits exist to bound real
// users and abuse, not the person running the site. (Without this, a "post
// 15 shorts" session trips the global cap and blanks the site for that IP.)
//
// Exempt = is_admin OR a username in RATE_LIMIT_EXEMPT_USERS (comma-separated).
// The admin account is invisible (filtered from every feed), so the owner
// posts visible content from a NORMAL account — that account must be named in
// the env list to be exempt. We cache the resolved ids in memory (loaded at
// boot, refreshed hourly) so the per-request skip is a Set lookup, not a DB
// hit. The bearer token is VERIFIED (not just decoded) so a forged id can't
// claim exemption.
// @adam is a trusted in-house autonomous agent with his own daily activity
// budgets (see backend/adam/config.js) — the platform limiters exist to bound
// real users/abuse, not him, so he's always exempt.
const EXEMPT_USERNAMES = [...new Set([
  'adam',
  ...(process.env.RATE_LIMIT_EXEMPT_USERS || '')
    .split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
])];
const EXEMPT_IDS = new Set();
async function refreshExemptIds() {
  try {
    const r = await query(
      `SELECT id FROM users WHERE is_admin = TRUE OR lower(username) = ANY($1)`,
      [EXEMPT_USERNAMES]
    );
    EXEMPT_IDS.clear();
    for (const row of r.rows) EXEMPT_IDS.add(String(row.id));
  } catch (e) {
    console.warn('[ratelimit] exempt-id refresh failed:', e.message);
  }
}
refreshExemptIds();
const _exemptTimer = setInterval(refreshExemptIds, 60 * 60 * 1000);
if (_exemptTimer.unref) _exemptTimer.unref();

function skipExempt(req) {
  try {
    const ah = req.headers.authorization;
    if (!ah || !ah.startsWith('Bearer ')) return false;
    const dec = jwt.verify(ah.slice(7), process.env.JWT_SECRET);
    return EXEMPT_IDS.has(String(dec.userId));
  } catch {
    return false;
  }
}

// Internal live-pipeline endpoints are called from the VPS itself (MediaMTX's
// auth/lifecycle hooks + the origin proxy's recording forward-auth), often at
// high volume during a broadcast, and carry their own gates (local-only +
// stream-key / shared-secret / HMAC). Exempt them from the global IP limiter so
// origin-pull auth checks can't trip the platform-wide cap. They also arrive on
// the shared 127.0.0.1 key, which would otherwise pool every local hook.
const INTERNAL_LIVE_PATHS = new Set([
  '/api/live/mediamtx-auth',
  '/api/live/event',
  '/api/live/recording-auth',
]);
function skipApi(req) {
  if (INTERNAL_LIVE_PATHS.has(req.path)) return true;
  return skipExempt(req);
}

// General API — 3000 req / 15 min per real client IP. The channels viewer
// makes many small requests (per-video stream-url, lineup, counts, …) while
// surfing, and any page reload fires a burst, so this is deliberately roomy;
// it's a scraping/DoS backstop, not a usage cap. Owner/admin is exempt.
const apiLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 3000,
  keyGenerator: ipKey,
  skip: skipApi,
  message: { error: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Auth endpoints — 10 attempts / 15 min. Kept TIGHT on purpose: this is the
// brute-force / credential-stuffing guard, so we don't loosen it.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'Too many login attempts. Please wait 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Post creation — 100 posts / hour
const postLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 100 : 500,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'Post limit reached. Please wait before posting again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Messaging — 200 messages / hour
const messageLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 200,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'Message limit reached. Please wait before sending more.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Upload — 60 uploads / hour (one per minute sustained; a creator posting a
// batch of shorts shouldn't hit it, but it still bounds runaway upload abuse).
const uploadLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: process.env.NODE_ENV === 'production' ? 60 : 500,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'Upload limit reached. Please wait before uploading more.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Sensitive — 5 attempts / hour (recovery, delete account etc.). Kept TIGHT:
// these are destructive/credential operations, not normal usage.
const sensitiveLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 5,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'Too many attempts. Please wait 1 hour.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// WiFighter — 120 req / hour. A creator with several protected posts
// will easily fire 5+ scans + per-match decides in one session, so
// sensitiveLimiter (5/hr) is too tight here. This still bounds abuse
// (the scan endpoint joins every post on Obi against an originals
// pool) but leaves real creator workflows comfortably under the cap.
const wifighterLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 120,
  keyGenerator: ipKey,
  skip: skipExempt,
  message: { error: 'WiFighter rate limit reached. Please wait a bit before scanning again.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// ── Input sanitization ─────────────────────────────────────────────────────

// Strip HTML tags and dangerous characters from strings
function sanitizeString(str) {
  if (typeof str !== 'string') return str;
  return str
    .replace(/<[^>]*>/g, '')           // strip HTML tags
    .replace(/javascript:/gi, '')       // strip JS protocol
    .replace(/on\w+\s*=/gi, '')        // strip event handlers
    .trim();
}

// Middleware that sanitizes req.body strings
function sanitizeBody(req, res, next) {
  if (req.body && typeof req.body === 'object') {
    for (const key of Object.keys(req.body)) {
      if (typeof req.body[key] === 'string') {
        req.body[key] = sanitizeString(req.body[key]);
      }
    }
  }
  next();
}

// ── Validation schemas ─────────────────────────────────────────────────────

const validateSignin = [
  body('email').trim().isEmail().normalizeEmail(),
  body('password').isLength({ min: 1, max: 128 }),
];

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);
  if (!errors.isEmpty()) {
    return res.status(400).json({ error: errors.array()[0].msg });
  }
  next();
};

// ── Global error handler ───────────────────────────────────────────────────
// Always the last middleware — catches anything unhandled
// Never leaks stack traces to the client

function globalErrorHandler(err, req, res, next) {
  // Log full error server-side only
  console.error(`[ERROR] ${req.method} ${req.path}:`, err.message);

  // Never send stack traces to client
  if (res.headersSent) return next(err);

  const status = err.status || err.statusCode || 500;

  // Generic messages for 5xx — don't reveal internals
  if (status >= 500) {
    return res.status(500).json({ error: 'Something went wrong on our end.' });
  }

  // For 4xx, the error message is safe to return
  res.status(status).json({ error: err.message || 'Request failed.' });
}

// Public /verify accepts an unauthenticated file upload (50 MB) and runs a
// perceptual hash on it, so it gets a much tighter budget than the general API.
const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: ipKey,
  message: { error: 'Too many verification attempts. Please try again later.' },
  standardHeaders: true,
  legacyHeaders: false,
});

module.exports = {
  apiLimiter,
  authLimiter,
  postLimiter,
  messageLimiter,
  uploadLimiter,
  sensitiveLimiter,
  wifighterLimiter,
  sanitizeBody,
  validateSignin,
  handleValidationErrors,
  globalErrorHandler,
  helmet,
  verifyLimiter,
};
