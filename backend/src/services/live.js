// Live streaming — self-hosted ingest + packaging, Bunny-CDN delivery.
//
// STUB / scaffolding. The live pipeline runs on the 1984 VPS (Iceland):
// MediaMTX accepts the broadcaster's feed over RTMPS (Streamlabs/OBS custom
// RTMP) or WHIP (in-app one-tap "Go Live"), repackages it to Low-Latency HLS
// in PASSTHROUGH mode (no re-encode — keeps it inside the VPS #3 CPU budget),
// and a Bunny pull zone fronts the HLS origin for viewer fan-out. Per-view
// access stays gated by our backend exactly like VOD (see the live branch in
// routes/posts.js `GET /:id/stream-url`).
//
// This module is PROVIDER-PURE — like services/stream.js and services/bunny.js
// it does no DB work. The get-or-create of a creator's live_inputs row, the
// `is_live` lifecycle, and the MediaMTX auth/event hooks live in routes/live.js
// (not built yet); this file owns key generation/verification and signed-URL
// construction only.
//
// Credentials (backend/.env):
//   LIVE_RTMPS_HOST        MediaMTX RTMPS ingest host (e.g. live.obi.lat)
//   LIVE_RTMPS_PORT        RTMPS port (default 1937)
//   LIVE_WHIP_HOST         MediaMTX WHIP (WebRTC) ingest host (default = origin)
//   LIVE_ORIGIN_HOST       MediaMTX HLS origin host, TLS, DIRECT (not via CF tunnel)
//   LIVE_BUNNY_PULLZONE    Bunny pull-zone host fronting the origin (xxx.b-cdn.net)
//   LIVE_BUNNY_TOKEN_KEY   pull-zone URL Token Authentication key (sign playback)
//   LIVE_KEY_SECRET        HMAC secret used to hash/verify stream keys at rest

require('dotenv').config();
const crypto = require('crypto');

const RTMPS_HOST   = process.env.LIVE_RTMPS_HOST || '';
const RTMPS_PORT   = process.env.LIVE_RTMPS_PORT || '1937';
const ORIGIN_HOST  = process.env.LIVE_ORIGIN_HOST || '';
const WHIP_HOST    = process.env.LIVE_WHIP_HOST || ORIGIN_HOST || '';
const PULLZONE     = process.env.LIVE_BUNNY_PULLZONE || '';
const TOKEN_KEY    = process.env.LIVE_BUNNY_TOKEN_KEY || '';
const KEY_SECRET   = process.env.LIVE_KEY_SECRET || '';

// "Configured" = enough to ingest AND deliver. Without the pull zone we could
// still ingest, but viewers couldn't watch through our gate, so require both.
const isConfigured = !!(RTMPS_HOST && PULLZONE);

// ── Stream credentials ─────────────────────────────────────────────────────
//
// Each creator gets ONE persistent ingest endpoint (so their Streamlabs config
// is set once and reused). The streamPath is the opaque, non-secret segment in
// the RTMPS/WHIP URL and the HLS directory name; the streamKey is the SECRET
// the broadcaster authenticates with. We store only a hash of the key.

// Mint a fresh { streamPath, streamKey }. The route persists streamPath +
// hashStreamKey(streamKey) to live_inputs and returns the plaintext key to the
// creator ONCE (provision/rotate). streamPath is URL-safe and unguessable so it
// can't be enumerated even though it isn't itself a secret.
function generateCredentials() {
  const streamPath = 'obi_' + crypto.randomBytes(9).toString('hex'); // 18 hex chars
  const streamKey  = crypto.randomBytes(24).toString('base64url');    // ~32 chars
  return { streamPath, streamKey };
}

// Keyed, one-way hash of a stream key for at-rest storage. HMAC-SHA256 with
// LIVE_KEY_SECRET — deterministic (so the auth hook can look it up) but a DB
// leak reveals nothing. Mirrors the blindIndex pattern in services/crypto.js.
function hashStreamKey(streamKey) {
  if (!streamKey) return null;
  const secret = KEY_SECRET || 'dev-insecure-live-key-secret';
  return crypto.createHmac('sha256', secret).update(String(streamKey)).digest('hex');
}

// Constant-time check of a presented key against the stored hash. Called by the
// MediaMTX auth-hook endpoint (routes/live.js) on publish.
function verifyStreamKey(presentedKey, storedHash) {
  if (!presentedKey || !storedHash) return false;
  const computed = hashStreamKey(presentedKey);
  const a = Buffer.from(computed);
  const b = Buffer.from(String(storedHash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ── Ingest URLs (shown to the creator / used by the in-app publisher) ───────
//
// RTMPS for external encoders (Streamlabs/OBS "Custom RTMP"); WHIP for the
// in-app one-tap publisher. MediaMTX maps the path → creator and the auth hook
// validates the key, so the same credentials drive both.
function ingestUrls(streamPath) {
  if (!RTMPS_HOST || !streamPath) return null;
  return {
    // Streamlabs: Server = rtmps://host:port  ·  Stream Key = `${streamPath}` (key sent via auth)
    rtmps: {
      server: `rtmps://${RTMPS_HOST}:${RTMPS_PORT}/`,
      streamPath, // the user pastes this as the Stream Key; the secret rides the auth hook
    },
    // In-app publisher posts WebRTC here (token handed out by routes/live.js).
    whip: WHIP_HOST ? `https://${WHIP_HOST}:8889/${streamPath}/whip` : null,
  };
}

// ── Signed playback (Bunny pull zone → MediaMTX HLS origin) ────────────────
//
// Signed HLS manifest URL for a live stream, using Bunny's CURRENT token
// authentication (HMAC-SHA256, "HS256-" prefix, token embedded in the path) —
// mirrors the official BunnyWay/BunnyCDN.TokenAuthentication nodejs/token.js.
// We use a DIRECTORY token (token_path = /{streamPath}/) so ONE token authorizes
// the manifest AND every segment under that directory: segments are relative
// URLs, so the /bcdn_token=…/ path prefix carries through to them.
//
// NOTE: NOT the old plain-SHA256 query token (that 403s on current pull zones).
//   message = signaturePath + expires + sortedParams (+ userIp)
//   token   = "HS256-" + base64url( HMAC_SHA256(securityKey, message) )
function livePlaybackUrl(streamPath, ttlSeconds = 7200) {
  if (!PULLZONE || !streamPath) return null;
  const pathname = `/${streamPath}/index.m3u8`;
  if (!TOKEN_KEY) return `https://${PULLZONE}${pathname}`; // unsigned (setup only)

  const pathAllowed = `/${streamPath}/`; // directory scope
  const expires = String(Math.floor(Date.now() / 1000) + ttlSeconds);
  const params = [['token_path', pathAllowed]].sort(([a], [b]) => a.localeCompare(b));
  const signingData = params.map(([k, v]) => `${k}=${v}`).join('&');                 // raw values
  const urlData = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&'); // encoded
  const message = `${pathAllowed}${expires}${signingData}`;                          // + userIp ('')
  const token = 'HS256-' + crypto.createHmac('sha256', TOKEN_KEY).update(message).digest('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  // Directory token → token rides in the path prefix; the real path follows.
  return `https://${PULLZONE}/bcdn_token=${token}${urlData ? `&${urlData}` : ''}&expires=${expires}${pathname}`;
}

// HMAC token authorizing a one-off recording fetch. The VPS TLS proxy in front
// of the MediaMTX playback server validates this (same origin-lock posture as
// §9) so recordings aren't publicly fetchable. Keyed on the exact fetch params.
function recordingHmac(canonical, expires) {
  const secret = KEY_SECRET || 'dev-insecure-live-key-secret';
  return crypto.createHmac('sha256', secret).update(`${canonical}|${expires}`).digest('hex');
}

function signPlaybackToken(canonical, ttlSeconds) {
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  return { token: recordingHmac(canonical, expires), expires };
}

// Validate a recording-fetch token. Called by the origin proxy's forward_auth
// (Caddy → routes/live.js /recording-auth) before it serves /get. Recomputes
// the HMAC over the SAME canonical recordingUrl() signed and checks expiry.
function verifyRecordingToken({ path, start, duration, expires, token }) {
  if (!path || !start || !duration || !expires || !token) return false;
  const exp = Number(expires);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;
  const canonical = `${path}|${start}|${Math.max(1, Math.round(Number(duration)))}`;
  const expected = recordingHmac(canonical, exp);
  const a = Buffer.from(expected);
  const b = Buffer.from(String(token));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// Short-lived signed URL that returns the WHOLE recorded session as ONE mp4,
// for the post-stream VOD handoff: routes/live.js passes this to
// bunnySvc.copyFromUrl() so the recording becomes a normal Bunny VOD (the
// download-watermark pre-gen + status polling then run via the existing VOD
// machinery). Uses MediaMTX's playback server, which concatenates the session's
// segments over [start, start+duration] into a single file — fronted by the TLS
// origin proxy at /get (see plan §4/§7/§9).
//   startISO     RFC3339 start (= live_started_at)
//   durationSec  session length in seconds (live_ended_at − live_started_at)
function recordingUrl(streamPath, startISO, durationSec, ttlSeconds = 3600) {
  if (!ORIGIN_HOST || !streamPath || !startISO || !durationSec) return null;
  const dur = Math.max(1, Math.round(durationSec));
  const { token, expires } = signPlaybackToken(`${streamPath}|${startISO}|${dur}`, ttlSeconds);
  const qs = new URLSearchParams({
    path: streamPath,
    start: startISO,
    duration: String(dur),
    format: 'mp4',
    expires: String(expires),
    token,
  });
  return `https://${ORIGIN_HOST}/get?${qs.toString()}`;
}

module.exports = {
  isConfigured,
  generateCredentials,
  hashStreamKey,
  verifyStreamKey,
  ingestUrls,
  livePlaybackUrl,
  recordingUrl,
  verifyRecordingToken,
};
