const express = require('express');
const multer = require('multer');
const { v4: uuidv4 } = require('uuid');
const path = require('path');
const { execFile } = require('child_process');
const sharp = require('sharp');
const fs = require('fs');
const os = require('os');
const AdmZip = require('adm-zip');
require('dotenv').config();

const SEVENZ = process.env.SEVENZ_BIN || '/opt/homebrew/bin/7z';

// Sniff utilities for the two outer container formats we've shipped.
const isMagic7z = (b) => b.length >= 6 && b[0] === 0x37 && b[1] === 0x7A &&
  b[2] === 0xBC && b[3] === 0xAF && b[4] === 0x27 && b[5] === 0x1C;
const isMagicZip = (b) => b.length >= 4 && b[0] === 0x50 && b[1] === 0x4B;

// Unwrap a stored .obi blob into the bytes the downloader should see:
// either the inner zip (new two-layer format) or the buffer itself
// (legacy single-layer zip). Caller MUST invoke cleanup() once done
// with the returned buffer to free any tmp dir the unwrap allocated.
async function unwrapObiToInnerZip(outerBuf) {
  if (isMagicZip(outerBuf)) return { buf: outerBuf, cleanup: () => {} };
  if (!isMagic7z(outerBuf)) throw new Error('Not a recognized .obi container');
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-unwrap-'));
  const outerPath = path.join(stage, '__outer.7z');
  fs.writeFileSync(outerPath, outerBuf);
  await new Promise((resolve, reject) => {
    execFile(SEVENZ,
      ['x', '-y', '-bso0', '-bsp0', outerPath, '-o' + stage],
      { maxBuffer: 64 * 1024 * 1024 },
      (err, _stdout, stderr) => err ? reject(new Error('7z extract failed: ' + stderr.slice(0, 300))) : resolve()
    );
  });
  const innerName = fs.readdirSync(stage).find(f => f !== '__outer.7z');
  if (!innerName) {
    try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) {}
    throw new Error('Outer 7z is empty');
  }
  const innerBuf = fs.readFileSync(path.join(stage, innerName));
  return {
    buf: innerBuf,
    cleanup: () => { try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) {} },
  };
}

const router = express.Router();

// Object storage is Cloudflare R2 (MinIO was retired during the VPS
// migration). `objectStore` is a drop-in shim exposing the same
// putObject/getObject/statObject signatures the calls below already use.
const minioClient = require('../services/r2').objectStore;
const stream = require('../services/stream');
const bunny = require('../services/bunny');
const { query } = require('../db');

// ── Per-creator video storage quota ─────────────────────────────────────────
// Bounds how much video one account can keep on the shared pool, so a single
// binge can't fill it (and block everyone). NULL users.video_quota_gb = the
// env default. Provider-agnostic — carries over to Bunny/whatever we host on.
const BYTES_PER_GB = 1024 * 1024 * 1024;
const VIDEO_QUOTA_GB = Number(process.env.VIDEO_QUOTA_GB) || 5;

async function getVideoStorage(userId) {
  const r = await query(
    `SELECT COALESCE(SUM(p.media_bytes), 0)::bigint AS used,
            (SELECT video_quota_gb FROM users WHERE id = $1) AS quota_gb
       FROM posts p
      WHERE p.user_id = $1 AND p.deleted_at IS NULL
        AND p.media_type = 'video'
        AND (p.stream_uid IS NOT NULL OR p.bunny_uid IS NOT NULL)`,
    [userId]
  );
  const used = Number(r.rows[0].used) || 0;
  const quotaGb = r.rows[0].quota_gb != null ? Number(r.rows[0].quota_gb) : VIDEO_QUOTA_GB;
  return { used, quotaGb, quota: quotaGb * BYTES_PER_GB };
}

const BUCKET = process.env.R2_BUCKET || 'obi-media';

// Tiny per-key cache: { key -> { enabled, expiresAt } }. The
// delivery handler asks "should I watermark this object?" on every
// authenticated image fetch, and a DB round-trip per request would
// dominate the cost on a busy feed. Cache lives 5 minutes; toggle
// changes propagate after that. The cache is bounded — old entries
// drop on eviction sweep, capped at 5000 keys.
const WM_FLAG_CACHE = new Map();
const WM_CACHE_TTL_MS = 5 * 60 * 1000;
const WM_CACHE_MAX = 5000;
async function isWatermarkEnabledForKey(key) {
  const now = Date.now();
  const hit = WM_FLAG_CACHE.get(key);
  if (hit && hit.expiresAt > now) return hit.enabled;
  try {
    const { query } = require('../db');
    const r = await query(
      `SELECT watermark_enabled FROM posts WHERE media_url = $1 LIMIT 1`,
      [`/api/media/${key}`]
    );
    let enabled;
    if (r.rows.length > 0) {
      enabled = r.rows[0].watermark_enabled !== false;
    } else {
      // No matching post. If the key is someone's AVATAR, skip the
      // watermark — avatars are profile chrome, not protected creator
      // work, and the watermark path was re-encoding every 1080px avatar
      // to a full-size PNG per viewer (megabytes to paint an 80px
      // circle). Anything else unmatched (post_media rows, containers)
      // still defaults to watermarking: over-protect rather than leak.
      const av = await query(
        `SELECT 1 FROM users WHERE avatar_url = $1 LIMIT 1`,
        [`/api/media/${key}`]
      );
      enabled = av.rows.length === 0;
    }
    if (WM_FLAG_CACHE.size >= WM_CACHE_MAX) {
      const firstKey = WM_FLAG_CACHE.keys().next().value;
      WM_FLAG_CACHE.delete(firstKey);
    }
    WM_FLAG_CACHE.set(key, { enabled, expiresAt: now + WM_CACHE_TTL_MS });
    return enabled;
  } catch (e) {
    console.warn(`[watermark] flag lookup failed for ${key}: ${e.message} — defaulting to ON`);
    return true;
  }
}

// Identify the viewer for forensic watermarking on /api/media/*.
// Auth here is OPTIONAL — anonymous viewers (public posts, link
// previews, OG crawlers) still get the original asset. We pull the
// token from the Authorization header first; for <img src> tags
// that can't set headers, fall back to a ?t= query param.
// Returns the user_id string or null. Never throws.
const jwt = require('jsonwebtoken');
const r2 = require('../services/r2');
function identifyViewer(req) {
  try {
    let token = null;
    const ah = req.headers.authorization;
    if (ah && ah.startsWith('Bearer ')) token = ah.slice(7);
    if (!token && req.query && req.query.t) token = String(req.query.t);
    if (!token) return null;
    const dec = jwt.verify(token, process.env.JWT_SECRET);
    return dec && dec.userId ? String(dec.userId) : null;
  } catch (_) { return null; }
}

const ALLOWED_TYPES = [
  'image/jpeg', 'image/jpg', 'image/png',
  'image/gif', 'image/webp',
  'video/mp4', 'video/quicktime', 'video/mov',
  'video/mpeg', 'video/webm', 'video/x-m4v',
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/wave',
  'audio/x-wav', 'audio/flac', 'audio/x-flac',
  'audio/aac', 'audio/ogg', 'audio/m4a', 'audio/x-m4a',
  'audio/mp4', 'audio/x-mp3',
  // documents Adam can read (PDF / ebook / plain text)
  'application/pdf', 'application/epub+zip', 'text/plain', 'text/markdown',
  // bank statements and data files
  'text/csv', 'text/tab-separated-values', 'application/csv', 'application/vnd.ms-excel',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
];

const storage = multer.memoryStorage();
const upload = multer({
  storage,
  // 5 GB per upload. Multer rejects oversized requests before any
  // handler runs, so the user gets an immediate 413 rather than a
  // half-finished upload. The bigger downstream rule (10 GB total
  // playable on a channel) is enforced in posts.js / channels.js
  // when the playlist is saved, not here.
  limits: { fileSize: 5 * 1024 * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    console.log('Incoming file type:', file.mimetype);
    if (ALLOWED_TYPES.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}`));
    }
  },
});

// Generic-file attachments use a separate multer instance with no
// MIME allow-list (Obi cannot inspect arbitrary file contents — the
// user is warned on upload and download). Streams directly to disk so
// we don't have to hold the whole file in RAM, and the per-file cap is
// raised to 1 GB to match the per-post total cap enforced in
// /api/posts. Anything bigger than 1 GB has to be split into multiple
// attachments by the client.
const fileUploadStorage = multer.diskStorage({
  destination: (_req, _file, cb) => {
    // Use a per-request subdir so concurrent uploads can't collide and
    // so we can rm -rf the whole thing on response-end.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-upload-'));
    cb(null, dir);
  },
  filename: (_req, file, cb) => {
    // Preserve the original extension/name on disk; we still de-dup
    // inside the .obi by name later. Sanitize slashes so a malicious
    // filename can't escape the upload dir.
    cb(null, file.originalname.replace(/[\\/]/g, '_'));
  },
});
const fileUpload = multer({
  storage: fileUploadStorage,
  limits: { fileSize: 1024 * 1024 * 1024 }, // 1 GB per file
});

async function ensureBucket() {
  try {
    const exists = await minioClient.bucketExists(BUCKET);
    if (!exists) {
      await minioClient.makeBucket(BUCKET, 'us-east-1');
      console.log(`Created bucket: ${BUCKET}`);
    } else {
      console.log(`Bucket exists: ${BUCKET}`);
    }
  } catch (err) {
    console.error('Bucket error:', err.message);
  }
}

ensureBucket();

// ── ffmpeg invocation + transcode serialization ────────────────────────────
// The VPS is 2 cores / ~3.8 GB RAM. A music/album upload fires off ffmpeg
// transcodes; left unchecked they pin BOTH cores and stack RAM, starving the
// live API so feed requests time out (the "everything's gone" report). Two
// guards keep a transcode from monopolizing the box:
//
//   1. Run ffmpeg de-prioritized — `-threads 1` so it uses a single core
//      (leaving one for Node) and, on Linux, `nice -n 19` + idle-class
//      `ionice -c3` so the kernel scheduler hands CPU/IO back to the API the
//      moment it has work. macOS dev boxes have no ionice, so there we just
//      run ffmpeg directly (the -threads cap still applies).
//
//   2. Serialize ALL transcodes process-wide (concurrency 1) via a FIFO
//      promise chain, so two overlapping uploads (or an album's tracks)
//      can't spawn parallel ffmpeg processes. Worst case a transcode waits
//      its turn — far better than melting the API.
const NICE_FFMPEG = process.platform === 'linux';
function ffmpegCmd(args) {
  return NICE_FFMPEG
    ? { cmd: 'nice', argv: ['-n', '19', 'ionice', '-c3', 'ffmpeg', ...args] }
    : { cmd: 'ffmpeg', argv: args };
}

let transcodeChain = Promise.resolve();
function enqueueTranscode(job) {
  // Run `job` after whatever is currently queued, regardless of how the
  // prior job settled. Swallow the chain's own result so one failure can't
  // wedge the queue; the caller still gets this job's real outcome via `run`.
  const run = transcodeChain.then(job, job);
  transcodeChain = run.then(() => {}, () => {});
  return run;
}

// ── ffmpeg transcoders ─────────────────────────────────────────────────────
// Both transcoders write the original to a tmp file, run ffmpeg, read the
// result, and delete BOTH files. The original is never written to object
// storage — only the optimized output lands there. Both go through
// enqueueTranscode() so only one runs at a time.

function transcodeToAac(inputBuffer, originalName) {
  return enqueueTranscode(() => new Promise((resolve, reject) => {
    const ext = path.extname(originalName) || '.audio';
    const tempIn  = path.join(os.tmpdir(), `obi_in_${uuidv4()}${ext}`);
    const tempOut = path.join(os.tmpdir(), `obi_out_${uuidv4()}.m4a`);
    fs.writeFileSync(tempIn, inputBuffer);
    // AAC inside an MP4 container (.m4a). 128 kbps is transparent for
    // speech and acceptable for music at this tier; bump to 192 if we
    // later want studio-grade quality. -movflags +faststart pulls the
    // moov atom to the front so audio can start playing before the
    // file is fully downloaded.
    const { cmd, argv } = ffmpegCmd([
      '-i', tempIn,
      '-vn',
      '-threads', '1',
      '-c:a', 'aac',
      '-b:a', '128k',
      '-movflags', '+faststart',
      '-y', tempOut,
    ]);
    execFile(cmd, argv, async (err, _stdout, stderr) => {
      try { fs.unlinkSync(tempIn); } catch (_) {}
      if (err) {
        try { fs.unlinkSync(tempOut); } catch (_) {}
        return reject(new Error('Audio transcoding failed: ' + stderr));
      }
      const duration = await probeDuration(tempOut);
      const buf = fs.readFileSync(tempOut);
      try { fs.unlinkSync(tempOut); } catch (_) {}
      resolve({ buf, duration });
    });
  }));
}

// Probe a media file's duration in seconds via ffprobe. Best-effort —
// returns null on any failure so the caller can decide whether to
// proceed without a duration (e.g., short images, audio without
// metadata, broken files). Used by the channel-limit check in posts.js.
function probeDuration(filePath) {
  return new Promise((resolve) => {
    execFile('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve(null);
      const n = parseFloat(String(stdout).trim());
      resolve(Number.isFinite(n) && n > 0 ? Math.round(n) : null);
    });
  });
}

// Probe a video's first video/audio codec + dimensions so the transcoder can
// skip a full re-encode when the source is already web-safe. Best-effort →
// null on failure (caller then just does the full re-encode).
function probeVideoInfo(filePath) {
  return new Promise((resolve) => {
    execFile('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,width,height',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { timeout: 15000 }, (err, stdout) => {
      if (err) return resolve(null);
      const [vcodec, width, height] = String(stdout).trim().split('\n');
      execFile('ffprobe', [
        '-v', 'error',
        '-select_streams', 'a:0',
        '-show_entries', 'stream=codec_name',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ], { timeout: 15000 }, (aerr, astdout) => {
        resolve({
          vcodec: (vcodec || '').trim(),
          acodec: aerr ? '' : String(astdout).trim(),
          width: parseInt(width, 10) || 0,
          height: parseInt(height, 10) || 0,
        });
      });
    });
  });
}

function transcodeVideo(inputBuffer, originalName) {
  return enqueueTranscode(() => new Promise((resolve, reject) => { (async () => {
   try {
    const ext = path.extname(originalName) || '.mp4';
    const tempIn  = path.join(os.tmpdir(), `obi_vin_${uuidv4()}${ext}`);
    const tempOut = path.join(os.tmpdir(), `obi_vout_${uuidv4()}.mp4`);
    fs.writeFileSync(tempIn, inputBuffer);

    // FAST PATH: most phone / screen-recorded / web videos are already H.264
    // (+ AAC or silent) at a sane resolution. Re-encoding them is pointless and
    // SLOW — a minutes-long encode on this CPU that the Cloudflare tunnel drops
    // mid-upload, so the file lands in R2 but the client sees a failed upload.
    // When the source is already web-safe, just remux (stream copy + faststart)
    // — ~1s. Anything else (HEVC/H.265, 4K needing a downscale, exotic audio,
    // or an unprobeable file) falls back to the full H.264 re-encode below.
    let argvSpec = null;
    try {
      const info = await probeVideoInfo(tempIn);
      if (info) {
        const longEdge = Math.max(info.width, info.height);
        const audioOk = !info.acodec || info.acodec === 'aac';
        if (info.vcodec === 'h264' && audioOk && longEdge > 0 && longEdge <= 1920) {
          argvSpec = ['-i', tempIn, '-c', 'copy', '-movflags', '+faststart', '-y', tempOut];
        }
      }
    } catch (_) { /* fall through to full re-encode */ }

    // H.264 baseline-friendly: yuv420p for broad device support, CRF 23
    // gives a good size/quality balance, scale clamps long edge to 1280
    // so we don't waste bandwidth on 4K source files (height = -2 keeps
    // even-dimension constraint H.264 requires). Audio re-encoded to
    // AAC 128k. faststart so the player can begin before the file
    // is fully buffered.
    if (!argvSpec) {
      argvSpec = [
        '-i', tempIn,
        '-threads', '1',
        '-c:v', 'libx264',
        '-preset', 'fast',
        '-crf', '23',
        '-pix_fmt', 'yuv420p',
        '-vf', "scale='if(gt(iw,ih),min(1280,iw),-2)':'if(gt(iw,ih),-2,min(1280,ih))'",
        '-c:a', 'aac',
        '-b:a', '128k',
        '-movflags', '+faststart',
        '-y', tempOut,
      ];
    }
    const { cmd, argv } = ffmpegCmd(argvSpec);
    execFile(cmd, argv, { maxBuffer: 64 * 1024 * 1024 }, async (err, _stdout, stderr) => {
      try { fs.unlinkSync(tempIn); } catch (_) {}
      if (err) {
        try { fs.unlinkSync(tempOut); } catch (_) {}
        return reject(new Error('Video transcoding failed: ' + stderr));
      }
      // Probe the OUTPUT (not input) so the duration reflects what the
      // user is actually committing to channel time. Probing happens
      // before we read+delete so the file is still on disk.
      const duration = await probeDuration(tempOut);
      const buf = fs.readFileSync(tempOut);
      try { fs.unlinkSync(tempOut); } catch (_) {}
      resolve({ buf, duration });
    });
   } catch (e) { reject(e); }
  })(); }));
}

// Issue a presigned R2 PUT URL the browser uploads to directly,
// bypassing both our backend AND Cloudflare's 100 MB tunnel body cap.
// The /api/posts route accepts the returned mediaUrl (/api/media/<key>)
// the same as it does MinIO-served media — the GET handler below
// detects the r2/ prefix and 302s to a presigned GET so the bytes
// never re-traverse the tunnel.
router.post('/presign', express.json(), async (req, res) => {
  try {
    if (!r2.isConfigured) {
      return res.status(503).json({ error: 'Direct upload not configured' });
    }
    const viewer = identifyViewer(req);
    if (!viewer) return res.status(401).json({ error: 'Not authenticated' });

    const { contentType, ext } = req.body || {};
    const { uploadUrl, key } = await r2.presignUpload({ contentType, ext });
    res.json({
      uploadUrl,
      key,
      mediaUrl: `/api/media/${key}`,
    });
  } catch (err) {
    console.error('Presign error:', err);
    res.status(500).json({ error: 'Presign failed' });
  }
});

// Mint a resumable (tus) Cloudflare Stream upload URL for a channel video.
// The browser uploads the file straight to Cloudflare (bypassing our
// backend + tunnel) via tus, and Cloudflare transcodes it to adaptive HLS.
// Returns { uid, uploadURL }; the client uploads to uploadURL, then posts
// to /api/posts with streamUid=uid.
router.post('/stream/create', express.json(), async (req, res) => {
  try {
    // Prefer Bunny once it's configured; fall back to Cloudflare Stream so
    // the swap is a flip of .env, and existing CF uploads keep working if
    // Bunny is ever unset. The response carries `provider` so the client
    // knows whether to tus-upload to a one-time URL (CF) or the fixed Bunny
    // endpoint with signed headers, and which uid field to post back.
    const svc = bunny.isConfigured ? bunny : stream;
    const provider = bunny.isConfigured ? 'bunny' : 'cf';
    if (!svc.isConfigured) {
      return res.status(503).json({ error: 'Video streaming not configured' });
    }
    const viewer = identifyViewer(req);
    if (!viewer) return res.status(401).json({ error: 'Not authenticated' });

    const { uploadLength, name } = req.body || {};
    const bytes = Number(uploadLength);
    if (!bytes || bytes <= 0) {
      return res.status(400).json({ error: 'uploadLength (file size in bytes) is required' });
    }

    // Per-creator quota: bound how much video one account can store.
    const vs = await getVideoStorage(viewer);
    if (vs.used + bytes > vs.quota) {
      return res.status(507).json({
        code: 'quota_exceeded',
        error: `You're out of video storage (${(vs.used / BYTES_PER_GB).toFixed(1)} / ${vs.quotaGb} GB used). Delete a video to free space.`,
      });
    }

    // Pre-flight the account-wide storage too, so an over-limit upload
    // fails with a clear message instead of a cryptic rejection. Bunny is
    // GB-priced with no fixed pool, so this is a no-op there (returns null).
    const usage = await svc.getStorageUsage();
    if (usage?.full) {
      return res.status(507).json({
        code: 'storage_full',
        error: `Video storage is full (${Math.round(usage.used)}/${usage.limit} min). Delete a broadcast to free space, or add Stream storage in Cloudflare.`,
      });
    }

    if (provider === 'bunny') {
      const r = await bunny.createDirectUpload({ uploadLength: bytes, name, creatorId: viewer });
      // { uid, uploadURL, headers, metadata }
      return res.json({ provider, ...r });
    }
    const { uid, uploadURL } = await stream.createDirectUpload({
      uploadLength: bytes,
      name,
      requireSignedURLs: true, // all playback gated via signed tokens in /view
      creatorId: viewer,
    });
    res.json({ provider, uid, uploadURL });
  } catch (err) {
    console.error('Stream create error:', err.message);
    res.status(500).json({ error: 'Failed to start video upload' });
  }
});

router.post('/', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file provided' });
    }

    const file = req.file;
    const isVideo = file.mimetype.startsWith('video/');
    const isAudio = file.mimetype.startsWith('audio/');

    if (isAudio) {
      console.log(`Transcoding audio → AAC: ${file.originalname} (${file.mimetype})`);
      const { buf: aacBuffer, duration } = await transcodeToAac(file.buffer, file.originalname);
      const key = `${uuidv4()}.m4a`;
      await minioClient.putObject(
        BUCKET, key, aacBuffer,
        aacBuffer.length, { 'Content-Type': 'audio/mp4' }
      );
      console.log(`Uploaded audio: ${key} (${aacBuffer.length} bytes, ${duration ?? '?'}s)`);
      return res.json({
        url: `/api/media/${key}`, type: 'audio', key,
        duration_seconds: duration, bytes: aacBuffer.length,
      });
    }

    const isDocument = file.mimetype.startsWith('text/') || [
      'application/pdf', 'application/epub+zip', 'application/csv', 'application/vnd.ms-excel',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    ].includes(file.mimetype);
    if (isDocument) {
      // Documents and data files: store as-is, preserving extension so the DM loop
      // can detect the file type by URL (e.g. .csv triggers bank-statement parsing).
      const origExt = require('path').extname(file.originalname).toLowerCase();
      const extMap = { 'application/pdf': '.pdf', 'application/epub+zip': '.epub', 'text/plain': '.txt', 'text/markdown': '.md', 'text/csv': '.csv', 'text/tab-separated-values': '.tsv', 'application/csv': '.csv', 'application/vnd.ms-excel': '.csv', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx' };
      const ext = origExt || extMap[file.mimetype] || '.bin';
      const key = `${uuidv4()}${ext}`;
      await minioClient.putObject(BUCKET, key, file.buffer, file.buffer.length, { 'Content-Type': file.mimetype });
      console.log(`Stored document: ${key} (${file.buffer.length} bytes)`);
      return res.json({ url: `/api/media/${key}`, type: 'document', key });
    }

    if (!isVideo) {
      // Images: Sharp → WebP. The original buffer is never written to
      // MinIO; only the converted output is.
      const webpBuffer = await sharp(file.buffer)
        .resize(1080, 1080, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 82 })
        .toBuffer();
      const key = `${uuidv4()}.webp`;
      await minioClient.putObject(BUCKET, key, webpBuffer, webpBuffer.length, { 'Content-Type': 'image/webp' });
      console.log(`Compressed image: ${key} (${webpBuffer.length} bytes)`);
      return res.json({ url: `/api/media/${key}`, type: 'image', key });
    }

    // Video → H.264 MP4. Original upload is discarded after transcoding.
    console.log(`Transcoding video → H.264 MP4: ${file.originalname} (${file.mimetype})`);
    const { buf: mp4Buffer, duration } = await transcodeVideo(file.buffer, file.originalname);
    const key = `${uuidv4()}.mp4`;
    await minioClient.putObject(
      BUCKET, key, mp4Buffer,
      mp4Buffer.length, { 'Content-Type': 'video/mp4' }
    );
    console.log(`Uploaded video: ${key} (${mp4Buffer.length} bytes, ${duration ?? '?'}s)`);
    res.json({
      url: `/api/media/${key}`, type: 'video', key,
      duration_seconds: duration, bytes: mp4Buffer.length,
    });
  } catch (error) {
    console.error('Upload error:', error);
    res.status(500).json({ error: 'Upload failed: ' + error.message });
  }
});

// Generic file upload for street-post attachments. Accepts any MIME
// type; the client surfaces an "Obi cannot protect files" warning on
// upload AND on download. Returns the key + display name so the post
// route can persist it in the post_files table.
// Street-post file attachments. Accepts either a single file (stored
// as-is, preserving the original extension) or a collection of files
// — which get bundled into a single .obi container (a renamed zip)
// before hitting MinIO. The .obi format means:
//   * one object in storage per attachment, no matter how many files
//     the user uploaded, so directory uploads and torrents stay tidy
//   * a downloader can see the file tree via /file/:key/manifest
//     BEFORE pulling the bytes, so they know what's inside before
//     extracting (safer for sketchy collections)
//   * a .obi file is just a zip with a different extension, so
//     anyone can rename .obi → .zip and open it in a standard tool
router.post('/file', fileUpload.array('file', 50), async (req, res) => {
  try {
    const files = req.files || [];
    if (!files.length) return res.status(400).json({ error: 'No file provided' });

    // Two-layer packing:
    //
    //   1. The user's files go into an INNER zip with STORE (no
    //      compression — just packaging). This is the format the
    //      downloader eventually receives, so it can be extracted with
    //      any standard zip tool by renaming .obi → .zip.
    //
    //   2. That inner zip then gets 7z/LZMA2 compressed with solid
    //      archiving. The 7z is what lives in MinIO. Because the inner
    //      zip is STORE'd, LZMA2 sees the raw bytes and gets real
    //      compression on anything that isn't pre-compressed.
    //
    //   On download (see the catch-all GET below), the 7z is unwrapped
    //   on the fly and the inner zip is streamed to the user — so a
    //   .obi is universally openable on every platform without anyone
    //   needing 7-Zip installed.
    // Multer streamed each upload to its own tmp dir (req.files[i].path).
    // Hard-link or rename each into one shared staging dir so we can
    // feed them to 7z as one batch — and so the archive entry names
    // match what the user uploaded, not the multer-generated path.
    const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-pack-'));
    const multerDirs = new Set();
    const seenNames = new Set();
    const inputPaths = [];
    let totalBytes = 0;
    try {
      for (const file of files) {
        multerDirs.add(path.dirname(file.path));
        let entryName = file.originalname || `file_${seenNames.size}`;
        if (seenNames.has(entryName)) {
          const { name, ext } = path.parse(entryName);
          let i = 2;
          while (seenNames.has(`${name}_${i}${ext}`)) i++;
          entryName = `${name}_${i}${ext}`;
        }
        seenNames.add(entryName);
        const safe = entryName.replace(/[\\/]/g, '_');
        const p = path.join(stage, safe);
        // Try renaming first (zero-copy if on the same filesystem);
        // fall back to a copy if multer's dest is on a different
        // device than os.tmpdir() (rare, but possible).
        try { fs.renameSync(file.path, p); }
        catch { fs.copyFileSync(file.path, p); try { fs.unlinkSync(file.path); } catch (_) {} }
        inputPaths.push(p);
        totalBytes += file.size;
      }
      // Step 1: pack files into the inner zip with STORE.
      //   -tzip   zip format
      //   -mx=0   no zip-level compression (just packaging)
      const innerZipPath = path.join(stage, '__inner.obi');
      await new Promise((resolve, reject) => {
        execFile(SEVENZ,
          ['a', '-tzip', '-mx=0', '-bso0', '-bsp0', innerZipPath, ...inputPaths],
          { maxBuffer: 64 * 1024 * 1024 },
          (err, _stdout, stderr) => err ? reject(new Error('inner zip failed: ' + stderr.slice(0, 300))) : resolve()
        );
      });
      const innerZipSize = fs.statSync(innerZipPath).size;

      // Step 2: 7z-compress the inner zip with LZMA2 + solid. The
      // compression level scales down with input size so a multi-
      // hundred-MB upload doesn't pin a core for minutes (and risk
      // tripping the request timeout). Big files are usually media
      // anyway, which is already high-entropy — the extra wait at
      // -mx=9 wouldn't have shrunk them much.
      const mx = totalBytes > 500 * 1024 * 1024 ? '3'
               : totalBytes > 50  * 1024 * 1024 ? '5'
               : '9';
      const outerPath = path.join(os.tmpdir(), `obi_${uuidv4()}.7z`);
      await new Promise((resolve, reject) => {
        execFile(SEVENZ,
          ['a', '-t7z', `-mx=${mx}`, '-m0=lzma2', '-ms=on', '-mmt=on', '-bso0', '-bsp0', outerPath, innerZipPath],
          { maxBuffer: 64 * 1024 * 1024 },
          (err, _stdout, stderr) => err ? reject(new Error('outer 7z failed: ' + stderr.slice(0, 300))) : resolve()
        );
      });
      const outerBuf = fs.readFileSync(outerPath);
      try { fs.unlinkSync(outerPath); } catch (_) {}

      // Manifest comes from the inner zip's central directory.
      const innerZip = new AdmZip(innerZipPath);
      const entries = innerZip.getEntries().map(e => ({
        name: e.entryName,
        size: e.header.size,
        compressed_size: e.header.compressedSize,
        is_dir: e.isDirectory,
      }));

      const key = `file_${uuidv4()}.zip`;
      await minioClient.putObject(
        BUCKET, key, outerBuf, outerBuf.length,
        { 'Content-Type': 'application/x-obi-container' }
      );

      const displayName = files.length === 1
        ? `${files[0].originalname}.zip`
        : `collection-${files.length}-files.zip`;
      return res.json({
        url: `/api/media/${key}`,
        name: displayName,
        // What the downloader will actually receive (the inner zip).
        size: innerZipSize,
        // What lives on disk in MinIO (the outer 7z).
        stored_size: outerBuf.length,
        original_total_bytes: totalBytes,
        mime_type: 'application/x-obi-container',
        key,
        is_obi: true,
        entry_count: entries.length,
        compression_ratio: totalBytes > 0 ? +(outerBuf.length / totalBytes).toFixed(3) : 1,
        manifest: entries,
      });
    } finally {
      // Best-effort cleanup of both the pack staging dir and the
      // per-request multer dirs (so a 1 GB upload doesn't leave 1 GB
      // sitting in /tmp after the request).
      try { fs.rmSync(stage, { recursive: true, force: true }); } catch (_) {}
      for (const d of multerDirs) {
        try { fs.rmSync(d, { recursive: true, force: true }); } catch (_) {}
      }
    }
  } catch (e) {
    console.error('File upload error:', e);
    res.status(500).json({ error: 'Upload failed: ' + e.message });
  }
});

// Manifest endpoint for .obi containers. New uploads are 7z under the
// hood; legacy uploads (before LZMA2 was wired up) were zip. We sniff
// the magic bytes and route accordingly so older posts still preview.
function parse7zList(stdout) {
  // `7z l -slt` emits one block per entry, each a sequence of
  //   Key = Value
  // lines, separated by blank lines. We only care about Path / Size /
  // Packed Size / Folder.
  const entries = [];
  let cur = null;
  let inEntries = false;
  for (const raw of stdout.split('\n')) {
    const line = raw.replace(/\r$/, '');
    if (line.startsWith('----------')) { inEntries = true; continue; }
    if (!inEntries) continue;
    if (line === '') {
      if (cur && cur.name) entries.push(cur);
      cur = null;
      continue;
    }
    if (!cur) cur = { name: '', size: 0, compressed_size: 0, is_dir: false };
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim();
    if (k === 'Path') cur.name = v;
    else if (k === 'Size') cur.size = Number(v) || 0;
    else if (k === 'Packed Size') cur.compressed_size = Number(v) || 0;
    else if (k === 'Folder') cur.is_dir = v === '+' || v === '1' || v === 'True';
    else if (k === 'Attributes' && /^D/.test(v)) cur.is_dir = true;
  }
  if (cur && cur.name) entries.push(cur);
  return entries;
}

// Container keys end in .zip for new uploads, .obi for legacy ones.
const isContainerKey = (k) => k.endsWith('.zip') || k.endsWith('.obi');

router.get('/file/:key/manifest', async (req, res) => {
  try {
    const key = req.params.key;
    if (!isContainerKey(key)) {
      return res.status(400).json({ error: 'Not a container' });
    }
    const stat = await minioClient.statObject(BUCKET, key);
    const stream = await minioClient.getObject(BUCKET, key);
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    const outerBuf = Buffer.concat(chunks);

    // New layout: 7z outer wrapping a zip. Legacy: zip outer directly.
    // Both unwrap to a zip buffer we can list with adm-zip. We also
    // handle the prior intermediate layout (7z directly containing the
    // user's files) by falling back to `7z l` on the outer if the
    // unwrapped inner isn't a zip.
    try {
      const { buf: innerBuf, cleanup } = await unwrapObiToInnerZip(outerBuf);
      try {
        if (isMagicZip(innerBuf)) {
          const zip = new AdmZip(innerBuf);
          const entries = zip.getEntries().map(e => ({
            name: e.entryName,
            size: e.header.size,
            compressed_size: e.header.compressedSize,
            is_dir: e.isDirectory,
          }));
          return res.json({
            key,
            container_size: stat.size,
            entry_count: entries.length,
            format: 'obi',
            entries,
          });
        }
      } finally { cleanup(); }
    } catch (_) {}

    // Fallback: list the outer 7z directly (legacy 7z(files) layout).
    if (isMagic7z(outerBuf)) {
      const tmp = path.join(os.tmpdir(), `obi_inspect_${uuidv4()}.7z`);
      fs.writeFileSync(tmp, outerBuf);
      try {
        const stdout = await new Promise((resolve, reject) => {
          execFile(SEVENZ,
            ['l', '-slt', tmp],
            { maxBuffer: 32 * 1024 * 1024 },
            (err, out, stderr) => err ? reject(new Error('7z list failed: ' + stderr.slice(0, 300))) : resolve(out)
          );
        });
        const entries = parse7zList(stdout);
        return res.json({
          key,
          container_size: stat.size,
          entry_count: entries.length,
          format: 'legacy-7z',
          entries,
        });
      } finally {
        try { fs.unlinkSync(tmp); } catch (_) {}
      }
    }

    return res.status(400).json({ error: 'Container format not recognized' });
  } catch (e) {
    console.error('Manifest error:', e.message);
    res.status(404).json({ error: 'Container not found or unreadable' });
  }
});

// ── /api/media visibility enforcement ─────────────────────────────────
// Historically this endpoint served ANY key it could find — the blanket
// invite gate was the only thing stopping a followers-only / obi-only /
// private / DM media URL from being fetched directly. With the invite gate
// moving to signup-only, /api/media must enforce visibility itself. Model:
//   • avatar key                     → public (avatars show everywhere)
//   • a post's media (or album track) → that post's visibility rules
//   • anything else (DM media, misc)  → requires a logged-in viewer
// So public post media + avatars stay anonymously reachable (the whole
// browse experience); everything private is default-denied to anonymous.
// DM media_url is encrypted in the DB (can't be reverse-resolved by key),
// so it correctly lands in the "requires login" bucket.
const MEDIA_ACL_CACHE = new Map();
const MEDIA_ACL_TTL_MS = 5 * 60 * 1000;
const MEDIA_ACL_MAX = 5000;
async function classifyMediaKey(key) {
  const now = Date.now();
  const hit = MEDIA_ACL_CACHE.get(key);
  if (hit && hit.expiresAt > now) return hit.cls;
  const { query } = require('../db');
  const url = `/api/media/${key}`;
  let cls;
  const post = await query(
    `SELECT p.visibility, p.user_id AS owner_id, u.profile_public
       FROM posts p JOIN users u ON u.id = p.user_id
      WHERE p.media_url = $1 AND p.deleted_at IS NULL
      UNION ALL
     SELECT p.visibility, p.user_id, u.profile_public
       FROM post_media pm JOIN posts p ON p.id = pm.post_id
       JOIN users u ON u.id = p.user_id
      WHERE pm.media_url = $1 AND p.deleted_at IS NULL
      LIMIT 1`, [url]);
  if (post.rows.length) {
    const r = post.rows[0];
    cls = { kind: 'post', visibility: r.visibility, ownerId: String(r.owner_id), profilePublic: r.profile_public !== false };
  } else {
    const av = await query(`SELECT 1 FROM users WHERE avatar_url = $1 LIMIT 1`, [url]);
    if (av.rows.length) {
      cls = { kind: 'avatar' };
    } else {
      // Arcade title cards for published public games are public (they show in
      // the anonymous Browse gallery). cover_key is stored as the raw R2 key.
      const arc = await query(`SELECT 1 FROM arcade_games WHERE cover_key = $1 AND published = TRUE AND visibility = 'public' LIMIT 1`, [key]);
      if (arc.rows.length) {
        cls = { kind: 'public' };
      } else {
        // Album-track audio is referenced from album_tracks.audio_url, NOT
        // posts.media_url — so it fell through to 'unknown', which requires a
        // login and 404'd logged-out visitors. That left PUBLIC album tracks
        // unplayable (the "music just spins forever" bug). Classify the track
        // via its parent album's post ACL, gated by the MOST RESTRICTIVE of the
        // track's and the album's visibility so obi_only tracks stay gated.
        const trk = await query(
          `SELECT t.visibility AS tvis, p.visibility AS pvis,
                  p.user_id AS owner_id, u.profile_public
             FROM album_tracks t
             JOIN posts p ON p.id = t.post_id
             JOIN users u ON u.id = p.user_id
            WHERE t.audio_url = $1 AND p.deleted_at IS NULL
            LIMIT 1`, [url]);
        if (trk.rows.length) {
          const r = trk.rows[0];
          const rank = { public: 0, obi_only: 1, followers: 2, private: 3 };
          const eff = (rank[r.tvis] ?? 1) >= (rank[r.pvis] ?? 1) ? r.tvis : r.pvis;
          cls = { kind: 'post', visibility: eff, ownerId: String(r.owner_id), profilePublic: r.profile_public !== false };
        } else {
          // Post file attachments (torrents, zips, docs) are referenced from
          // post_files.file_url — classify by the parent post's ACL so a PUBLIC
          // post's files download for anyone, while gated posts stay gated.
          const pf = await query(
            `SELECT p.visibility, p.user_id AS owner_id, u.profile_public
               FROM post_files pfl
               JOIN posts p ON p.id = pfl.post_id
               JOIN users u ON u.id = p.user_id
              WHERE pfl.file_url = $1 AND p.deleted_at IS NULL
              LIMIT 1`, [url]);
          if (pf.rows.length) {
            const r2r = pf.rows[0];
            cls = { kind: 'post', visibility: r2r.visibility, ownerId: String(r2r.owner_id), profilePublic: r2r.profile_public !== false };
          } else {
            cls = { kind: 'unknown' };
          }
        }
      }
    }
  }
  if (MEDIA_ACL_CACHE.size >= MEDIA_ACL_MAX) MEDIA_ACL_CACHE.delete(MEDIA_ACL_CACHE.keys().next().value);
  MEDIA_ACL_CACHE.set(key, { cls, expiresAt: now + MEDIA_ACL_TTL_MS });
  return cls;
}
// Returns true if the request may receive the bytes for `key`. Mirrors the
// visibility contract in posts.js GET /:id/view (blocks, profile_public,
// obi_only, followers, private).
async function mediaAllowed(req, key) {
  const baseKey = key.replace(/^watermarked\/[^/]+\//, '');  // per-viewer copies resolve on the underlying asset
  let cls;
  try {
    cls = await classifyMediaKey(baseKey);
  } catch (e) {
    // Fail OPEN on a classification DB error — denying here would break every
    // image site-wide on a transient blip (and the app is unusable anyway if
    // the DB is down). Logged so it's visible. Per-viewer checks below fail closed.
    console.warn('[media-acl] classify failed for', baseKey, '-', e.message);
    return true;
  }
  if (cls.kind === 'avatar' || cls.kind === 'public') return true;
  const viewerId = identifyViewer(req);
  if (cls.kind === 'unknown') return !!viewerId;            // DM media / misc → any logged-in member
  // kind === 'post'
  const { query } = require('../db');
  const { visibility, ownerId, profilePublic } = cls;
  const isOwner = !!viewerId && viewerId === ownerId;
  if (visibility === 'private') return isOwner;
  if (viewerId && !isOwner) {
    const b = await query(
      `SELECT EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$1 AND blocked_id=$2) AS a,
              EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$2 AND blocked_id=$1) AS b`,
      [ownerId, viewerId]);
    if (b.rows[0].a || b.rows[0].b) return false;
  }
  if (!profilePublic && !isOwner) {                          // private profile → followers only, even for 'public' posts
    if (!viewerId) return false;
    const f = await query('SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2 LIMIT 1', [viewerId, ownerId]);
    if (!f.rows.length) return false;
  }
  if (visibility === 'obi_only') return !!viewerId;
  if (visibility === 'followers') {
    if (isOwner) return true;
    if (!viewerId) return false;
    const f = await query('SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2 LIMIT 1', [viewerId, ownerId]);
    return f.rows.length > 0;
  }
  return true;                                               // public + public profile (or owner)
}

router.get('*', async (req, res) => {
  try {
    const key = req.path.replace(/^\//, '');

    // Visibility gate — see mediaAllowed() above. 404 (not 403) so a private
    // key is indistinguishable from a missing one.
    if (!(await mediaAllowed(req, key))) {
      return res.status(404).json({ error: 'File not found' });
    }

    // R2-backed objects: redirect to a long-lived presigned GET URL so
    // the actual bytes go directly from R2 to the user, bypassing both
    // this backend and Cloudflare's tunnel. Cheaper and keeps big
    // videos from re-traversing the 100 MB-capped path.
    if (r2.isR2Key(key)) {
      const url = await r2.presignDownload(key);
      // Explicit freshness makes the 302 itself cacheable (a bare 302 is
      // not, per RFC 9111) — so a reopened PWA skips the backend round-trip
      // AND the redirect target it cached is still the same URL, because
      // presignDownload signs in 6 h windows (see r2.js). 6 h max-age
      // matches the signing window so a cached redirect never outlives its
      // target's stability.
      res.setHeader('Cache-Control', 'private, max-age=21600');
      return res.redirect(302, url);
    }

    console.log('Media request for key:', key);

    // Container (.zip / .obi) → on-the-fly unwrap. We store 7z(zip(files))
    // for compression, but the user expects a plain zip — universal
    // extraction with no 7-Zip install required. Buffer the outer 7z,
    // extract its single inner entry (the zip), and stream that to the
    // client. .obi keys come from earlier uploads; new uploads use .zip.
    if (isContainerKey(key)) {
      const stream = await minioClient.getObject(BUCKET, key);
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      const outerBuf = Buffer.concat(chunks);
      try {
        const { buf: innerBuf, cleanup } = await unwrapObiToInnerZip(outerBuf);
        try {
          // If the unwrapped inner is a zip, that's the new layout —
          // stream it directly. Otherwise fall through to "send the
          // outer as-is" so legacy 7z(files) downloads still work
          // (user can still extract with 7-Zip).
          if (isMagicZip(innerBuf)) {
            res.setHeader('Content-Type', 'application/zip');
            res.setHeader('Cache-Control', 'public, max-age=31536000');
            res.setHeader('Content-Length', innerBuf.length);
            // Suggest a .obi filename so the browser save-dialog
            // doesn't lose the extension on Save As.
            res.setHeader('Content-Disposition', `inline; filename="${path.basename(key)}"`);
            return res.end(innerBuf);
          }
        } finally { cleanup(); }
      } catch (e) {
        console.error('Unwrap failed, falling back to raw outer:', e.message);
      }
      // Legacy / fallback: send the stored bytes as-is.
      res.setHeader('Content-Type', 'application/x-obi-container');
      res.setHeader('Cache-Control', 'public, max-age=31536000');
      res.setHeader('Content-Length', outerBuf.length);
      return res.end(outerBuf);
    }

    // Content-type inferred from the key extension — avoids a HeadObject
    // on the hot path, since plain media is redirected to R2 below and
    // only the watermark branch (images) needs the type.
    const origContentType = r2.mimeFromKey(key) || 'application/octet-stream';

    // ── Layer 2 content protection ─────────────────────────────────
    // If the request carries a valid JWT AND the asset is a raster
    // image, embed a forensic watermark with the viewer's user_id
    // before serving. Per-viewer cache lives in R2 under
    // `watermarked/{userId}/{key}` — first request pays the watermark
    // cost; subsequent requests stream the cached copy directly. The
    // original object is never modified.
    //
    // Anonymous viewers and non-image assets bypass the watermarker
    // entirely. A watermark-service outage degrades to the original.
    const viewerId = identifyViewer(req);
    const wmEnabled = (viewerId && origContentType.startsWith('image/') &&
                       !key.startsWith('watermarked/'))
      ? await isWatermarkEnabledForKey(key)
      : false;
    if (viewerId && wmEnabled && origContentType.startsWith('image/') &&
        !key.startsWith('watermarked/')) {
      const wmKey = `watermarked/${viewerId}/${key}`;
      try {
        const wmStat = await minioClient.statObject(BUCKET, wmKey);
        res.setHeader('Content-Type', wmStat.metaData['content-type'] || 'image/png');
        res.setHeader('Cache-Control', 'private, max-age=31536000');
        res.setHeader('Content-Length', wmStat.size);
        const cached = await minioClient.getObject(BUCKET, wmKey);
        return cached.pipe(res);
      } catch (_) { /* cache miss — fall through to generate */ }

      try {
        const origStream = await minioClient.getObject(BUCKET, key);
        const chunks = [];
        for await (const c of origStream) chunks.push(c);
        const origBuf = Buffer.concat(chunks);

        const { watermarkImage } = require('../services/watermark-client');
        const { buffer, contentType: outType } = await watermarkImage(
          origBuf, viewerId, origContentType
        );

        // Persist the per-viewer copy so the next fetch is cheap.
        await minioClient.putObject(BUCKET, wmKey, buffer, buffer.length, {
          'Content-Type': outType,
        });

        res.setHeader('Content-Type', outType);
        res.setHeader('Cache-Control', 'private, max-age=31536000');
        res.setHeader('Content-Length', buffer.length);
        return res.end(buffer);
      } catch (e) {
        console.warn(`[watermark] ${e.message} — serving original`);
        // fall through to original-stream path
      }
    }

    // Downscaled variant (?w=): only for images that are NOT being
    // watermarked (i.e. avatars and other exempt chrome — a resized copy
    // would bypass the forensic mark on protected work). The variant is
    // generated once with sharp, cached in R2 under thumb/<w>/<key>, and
    // streamed with long-lived private caching. Widths snap to a fixed
    // ladder so the cache can't be ballooned by arbitrary values.
    if (req.query.w && !wmEnabled && origContentType.startsWith('image/') &&
        !key.startsWith('watermarked/') && !key.startsWith('thumb/')) {
      const THUMB_WIDTHS = [96, 160, 320];
      const reqW = parseInt(String(req.query.w), 10) || 160;
      const w = THUMB_WIDTHS.find(x => x >= reqW) || THUMB_WIDTHS[THUMB_WIDTHS.length - 1];
      const thumbKey = `thumb/${w}/${key}`;
      try {
        try {
          const tStat = await minioClient.statObject(BUCKET, thumbKey);
          res.setHeader('Content-Type', tStat.metaData['content-type'] || 'image/webp');
          res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
          res.setHeader('Content-Length', tStat.size);
          const cached = await minioClient.getObject(BUCKET, thumbKey);
          return cached.pipe(res);
        } catch (_) { /* miss — generate below */ }
        const origStream = await minioClient.getObject(BUCKET, key);
        const chunks = [];
        for await (const c of origStream) chunks.push(c);
        const buf = await sharp(Buffer.concat(chunks))
          .resize(w, w, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
          .toBuffer();
        await minioClient.putObject(BUCKET, thumbKey, buf, buf.length, {
          'Content-Type': 'image/webp',
        });
        res.setHeader('Content-Type', 'image/webp');
        res.setHeader('Cache-Control', 'private, max-age=604800, immutable');
        res.setHeader('Content-Length', buf.length);
        return res.end(buf);
      } catch (e) {
        console.warn(`[thumb] ${e.message} — serving original`);
        // fall through to the full-size 302
      }
    }

    // Plain media (non-container, no per-viewer watermark): 302 to a
    // presigned R2 GET so the bytes go straight from R2 to the client,
    // bypassing this backend and the tunnel — the same path the
    // r2/-prefixed direct uploads already take. Big legacy videos no
    // longer proxy through Node.
    // Cacheable for the presign window (see the R2-key branch above).
    res.setHeader('Cache-Control', 'private, max-age=21600');
    const url = await r2.presignDownload(key);
    return res.redirect(302, url);
  } catch (error) {
    console.error('Media serve error:', error.message);
    res.status(404).json({ error: 'File not found' });
  }
});

// Pull an R2-hosted audio original back into the backend, transcode it
// to AAC (.m4a, faststart), and store the playback copy in MinIO. Album
// tracks now PUT straight to R2 from the browser (bypassing the tunnel
// cap + the synchronous transcode that was hanging music uploads), so
// this runs AFTER the post is live to normalize playback: MP3/M4A play
// as-is in the meantime, FLAC/OGG/WAV become cross-browser once this
// completes. Returns the new MinIO media URL + probed duration. The
// orphaned R2 original is left in place (cheap; cleanup is a follow-up).
async function transcodeR2TrackToAac(r2Key) {
  const inputBuffer = await r2.getObjectBuffer(r2Key);
  // Pass the key as the "name" so transcodeToAac picks up the original
  // extension for ffmpeg's demuxer.
  const { buf: aacBuffer, duration } = await transcodeToAac(inputBuffer, r2Key);
  const key = `${uuidv4()}.m4a`;
  await minioClient.putObject(
    BUCKET, key, aacBuffer, aacBuffer.length, { 'Content-Type': 'audio/mp4' },
  );
  return { url: `/api/media/${key}`, key, duration, bytes: aacBuffer.length };
}

// Also export the MinIO handle + bucket name so other route modules
// (notably posts.js for phash population) can read just-uploaded
// objects without redialing MinIO themselves.
module.exports = { router, minioClient, BUCKET, transcodeR2TrackToAac, getVideoStorage, BYTES_PER_GB };
