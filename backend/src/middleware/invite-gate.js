// Soft-launch invite gate. Blocks every /api/* request (and Socket.IO
// handshake) unless the caller presents the expected invite key.
//
// Accepted sources (any one works):
//   • Header: X-Invite-Key  — used by the patched fetch in
//     src/services/invite-key.ts. The right choice for normal API
//     calls because nothing leaks into URLs or referer headers.
//   • Query:  ?invite=...    — fallback for surfaces that can't set a
//     header. Specifically <img src="/api/media/...">: browsers don't
//     attach custom headers to <img> requests, so mediaUri() appends
//     this query param the same way it already appends ?t=<jwt> for
//     forensic watermarking. Accepting the key in the URL is fine
//     for a soft-launch gate (it isn't a security secret, just a
//     friction layer).
//
// Source of truth: process.env.INVITE_KEY.
//
// We intentionally skip:
//   • OPTIONS  — CORS preflights must answer regardless
//   • /health  — uptime probes don't carry headers
// /verify/* is excluded at mount time in index.js (public cert pages).

const EXPECTED = () => process.env.INVITE_KEY || '';

// Internal live-pipeline endpoints are called server-to-server from the VPS
// (MediaMTX's auth call, live-hook.sh's lifecycle POST, and Caddy's recording
// forward-auth) — none carry the invite key. They have their own gates
// (localOnly + stream-key / shared-secret / HMAC), so the soft-launch invite
// gate must not block them or every publish would be denied.
const INTERNAL_OPEN = new Set([
  '/api/live/mediamtx-auth',
  '/api/live/event',
  '/api/live/recording-auth',
]);

function inviteGate(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  if (req.path === '/health') return next();
  if (INTERNAL_OPEN.has(req.path)) return next();
  // Guest live endpoints (redeem a stream code, then guest-token-gated playback)
  // are for non-members who have no site invite key yet — gated by the per-stream
  // code / guest token instead. See routes/live.js guest-pass + guest/*.
  if (req.path.startsWith('/api/live/guest')) return next();
  // Public arcade GETs (list / meta / pk3 stream) are open so the isolated
  // player origin (live-origin) can fetch a public game without an invite key.
  if (req.method === 'GET' && req.path.startsWith('/api/arcade')) return next();

  const expected = EXPECTED();
  // Misconfiguration: no key set on the server. Fail closed so we never
  // accidentally ship an open soft launch when the env var is missing.
  if (!expected) {
    return res.status(503).json({ error: 'Service unavailable.' });
  }

  const provided = req.get('X-Invite-Key') || req.query?.invite || '';
  if (provided !== expected) {
    return res.status(403).json({ error: 'Invitation required.' });
  }
  next();
}

function socketInviteGate(socket, next) {
  const expected = EXPECTED();
  if (!expected) return next(new Error('invite gate not configured'));
  const provided = socket.handshake?.auth?.inviteKey || '';
  if (provided !== expected) return next(new Error('invitation required'));
  next();
}

module.exports = { inviteGate, socketInviteGate };
