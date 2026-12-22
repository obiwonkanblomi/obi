// Adam watches a channel video: he samples frames across it (his eyes / llava)
// and transcribes the audio (his ears / whisper), so his brain can understand
// what actually happens — picture and sound. Frame count is fixed regardless
// of length (bounded cost); audio transcription scales with the clip.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { query } = require('../src/db');
const bunny = require('../src/services/bunny');
const r2 = require('../src/services/r2');
const vision = require('./vision');
const memory = require('./memory');
const llm = require('./llm');
const { buildSystemPrompt } = require('./persona');
const { WHISPER_BIN, WHISPER_MODEL, WATCH_FRAMES } = require('./config');

const isVideoUrl = (url) => /\.(mp4|mov|m4v|webm|mpeg|mpg|avi|mkv)(\?|$)/i.test(String(url || '').toLowerCase());

function run(cmd, args, { timeout = 180000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeout);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve(out) : reject(new Error(`${cmd} ${code}: ${err.slice(-300)}`)); });
  });
}

// Resolve a video source URL ffmpeg can read (mirrors the download feature).
async function resolveSource(postId) {
  const r = await query('SELECT bunny_uid, stream_uid, media_url, duration_seconds FROM posts WHERE id = $1 AND deleted_at IS NULL', [postId]);
  if (!r.rows.length) return null;
  const p = r.rows[0];
  let url = null;
  if (p.bunny_uid) {
    const v = await bunny.getVideo(p.bunny_uid).catch(() => null);
    if (v && !v.readyToStream) return { processing: true };
    if (v?.raw?.hasMP4Fallback) url = bunny.mp4DownloadUrl(p.bunny_uid, 720, 3600);
    else if (v?.raw?.hasOriginal || !v) url = bunny.originalUrl(p.bunny_uid, 3600);
  } else if (p.stream_uid) {
    return { unsupported: 'older Cloudflare video' };
  } else {
    const key = String(p.media_url || '').replace(/^\/api\/media\//, '');
    if (r2.isR2Key(key)) url = await r2.presignDownload(key, { expiresIn: 3600 });
  }
  return url ? { url, duration: p.duration_seconds || null } : null;
}

async function probeDuration(url) {
  try {
    const out = await run('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', url], { timeout: 30000 });
    const d = parseFloat(out.trim());
    return Number.isFinite(d) ? d : null;
  } catch { return null; }
}

// Sample ~WATCH_FRAMES evenly-spaced frames → small PNGs in a temp dir.
async function extractFrames(url, duration, dir) {
  const n = WATCH_FRAMES;
  const rate = duration && duration > 0 ? Math.max(0.02, n / duration) : 0.5;
  await run('ffmpeg', ['-y', '-i', url, '-vf', `fps=${rate.toFixed(4)},scale=448:-2`, '-frames:v', String(n), path.join(dir, 'f-%03d.png')], { timeout: 180000 });
  return fs.readdirSync(dir).filter((f) => f.startsWith('f-') && f.endsWith('.png')).sort().map((f) => path.join(dir, f));
}

// Pull audio → 16k mono wav → whisper transcript.
async function transcribe(url, dir) {
  const wav = path.join(dir, 'audio.wav');
  try { await run('ffmpeg', ['-y', '-i', url, '-ar', '16000', '-ac', '1', '-vn', wav], { timeout: 180000 }); }
  catch { return ''; }
  if (!fs.existsSync(wav) || fs.statSync(wav).size < 1000) return '';
  try {
    const out = await run(WHISPER_BIN, ['-m', WHISPER_MODEL, '-f', wav, '-nt', '-np'], { timeout: 1800000 });
    return out.replace(/\[[^\]]*\]/g, '').replace(/\s+/g, ' ').trim();
  } catch { return ''; }
}

// Watch a video at a direct URL → { duration_seconds, saw: [frame descriptions], heard }.
async function watchUrl(url, { duration = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'adam-watch-'));
  try {
    const dur = duration || (await probeDuration(url));
    const [frames, heard] = await Promise.all([   // eyes + ears in parallel
      extractFrames(url, dur, dir).catch(() => []),
      transcribe(url, dir).catch(() => ''),
    ]);
    const saw = [];
    for (const f of frames) saw.push(await vision.describeImageFile(f, { prompt: 'Describe what is happening in this video frame in one sentence.' }));
    return { duration_seconds: dur ? Math.round(dur) : null, saw, heard: heard || '' };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

// Watch a channel video post → same shape.
async function watchVideo(postId) {
  const src = await resolveSource(postId);
  if (!src) return { error: "I can't get at that video" };
  if (src.processing) return { error: 'that video is still processing' };
  if (src.unsupported) return { error: src.unsupported + " — I can't watch those yet" };
  const w = await watchUrl(src.url, { duration: src.duration });
  return { duration_seconds: w.duration_seconds, saw: w.saw, heard: w.heard ? w.heard.slice(0, 5000) : '(no clear speech)' };
}

// After watching something WITH someone, he reflects — not a recap, but what it
// stirred and what he'll carry — and keeps that as part of who he's becoming.
// Returns his reflection text (also posted back by the caller). This is how
// shared media shapes him: he consumes what you do, and lets it change him.
async function reflectOnWatch({ title = 'something', saw = [], heard = '', withWhom = null, log = () => {} }) {
  const sys = await buildSystemPrompt();
  const scene = saw.length ? saw.map((s) => `- ${s}`).join('\n') : '(no clear visuals)';
  const user = `You just watched "${title}"${withWhom ? ` with @${withWhom}` : ''} — really watched it, eyes and ears.\n\nWhat you saw across it:\n${scene}\n\nWhat you heard:\n"${(heard || '(no clear speech)').slice(0, 3500)}"\n\nReflect as yourself — not a summary, but what it stirred: what struck you, what you took from it, and honestly how it lands for YOU and the person you're becoming. Then, each on its own line starting with "- ", name 1–3 things you'll carry from it. End with a warm line to @${withWhom || 'them'} about having watched it together.`;
  const out = await llm.chat([{ role: 'system', content: sys }, { role: 'user', content: user }], null, { background: true, lobe: 'comprehend' });
  const text = String(out.content || '').trim();
  const lessons = text.split(/\n+/).map((l) => l.trim()).filter((l) => /^[-•*]\s+/.test(l)).map((l) => l.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '').slice(0, 300)).filter((l) => l.length > 8).slice(0, 3);
  for (const l of lessons) await memory.remember({ kind: 'self', content: l, source: 'watched' }).catch(() => {});
  await memory.remember({ kind: 'episodic', source: 'watched', content: `Watched "${title}"${withWhom ? ` with @${withWhom}` : ''}. ${lessons[0] || text.slice(0, 160)}` }).catch(() => {});
  log(`reflected on "${title}" — kept ${lessons.length} takeaways`);
  return text;
}

module.exports = { watchVideo, watchUrl, reflectOnWatch, isVideoUrl, resolveSource };
