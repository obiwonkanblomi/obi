// Video watermark — burn the channel's "always-on" broadcast chrome into a
// downloadable MP4.
//
// WHY: creators want to grab their own upload to repost elsewhere WITHOUT
// screen-recording the app. The downloaded file should look exactly like a
// screen-grab of the broadcast: the same bottom-left stack the player draws
// in src/app/(tabs)/video.tsx — @handle, a visibility badge, and a
// Protected / Fair Use badge.
//
//   @handle              (white, bold)
//   ● Obi Only           (filled dot + label, coloured per visibility)
//   ● Protected          (filled accent dot)   — ownership_type 'original'
//   ○ Fair Use           (hollow grey ring)    — ownership_type 'free_use'
//
// This is the VISIBLE, cosmetic overlay — distinct from the INVISIBLE
// forensic image watermark in services/watermark-service (a hidden DWT-DCT
// bit pattern, image-only). Different jobs entirely.
//
// HOW (and why this exact pipeline): ffmpeg's text filter (drawtext) needs a
// libfreetype-enabled build, which we can't count on (the local Homebrew
// bottle and the bare VPS both lack it). So instead we render the overlay
// ourselves and composite it with the `overlay` filter, which EVERY ffmpeg
// ships. The overlay image is produced font-independently:
//
//   opentype.js  reads our vendored DejaVu TTF and converts each line to
//                VECTOR PATHS (no <text>, so no system-font / fontconfig
//                dependency — deterministic on Mac and the v1 VPS alike;
//                the TTF is verified to carry the ● and ○ glyphs)
//   sharp        rasterises the path-only SVG to a transparent PNG
//   ffmpeg       overlay=… composites the PNG bottom-left, re-muxing to a
//                faststart MP4
//
// Every piece (opentype.js pure-JS, sharp already-built, ffmpeg overlay
// always-present) runs on the x86-64-v1 VPS. The /:id/download route caches
// the result in R2, so each video is only ever encoded once.

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const crypto = require('crypto');
const opentype = require('opentype.js');
const sharp = require('sharp');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const PRESET = process.env.VIDEO_WM_PRESET || 'veryfast';
const CRF = process.env.VIDEO_WM_CRF || '22';
// Cap the longest output edge so we don't burn minutes re-encoding a
// full-res phone original (e.g. 1440x2560 HEVC) on the v1 VPS CPU — x264
// cost scales with pixel count, and a download doesn't need more than
// ~720p. Downscale only (never upscale); 0/empty disables the cap.
const MAX_EDGE = parseInt(process.env.VIDEO_WM_MAX_EDGE || '1280', 10);

// ffmpeg scale filter that limits the longest side to MAX_EDGE while keeping
// aspect ratio, only shrinking, and rounding the free dimension to an even
// number (-2, required by yuv420p). Caps width on landscape, height on
// portrait/square. Runs AFTER the overlay composite, so the burned-in marks
// scale down proportionally and stay correctly sized.
function scaleFilter() {
  if (!Number.isFinite(MAX_EDGE) || MAX_EDGE <= 0) return null;
  return `scale=w='if(gt(iw,ih),min(${MAX_EDGE}\\,iw),-2)':h='if(gt(iw,ih),-2,min(${MAX_EDGE}\\,ih))'`;
}

const FONT_DIR = path.join(__dirname, '..', 'assets', 'fonts');
const FONT_REGULAR = path.join(FONT_DIR, 'DejaVuSans.ttf');
const FONT_BOLD = path.join(FONT_DIR, 'DejaVuSans-Bold.ttf');

const DEFAULT_ACCENT = '#3D8EFF';

// Fonts are tiny and reused for every encode — load once at module init.
let fontRegular = null;
let fontBold = null;
function loadFont(p) {
  const buf = fs.readFileSync(p);
  // opentype.parse wants a standalone ArrayBuffer; a Node Buffer can be a
  // view into a shared pool, so slice out exactly our bytes.
  return opentype.parse(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}
function fonts() {
  if (!fontRegular) fontRegular = loadFont(FONT_REGULAR);
  if (!fontBold) fontBold = loadFont(FONT_BOLD);
  return { fontRegular, fontBold };
}

// --- helpers ---------------------------------------------------------------

function normHex(hex) {
  const m = String(hex || '').match(/^#?([0-9a-fA-F]{6})$/);
  return m ? `#${m[1].toUpperCase()}` : '#FFFFFF';
}

// Only the username is user-controlled. Cap length so a giant handle can't
// dominate the frame; opentype renders whatever glyphs the TTF has.
function safeHandle(username) {
  const clean = String(username || '').trim().slice(0, 30);
  return clean ? `@${clean}` : '';
}

// Map a post's fields onto the exact labels/colours the channel chrome uses
// (mirrors the `meta` table in src/app/(tabs)/video.tsx). accent overrides
// the default brand blue for the obi_only + Protected marks so the burn-in
// matches whatever accent the creator sees in-app.
function buildLines({ username, visibility, ownershipType, accent }) {
  const acc = normHex(accent || DEFAULT_ACCENT);
  const lines = [];

  const handle = safeHandle(username);
  if (handle) lines.push({ text: handle, color: '#FFFFFF', bold: true });

  const vis = {
    public:    { label: 'Public',         color: '#FFFFFF' },
    obi_only:  { label: 'Obi Only',       color: acc },
    followers: { label: 'Followers Only', color: '#888888' },
    private:   { label: 'Private',        color: '#FF8A8A' },
  }[visibility];
  if (vis) lines.push({ text: `● ${vis.label}`, color: vis.color, bold: false });

  if (ownershipType === 'original') {
    lines.push({ text: '● Protected', color: acc, bold: false });
  } else if (ownershipType === 'free_use') {
    lines.push({ text: '○ Fair Use', color: '#888888', bold: false });
  }
  return lines;
}

function probeDimensions(input) {
  return new Promise((resolve) => {
    const p = spawn(FFPROBE, [
      '-v', 'error', '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height', '-of', 'json', input,
    ]);
    let out = '';
    p.stdout.on('data', (d) => { out += d; });
    p.on('error', () => resolve(null));
    p.on('close', () => {
      try {
        const s = JSON.parse(out).streams?.[0];
        if (s?.width && s?.height) return resolve({ width: s.width, height: s.height });
      } catch (_) { /* ignore */ }
      resolve(null);
    });
  });
}

// Render the mark stack to a transparent PNG sized just to the text block.
// Returns { buffer, width, height } or null when there's nothing to draw.
// Glyphs become vector paths; each line is drawn as a soft drop shadow
// (offset black, ~matching the UI's textShadow) then the coloured fill.
async function renderOverlayPng(lines, frameHeight) {
  if (!lines.length) return null;
  const { fontRegular: reg, fontBold: bold } = fonts();

  const H = frameHeight || 720;
  const baseSize = Math.max(13, Math.round(H * 0.024));   // badge size
  const handleSize = Math.round(baseSize * 1.28);
  const lineGap = Math.round(baseSize * 1.62);
  const sx = Math.max(1, Math.round(baseSize / 9));        // shadow offset
  const margin = Math.round(baseSize * 0.6);

  const sized = lines.map((ln) => ({
    ...ln,
    size: ln.bold ? handleSize : baseSize,
    font: ln.bold ? bold : reg,
  }));

  // Block geometry. Baselines step down by lineGap; leave room for the top
  // line's ascent and the bottom line's descent + shadow.
  const topPad = handleSize;
  const blockW = Math.ceil(
    Math.max(...sized.map((l) => l.font.getAdvanceWidth(l.text, l.size))) + margin * 2 + sx,
  );
  const blockH = Math.ceil(topPad + (sized.length - 1) * lineGap + baseSize * 0.5 + margin + sx);

  const paths = [];
  sized.forEach((l, i) => {
    const baseline = topPad + i * lineGap;
    const x = margin;
    const shadow = l.font.getPath(l.text, x + sx, baseline + sx, l.size).toPathData(2);
    const main = l.font.getPath(l.text, x, baseline, l.size).toPathData(2);
    paths.push(`<path d="${shadow}" fill="#000000" fill-opacity="0.85"/>`);
    paths.push(`<path d="${main}" fill="${l.color}"/>`);
  });

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${blockW}" height="${blockH}">` +
    paths.join('') +
    `</svg>`;

  const buffer = await sharp(Buffer.from(svg)).png().toBuffer();
  return { buffer, width: blockW, height: blockH };
}

// --- public API ------------------------------------------------------------

// Burn the broadcast chrome onto `input` (a local path OR an https URL —
// ffmpeg reads both) and write an MP4 to a temp file. Returns { path,
// contentType, bytes }. Caller owns the temp file: upload it, then unlink.
async function watermarkVideo(input, opts = {}) {
  const lines = buildLines(opts);
  const dims = await probeDimensions(input);
  const overlay = await renderOverlayPng(lines, dims?.height);

  const outPath = path.join(os.tmpdir(), `obi-wm-${crypto.randomBytes(8).toString('hex')}.mp4`);
  let pngPath = null;

  const scale = scaleFilter();
  const args = ['-y', '-i', input];
  if (overlay) {
    pngPath = path.join(os.tmpdir(), `obi-ov-${crypto.randomBytes(8).toString('hex')}.png`);
    fs.writeFileSync(pngPath, overlay.buffer);
    const pad = Math.round((dims?.height || 720) * 0.045);
    args.push(
      '-i', pngPath,
      // Composite the block bottom-left, `pad` in from the edges (overlay's
      // runtime main_h/overlay_h vars keep it correct for any resolution),
      // THEN downscale the result so the marks shrink with the frame.
      '-filter_complex', `[0:v][1:v]overlay=x=${pad}:y=main_h-overlay_h-${pad}${scale ? `,${scale}` : ''}`,
    );
  } else if (scale) {
    args.push('-vf', scale);
  }
  args.push(
    '-c:v', 'libx264', '-preset', PRESET, '-crf', CRF, '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    outPath,
  );

  try {
    await new Promise((resolve, reject) => {
      const p = spawn(FFMPEG, args);
      let err = '';
      p.stderr.on('data', (d) => { err += d; if (err.length > 16000) err = err.slice(-16000); });
      p.on('error', (e) => reject(new Error(`ffmpeg spawn failed: ${e.message}`)));
      p.on('close', (code) => {
        if (code === 0) return resolve();
        reject(new Error(`ffmpeg exited ${code}: ${err.slice(-1200)}`));
      });
    });
  } finally {
    if (pngPath) { try { fs.unlinkSync(pngPath); } catch (_) { /* ignore */ } }
  }

  const stat = fs.statSync(outPath);
  return { path: outPath, contentType: 'video/mp4', bytes: stat.size };
}

// A short, stable hash of the marks that get baked in, so the download route
// can key the R2 cache on it — if the creator flips visibility/ownership or
// accent, the cached file is naturally invalidated (new key).
function markFingerprint(opts = {}) {
  const sig = JSON.stringify([
    safeHandle(opts.username),
    opts.visibility || '',
    opts.ownershipType || '',
    normHex(opts.accent || DEFAULT_ACCENT),
  ]);
  return crypto.createHash('sha256').update(sig).digest('hex').slice(0, 12);
}

module.exports = { watermarkVideo, markFingerprint, buildLines, renderOverlayPng, DEFAULT_ACCENT };
