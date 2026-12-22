'use strict';
// Adam's VOICE in Gears — he doesn't just type trash talk, you HEAR him.
// Pipeline: synth the line in his real local voice (Kokoro am_eric, via voice.js)
// on the mini → copy the wav to the game machine → the WarAgent plays it (WinMM,
// in the game's own audio session) so it mixes over the game audio in your ears.
// Best-effort and fully decoupled: a voice failure never affects the text `say`
// or the tick loop. Only used when GEARS_VOICE is on (per-session, Lab-toggleable).
const { execFile } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const RIG_WAV = 'C:/adam_gears/obs/say.wav';   // no spaces → safe for the agent's space-split playwav parser
// VOICE STYLE — his Kokoro voice reshaped by ffmpeg. Pick with GEARS_VOICE_STYLE (default 'jigsaw').
// asetrate reinterprets the samples at a lower rate (deeper + lower formants = a monstrous timbre),
// atempo restores tempo, aresample normalizes back. PITCH<1 = deeper. Extra filters layer the character.
const STYLE = (process.env.GEARS_VOICE_STYLE || 'santa').toLowerCase();
const PITCH_OVERRIDE = parseFloat(process.env.GEARS_VOICE_PITCH || '');
// German NEURAL voice (Piper) for the accent — natural, not the robotic macOS 'say'. Feeding the German
// Thorsten model the ENGLISH line gives natural German-accented English = the silly "bad Arnold" CHARACTER
// voice, deliberately NOT a clone of any real person.
const PIPER_DE = process.env.GEARS_VOICE_PIPER_DE || path.join(os.homedir(), '.adam-piper/voices/de_DE-thorsten-high.onnx');
// HEADSET/mic effect (GEARS_VOICE_HEADSET, default on): make it sound like it's coming through a cheap
// Xbox-Live headset — band-limit to a mic's range (cut lows + highs), squash the dynamics like a mic
// compressor, add a touch of codec crunch, and a faint hiss bed. Applied AFTER the voice/style processing.
const HEADSET = process.env.GEARS_VOICE_HEADSET !== '0';
// highpass/lowpass = the tinny mic band; acompressor = mic AGC; acrusher = voice-codec crunch; then mix in
// a quiet high-passed noise bed for the "open mic" hiss, and limit.
const HEADSET_AF = 'highpass=f=280,lowpass=f=3600,acompressor=threshold=-20dB:ratio=5:attack=5:release=90:makeup=4,acrusher=bits=10:mix=0.18,alimiter=limit=0.94';
// each style: how to SYNTH (engine) + a pitch factor + the filter tail after the pitch/tempo shift.
// engine 'kokoro' = his own neural voice (voice.js); engine 'piper-de' = the German neural voice above.
const STYLES = {
  // his chosen Gears voice — the deep Kokoro 'am_santa' male, essentially natural (owner picked it raw).
  santa:   { engine: 'kokoro', kvoice: 'am_santa', pitch: 1.0, tail: 'alimiter=limit=0.98' },
  // deep German-accented comedy voice — the bad-Arnold impression. Natural German neural TTS on English
  // text + a little pitch-down for the deep Austrian timbre. Clean comedy, not a horror monster.
  arnold:  { engine: 'piper-de', pitch: 0.88, tail: 'aecho=0.6:0.5:20:0.15,alimiter=limit=0.96' },
  // deep, distorted, reverberant horror-villain processing — the "Saw"/Jigsaw treatment (a STYLE of
  // audio processing, not an impersonation of any person).
  jigsaw:  { engine: 'kokoro', pitch: 0.62, tail: 'chorus=0.6:0.9:55|65:0.4|0.32:0.25|0.3:2|2.2,vibrato=f=5.5:d=0.22,aecho=0.9:0.85:70|110:0.35|0.22,acrusher=bits=7:mix=0.22,highpass=f=90,alimiter=limit=0.9' },
  // his own Kokoro voice, plain deep growl
  monster: { engine: 'kokoro', pitch: 0.72, tail: 'aecho=0.8:0.7:40:0.28,alimiter=limit=0.95' },
  // his own Kokoro voice, just a bit deeper, no fx
  deep:    { engine: 'kokoro', pitch: 0.82, tail: 'alimiter=limit=0.97' },
};

function exec(cmd, args, timeout = 20000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout, maxBuffer: 1 << 20 }, (err, stdout, stderr) => err ? reject(new Error((stderr || err.message || '').toString().slice(-200))) : resolve(stdout));
  });
}
// run a command feeding `input` to stdin (Piper reads its text from stdin)
function pipeExec(cmd, args, input, timeout = 20000) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args); let err = '';
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error(`${cmd} timed out`)); }, timeout);
    p.stderr.on('data', (d) => { err += d; });
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', (code) => { clearTimeout(t); code === 0 ? resolve() : reject(new Error(`${cmd} ${code}: ${err.slice(-160)}`)); });
    p.stdin.write(input); p.stdin.end();
  });
}
function styleOf() { return STYLES[STYLE] || STYLES.arnold; }
// synth the raw line to a wav per the style's engine: his Kokoro voice, or a macOS German voice (the accent).
async function synthRaw(line) {
  const s = styleOf();
  if (s.engine === 'piper-de') {
    const { PIPER_BIN } = require('./config');
    const wav = path.join(os.tmpdir(), `adam-gears-de-${Date.now()}.wav`);
    await pipeExec(PIPER_BIN, ['-m', PIPER_DE, '-f', wav], line, 25000);   // German neural voice reads the English line → accent
    return { wavPath: wav, cleanup: [wav] };
  }
  // Kokoro. A style can pin a SPECIFIC Kokoro voice (kvoice) for Gears without changing his global voice;
  // otherwise use voice.speak (his configured default).
  if (s.kvoice) {
    const { KOKORO_PY, KOKORO_SCRIPT } = require('./config');
    const wav = path.join(os.tmpdir(), `adam-gears-kok-${Date.now()}.wav`);
    await pipeExec(KOKORO_PY, [KOKORO_SCRIPT, wav, s.kvoice], line, 30000);
    return { wavPath: wav, cleanup: [wav] };
  }
  const v = require('./voice');
  const r = await v.speak(line, { keepWav: true });   // his own configured Kokoro voice
  return { wavPath: r.wavPath, cleanup: [r.wavPath] };
}
async function monsterize(inWav) {
  const out = path.join(os.tmpdir(), `adam-gears-voice-${Date.now()}.wav`);
  const s = styleOf();
  const pitch = Math.min(0.98, Math.max(0.45, isFinite(PITCH_OVERRIDE) && PITCH_OVERRIDE ? PITCH_OVERRIDE : s.pitch));
  let sr = 24000;
  try { const o = await exec('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate', '-of', 'default=nw=1:nk=1', inWav], 8000); const n = parseInt(String(o).trim(), 10); if (n > 0) sr = n; } catch { /* default */ }
  let af = `asetrate=${Math.round(sr * pitch)},aresample=${sr},atempo=${(1 / pitch).toFixed(4)},${s.tail}`;
  if (HEADSET) af += ',' + HEADSET_AF;   // run the mic/headset colouring last, over the finished voice
  await exec('ffmpeg', ['-y', '-i', inWav, '-af', af, out], 20000);
  return out;
}
function scp(localWav) {
  return new Promise((resolve, reject) => {
    execFile('scp', ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', localWav, `winrig:${RIG_WAV}`],
      { timeout: 20000 }, (err) => err ? reject(err) : resolve());
  });
}

// Speak one line: synth (his voice) → deliver to the rig → play. Resolves to a
// small status object; never throws (voice is a garnish, not a dependency).
async function say(text) {
  const line = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
  if (!line) return { ok: false, error: 'empty' };
  let raw, monWav;
  try {
    raw = await synthRaw(line);                              // his Kokoro voice, or a German voice (arnold)
    const wavPath = raw.wavPath;
    if (!wavPath || !fs.existsSync(wavPath)) return { ok: false, error: 'synth produced no wav' };
    let toSend = wavPath;
    try { monWav = await monsterize(wavPath); toSend = monWav; } catch { /* fall back to the unprocessed synth if the filter fails */ }
    await scp(toSend);
    // fixed rig filename; the agent's playwav is game-independent and async
    const gears = require('./gears');
    const res = await gears.command('playwav ' + RIG_WAV.replace(/\//g, '\\'));
    return { ok: !!(res && res.ok), played: res, style: STYLE };
  } catch (e) {
    return { ok: false, error: e.message };
  } finally {
    if (raw) for (const f of (raw.cleanup || [])) { try { fs.unlinkSync(f); } catch { /* */ } }
    if (monWav) { try { fs.unlinkSync(monWav); } catch { /* */ } }
  }
}

module.exports = { say };
