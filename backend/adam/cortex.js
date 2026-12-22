// The cortex — Adam's SECOND machine (the MBP M1 Max, 400GB/s) that runs his
// BIG language lobes when it's docked/awake. The mini is his always-on home;
// the cortex is a power BOOST, not his residence. So every cortex-preferred
// lobe must degrade GRACEFULLY to a local (mini) fallback the instant the MBP
// sleeps — he can get dumber, but he must never go dark.
//
// This module owns two things:
//   1. Health — a cheap background poll of the cortex's Ollama, so we know at
//      call time whether it's reachable WITHOUT stalling a live DM on a dead
//      host (a per-request probe would add latency to every turn).
//   2. Resolution — given a lobe's local model + its optional big cortex model,
//      return the (url, model) to use RIGHT NOW: the cortex when it's up, else
//      the local fallback on the mini.
//
// If no cortex is configured (ADAM_CORTEX_URL unset), this is a no-op: resolve()
// always returns the local target, i.e. exactly the pre-MBP behavior.
const { CORTEX_URL, OLLAMA_URL, CORTEX_HEALTH_MS } = require('./config');

// Start pessimistic: assume the cortex is DOWN until a poll proves it up, so a
// cold start never routes a turn at an unreachable host before the first probe.
let healthy = false;
let started = false;
let fails = 0;

async function ping() {
  if (!CORTEX_URL) return;
  try {
    // 5s (not 3s): a cold mDNS lookup of the MBP's .local name on a fresh boot
    // can take a beat, and a false timeout would needlessly drop him to fallback.
    const res = await fetch(`${CORTEX_URL}/api/version`, { signal: AbortSignal.timeout(5000) });
    if (res.ok) { healthy = true; fails = 0; return; }
  } catch { /* fall through to the failure counter */ }
  // Hysteresis: one blip (slow mDNS, a GC pause) shouldn't drop him to the
  // fallback mid-reply — only go DOWN after 2 consecutive failed polls. Any
  // single success flips him back UP immediately.
  if (++fails >= 2) healthy = false;
}

// Begin polling the cortex's reachability. Idempotent; safe to call at startup.
function start({ log } = {}) {
  if (started || !CORTEX_URL) return;
  started = true;
  let last = null;
  const tick = async () => {
    await ping();
    if (log && healthy !== last) {
      log(healthy ? `cortex UP (${CORTEX_URL}) — big lobes routing there` : `cortex DOWN — lobes falling back to local`);
      last = healthy;
    }
  };
  // Adaptive cadence (audit 2026-09-05): while the cortex is DOWN, poll 4× slower.
  // On the VPS each probe is an ssh reverse-tunnel channel — at 15 s against a
  // dead Ollama that was ~5,700 failed channels/day in the tunnel log. Recovery
  // is detected within ≤60 s, which is fine for a machine that's been off.
  const schedule = () => {
    const t = setTimeout(async () => { await tick(); schedule(); }, healthy ? CORTEX_HEALTH_MS : CORTEX_HEALTH_MS * 4);
    if (t.unref) t.unref();   // don't keep the process alive on this timer alone
  };
  tick().then(schedule);
}

const up = () => healthy && !!CORTEX_URL;
// Has the poller run at least once? Callers that gate on up() must not treat the
// pre-first-ping `false` as "down" (one-off scripts never call start()).
const polling = () => started;

// Pick where a lobe runs NOW. cortexModel is the big model to use when docked;
// pass null (or leave a lobe without one) to pin a lobe to the mini regardless
// (e.g. embeddings, which must stay local for constant fast recall).
function resolve(localModel, cortexModel) {
  if (up() && cortexModel) return { url: CORTEX_URL, model: cortexModel, onCortex: true };
  return { url: OLLAMA_URL, model: localModel, onCortex: false };
}

module.exports = { start, up, polling, resolve };
