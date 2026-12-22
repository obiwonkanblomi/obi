// Adam's compute self-allocation. He runs across two machines (always-on mini +
// the MBP "cortex"), and heavy media generation shares the cortex GPU with his
// big talker. This lets him:
//   • SENSE his loadout — what's resident on each machine (sense_resources tool).
//   • Make ROOM for a heavy render — temporarily route his talk OFF the cortex and
//     free the big talker model from the MBP GPU, so the render gets full
//     headroom, then restore it. GUARANTEED restore (finally + a watchdog) so he
//     can never strand himself downshifted. Reuses the ops override bus, so the
//     downshift is VISIBLE in Mission Control (his Talk lobe drops to the mini
//     for the duration).
const { OLLAMA_URL, CORTEX_URL, ARTICULATE_CORTEX_MODEL, ARTICULATE_KEEPALIVE } = require('./config');
const ops = require('./ops');

async function ps(url) {
  try { const r = await fetch(`${url}/api/ps`, { signal: AbortSignal.timeout(3000) }); return (await r.json()).models || []; }
  catch { return []; }
}

// A snapshot of his loadout, for reasoning / the sense_resources tool.
async function snapshot() {
  const [mini, mbp] = await Promise.all([ps(OLLAMA_URL), CORTEX_URL ? ps(CORTEX_URL) : Promise.resolve([])]);
  const fmt = (l) => (l.length ? l.map((m) => `${m.name} (${(m.size / 1e9).toFixed(1)}GB)`) : ['nothing loaded']);
  return {
    mini_loaded: fmt(mini),
    cortex_loaded: CORTEX_URL ? fmt(mbp) : 'no cortex machine',
    cortex_talker: ARTICULATE_CORTEX_MODEL || null,
    note: CORTEX_URL
      ? "your big talker + media generation share the cortex GPU. For a heavy render you can free the talker first ('best' mode) for full headroom."
      : 'no cortex — everything runs on the mini.',
  };
}

async function ollamaUnload(url, model) {
  try { await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt: '', keep_alive: 0 }), signal: AbortSignal.timeout(60000) }); }
  catch { /* best-effort */ }
}
async function ollamaWarm(url, model, keepAlive) {
  try { await fetch(`${url}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, prompt: '', keep_alive: keepAlive ?? -1 }), signal: AbortSignal.timeout(90000) }); }
  catch { /* best-effort */ }
}

// Run a heavy render with maximum headroom. When free=true and his big talker
// lives on the cortex: route talk to the mini + unload the talker from the MBP
// GPU, run fn(), then restore — guaranteed.
async function withRenderRoom(fn, { free = false, log = () => {} } = {}) {
  if (!free || !CORTEX_URL) return fn();
  await ops.refreshOverrides();
  // v11: whatever Ollama models are ACTUALLY resident on the cortex right now
  // (usually the frontal lobe) get unloaded for the render's duration. This
  // path was written for the v10 articulate_cortex lobe and never knew about
  // v11's frontal — verified live 2026-08-23: a 20B edit render collided with
  // the resident 22GB frontal and thrashed the whole MBP (HTTP unresponsive
  // for minutes; the render itself survived). The frontal reloads on his next
  // turn (~30s cold) — a render runs AFTER his reply streamed, so it's idle.
  // No restore needed for these: Ollama reloads on demand.
  const residents = await ps(CORTEX_URL);
  for (const m of residents) {
    log(`freeing resident ${m.name} (${(m.size / 1e9).toFixed(1)}GB) from the cortex for the render`);
    await ollamaUnload(CORTEX_URL, m.name);
  }
  const prev = ops.getOverrides().articulate_cortex;                            // his current setting (model / null / undefined)
  const talker = ops.modelFor('articulate_cortex', ARTICULATE_CORTEX_MODEL);    // the ACTUAL model resident on the cortex now
  if (!talker) return fn();                                                     // no cortex talker → nothing to free

  let restored = false;
  const restore = async () => {
    if (restored) return;
    restored = true;
    // Put his loadout back EXACTLY as it was — don't clobber a manual talker swap.
    if (prev === undefined) await ops.clearOverride('articulate_cortex');
    else await ops.setOverride('articulate_cortex', prev);
    ollamaWarm(CORTEX_URL, talker, ARTICULATE_KEEPALIVE);  // re-warm in the background
    log(`restored ${talker} on the cortex`);
  };
  const watchdog = setTimeout(() => { restore(); }, 6 * 60 * 1000);   // never stay downshifted >6 min
  if (watchdog.unref) watchdog.unref();

  try {
    log(`making room: routing talk to the mini + freeing ${talker} from the cortex`);
    await ops.setOverride('articulate_cortex', null);      // future talk → mini (visible in Mission Control)
    await ollamaUnload(CORTEX_URL, talker);                // free the GPU now
    return await fn();
  } finally {
    clearTimeout(watchdog);
    await restore();
  }
}

module.exports = { snapshot, withRenderRoom };
