// When the web app is served from localhost (local dev), talk to the
// local backend on :3000; otherwise (prod web served from obi.lat, and
// all native builds where `location` is undefined) use the production
// API. This keeps `expo start --web` pointed at a local backend without
// touching prod behavior.
export const API_URL =
  // Self-hosted deployments set EXPO_PUBLIC_API_URL at build time; without it
  // a client built from this repo would silently send its traffic to obi.lat.
  process.env.EXPO_PUBLIC_API_URL ||
  ((typeof location !== 'undefined' &&
    /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname))
    ? `http://${location.hostname}:3000`
    : 'https://api.obi.lat');

// Current viewer's auth token, set by the auth store on every
// login / refresh / load / logout. Kept in a module-level slot
// (instead of importing the zustand store here) to keep config.ts
// free of circular dependencies — config.ts is imported by the
// store itself, so going the other direction would cycle.
let _authToken: string | null = null;
export function setAuthToken(token: string | null) {
  _authToken = token || null;
}

// Lazy import to dodge cycles: invite-key.ts imports config (for
// API_URL), so we can't import it back at module scope here. Loaded
// at call time instead.
function currentInviteKey(): string | null {
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('@/services/invite-key').getInviteKey();
  } catch { return null; }
}

// Resolve an avatar / media URL to an absolute one. Backend writes
// two flavors today:
//   • Local objects:  "/api/media/<key>"  — needs API_URL prefix
//   • External CDNs:  "https://…"          — already absolute (e.g.
//     DiceBear avatar URLs the bot seeder stores verbatim)
// Returns undefined for null/empty so callers can fall back to an
// initials placeholder.
//
// When the viewer is authenticated AND the URL is a local /api/media
// object, the current token is appended as `?t=<jwt>`. The backend's
// /api/media handler uses that to identify the viewer for forensic
// watermarking (Layer 2 content protection). `<img src>` tags can't
// set Authorization headers, so the query param is the workaround.
// External CDN URLs are returned untouched — they never hit our
// watermark middleware. Existing query strings are preserved.
// opts.w: request a downscaled variant (avatars & other small chrome).
// The backend honors it only for non-watermarked images (a resized copy
// of protected work would bypass the forensic mark), snapping to a fixed
// width ladder — so callers just pass the display size and get either a
// tiny webp or the original, whichever the server deems right.
export function mediaUri(url: string | null | undefined, opts?: { w?: number }): string | undefined {
  if (!url) return undefined;
  if (/^https?:\/\//i.test(url)) return url;
  let abs = API_URL + url;
  if (opts?.w) {
    abs += (abs.includes('?') ? '&' : '?') + 'w=' + Math.round(opts.w);
  }
  if (_authToken) {
    abs += (abs.includes('?') ? '&' : '?') + 't=' + encodeURIComponent(_authToken);
  }
  // Soft-launch gate: <img> requests can't carry the X-Invite-Key
  // header, so we append the key as a query param the backend gate
  // also accepts (see middleware/invite-gate.js).
  const ik = currentInviteKey();
  if (ik) {
    abs += (abs.includes('?') ? '&' : '?') + 'invite=' + encodeURIComponent(ik);
  }
  return abs;
}
