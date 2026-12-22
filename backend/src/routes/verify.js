// Public authenticity-verification page.
//
//   GET  /verify/:certificateId              renders the certificate
//   POST /verify/:certificateId/check        accepts a file and reports
//                                            whether its pHash matches
//
// Intentionally unauthenticated — the whole point of a verification
// surface is that anyone holding a leaked copy can run the check
// without an Obi account. Mounted at `/verify` (NOT under `/api`) so
// the URL reads as a public landing page.
//
// HTML is inlined rather than rendered through a template engine
// because (a) no template engine is wired into this app, and (b) a
// single self-contained file is easier to audit than a layout + view
// split for a one-page surface.

const express = require('express');
const multer = require('multer');
const { query } = require('../db');
const { hashMedia } = require('../services/phash-client');

const router = express.Router();

// 50 MB cap on the verification upload — large enough for any
// reasonable photo / short video clip but small enough that a
// malicious upload can't exhaust memory.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 50 * 1024 * 1024 },
});

// Bit-level Hamming distance between two equal-length hex strings.
// Returns null if either is missing or lengths disagree. We use it
// on the user-submitted file's pHash vs the stored pHash to express
// similarity on a 0..N bit scale instead of binary "match / no match"
// — perceptual hashes are noisy by design and a one-bit difference
// from re-encoding is normal.
function hammingHex(a, b) {
  if (!a || !b || a.length !== b.length) return null;
  let dist = 0;
  for (let i = 0; i < a.length; i++) {
    const x = parseInt(a[i], 16) ^ parseInt(b[i], 16);
    // popcount on a 4-bit nibble.
    dist += ((x & 1) + ((x >> 1) & 1) + ((x >> 2) & 1) + ((x >> 3) & 1));
  }
  return dist;
}

// Translate a Hamming distance into a viewer-facing verdict and a
// tailwind-style color the inline HTML can drop into a span. Bands
// are empirically calibrated for 64-bit phash hex (16 chars × 4 bits):
//   0-3   the SAME file (recompression / mild crop)
//   4-10  same content, edited
//   11-20 visually related
//   21+   unrelated
function verdictFor(dist) {
  if (dist == null) return { label: 'Cannot compare — original has no pHash', color: '#9ca3af' };
  if (dist <= 3)    return { label: `IDENTICAL (distance ${dist})`, color: '#22c55e' };
  if (dist <= 10)   return { label: `EDITED COPY (distance ${dist})`, color: '#eab308' };
  if (dist <= 20)   return { label: `Similar (distance ${dist})`, color: '#fb923c' };
  return { label: `Different content (distance ${dist})`, color: '#f87171' };
}

// HTML-escape a value before inlining into the page. The certificate
// fields (username, fingerprint, hashes) are server-controlled, but
// I want a single chokepoint so anything new added later inherits
// the protection.
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function renderPage({ cert, post, user, checkResult }) {
  const fp        = esc(post.fingerprint || '');
  const phashImg  = esc(post.phash_image || '');
  const phashVid  = esc(post.phash_video || '');
  const wm        = post.watermark_enabled !== false;
  const issuedAt  = esc(new Date(cert.created_at).toISOString());
  const certId    = esc(cert.id);
  const username  = esc(user.username);
  const mediaType = esc(post.media_type || '');

  // Inline check result block — empty string when no file submitted.
  let resultBlock = '';
  if (checkResult) {
    const v = verdictFor(checkResult.distance);
    resultBlock = `
      <section class="card result">
        <h2>Verification Result</h2>
        <div class="row"><span class="k">Submitted file pHash</span><span class="v mono">${esc(checkResult.submittedHash || '—')}</span></div>
        <div class="row"><span class="k">Original pHash</span><span class="v mono">${esc(checkResult.originalHash || '—')}</span></div>
        <div class="row"><span class="k">Verdict</span><span class="v" style="color:${v.color};font-weight:700">${esc(v.label)}</span></div>
      </section>`;
  }

  // Note re: SHA-256: the stored fingerprint is a hash of metadata
  // (user + caption + timestamp + salt), NOT of the file bytes. We
  // surface it for chain-of-custody but cannot byte-compare it to
  // a submitted file. That's what pHash is for.

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Obi Authenticity Certificate — ${certId}</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0A0A0A; color: #E5E5E5;
         font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
         line-height: 1.5; padding: 24px; }
  .wrap { max-width: 720px; margin: 0 auto; }
  header { border-bottom: 1px solid #2A2A2A; padding-bottom: 16px; margin-bottom: 24px; }
  header h1 { margin: 0 0 4px 0; font-size: 18px; font-weight: 700; letter-spacing: 1px; text-transform: uppercase; color: #008F11; }
  header p  { margin: 0; color: #888; font-size: 13px; }
  .card { background: #0F0F0F; border: 1px solid #2A2A2A; padding: 16px; margin-bottom: 16px; }
  .card h2 { margin: 0 0 12px 0; font-size: 11px; font-weight: 700;
             letter-spacing: 2px; text-transform: uppercase; color: #888; }
  .row { display: flex; justify-content: space-between; align-items: baseline; gap: 16px; padding: 8px 0; border-bottom: 1px dashed #1A1A1A; }
  .row:last-child { border-bottom: 0; }
  .k { color: #888; font-size: 13px; }
  .v { color: #FFF; font-size: 13px; text-align: right; word-break: break-all; }
  .mono { font-family: ui-monospace, "SF Mono", Menlo, monospace; font-size: 12px; }
  .dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; vertical-align: middle; margin-right: 6px; }
  .result { border-color: #008F11; }
  form { background: #0F0F0F; border: 1px solid #2A2A2A; padding: 16px; }
  form h2 { margin: 0 0 8px 0; font-size: 11px; font-weight: 700; letter-spacing: 2px; text-transform: uppercase; color: #888; }
  form p { color: #888; font-size: 13px; margin: 0 0 12px 0; }
  input[type=file] { color: #E5E5E5; font-size: 13px; }
  button { background: #008F11; color: #FFF; border: 0; padding: 10px 16px;
           font-size: 13px; font-weight: 700; letter-spacing: 1px;
           text-transform: uppercase; cursor: pointer; margin-top: 12px; }
  button:hover { filter: brightness(1.1); }
  footer { color: #555; font-size: 11px; margin-top: 24px; text-align: center; }
</style>
</head>
<body>
<div class="wrap">

<header>
  <h1>Obi Authenticity Certificate</h1>
  <p>Public verification — no account required</p>
</header>

<section class="card">
  <h2>Origin</h2>
  <div class="row"><span class="k">Creator</span><span class="v">@${username}</span></div>
  <div class="row"><span class="k">Media Type</span><span class="v">${mediaType || '—'}</span></div>
  <div class="row"><span class="k">Certificate Issued</span><span class="v mono">${issuedAt}</span></div>
  <div class="row"><span class="k">Certificate ID</span><span class="v mono">${certId}</span></div>
</section>

<section class="card">
  <h2>Fingerprints</h2>
  <div class="row"><span class="k">SHA-256</span><span class="v mono">${fp || '—'}</span></div>
  ${post.media_type === 'image' ? `<div class="row"><span class="k">Image pHash</span><span class="v mono">${phashImg || '—'}</span></div>` : ''}
  ${post.media_type === 'video' ? `<div class="row"><span class="k">Video pHash</span><span class="v mono">${phashVid || '—'}</span></div>` : ''}
  <div class="row"><span class="k">Watermark</span>
    <span class="v">
      <span class="dot" style="background:${wm ? '#22c55e' : '#666'}"></span>${wm ? 'Active' : 'Inactive'}
    </span>
  </div>
</section>

${resultBlock}

<form method="POST" action="/verify/${certId}/check" enctype="multipart/form-data">
  <h2>Check a file against this certificate</h2>
  <p>Upload an image or video. We compute its perceptual hash and compare it to the
     hash stored when the original was published. The original file is never disclosed.</p>
  <input type="file" name="file" accept="image/*,video/*" required>
  <br><button type="submit">Run check</button>
</form>

<footer>obi.lat — Powered by Obi authenticity infrastructure</footer>

</div>
</body>
</html>`;
}

// Common loader: resolves a certificate row (and the joined post +
// user) by ID. Returns null + sends a 404 page if not found. The
// 404 is also HTML so the public surface stays consistent.
async function loadCert(req, res) {
  const id = req.params.certificateId;
  // UUID-shape guard. Cheaper than letting Postgres reject the cast.
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)) {
    res.status(400).type('html').send(notFoundPage('Invalid certificate ID format.'));
    return null;
  }
  const r = await query(
    `SELECT
       oc.id, oc.created_at,
       p.id AS post_id, p.fingerprint, p.media_type,
       p.phash_image, p.phash_video, p.watermark_enabled,
       u.username
     FROM ownership_certificates oc
     JOIN posts p ON p.id = oc.post_id
     JOIN users u ON u.id = oc.user_id
     WHERE oc.id = $1
     LIMIT 1`,
    [id]
  );
  if (r.rows.length === 0) {
    res.status(404).type('html').send(notFoundPage('Certificate not found.'));
    return null;
  }
  const row = r.rows[0];
  return {
    cert: { id: row.id, created_at: row.created_at },
    post: {
      id: row.post_id, fingerprint: row.fingerprint,
      media_type: row.media_type,
      phash_image: row.phash_image, phash_video: row.phash_video,
      watermark_enabled: row.watermark_enabled,
    },
    user: { username: row.username },
  };
}

function notFoundPage(msg) {
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Certificate not found</title>
<style>body{background:#0A0A0A;color:#E5E5E5;font-family:system-ui;padding:48px;text-align:center}
h1{color:#f87171;font-size:16px;letter-spacing:1px;text-transform:uppercase}
p{color:#888}</style></head><body><h1>Certificate not found</h1><p>${esc(msg)}</p></body></html>`;
}

router.get('/:certificateId', async (req, res) => {
  try {
    const loaded = await loadCert(req, res);
    if (!loaded) return;
    res.type('html').send(renderPage(loaded));
  } catch (e) {
    console.error('[verify] GET error:', e);
    res.status(500).type('html').send(notFoundPage('Server error.'));
  }
});

router.post('/:certificateId/check', upload.single('file'), async (req, res) => {
  try {
    const loaded = await loadCert(req, res);
    if (!loaded) return;
    if (!req.file) {
      res.status(400).type('html').send(notFoundPage('No file uploaded.'));
      return;
    }

    const { post } = loaded;
    const originalHash = post.media_type === 'video' ? post.phash_video : post.phash_image;
    let submittedHash = null;
    let distance = null;

    if (!originalHash) {
      // Certificate predates Layer 1 — we can render the page but
      // can't make a content-similarity claim. Verdict logic handles
      // null distance by saying "cannot compare".
      res.type('html').send(renderPage({
        ...loaded,
        checkResult: { submittedHash: null, originalHash: null, distance: null },
      }));
      return;
    }

    const out = await hashMedia(req.file.buffer, req.file.originalname, req.file.mimetype);
    submittedHash = post.media_type === 'video' ? out.phash_video : out.phash_image;
    if (submittedHash) distance = hammingHex(submittedHash, originalHash);

    res.type('html').send(renderPage({
      ...loaded,
      checkResult: { submittedHash, originalHash, distance },
    }));
  } catch (e) {
    console.error('[verify] POST error:', e);
    res.status(500).type('html').send(notFoundPage('Server error processing upload.'));
  }
});

module.exports = router;
