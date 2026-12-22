// Cloudflare R2 client. Used for the direct-upload path that bypasses
// our backend (and Cloudflare's 100 MB tunnel body cap) by issuing
// presigned PUT URLs the browser uploads to directly.
//
// Coexists with MinIO during the soft launch: legacy media already in
// MinIO is still served via /api/media/<key>; new large uploads land
// in R2 and are served via /api/media-r2/<key> (302 → presigned GET).

const { S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { v4: uuidv4 } = require('uuid');

const {
  R2_ACCOUNT_ID,
  R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY,
  R2_BUCKET,
} = process.env;

const isConfigured =
  R2_ACCOUNT_ID && R2_ACCESS_KEY_ID && R2_SECRET_ACCESS_KEY && R2_BUCKET;

const r2Client = isConfigured
  ? new S3Client({
      region: 'auto',
      endpoint: `https://${R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
      credentials: {
        accessKeyId: R2_ACCESS_KEY_ID,
        secretAccessKey: R2_SECRET_ACCESS_KEY,
      },
    })
  : null;

// PUT URL the browser uses to upload one object. Short-lived (5 min)
// because the URL grants write access to the bucket for that key.
// Prefix R2-stored objects so the /api/media GET handler can tell
// them apart from MinIO keys at request time (R2 → 302 to presigned
// GET URL, MinIO → stream through backend as before).
const R2_KEY_PREFIX = 'r2/';

async function presignUpload({ contentType, ext }) {
  if (!r2Client) throw new Error('R2 not configured');
  const safeExt = (ext || '').replace(/[^a-z0-9]/gi, '').slice(0, 8);
  const filename = safeExt ? `${uuidv4()}.${safeExt}` : uuidv4();
  const key = `${R2_KEY_PREFIX}${filename}`;
  const uploadUrl = await getSignedUrl(
    r2Client,
    new PutObjectCommand({
      Bucket: R2_BUCKET,
      Key: key,
      ContentType: contentType || 'application/octet-stream',
    }),
    // 1 h, not 5 min: a large clip (a multi-minute video is easily hundreds of
    // MB) uploaded over a slow mobile uplink can take well over 5 minutes, and
    // an expired URL fails the PUT mid-transfer. The key is a random uuid handed
    // only to the authenticated uploader, so a longer write window is safe.
    { expiresIn: 3600 },
  );
  return { uploadUrl, key };
}

// GET URL the browser hits for playback. Long-lived (24 h min) so a single
// playback session doesn't sign-and-redirect every range request.
//
// CACHE-STABLE SIGNING: a presigned URL embeds its signing time
// (X-Amz-Date), so naive presigning yields a different URL on every
// request — which made every image in the app a guaranteed browser-cache
// miss on every reopen. Rounding the signing date down to a fixed window
// makes repeated presigns of the same key byte-identical within that
// window, so the 302 target (and the R2 response cached under it) stay
// valid cache entries. expiresIn counts from the ROUNDED date, so the
// 48 h TTL guarantees at least 42 h of real validity at the end of a
// window — comfortably beyond the 24 h the old URLs carried.
//
// opts.downloadName: when set, the presigned URL carries a
// Content-Disposition: attachment override so navigating to it triggers a
// "save file" with that name instead of inline playback (used by the
// watermarked-video download). opts.expiresIn overrides the TTL (and
// opts.expiresIn/downloadName both opt out of window-rounding — those
// callers want a fresh, precise URL).
const PRESIGN_WINDOW_MS = 6 * 60 * 60 * 1000; // 6 h buckets

async function presignDownload(key, opts = {}) {
  if (!r2Client) throw new Error('R2 not configured');
  const cmd = new GetObjectCommand({
    Bucket: R2_BUCKET,
    Key: key,
    // Objects are immutable (uuid keys, never rewritten), so let the
    // browser hold the bytes for a day. `private` keeps shared caches out
    // of the picture — the URL is a capability handed to one viewer.
    ResponseCacheControl: 'private, max-age=86400, immutable',
    ...(opts.downloadName
      ? { ResponseContentDisposition: `attachment; filename="${String(opts.downloadName).replace(/["\\]/g, '')}"` }
      : {}),
  });
  const stable = !opts.downloadName && !opts.expiresIn;
  return getSignedUrl(r2Client, cmd, {
    expiresIn: opts.expiresIn || 60 * 60 * 48,
    ...(stable
      ? { signingDate: new Date(Math.floor(Date.now() / PRESIGN_WINDOW_MS) * PRESIGN_WINDOW_MS) }
      : {}),
  });
}

function isR2Key(key) {
  return typeof key === 'string' && key.startsWith(R2_KEY_PREFIX);
}

// Pull an object's full bytes back into the backend. Used by the async
// audio-transcode job: the browser PUTs the original straight to R2
// (bypassing the tunnel), then the backend fetches it here to produce
// the AAC playback copy. Buffers the whole object in memory — fine for
// audio tracks (capped well under the per-file limit), not for video.
async function getObjectBuffer(key) {
  if (!r2Client) throw new Error('R2 not configured');
  const res = await r2Client.send(
    new GetObjectCommand({ Bucket: R2_BUCKET, Key: key }),
  );
  const bytes = await res.Body.transformToByteArray();
  return Buffer.from(bytes);
}

// ── Drop-in object store ────────────────────────────────────────────
// Mirrors the subset of the `minio` client's method signatures that the
// upload/posts routes use, but backed by the R2 S3Client above. This
// lets the rest of the codebase keep calling putObject/getObject/
// statObject(BUCKET, key, …) unchanged after MinIO was retired — all
// legacy media was migrated into R2 under the same keys.
//
// Object content-types are derived from the key extension as a fallback
// when R2 doesn't report one (e.g. if a migrated object lost its
// metadata), so images/video still serve with a renderable MIME type.
const MIME_BY_EXT = {
  webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime',
  webm: 'video/webm', m4a: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav',
  flac: 'audio/flac', ogg: 'audio/ogg', aac: 'audio/aac',
  zip: 'application/zip', obi: 'application/x-obi-container',
};
function mimeFromKey(key) {
  const m = /\.([a-z0-9]+)$/i.exec(key || '');
  return m ? (MIME_BY_EXT[m[1].toLowerCase()] || null) : null;
}

const objectStore = {
  // (bucket, key, body, size, metaData) — metaData uses minio's
  // { 'Content-Type': … } convention; we also accept lowercase.
  async putObject(bucket, key, body, size, metaData) {
    if (!r2Client) throw new Error('R2 not configured');
    const ct = metaData && (metaData['Content-Type'] || metaData['content-type']);
    await r2Client.send(new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentLength: typeof size === 'number' ? size : undefined,
      ContentType: ct || mimeFromKey(key) || 'application/octet-stream',
    }));
    return { etag: undefined };
  },
  // Returns a Node Readable (AWS SDK v3 Body) — supports both
  // `for await (const c of stream)` and `stream.pipe(res)`.
  async getObject(bucket, key) {
    if (!r2Client) throw new Error('R2 not configured');
    const res = await r2Client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    return res.Body;
  },
  // Mirrors minio's stat shape: { size, etag, lastModified, metaData }
  // with a lowercase 'content-type' key.
  async statObject(bucket, key) {
    if (!r2Client) throw new Error('R2 not configured');
    const h = await r2Client.send(new HeadObjectCommand({ Bucket: bucket, Key: key }));
    return {
      size: h.ContentLength,
      etag: h.ETag,
      lastModified: h.LastModified,
      metaData: { 'content-type': h.ContentType || mimeFromKey(key) || 'application/octet-stream' },
    };
  },
  // R2 bucket is provisioned out-of-band; these are no-ops kept so the
  // existing ensureBucket() bootstrap doesn't have to change.
  async bucketExists() { return true; },
  async makeBucket() { /* no-op */ },
};

module.exports = { presignUpload, presignDownload, getObjectBuffer, isConfigured, isR2Key, R2_KEY_PREFIX, objectStore, mimeFromKey };
