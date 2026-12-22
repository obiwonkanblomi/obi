// Bunny Stream — video transcoding + adaptive HLS delivery.
//
// The Bunny-priced replacement for Cloudflare Stream. Cloudflare Stream
// bills per VIDEO-MINUTE from one site-wide pool (full movies fill it and
// block ALL uploads); Bunny bills per GB of storage + delivery, which is
// ~30x more headroom for the same budget. This module mirrors the
// interface of ./stream.js so the upload/playback/delete routes can treat
// the two providers interchangeably during the transition.
//
// Flow (same shape as Stream):
//   - Upload: browser → Bunny directly via resumable tus. We create the
//     video object here (server-side, get a guid) and hand the browser a
//     signed tus header set; the bytes never touch our VPS/tunnel.
//   - Playback: signed, directory-token HLS URLs off the pull zone CDN,
//     gated by our backend (per-post visibility / blocks / follows).
//   - Delete: remove the video to free GB when a broadcast is deleted.
//
// Credentials (backend/.env):
//   BUNNY_LIBRARY_ID     numeric Stream video library id
//   BUNNY_API_KEY        library API key (NEVER sent to the client — only
//                        the SHA256 tus signature derived from it is)
//   BUNNY_CDN_HOSTNAME   pull-zone host, e.g. vz-xxxxxxxx-xxx.b-cdn.net
//   BUNNY_TOKEN_KEY      URL Token Authentication key (library → Security),
//                        used to sign playback URLs. Token auth must be
//                        ENABLED on the library for signing to be enforced.

require('dotenv').config();
const crypto = require('crypto');

const LIBRARY_ID = process.env.BUNNY_LIBRARY_ID || '';
const API_KEY = process.env.BUNNY_API_KEY || '';
const CDN_HOST = process.env.BUNNY_CDN_HOSTNAME || '';
const TOKEN_KEY = process.env.BUNNY_TOKEN_KEY || '';
const API = 'https://video.bunnycdn.com';
const TUS_ENDPOINT = `${API}/tusupload`;

const isConfigured = !!(LIBRARY_ID && API_KEY);

function apiHeaders(extra) {
  return { AccessKey: API_KEY, accept: 'application/json', ...(extra || {}) };
}

// Bunny reports transcode progress as a numeric status code. Map it onto
// the CF-style state strings the player already understands so the
// /stream-url endpoint and the UI stay provider-agnostic.
//   0 Created · 1 Uploaded · 2 Processing · 3 Transcoding · 4 Finished
//   5 Error · 6 UploadFailed · 7 JitSegmenting · 8 JitPlaylistsCreated
function mapState(status) {
  switch (Number(status)) {
    case 4: return 'ready';
    case 5:
    case 6: return 'failed'; // 5 Error, 6 UploadFailed — terminal, won't recover
    case 0:
    case 1: return 'queued';
    default: return 'inprogress'; // 2, 3, 7, 8 — transcoding in flight
  }
}

// Create the Bunny video object (server-side) and mint the signed headers
// the browser needs to tus-upload straight to Bunny. Unlike Cloudflare
// (which returns a one-time upload URL), Bunny uses a FIXED tus endpoint +
// per-upload auth headers; the API key never leaves the server — only the
// SHA256 signature derived from it does.
//   uploadLength  exact file size in bytes (the route enforces the quota)
//   name          video title (post caption); NOT the device filename
//   ttlSeconds    how long the upload authorization stays valid (≥1h)
async function createDirectUpload({
  uploadLength, name, creatorId, ttlSeconds = 6 * 3600,
} = {}) {
  if (!isConfigured) throw new Error('Bunny not configured');
  if (!uploadLength || uploadLength <= 0) throw new Error('uploadLength (bytes) required');

  // 1. Create the video object → guid.
  const createRes = await fetch(`${API}/library/${LIBRARY_ID}/videos`, {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ title: name || 'Obi broadcast' }),
  });
  const created = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !created.guid) {
    throw new Error(`Bunny create video failed (HTTP ${createRes.status}): ${JSON.stringify(created).slice(0, 300)}`);
  }
  const guid = created.guid;

  // 2. Sign the tus upload: SHA256(libraryId + apiKey + expire + videoId).
  const expire = Math.floor(Date.now() / 1000) + ttlSeconds;
  const signature = crypto
    .createHash('sha256')
    .update(`${LIBRARY_ID}${API_KEY}${expire}${guid}`)
    .digest('hex');

  void creatorId; // Bunny has no per-upload creator field; quota is ours.
  return {
    uid: guid,
    uploadURL: TUS_ENDPOINT,
    headers: {
      AuthorizationSignature: signature,
      AuthorizationExpire: String(expire),
      LibraryId: String(LIBRARY_ID),
      VideoId: guid,
    },
    // The client merges in `filetype` (the MIME type) before uploading.
    metadata: { title: name || 'Obi broadcast' },
  };
}

// Import an existing video into Bunny by URL — Bunny fetches the bytes
// itself (used to migrate legacy R2 videos: pass a presigned R2 GET URL).
// Create the video object first, then kick off the server-side fetch.
async function copyFromUrl({ url, name, creatorId } = {}) {
  if (!isConfigured) throw new Error('Bunny not configured');
  if (!url) throw new Error('url required');
  void creatorId;

  const createRes = await fetch(`${API}/library/${LIBRARY_ID}/videos`, {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ title: name || 'Obi broadcast' }),
  });
  const created = await createRes.json().catch(() => ({}));
  if (!createRes.ok || !created.guid) {
    throw new Error(`Bunny create video failed (HTTP ${createRes.status}): ${JSON.stringify(created).slice(0, 300)}`);
  }
  const guid = created.guid;

  const fetchRes = await fetch(`${API}/library/${LIBRARY_ID}/videos/${guid}/fetch`, {
    method: 'POST',
    headers: apiHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ url }),
  });
  const fetched = await fetchRes.json().catch(() => ({}));
  if (!fetchRes.ok) {
    throw new Error(`Bunny fetch failed (HTTP ${fetchRes.status}): ${JSON.stringify(fetched).slice(0, 300)}`);
  }
  return { uid: guid, status: { state: 'queued' } };
}

// Fetch a video's transcode status + metadata, normalized to the CF shape
// the /stream-url endpoint expects: { status: { state, pctComplete },
// readyToStream, duration }.
async function getVideo(guid) {
  if (!isConfigured) throw new Error('Bunny not configured');
  const res = await fetch(`${API}/library/${LIBRARY_ID}/videos/${guid}`, { headers: apiHeaders() });
  // 404 = Bunny no longer has the video: the upload never completed and Bunny
  // garbage-collected it. Surface as a TERMINAL failure (not "processing") so
  // the UI can tell the user to re-upload instead of spinning forever.
  if (res.status === 404) {
    return { status: { state: 'failed', pctComplete: null }, readyToStream: false, duration: null, gone: true };
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Bunny getVideo failed (HTTP ${res.status})`);
  return {
    status: {
      state: mapState(data.status),
      pctComplete: data.encodeProgress != null ? Number(data.encodeProgress) : null,
    },
    readyToStream: Number(data.status) === 4,
    duration: data.length || null,
    raw: data,
  };
}

async function deleteVideo(guid) {
  if (!isConfigured || !guid) return;
  await fetch(`${API}/library/${LIBRARY_ID}/videos/${guid}`, {
    method: 'DELETE',
    headers: apiHeaders(),
  }).catch(() => {});
}

// Bunny bills per GB, not from a fixed site-wide pool, so there is no
// account-level "storage full" gate to pre-flight (the per-creator quota
// in the upload route does the bounding). Kept for interface parity with
// stream.js; null = "unknown / not full".
async function getStorageUsage() {
  return null;
}

// Build a signed, expiring HLS manifest URL using a Bunny DIRECTORY token,
// so the single token also authorizes every .ts segment the player fetches
// from the same /{guid}/ directory. Playback stays gated by our backend
// (short TTL, re-minted per view), mirroring the Stream signed-token model.
//   token = base64url( sha256_raw( TOKEN_KEY + token_path + expires ) )
// appended as ?token=…&expires=…&token_path=/{guid}/
function playbackUrl(guid, ttlSeconds = 4 * 3600) {
  if (!CDN_HOST || !guid) return null;
  const filePath = `/${guid}/playlist.m3u8`;
  if (!TOKEN_KEY) {
    // Token auth not configured → unsigned (only valid if the library is
    // public). Surfaces during setup before the security key is in .env.
    return `https://${CDN_HOST}${filePath}`;
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const tokenPath = `/${guid}/`;
  const token = crypto
    .createHash('sha256')
    .update(TOKEN_KEY + tokenPath + expires)
    .digest('base64')
    .replace(/\n/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `https://${CDN_HOST}${filePath}?token=${token}&expires=${expires}&token_path=${encodeURIComponent(tokenPath)}`;
}

// Signed URL for the video's auto-generated poster frame. Bunny writes a
// thumbnail.jpg into the same /{guid}/ directory the HLS segments live in,
// so the exact directory-token scheme playbackUrl uses covers it — we just
// point at a different file. Long-ish TTL: these ride feed payloads that
// get cached client-side, and a poster leaking a few hours longer than a
// feed entry is harmless (it's a single frame of a video the viewer was
// already allowed to see when it was minted).
function thumbnailUrl(guid, ttlSeconds = 48 * 3600) {
  if (!CDN_HOST || !guid) return null;
  const filePath = `/${guid}/thumbnail.jpg`;
  if (!TOKEN_KEY) {
    return `https://${CDN_HOST}${filePath}`;
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const tokenPath = `/${guid}/`;
  const token = crypto
    .createHash('sha256')
    .update(TOKEN_KEY + tokenPath + expires)
    .digest('base64')
    .replace(/\n/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `https://${CDN_HOST}${filePath}?token=${token}&expires=${expires}&token_path=${encodeURIComponent(tokenPath)}`;
}

// Signed URL for Bunny's MP4 FALLBACK rendition — a single progressive
// .mp4 file (as opposed to the chopped-up HLS segments playbackUrl points
// at). This is the clean source we feed ffmpeg to burn the broadcast
// overlay into a downloadable file. Requires "MP4 Fallback" to be ENABLED
// on the Bunny library (dashboard → library → enable MP4 fallback);
// without it Bunny never generates these files and the URL 404s.
//
// The directory token is computed over token_path=/{guid}/ (NOT the file
// name), so the very same token that authorizes playlist.m3u8 also
// authorizes every play_*.mp4 in the directory — we just swap the path.
//   height  rendition to pull: 240 | 360 | 480 | 720 | 1080 (Bunny only
//           generates the renditions at/below the source resolution)
function mp4DownloadUrl(guid, height = 720, ttlSeconds = 1 * 3600) {
  if (!CDN_HOST || !guid) return null;
  const filePath = `/${guid}/play_${height}p.mp4`;
  if (!TOKEN_KEY) {
    return `https://${CDN_HOST}${filePath}`;
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const tokenPath = `/${guid}/`;
  const token = crypto
    .createHash('sha256')
    .update(TOKEN_KEY + tokenPath + expires)
    .digest('base64')
    .replace(/\n/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `https://${CDN_HOST}${filePath}?token=${token}&expires=${expires}&token_path=${encodeURIComponent(tokenPath)}`;
}

// Signed URL for the ORIGINAL uploaded file Bunny retains per video
// (present whenever the video object reports hasOriginal). This is our
// download source when MP4 Fallback isn't generated for a video — which is
// the common case, since enabling MP4 Fallback only affects FUTURE uploads,
// so every pre-existing video lacks the play_*.mp4 renditions but still has
// its original. ffmpeg reads it (any codec/container; we re-encode to H.264
// anyway). Same directory token as playbackUrl, so /{guid}/ authorizes it.
function originalUrl(guid, ttlSeconds = 1 * 3600) {
  if (!CDN_HOST || !guid) return null;
  const filePath = `/${guid}/original`;
  if (!TOKEN_KEY) {
    return `https://${CDN_HOST}${filePath}`;
  }
  const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
  const tokenPath = `/${guid}/`;
  const token = crypto
    .createHash('sha256')
    .update(TOKEN_KEY + tokenPath + expires)
    .digest('base64')
    .replace(/\n/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
  return `https://${CDN_HOST}${filePath}?token=${token}&expires=${expires}&token_path=${encodeURIComponent(tokenPath)}`;
}

module.exports = {
  isConfigured, createDirectUpload, copyFromUrl, getVideo, deleteVideo, getStorageUsage, playbackUrl, thumbnailUrl, mp4DownloadUrl, originalUrl,
};
