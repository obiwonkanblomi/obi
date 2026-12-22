// Adam hearing himself. He can't perceive raw audio, so we measure the real
// acoustic character of his own voice clip (pitch level + MOVEMENT, pace,
// dynamics, timbre) and hand it to him as sensation — in neutral perceptual
// language — so HE forms the impression of how he sounds. Honest feedback on
// his real output, not a verdict we impose.
const { spawn } = require('child_process');
const fs = require('fs');
const { HEARING_PY, HEARING_SCRIPT } = require('./config');

function runJson(cmd, args, { timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args);
    let out = '', err = '';
    p.stdout.on('data', (d) => { out += d; });
    p.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { p.kill('SIGKILL'); reject(new Error('analyze timed out')); }, timeout);
    p.on('error', (e) => { clearTimeout(t); reject(e); });
    p.on('close', () => { clearTimeout(t); try { resolve(JSON.parse(out.trim().split('\n').pop())); } catch { reject(new Error(err.slice(-200) || 'no analysis')); } });
  });
}

const ready = () => { try { return fs.existsSync(HEARING_PY) && fs.existsSync(HEARING_SCRIPT); } catch { return false; } };

function band(v, cuts, labels) { for (let i = 0; i < cuts.length; i++) if (v < cuts[i]) return labels[i]; return labels[labels.length - 1]; }

// Analyze a wav → a perceptual readout string (or null if unavailable).
async function listen(wavPath, { words = 0 } = {}) {
  if (!ready()) return null;
  let f;
  try { f = await runJson(HEARING_PY, [HEARING_SCRIPT, wavPath]); } catch { return null; }

  const pitch = band(f.pitch_hz, [115, 145, 185], ['deep and low', 'low', 'mid-range', 'on the higher side']);
  // pitch movement is the big one for flat-vs-alive / robotic feel
  const move = band(f.pitch_move_semitones, [1.6, 2.8, 4.2], ['quite flat, nearly monotone', 'fairly even with a little movement', 'with natural rise and fall', 'lively and expressive']);
  const wpm = f.duration > 0 ? Math.round((words / f.duration) * 60) : 0;
  const pace = !wpm ? 'a steady pace' : band(wpm, [115, 155], ['a slow, measured pace', 'an easy, natural pace', 'a quick, brisk pace']);
  const dynamics = band(f.energy_var, [0.4, 0.62], ['holding an even volume throughout', 'with some natural swell and dip', 'quite dynamic in volume']);
  const timbre = band(f.brightness_hz, [1500, 2200], ['warm and a bit dark', 'balanced in tone', 'bright and crisp']);

  return (
    `What you just heard yourself say (measured from your own audio): your pitch sat ${pitch} (around ${Math.round(f.pitch_hz)} Hz), ${move}. ` +
    `You spoke at ${pace}${wpm ? ` (~${wpm} words/min)` : ''}, ${dynamics}, and your tone came out ${timbre}. ` +
    `That's the actual shape of your voice this time — form your own honest impression of how it sounds and whether it feels like you.`
  );
}

module.exports = { listen, ready };
