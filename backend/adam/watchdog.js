// Ollama can wedge: the model stays resident (ollama ps shows it loaded) but
// generation silently stops responding, so every reply hangs forever. This
// watchdog detects that and restarts Ollama on its own, so Adam self-heals.
//
// Detection is two-pronged and adds ~no load:
//   • Stuck-in-flight: a generation that's been running far longer than any
//     healthy one (>STUCK_MS) → wedged.
//   • Idle probe: when nothing is generating, occasionally poke Ollama with a
//     tiny request; if it can't answer within PROBE_MS → wedged.
// Restarting Ollama drops its connections, so the hung fetches error out and
// the scheduler frees itself; we then re-warm the brain.
const { exec } = require('child_process');
const brain = require('./brain');
const { OLLAMA_URL, ARTICULATE_MODEL, ARTICULATE_KEEPALIVE, ARTICULATE_THINK, NUM_CTX } = require('./config');

const TICK_MS = 20000;       // check cadence
const STUCK_MS = 90000;      // a single generation running this long = wedged
const PROBE_MS = 90000;      // idle probe timeout
const PROBE_EVERY_MS = 60000; // how often to probe when idle

let restarting = false;
let lastProbe = 0;

// Both the idle probe and the post-restart re-warm must touch his REAL hot
// talker (ARTICULATE_MODEL = e4b), not the legacy default — otherwise the
// probe silently loads+pins the old brain and quietly downgrades him. think is
// sent only when configured (e4b talks with think=false → fast).
// ADAM_TALKER_WARM=off (Adam parked 2026-09-13): probes still verify Ollama
// health, but with keep_alive:0 they no longer pin the 22GB talker resident,
// and the post-restart re-warm is skipped. The /solo stand-down below is
// untouched — pi's soloEject still depends on it.
const TALKER_WARM = process.env.ADAM_TALKER_WARM !== 'off';

function warmBody(content, numPredict) {
  const body = {
    model: ARTICULATE_MODEL,
    messages: [{ role: 'user', content }],
    stream: false,
    keep_alive: TALKER_WARM ? ARTICULATE_KEEPALIVE : 0,
  };
  // Pin at his REAL context (NUM_CTX), matching llm.js generations — otherwise
  // this keep_alive:-1 probe re-loads e4b at Ollama's default (~4096) every 60s
  // and silently halves his multi-turn context out from under the startup warm.
  body.options = { num_ctx: NUM_CTX, ...(numPredict ? { num_predict: numPredict } : {}) };
  if (ARTICULATE_THINK !== undefined) body.think = ARTICULATE_THINK;
  return body;
}

async function ollamaResponds(timeout) {
  try {
    // Parked: a 1-token chat probe would cold-load the 22GB talker EVERY
    // PROBE_EVERY_MS (60s) and evict whatever model the terminal is using.
    // /api/tags answers without loading anything — shallower wedge detection,
    // but nothing here is generating while Adam is parked.
    if (!TALKER_WARM) {
      const res = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(timeout) });
      return res.ok;
    }
    const res = await fetch(`${OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(warmBody('ok', 1)),
      signal: AbortSignal.timeout(timeout),
    });
    return res.ok;
  } catch { return false; }
}

function restartOllama() {
  // A soft `brew services restart` doesn't always clear a wedge (stuck runner
  // processes / backed-up requests survive it), so hard-kill the runners first.
  const hardReset = 'brew services stop ollama; sleep 1; pkill -9 -f "ollama runner"; pkill -9 -f "ollama serve"; sleep 2; brew services start ollama';
  return new Promise((resolve) => {
    exec(hardReset, () => {
      let tries = 0;
      const check = async () => {
        tries += 1;
        try {
          const r = await fetch(`${OLLAMA_URL}/api/tags`, { signal: AbortSignal.timeout(3000) });
          if (r.ok) {
            // re-warm his real talker (e4b) so the next reply isn't a cold load
            if (TALKER_WARM) {
              fetch(`${OLLAMA_URL}/api/chat`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(warmBody('hi')),
              }).catch(() => {});
            }
            return resolve(true);
          }
        } catch { /* not up yet */ }
        if (tries < 45) setTimeout(check, 2000); else resolve(false);
      };
      setTimeout(check, 2000);
    });
  });
}

function start({ log = console.log } = {}) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      // Solo mode: the owner is running a standard model alone (Lab SOLO / pi
      // pick). The probe itself LOADS the talker, so probing here would steal
      // the RAM right back — stand down entirely until the gate lifts.
      if (require('./solo').active()) {
        if (!stopped) setTimeout(tick, TICK_MS);
        return;
      }
      if (!restarting) {
        let wedged = false;
        if (brain.stuckMs() > STUCK_MS) {
          // A long-running job is EVIDENCE, not proof (2026-08-24, live failure:
          // AdamCode turns legitimately generate for minutes — often on the
          // MBP's MLX server, which the mini's Ollama restart can't even help —
          // and this branch hard-killed Ollama every ~2 min for the whole
          // session, taking the chess loop etc. down with it). Confirm with the
          // direct probe: a truly wedged Ollama can't answer a 1-token request;
          // one that's merely busy with (or bypassed by) a long job can.
          if (!(await ollamaResponds(PROBE_MS))) {
            log(`a generation has been stuck ${Math.round(brain.stuckMs() / 1000)}s AND the probe failed — Ollama looks wedged`);
            wedged = true;
          } else {
            lastProbe = Date.now();   // probe answered — count it, don't double-probe
          }
        } else if (!brain.isBusy() && Date.now() - lastProbe > PROBE_EVERY_MS) {
          lastProbe = Date.now();
          if (!(await ollamaResponds(PROBE_MS))) { log('idle health probe failed — Ollama looks wedged'); wedged = true; }
        }
        // Mid-DM, a wedge verdict needs a SECOND failed probe a few seconds later:
        // pkill -9 during a live conversation kills his reply outright, so one
        // failed 1-token probe under load isn't enough evidence (audit 2026-09-05).
        if (wedged && brain.inDM()) {
          await new Promise((r) => setTimeout(r, 5000));
          if (await ollamaResponds(PROBE_MS)) { log('probe recovered on re-check during a live DM — not restarting'); wedged = false; }
        }
        if (wedged) {
          restarting = true;
          log('restarting Ollama…');
          const ok = await restartOllama();
          log(ok ? 'Ollama restarted + brain re-warmed' : 'Ollama restart did not come back in time');
          lastProbe = Date.now();
          restarting = false;
        }
      }
    } catch (e) { log(`watchdog error: ${e.message}`); }
    if (!stopped) setTimeout(tick, TICK_MS);
  };
  setTimeout(tick, TICK_MS);
  return () => { stopped = true; };
}

module.exports = { start };
