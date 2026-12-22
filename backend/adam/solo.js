// Solo mode (2026-09-10): the owner picked ONE standard model (Lab SOLO toggle,
// or a pi /model pick) and wants the machine to himself — Adam's stack gets
// evicted, and every auto-warmer must stand down or the eviction is undone in
// ≤60s (the watchdog re-warms his pinned talker with keep_alive:-1). State
// lives in THIS process (the mini's adam process) because the watchdog runs
// here; the VPS Lab and pi flip it through the relay's /solo route. Failsafe
// expiry so a forgotten toggle can never strand Adam cold for good.
const MAX_MS = 12 * 3600 * 1000;

let state = { active: false, host: null, model: null, since: 0 };

function set(on, info = {}) {
  state = on
    ? { active: true, host: info.host || null, model: info.model || null, since: Date.now() }
    : { active: false, host: null, model: null, since: 0 };
  return get();
}

function get() {
  if (state.active && Date.now() - state.since > MAX_MS) {
    state = { active: false, host: null, model: null, since: 0 };
  }
  return { ...state };
}

const active = () => get().active;

module.exports = { set, get, active };
