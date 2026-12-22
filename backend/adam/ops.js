// Adam's operator bus — a single-row DB table the running Adam and the
// mission-control UI share (both already use the prod DB).
//   • Adam REPORTS his live wiring here every few seconds — which model powers
//     each lobe, on which machine, what's resident, which loops run, cortex up.
//   • Adam READS operator overrides here — a per-lobe model swap an operator sets
//     from the UI, applied in-flight on his next poll (no restart).
// Consumed by src/routes/lab.js (/adam-ops endpoints) + the /adam UI.
const { query } = require('../src/db');
const cfg = require('./config');
const cortex = require('./cortex');
const reg = require('./gen-registry');

const labelFor = (list, key) => (list.find((m) => m.key === key)?.label || key);

let overrides = {};   // { articulate|reason|comprehend|vision: model, articulate_cortex: model, ... }
let modelSettings = {};   // { <model>: { think: bool|null, tools: bool } } — per-model behavior toggles

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS adam_ops (
      id         INT PRIMARY KEY DEFAULT 1,
      status     JSONB DEFAULT '{}',
      overrides  JSONB DEFAULT '{}',
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT adam_ops_single CHECK (id = 1)
    )`);
  await query(`INSERT INTO adam_ops (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  // Per-model behavior settings — think on/off + tools on/off, keyed by model.
  // Applied in llm.js (Adam's lobes) and honored by the Lab raw chat.
  await query(`CREATE TABLE IF NOT EXISTS model_settings (
    model TEXT PRIMARY KEY, think BOOLEAN, tools BOOLEAN DEFAULT TRUE, updated_at TIMESTAMPTZ DEFAULT NOW())`);
}

// agent-v11 calls this at the top of EVERY turn (so a Lab model swap is honored
// on the next reply) — but two tunnel round-trips per turn is waste when the bus
// just refreshed. Serve from cache if refreshed within the last 5 s.
let lastRefreshAt = 0;
async function refreshOverrides({ force = false } = {}) {
  if (!force && Date.now() - lastRefreshAt < 5000) return overrides;
  lastRefreshAt = Date.now();
  try { const r = await query('SELECT overrides FROM adam_ops WHERE id = 1'); overrides = r.rows[0]?.overrides || {}; }
  catch { /* keep last */ }
  try { const s = await query('SELECT model, think, tools FROM model_settings'); const m = {}; for (const row of s.rows) m[row.model] = { think: row.think, tools: row.tools }; modelSettings = m; }
  catch { /* keep last */ }
  return overrides;
}
const getOverrides = () => overrides;
// Per-model behavior toggles for the RESOLVED model (think on/off, tools on/off).
const settingsFor = (model) => modelSettings[model] || null;
// The model a lobe should use NOW. An operator override wins over the env
// default; an override explicitly set to null/'' means "no model here" — used to
// pin a lobe to the mini by clearing its cortex model — which is DISTINCT from
// the key being absent (→ fall back to the env default).
function modelFor(lobe, envDefault) {
  if (Object.prototype.hasOwnProperty.call(overrides, lobe)) {
    const v = overrides[lobe];
    return (v === null || v === '') ? null : v;
  }
  return envDefault;
}

// Self-modify an override — Adam adjusting his own loadout (e.g. the render-room
// manager freeing his talker). Updates the in-memory map IMMEDIATELY (so llm.js
// honors it this instant, not on the next 8s poll) AND the DB (so it persists +
// shows in Mission Control). A null/'' value = "no model here".
async function setOverride(key, val) {
  const v = (val === null || val === '') ? null : String(val);
  overrides = { ...overrides, [key]: v };
  try { await query(`UPDATE adam_ops SET overrides = jsonb_set(COALESCE(overrides, '{}'::jsonb), $1, $2::jsonb) WHERE id = 1`, [`{${key}}`, JSON.stringify(v)]); }
  catch { /* best-effort */ }
}
async function clearOverride(key) {
  const next = { ...overrides }; delete next[key]; overrides = next;
  try { await query(`UPDATE adam_ops SET overrides = COALESCE(overrides, '{}'::jsonb) - $1 WHERE id = 1`, [key]); }
  catch { /* best-effort */ }
}

async function loadedOn(base) {
  try { const r = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(3000) }); return (await r.json()).models?.map((m) => m.name) || []; }
  catch { return []; }
}

// Snapshot Adam's live wiring for the mission-control UI.
// Resolved once at boot: the short git commit of the code this process runs (best-effort —
// the VPS gets rsync'd without .git, so it falls back to a deploy stamp or nothing).
const GIT_COMMIT = (() => {
  try { return require('child_process').execSync('git rev-parse --short HEAD', { cwd: __dirname, stdio: ['ignore', 'pipe', 'ignore'], timeout: 3000 }).toString().trim() || null; }
  catch { try { return require('fs').readFileSync(require('path').join(__dirname, '..', 'BUILD'), 'utf8').trim().slice(0, 12) || null; } catch { return null; } }
})();
const PROCESS_STARTED = new Date().toISOString();

async function buildStatus() {
  const cortexUp = cortex.up();
  const resolve = (local, cx) => cortex.resolve(local, cx);
  const artLocal = modelFor('articulate', cfg.ARTICULATE_MODEL), artCortex = modelFor('articulate_cortex', cfg.ARTICULATE_CORTEX_MODEL);
  const reaLocal = modelFor('reason', cfg.REASON_MODEL), reaCortex = modelFor('reason_cortex', cfg.REASON_CORTEX_MODEL);
  const comLocal = modelFor('comprehend', cfg.COMPREHEND_MODEL), comCortex = modelFor('comprehend_cortex', cfg.COMPREHEND_CORTEX_MODEL);
  const art = resolve(artLocal, artCortex), rea = resolve(reaLocal, reaCortex), com = resolve(comLocal, comCortex);

  const [miniLoaded, cortexLoaded] = await Promise.all([
    loadedOn(cfg.OLLAMA_URL),
    (cortexUp && cfg.CORTEX_URL) ? loadedOn(cfg.CORTEX_URL) : Promise.resolve([]),
  ]);

  // Gen cortex (now the RTX 5070 Ti rig's ComfyUI, reached via the mini→rig relay) —
  // a separate service + separate machine from the Ollama LLM cortex (the MBP).
  let comfyUp = false, gpuName = null;
  if (cfg.COMFY_CORTEX_URL) {
    try {
      const r = await fetch(`${cfg.COMFY_CORTEX_URL}/system_stats`, { signal: AbortSignal.timeout(2500) });
      comfyUp = r.ok;
      if (r.ok) { const j = await r.json().catch(() => ({})); gpuName = j.devices?.[0]?.name?.split(':')?.[0]?.replace(/^cuda\d*\s*/i, '').trim() || null; }
    } catch { /* asleep */ }
  }
  const imgKey = modelFor('image_model', reg.DEFAULT_IMAGE);
  const vidKey = modelFor('video_model', reg.DEFAULT_VIDEO);

  // v1.1 lobe view — the same models, re-framed for the conversational engine:
  // frontal (MBP, thinks+speaks) · temporal (mini, senses/memory/voice) · occipital
  // (mini, sight). Swappable via their own override slots (v11_frontal/temporal;
  // occipital reuses the shared `vision` slot). See adam/v11/agent-v11.js.
  const v11Frontal = modelFor('v11_frontal', process.env.ADAM_V11_FRONTAL_MODEL || 'qwen3.6:35b');
  const v11Temporal = modelFor('v11_temporal', process.env.ADAM_V11_TEMPORAL_MODEL || 'gemma4:e4b');

  const goals = await require('./goals').list().catch(() => []);   // his self-set goals (Mission Control governs 'proposed')

  return {
    goals,
    engine: process.env.ADAM_ENGINE === 'v11' ? 'v11' : 'v10',   // which turn engine handles conversations
    version: { name: cfg.VERSION, commit: GIT_COMMIT, since: PROCESS_STARTED },   // what's actually RUNNING (this process)
    cortexUp,
    lobes11: {
      frontal:   { task: 'Think + Speak', model: v11Frontal,  machine: 'cortex', switchable: true },
      temporal:  { task: 'Sense + Voice', model: v11Temporal, machine: 'mini',   switchable: true },
      occipital: { task: 'See',           model: modelFor('vision', cfg.VISION_MODEL), machine: 'mini', switchable: true },
    },
    lobes: {
      articulate: { task: 'Talk', model: art.model, machine: art.onCortex ? 'cortex' : 'mini', localModel: artLocal, cortexModel: artCortex, switchable: true },
      reason:     { task: 'Think', model: rea.model, machine: rea.onCortex ? 'cortex' : 'mini', localModel: reaLocal, cortexModel: reaCortex, switchable: true },
      comprehend: { task: 'Read', model: com.model, machine: com.onCortex ? 'cortex' : 'mini', localModel: comLocal, cortexModel: comCortex, switchable: true },
      vision:     { task: 'See', model: modelFor('vision', cfg.VISION_MODEL), machine: 'mini', switchable: true },
      embed:      { task: 'Remember', model: modelFor('embed', cfg.EMBED_MODEL), machine: 'mini', switchable: false },
    },
    machines: {
      mini:   { label: 'Mac mini', role: 'home',   loaded: miniLoaded },
      cortex: { label: 'MBP M1 Max', role: 'cortex', up: cortexUp, loaded: cortexLoaded },
      rig:    { label: gpuName || 'RTX 5070 Ti', role: 'gen', up: comfyUp },
    },
    // Swappable generation modules (his "hands") — image + video, on the CUDA rig.
    craft: {
      image: { task: 'Image', model: labelFor(reg.IMAGE, imgKey), modelKey: imgKey, machine: comfyUp ? 'rig' : 'mini', switchable: true },
      video: { task: 'Video', model: labelFor(reg.VIDEO, vidKey), modelKey: vidKey, machine: 'rig', up: comfyUp, switchable: true },
    },
    genOptions: { image: reg.IMAGE, video: reg.VIDEO },
    loops: {
      dm: true, reading: true, watchdog: true, consolidate: true, tune: true,
      feed: process.env.ADAM_FEED_ENABLED !== 'false',
      inner: process.env.ADAM_INNER_ENABLED === 'true',
      chess: process.env.ADAM_CHESS_ENABLED === 'true',
      games: process.env.ADAM_GAMES_ENABLED === 'true',
      study: parseInt(process.env.ADAM_STUDY_BOOKS || '0', 10) > 0,
    },
  };
}

// Diff-before-write (audit 2026-09-05: 636,036 UPDATEs of one row, most of them
// identical). updated_at is still touched at least every 5 min as a liveness
// heartbeat for the Lab / for "is Adam up" checks.
let lastStatusJson = null, lastWriteAt = 0;
async function report() {
  try {
    const s = await buildStatus();
    const json = JSON.stringify(s);
    if (json === lastStatusJson && Date.now() - lastWriteAt < 5 * 60 * 1000) return;
    await query('UPDATE adam_ops SET status = $1, updated_at = NOW() WHERE id = 1', [json]);
    lastStatusJson = json; lastWriteAt = Date.now();
  } catch { /* best-effort */ }
}

function start({ log } = {}) {
  ensureSchema().then(refreshOverrides).then(report).catch((e) => log && log(`ops init failed: ${e.message}`));
  const OPS_MS = parseInt(process.env.ADAM_OPS_MS || '30000', 10);   // was 8 s (audit 2026-09-05)
  const t = setInterval(async () => { await refreshOverrides(); await report(); }, OPS_MS);
  if (t.unref) t.unref();
  if (log) log(`operator bus: on (reports live wiring + honors model overrides every ${Math.round(OPS_MS / 1000)}s; status written only on change)`);
}

module.exports = { ensureSchema, refreshOverrides, getOverrides, modelFor, settingsFor, setOverride, clearOverride, start };
