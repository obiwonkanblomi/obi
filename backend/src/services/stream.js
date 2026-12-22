// Cloudflare Stream — video transcoding + adaptive HLS delivery.
//
// Channel videos (especially full-length movies) upload straight from the
// browser to Cloudflare via a resumable (tus) creator-upload URL minted
// here; Cloudflare transcodes them into an adaptive HLS ladder and serves
// them from its global CDN. The bytes never touch our VPS or the tunnel,
// and playback auto-adjusts to the viewer's connection — fixing the choppy
// / frozen progressive-MP4 playback we had serving raw files from R2.
//
// Credentials (backend/.env):
//   CF_STREAM_TOKEN      scoped API token, "Account · Stream · Edit"
//   CF_ACCOUNT_ID        account id (falls back to R2_ACCOUNT_ID — same acct)
//   CF_STREAM_SUBDOMAIN  customer-<code>.cloudflarestream.com (playback host)

require('dotenv').config();

const ACCOUNT = process.env.CF_ACCOUNT_ID || process.env.R2_ACCOUNT_ID || '';
const TOKEN = process.env.CF_STREAM_TOKEN || '';
const SUBDOMAIN = process.env.CF_STREAM_SUBDOMAIN || '';
const API = `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/stream`;

const isConfigured = !!(ACCOUNT && TOKEN);

function authHeaders(extra) {
  return { Authorization: `Bearer ${TOKEN}`, ...(extra || {}) };
}

// tus Upload-Metadata is a comma-separated list of `key base64(value)`
// pairs; boolean flags (e.g. requiresignedurls) are sent bare with no value.
function encodeMetadata(meta) {
  return Object.entries(meta)
    .map(([k, v]) =>
      v === true ? k : `${k} ${Buffer.from(String(v)).toString('base64')}`)
    .join(',');
}

// Mint a one-time resumable (tus) upload URL the browser uploads to.
//   uploadLength       exact file size in bytes (tus requires it up front)
//   maxDurationSeconds reserved length cap (Cloudflare max 21600 = 6h)
//   requireSignedURLs  gate playback behind signed tokens (default true)
async function createDirectUpload({
  uploadLength, maxDurationSeconds = 21600, requireSignedURLs = true, name, creatorId,
} = {}) {
  if (!isConfigured) throw new Error('Stream not configured');
  if (!uploadLength || uploadLength <= 0) throw new Error('uploadLength (bytes) required');

  const meta = { maxdurationseconds: maxDurationSeconds };
  if (requireSignedURLs) meta.requiresignedurls = true;
  if (name) meta.name = name;

  const headers = authHeaders({
    'Tus-Resumable': '1.0.0',
    'Upload-Length': String(uploadLength),
    'Upload-Metadata': encodeMetadata(meta),
  });
  if (creatorId) headers['Upload-Creator'] = String(creatorId);

  const res = await fetch(`${API}?direct_user=true`, { method: 'POST', headers });
  if (res.status !== 201) {
    const body = await res.text().catch(() => '');
    throw new Error(`Stream tus create failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
  }
  return {
    uid: res.headers.get('stream-media-id'),
    uploadURL: res.headers.get('location'),
  };
}

// Import an existing video into Stream by URL — Cloudflare fetches the
// bytes itself (used to migrate legacy R2 videos: we pass a presigned R2
// GET URL, Cloudflare pulls it directly, no proxy through our VPS).
async function copyFromUrl({ url, name, requireSignedURLs = true, creatorId } = {}) {
  if (!isConfigured) throw new Error('Stream not configured');
  if (!url) throw new Error('url required');
  const body = { url, requireSignedURLs };
  if (name) body.meta = { name };
  if (creatorId) body.creator = String(creatorId);
  const res = await fetch(`${API}/copy`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) {
    throw new Error(`Stream copy failed (HTTP ${res.status}): ${JSON.stringify(data.errors || data).slice(0, 300)}`);
  }
  return data.result; // { uid, status: { state }, ... }
}

// Fetch a video's transcode status + metadata (status.state: 'pendingupload'
// | 'queued' | 'inprogress' | 'ready' | 'error', duration, thumbnail, ...).
async function getVideo(uid) {
  if (!isConfigured) throw new Error('Stream not configured');
  const res = await fetch(`${API}/${uid}`, { headers: authHeaders() });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(`Stream getVideo failed (HTTP ${res.status})`);
  return data.result;
}

async function deleteVideo(uid) {
  if (!isConfigured || !uid) return;
  await fetch(`${API}/${uid}`, { method: 'DELETE', headers: authHeaders() }).catch(() => {});
}

// Account-wide Stream storage usage vs the subscribed limit (in minutes).
// Cloudflare blocks new uploads once usage exceeds the limit, so we check
// this before minting an upload URL to surface a clear "storage full"
// message instead of a cryptic upload failure. Returns null if unknown.
async function getStorageUsage() {
  if (!isConfigured) return null;
  try {
    const res = await fetch(`${API}/storage-usage`, { headers: authHeaders() });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) return null;
    const used = Number(data.result?.totalStorageMinutes) || 0;
    const limit = Number(data.result?.totalStorageMinutesLimit) || 0;
    return { used, limit, full: limit > 0 && used >= limit };
  } catch {
    return null;
  }
}

// Short-lived signed playback token for a private (requiresignedurls) video.
// Used IN PLACE of the uid in the playback URL so access stays gated by our
// backend (mirrors the invite gate / per-post visibility model).
async function signPlayback(uid, ttlSeconds = 3600) {
  if (!isConfigured) throw new Error('Stream not configured');
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const res = await fetch(`${API}/${uid}/token`, {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ exp }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || !data.success) throw new Error(`Stream token failed (HTTP ${res.status})`);
  return data.result.token;
}

// HLS manifest URL for a uid (public) or a signed token (private).
function hlsUrl(uidOrToken) {
  return SUBDOMAIN ? `https://${SUBDOMAIN}/${uidOrToken}/manifest/video.m3u8` : null;
}

module.exports = {
  isConfigured, createDirectUpload, copyFromUrl, getVideo, deleteVideo, getStorageUsage, signPlayback, hlsUrl,
};
