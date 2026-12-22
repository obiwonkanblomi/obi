// Adam's kill-switch. A single source of truth for "stop autonomous work now,"
// checked at the top of every tick loop (inner life, reading, feed, research)
// and the DM loop's engine dispatch. Two paths can flip it, both bypassing the
// LLM entirely — a hardcoded literal-match DM command (dm-loop.js) and the
// admin Lab endpoint (src/routes/lab.js) — because a stuck or misbehaving
// agent shouldn't have to correctly parse "stop" to actually be stopped.
//
// Adam and the Lab UI run as separate OS processes (see adam/ops.js's same
// comment) sharing state only through Postgres, so this polls like ops.js
// does — a pause set from the Lab needs to reach the Adam process on its own,
// not through shared memory.
const { query } = require('../src/db');

let state = { paused: false, reason: null, at: null };

async function ensureSchema() {
  // adam_ops is owned by adam/ops.js, but that module's own ensureSchema() is
  // fire-and-forget from index.js — don't race it. ops.ensureSchema() is
  // idempotent (CREATE TABLE IF NOT EXISTS / INSERT ... ON CONFLICT DO
  // NOTHING), so calling it again here just guarantees the table exists
  // before this module's ALTER TABLE runs, whichever process starts first.
  await require('./ops').ensureSchema();
  await query(`ALTER TABLE adam_ops ADD COLUMN IF NOT EXISTS control JSONB DEFAULT '{"paused":false}'`);
}

async function refresh() {
  try {
    const r = await query('SELECT control FROM adam_ops WHERE id = 1');
    if (r.rows[0]?.control) state = { paused: false, reason: null, at: null, ...r.rows[0].control };
  } catch { /* keep last known state — fail closed on the read, not open */ }
  return state;
}

function isPaused() { return !!state.paused; }
function status() { return { ...state }; }

async function pause(reason = 'manual') {
  state = { paused: true, reason: String(reason || 'manual').slice(0, 200), at: new Date().toISOString() };
  // Flip in-memory first — this process stops dispatching new work immediately
  // even if the DB write below fails (fail safe toward stopping, not away from it).
  try { await query(`UPDATE adam_ops SET control = $1 WHERE id = 1`, [JSON.stringify(state)]); }
  catch { /* best-effort persistence; the in-memory flip already took */ }
  return state;
}

async function resume() {
  state = { paused: false, reason: null, at: null };
  try { await query(`UPDATE adam_ops SET control = $1 WHERE id = 1`, [JSON.stringify(state)]); }
  catch { /* best-effort */ }
  return state;
}

function start({ log } = {}) {
  ensureSchema().then(refresh).catch((e) => log && log(`control init failed: ${e.message}`));
  // Fast enough that a Lab-issued pause reaches this process within one tick
  // of nearly every loop (inner ~8min, reading ~30min, feed/DM much faster).
  const t = setInterval(refresh, parseInt(process.env.ADAM_CONTROL_MS || '15000', 10));   // was 5 s (audit 2026-09-05)
  if (t.unref) t.unref();
  if (log) log('control: on (kill-switch armed — polls adam_ops.control every 15s)');
}

module.exports = { ensureSchema, refresh, isPaused, status, pause, resume, start };
