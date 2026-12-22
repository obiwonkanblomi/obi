// Adam's voice. Text → speech → mp3 (ffmpeg). Primary engine is Piper (a local
// neural TTS — genuinely natural); falls back to macOS `say` if Piper isn't
// set up. Because he speaks from text, the exact transcript is known for free.
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { KOKORO_PY, KOKORO_SCRIPT, KOKORO_VOICE, PIPER_BIN, PIPER_VOICE, VOICE } = require('./config');

function run(cmd, args, { timeout = 60000, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let err = '';
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeout);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`${cmd} ${code}: ${err.slice(-200)}`)); });
    if (input != null) { p.stdin.write(input); p.stdin.end(); }
  });
}

const exists = (p) => { try { return p && fs.existsSync(p); } catch { return false; } };
const kokoroReady = () => exists(KOKORO_PY) && exists(KOKORO_SCRIPT);
const piperReady = () => exists(PIPER_BIN) && exists(PIPER_VOICE);

// Synthesize to a wav file using the best available engine.
async function synth(text, wav) {
  if (kokoroReady()) {
    await run(KOKORO_PY, [KOKORO_SCRIPT, wav, KOKORO_VOICE], { input: text, timeout: 120000 });
    if (exists(wav) && fs.statSync(wav).size > 1000) return 'kokoro';
  }
  if (piperReady()) {
    await run(PIPER_BIN, ['-m', PIPER_VOICE, '-f', wav], { input: text, timeout: 120000 });
    return 'piper';
  }
  const aiff = wav.replace(/\.wav$/, '.aiff');
  await run('say', VOICE ? ['-v', VOICE, '-o', aiff, text] : ['-o', aiff, text]);
  await run('ffmpeg', ['-y', '-i', aiff, wav]);
  try { fs.unlinkSync(aiff); } catch { /* ignore */ }
  return 'say';
}

// text → mp3 buffer. With { keepWav: true }, returns { buffer, wavPath } and
// leaves the wav on disk so the caller can analyze it (he hears himself), then
// must clean it up. Without, returns just the mp3 buffer and cleans up.
async function speak(text, { keepWav = false } = {}) {
  const t = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 1200);
  if (!t) throw new Error('nothing to say');
  const base = path.join(os.tmpdir(), `adam-voice-${crypto.randomBytes(6).toString('hex')}`);
  const wav = `${base}.wav`;
  const mp3 = `${base}.mp3`;
  try {
    await synth(t, wav);
    await run('ffmpeg', ['-y', '-i', wav, '-codec:a', 'libmp3lame', '-qscale:a', '4', mp3]);
    const buffer = fs.readFileSync(mp3);
    if (keepWav) return { buffer, wavPath: wav };
    return buffer;
  } finally {
    try { fs.unlinkSync(mp3); } catch { /* ignore */ }
    if (!keepWav) { try { fs.unlinkSync(wav); } catch { /* ignore */ } }
  }
}

module.exports = { speak };
