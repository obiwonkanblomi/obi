// pk3-normalize — make a Doom/UZDoom .pk3 (or .wad) web-safe for uzdoom-wasm.
//
// WHY: Obi plays creators' Doom games in the browser via uzdoom-wasm, whose
// slim audio backend only decodes 16-bit PCM WAV + Ogg Vorbis. A game built
// for desktop UZDoom can carry sounds in formats the browser silently drops
// (24/32-bit & float PCM WAV, Microsoft ADPCM, FLAC, MP3, raw DMX lumps, even
// a byte-swapped-header WAV). This transcodes ONLY those lumps to 16-bit PCM
// WAV, keeping the exact lump NAME (GZDoom detects format by content header,
// not extension, so SNDINFO/DECORATE refs stay valid).
//
// CRITICAL — LUMP ORDER: Doom loads lumps in archive order, and reshuffling
// them breaks actor/ACS/map loading even when every lump's content is
// byte-identical. So we DO NOT rebuild the container (an AdmZip full rewrite
// alphabetizes entries and broke a real game's lighting). Instead we copy the
// pk3 and surgically UPDATE only the converted entries in place via `zip`,
// which preserves the original central-directory order exactly.
//
// Requires: ffmpeg/ffprobe (already used by video-watermark.js) + zip/unzip.

const { spawn } = require('child_process');
const path = require('path');
const os = require('os');
const fs = require('fs');
const fsp = require('fs/promises');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const ZIP = process.env.ZIP_PATH || 'zip';
const UNZIP = process.env.UNZIP_PATH || 'unzip';

const SAFE_WAV_CODECS = new Set(['pcm_s16le', 'pcm_u8', 'pcm_s8']);
// Candidate audio to extract for inspection: everything under a sounds
// namespace + anything with an audio extension.
const EXTRACT_GLOBS = ['SOUNDS/*', '*.wav', '*.WAV', '*.flac', '*.FLAC', '*.mp3', '*.MP3', '*.ogg', '*.OGG'];

// --- process + fs helpers --------------------------------------------------

function run(cmd, args, { cwd, timeout = 300000, input } = {}) {
  return new Promise((resolve) => {
    let stdout = '', stderr = '', done = false;
    const p = spawn(cmd, args, { cwd });
    const timer = setTimeout(() => { if (!done) { done = true; try { p.kill('SIGKILL'); } catch (_) {} resolve({ code: -1, stdout, stderr: stderr + '\n[timeout]' }); } }, timeout);
    p.stdout.on('data', (d) => { stdout += d; });
    p.stderr.on('data', (d) => { stderr += d; });
    p.on('error', (e) => { if (!done) { done = true; clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e.message) }); } });
    p.on('close', (code) => { if (!done) { done = true; clearTimeout(timer); resolve({ code, stdout, stderr }); } });
    if (input != null) { p.stdin.write(input); p.stdin.end(); }
  });
}

async function withTempDir(fn) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'pk3norm-'));
  try { return await fn(dir); }
  finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function walkFiles(root, onFile) {
  for (const ent of await fsp.readdir(root, { withFileTypes: true })) {
    const p = path.join(root, ent.name);
    if (ent.isDirectory()) await walkFiles(p, onFile);
    else if (ent.isFile()) await onFile(p);
  }
}

async function ffprobeCodec(file) {
  const { code, stdout } = await run(FFPROBE, ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name', '-of', 'csv=p=0', file], { timeout: 30000 });
  return code === 0 ? (stdout.trim() || null) : null;
}

// Transcode an on-disk audio file to 16-bit PCM WAV, IN PLACE (same path).
async function ffmpegToWav16(file) {
  const tmp = file + '.__out.wav';
  const { code, stderr } = await run(FFMPEG, ['-y', '-v', 'error', '-i', file, '-c:a', 'pcm_s16le', '-f', 'wav', tmp], { timeout: 120000 });
  if (code !== 0 || !fs.existsSync(tmp)) throw new Error(stderr.trim().slice(0, 200) || 'ffmpeg failed');
  await fsp.rename(tmp, file);
}

// --- in-memory format converters (for the two formats ffmpeg can't read) ---

function buildWav(pcm, { channels, sampleRate, bitsPerSample }) {
  const blockAlign = channels * (bitsPerSample / 8);
  const buf = Buffer.alloc(44 + pcm.length);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + pcm.length, 4); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22); buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * blockAlign, 28); buf.writeUInt16LE(blockAlign, 32);
  buf.writeUInt16LE(bitsPerSample, 34);
  buf.write('data', 36); buf.writeUInt32LE(pcm.length, 40);
  pcm.copy(buf, 44);
  return buf;
}

// DMX / Doom sound (format 3): u16 fmt, u16 rate, u32 count, then u8 PCM with
// 16 lead + 16 trail pad samples. ffmpeg has no demuxer → parse to 8-bit WAV.
function dmxToWav(buf) {
  if (buf.length < 8) return null;
  const fmt = buf.readUInt16LE(0), rate = buf.readUInt16LE(2), count = buf.readUInt32LE(4);
  if (fmt !== 3 || rate < 4000 || rate > 48000) return null;
  let body = buf.subarray(8, Math.min(8 + count, buf.length));
  if (body.length >= 32) body = body.subarray(16, body.length - 16);
  return buildWav(Buffer.from(body), { channels: 1, sampleRate: rate, bitsPerSample: 8 });
}

// Tolerant WAV rebuild for headers ffmpeg rejects (byte-swapped fmt fields).
function repairWav(buf) {
  if (buf.length < 12 || buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return null;
  let i = 12, ch = 1, sr = 11025, bits = 8, data = null;
  while (i + 8 <= buf.length) {
    const cid = buf.toString('latin1', i, i + 4), sz = buf.readUInt32LE(i + 4), start = i + 8;
    if (cid === 'fmt ' && sz >= 16) {
      ch = buf.readUInt16LE(start + 2) || 1;
      sr = buf.readUInt32LE(start + 4) || 11025;
      let bps = buf.readUInt16LE(start + 14);
      if (![8, 16, 24, 32].includes(bps)) { const sw = ((bps & 0xff) << 8) | (bps >> 8); bps = [8, 16, 24, 32].includes(sw) ? sw : 8; }
      bits = bps; if (![1, 2].includes(ch)) ch = 1; if (!(sr >= 4000 && sr <= 48000)) sr = 11025;
    } else if (cid === 'data') data = buf.subarray(start, Math.min(start + sz, buf.length));
    if (sz === 0 && cid !== 'fmt ' && cid !== 'data') break;
    i = start + sz + (sz & 1);
  }
  if (!data || (bits !== 8 && bits !== 16)) return null;
  return buildWav(Buffer.from(data), { channels: ch, sampleRate: sr, bitsPerSample: bits });
}

function classify(head) {
  if (head.length < 4) return 'other';
  if (head.toString('latin1', 0, 4) === 'OggS') return 'ogg';
  if (head.toString('latin1', 0, 4) === 'fLaC') return 'flac';
  if (head.toString('latin1', 0, 3) === 'ID3') return 'mp3';
  if (head[0] === 0xff && (head[1] & 0xe0) === 0xe0) return 'mp3';
  if (head.toString('latin1', 0, 4) === 'RIFF' && head.toString('latin1', 8, 12) === 'WAVE') return 'riff';
  if (head[0] === 0x03 && head[1] === 0x00) return 'dmx';
  if (head.toString('latin1', 0, 4) === 'MThd') return 'midi';
  if (head.toString('latin1', 0, 3) === 'MUS') return 'mus';
  return 'other';
}

// Convert one extracted file in place if it's non-web-safe. Returns a label if
// converted, null if left alone, throws on error.
async function convertIfNeeded(file) {
  const fh = await fsp.open(file, 'r');
  const head = Buffer.alloc(16);
  await fh.read(head, 0, 16, 0); await fh.close();
  const kind = classify(head);
  if (kind === 'ogg' || kind === 'midi' || kind === 'mus' || kind === 'other') return null;
  if (kind === 'flac' || kind === 'mp3') { await ffmpegToWav16(file); return kind.toUpperCase(); }
  if (kind === 'dmx') { const w = dmxToWav(await fsp.readFile(file)); if (!w) return null; await fsp.writeFile(file, w); return 'DMX'; }
  if (kind === 'riff') {
    const codec = await ffprobeCodec(file);
    if (codec && SAFE_WAV_CODECS.has(codec)) return null;
    try { await ffmpegToWav16(file); }
    catch (e) { const r = repairWav(await fsp.readFile(file)); if (!r) throw e; await fsp.writeFile(file, r); }
    return 'WAV/' + (codec || '?');
  }
  return null;
}

// --- main ------------------------------------------------------------------

/**
 * Normalize a .pk3/.wad's audio for uzdoom-wasm, PRESERVING lump order.
 * @returns {Promise<{buffer:Buffer, changed:boolean, report:object}>}
 */
async function normalizePk3(inputBuffer, opts = {}) {
  const { onProgress = () => {}, verify = true } = opts;
  return withTempDir(async (dir) => {
    const inPk3 = path.join(dir, 'in.pk3');
    const outPk3 = path.join(dir, 'out.pk3');
    const ex = path.join(dir, 'ex');
    await fsp.writeFile(inPk3, inputBuffer);
    await fsp.copyFile(inPk3, outPk3);            // the copy we surgically update
    await fsp.mkdir(ex);

    // extract audio candidates (unzip exit 11 = "no matching files" — fine)
    await run(UNZIP, ['-oq', inPk3, ...EXTRACT_GLOBS, '-d', ex]);

    const report = { scanned: 0, safe: 0, converted: [], errors: [], counts: {} };
    const convertedRel = [];
    await walkFiles(ex, async (file) => {
      report.scanned++;
      try {
        const label = await convertIfNeeded(file);
        if (label) {
          const rel = path.relative(ex, file);
          convertedRel.push(rel);
          report.converted.push({ name: rel, from: label, to: '16-bit WAV' });
          const k = label.startsWith('WAV/') ? 'wav_pcm' : label.toLowerCase();
          report.counts[k] = (report.counts[k] || 0) + 1;
        } else report.safe++;
      } catch (e) {
        report.errors.push({ name: path.relative(ex, file), error: String(e.message || e).slice(0, 200) });
      }
      if (report.scanned % 50 === 0) onProgress(`scanned ${report.scanned}, converted ${convertedRel.length}…`);
    });

    let buffer = inputBuffer;
    if (convertedRel.length) {
      // Surgical in-place update — preserves original lump order exactly.
      const r = await run(ZIP, ['-q', outPk3, '-@'], { cwd: ex, input: convertedRel.join('\n') + '\n' });
      if (r.code !== 0) throw new Error('zip update failed: ' + (r.stderr || '').slice(0, 200));
      buffer = await fsp.readFile(outPk3);
    }

    const changed = convertedRel.length > 0;
    if (verify && changed) report.remaining = await countUnsafe(buffer);
    onProgress(`done: ${report.converted.length} converted, ${report.errors.length} errors${report.remaining != null ? `, ${report.remaining} still non-web-safe` : ''}`);
    return { buffer, changed, report };
  });
}

// Re-scan a container and count audio lumps the browser engine still can't
// decode — a self-check that the normalize landed AND didn't reorder.
async function countUnsafe(buffer) {
  return withTempDir(async (dir) => {
    const pk3 = path.join(dir, 'c.pk3');
    const ex = path.join(dir, 'ex');
    await fsp.writeFile(pk3, buffer);
    await fsp.mkdir(ex);
    await run(UNZIP, ['-oq', pk3, ...EXTRACT_GLOBS, '-d', ex]);
    let bad = 0;
    await walkFiles(ex, async (file) => {
      const fh = await fsp.open(file, 'r');
      const head = Buffer.alloc(16); await fh.read(head, 0, 16, 0); await fh.close();
      const kind = classify(head);
      if (kind === 'flac' || kind === 'mp3' || kind === 'dmx') { bad++; return; }
      if (kind === 'riff') { const c = await ffprobeCodec(file); if (c && !SAFE_WAV_CODECS.has(c)) bad++; }
    });
    return bad;
  });
}

module.exports = { normalizePk3, countUnsafe };
