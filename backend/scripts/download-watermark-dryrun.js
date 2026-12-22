// Local dry-run of the watermarked-broadcast DOWNLOAD feature.
//
// Two modes:
//
//  (A) ENCODE (default) — exercises the NEVER-RUN part in isolation: the
//      services/video-watermark.js pipeline (opentype.js → sharp → ffmpeg
//      overlay). NO server, NO Bunny, NO network. Feeds a clip through
//      watermarkVideo() for every mark combination the channel chrome can
//      show, ffprobes each output to prove it's a real MP4, and prints the
//      paths so you can open them and eyeball the burned-in overlay.
//
//        node scripts/download-watermark-dryrun.js [/path/to/clip.mp4]
//
//      With no path it synthesizes a 5s 720p test clip via ffmpeg lavfi, so
//      it's zero-friction. Outputs land in /tmp/obi-wm-dryrun/.
//
//  (B) ROUTE (--http) — exercises the full GET /api/posts/:id/download HTTP
//      route against a running backend, exactly as the app does: mints a JWT
//      for a real local user, calls the route, follows the presigned URL,
//      downloads the file and validates it. This needs the backend up, a
//      READY video post, and "MP4 Fallback" ENABLED on the Bunny library
//      (else the source play_720p.mp4 404s).
//
//        node scripts/download-watermark-dryrun.js --http <postId> [accent]
//
require('dotenv').config();
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const OUT_DIR = path.join(os.tmpdir(), 'obi-wm-dryrun');

const run = (cmd, args) => new Promise((resolve, reject) => {
  const p = spawn(cmd, args);
  let err = '';
  p.stderr.on('data', (d) => { err += d; });
  p.on('error', reject);
  p.on('close', (code) => code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}: ${err.slice(-500)}`)));
});

// ffprobe a file → { width, height, hasVideo, hasAudio } or throws.
const probe = (file) => new Promise((resolve, reject) => {
  const p = spawn(FFPROBE, ['-v', 'error', '-show_entries',
    'stream=codec_type,width,height', '-of', 'json', file]);
  let out = '';
  p.stdout.on('data', (d) => { out += d; });
  p.on('error', reject);
  p.on('close', () => {
    try {
      const streams = JSON.parse(out).streams || [];
      const v = streams.find((s) => s.codec_type === 'video');
      resolve({
        width: v?.width, height: v?.height,
        hasVideo: !!v, hasAudio: streams.some((s) => s.codec_type === 'audio'),
      });
    } catch (e) { reject(e); }
  });
});

// Generate a 5s 720p test clip with a tone, so the run needs no input file.
async function makeTestClip() {
  const out = path.join(OUT_DIR, 'source.mp4');
  console.log('[0] no input given — synthesizing a 5s 720p test clip via ffmpeg lavfi…');
  await run(FFMPEG, [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=5:size=1280x720:rate=30',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=5',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest',
    out,
  ]);
  return out;
}

// The mark combinations the channel chrome can render (mirrors video.tsx /
// video-watermark.js buildLines). One output per combo so you can eyeball
// every variant of the burned-in stack.
const CASES = [
  { name: 'public-protected',  username: 'demo-user', visibility: 'public',    ownershipType: 'original' },
  { name: 'obionly-protected', username: 'demo-user', visibility: 'obi_only',  ownershipType: 'original' },
  { name: 'followers-fairuse', username: 'creator_handle', visibility: 'followers', ownershipType: 'free_use' },
  { name: 'private-protected', username: 'creator_handle', visibility: 'private',   ownershipType: 'original' },
  { name: 'longhandle-public', username: 'a_really_long_handle_that_should_be_capped_at_thirty', visibility: 'public', ownershipType: 'free_use' },
];

async function encodeMode() {
  const wm = require('../src/services/video-watermark');
  fs.mkdirSync(OUT_DIR, { recursive: true });

  const argFile = process.argv[2];
  let source;
  if (argFile && fs.existsSync(argFile)) {
    source = argFile;
    console.log(`[0] input clip: ${source}`);
  } else {
    if (argFile) console.log(`[0] ⚠ "${argFile}" not found — falling back to a synthesized clip.`);
    source = await makeTestClip();
  }
  const src = await probe(source);
  console.log(`    source: ${src.width}x${src.height} video=${src.hasVideo} audio=${src.hasAudio}\n`);

  // Sanity: fingerprint is stable for the same marks and varies when they change.
  const a = wm.markFingerprint(CASES[0]);
  const a2 = wm.markFingerprint({ ...CASES[0] });
  const b = wm.markFingerprint({ ...CASES[0], visibility: 'private' });
  console.log(`[1] markFingerprint stable=${a === a2} changes-on-edit=${a !== b}  (${a} / ${b})`);
  if (a !== a2 || a === b) throw new Error('markFingerprint is not behaving as a cache key');

  // Overlay renders to a real PNG with sensible geometry.
  const ov = await wm.renderOverlayPng(wm.buildLines(CASES[0]), src.height || 720);
  console.log(`[2] renderOverlayPng → ${ov ? `${ov.width}x${ov.height} png, ${ov.buffer.length}B` : 'null'}`);
  if (!ov || !ov.buffer.length) throw new Error('overlay PNG did not render');

  console.log('\n[3] encoding one download per mark combination…');
  const results = [];
  for (const c of CASES) {
    const t0 = Date.now();
    const out = await wm.watermarkVideo(source, c);
    const dst = path.join(OUT_DIR, `out-${c.name}.mp4`);
    fs.renameSync(out.path, dst);
    const info = await probe(dst);
    const ok = info.hasVideo && info.width === src.width && info.height === src.height;
    console.log(`    ${ok ? '✓' : '✗'} ${c.name.padEnd(20)} ${info.width}x${info.height} ` +
      `audio=${info.hasAudio} ${(out.bytes / 1024).toFixed(0)}KB ${Date.now() - t0}ms → ${dst}`);
    results.push({ c, ok, info });
    if (!ok) throw new Error(`encode for ${c.name} produced a bad file`);
  }

  console.log(`\n✅ ENCODE DRY-RUN PASSED — open the files in ${OUT_DIR} to eyeball the burned-in overlay:`);
  for (const r of results) console.log(`     open ${path.join(OUT_DIR, `out-${r.c.name}.mp4`)}`);
}

async function httpMode() {
  const jwt = require('jsonwebtoken');
  const { query } = require('../src/db');
  const API = process.env.DRYRUN_API || 'http://localhost:3000';
  const postId = process.argv[3];
  const accent = process.argv[4] || '';
  if (!postId) throw new Error('usage: --http <postId> [accent]');

  // Act as the post's OWNER so the gate always passes (owner can always
  // download). Mirrors bunny-dryrun.js auth.
  const pr = await query('SELECT user_id, media_type FROM posts WHERE id = $1', [postId]);
  if (!pr.rows.length) throw new Error(`no post ${postId} in local DB`);
  if (pr.rows[0].media_type !== 'video') throw new Error('post is not a video');
  const ur = await query('SELECT id, username FROM users WHERE id = $1', [pr.rows[0].user_id]);
  const user = ur.rows[0];
  const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const auth = { Authorization: `Bearer ${token}`, 'X-Invite-Key': process.env.INVITE_KEY || '' };
  console.log(`[0] acting as owner @${user.username}  api=${API}  post=${postId.slice(0, 8)}…`);

  console.log('[1] GET /api/posts/:id/download…');
  const q = accent ? `?accent=${encodeURIComponent(accent)}` : '';
  const r = await fetch(`${API}/api/posts/${postId}/download${q}`, { headers: auth });
  const d = await r.json().catch(() => ({}));
  console.log('    status', r.status, '| url:', d.url ? d.url.slice(0, 80) + '…' : '(none)', '| filename:', d.filename);
  if (r.status !== 200 || !d.url) throw new Error(`download route failed: ${JSON.stringify(d)}`);

  console.log('[2] follow the presigned URL and save the file…');
  fs.mkdirSync(OUT_DIR, { recursive: true });
  const dst = path.join(OUT_DIR, d.filename || `out-${postId.slice(0, 8)}.mp4`);
  const f = await fetch(d.url);
  if (!f.ok) throw new Error(`presigned GET ${f.status}`);
  const buf = Buffer.from(await f.arrayBuffer());
  fs.writeFileSync(dst, buf);
  const info = await probe(dst);
  console.log(`    saved ${(buf.length / 1024).toFixed(0)}KB → ${dst} | ${info.width}x${info.height} video=${info.hasVideo}`);
  if (!info.hasVideo) throw new Error('downloaded file is not a valid video');

  console.log(`\n✅ ROUTE DRY-RUN PASSED — open ${dst} to eyeball the burned-in overlay.`);
}

(async () => {
  if (process.argv[2] === '--http') return httpMode();
  return encodeMode();
})().catch((e) => { console.error('\n❌ DRY-RUN FAILED:', e.message); process.exit(1); });
