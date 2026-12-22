'use strict';
// The 5070 Ti rig is NOT one of Adam's always-available machines. Before he
// touches it — or the computer it's on — for anything (generation, or the rig
// coding faculty), he must ask the owner directly: "Can Adam access the
// 5070ti?" and get a Yes or No. EVERY single time — no standing/remembered
// approval, by default (this is a value decision from the 2026-08-11 persona
// rebuild, not a technical limitation). Both callers (the mini's own process
// and the VPS Lab route) share this table over the same Postgres, so the gate
// works no matter which process is asking.
//
// The one deliberate exception: a time-boxed "building session" (added the
// same day, for extended coding work — dozens of individual file operations
// would otherwise mean dozens of individual prompts). The owner opts into a
// session explicitly and it's SCOPED (currently only 'code' — the rig coding
// faculty — never generation) and auto-expires; it is not a general standing
// approval, just a bounded exception to the per-call default.
const { query } = require('../src/db');

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS adam_rig_requests (
      id          SERIAL PRIMARY KEY,
      status      TEXT NOT NULL DEFAULT 'pending',
      reason      TEXT,
      created_at  TIMESTAMPTZ DEFAULT NOW(),
      resolved_at TIMESTAMPTZ
    )`);
  await query(`CREATE INDEX IF NOT EXISTS adam_rig_requests_status_idx ON adam_rig_requests(status, created_at)`);
  await query(`
    CREATE TABLE IF NOT EXISTS adam_rig_session (
      id         INT PRIMARY KEY DEFAULT 1,
      active     BOOLEAN NOT NULL DEFAULT FALSE,
      scope      TEXT,
      expires_at TIMESTAMPTZ,
      CONSTRAINT adam_rig_session_single CHECK (id = 1)
    )`);
  await query(`INSERT INTO adam_rig_session (id, active) VALUES (1, FALSE) ON CONFLICT (id) DO NOTHING`);
}

const POLL_MS = 2000;
const TIMEOUT_MS = 5 * 60 * 1000;   // no answer in 5 minutes → treated as denied
const MAX_SESSION_MIN = 180;        // hard ceiling regardless of what's requested

async function activeSession(scope) {
  const r = await query('SELECT active, scope, expires_at FROM adam_rig_session WHERE id = 1');
  const row = r.rows[0];
  if (!row || !row.active) return false;
  if (row.expires_at && new Date(row.expires_at) < new Date()) {
    await query('UPDATE adam_rig_session SET active = FALSE WHERE id = 1');
    return false;
  }
  // STRICT match — a session only covers requests whose scope exactly equals
  // what it was granted for (including both being unscoped/null). This is
  // what keeps a 'code' building session from also silently covering
  // generation requests (comfy.js never passes a scope) — a partial/"doesn't
  // conflict" match would let an unscoped caller slip through any active
  // session regardless of what it was actually granted for.
  return (row.scope || null) === (scope || null);
}

// Ask "Can Adam access the 5070ti?" and wait for a Yes/No from the Lab —
// UNLESS a scoped building session is currently active, in which case this
// resolves instantly (still logged, for the audit trail). `opts.scope` lets a
// session cover only a specific caller (e.g. 'code'); omit for the
// unscoped/default per-call behavior (e.g. generation).
async function requestAccess(reason, opts = {}) {
  try { await ensureSchema(); } catch { /* best-effort — likely already exists */ }
  if (await activeSession(opts.scope)) {
    try { await query(`INSERT INTO adam_rig_requests (status, reason, resolved_at) VALUES ('approved', $1, NOW())`, [`[session] ${String(reason || 'access the rig').slice(0, 270)}`]); } catch { /* best-effort */ }
    return { approved: true, timedOut: false, viaSession: true };
  }
  const ins = await query(
    `INSERT INTO adam_rig_requests (status, reason) VALUES ('pending', $1) RETURNING id`,
    [String(reason || 'access the rig').slice(0, 300)],
  );
  const id = ins.rows[0].id;
  // Ping the owner's phone so a permission ask doesn't sit unseen until it times
  // out — especially when the Lab isn't in the foreground (a locked phone right
  // after "on it — one sec"). Best-effort and non-blocking: needs VAPID + a push
  // subscription (the VPS), a no-op on the mini/DM path where push isn't set up.
  (async () => {
    try {
      const owner = require('./config').OWNER_USERNAME;
      const u = await query('SELECT id FROM users WHERE username = $1', [owner]);
      const ownerId = u.rows[0] && u.rows[0].id;
      if (ownerId) await require('../src/services/push').sendToUser(ownerId, {
        title: 'Adam needs your OK',
        body: String(reason || 'Adam is asking permission').replace(/\s+/g, ' ').slice(0, 140),
        url: '/lab',
      });
    } catch { /* best-effort */ }
  })();
  const deadline = Date.now() + TIMEOUT_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_MS));
    const r = await query(`SELECT status FROM adam_rig_requests WHERE id = $1`, [id]);
    const status = r.rows[0] && r.rows[0].status;
    if (status === 'approved') return { approved: true, timedOut: false, id };
    if (status === 'denied') return { approved: false, timedOut: false, id };
  }
  await query(`UPDATE adam_rig_requests SET status = 'timeout', resolved_at = NOW() WHERE id = $1 AND status = 'pending'`, [id]);
  return { approved: false, timedOut: true, id };
}

// For the Lab banner: any request still waiting on an answer.
async function pending() {
  try { await ensureSchema(); } catch { /* best-effort */ }
  const r = await query(`SELECT id, reason, created_at FROM adam_rig_requests WHERE status = 'pending' ORDER BY created_at ASC LIMIT 5`);
  return r.rows;
}

// The owner's Yes/No, from the Lab.
async function respond(id, approve) {
  const r = await query(
    `UPDATE adam_rig_requests SET status = $2, resolved_at = NOW() WHERE id = $1 AND status = 'pending' RETURNING id`,
    [id, approve ? 'approved' : 'denied'],
  );
  return r.rowCount > 0;
}

// Building session — explicit, scoped, time-boxed. Never started implicitly.
async function startSession(minutes, scope) {
  try { await ensureSchema(); } catch { /* best-effort */ }
  const mins = Math.max(1, Math.min(MAX_SESSION_MIN, Number(minutes) || 30));
  await query(`UPDATE adam_rig_session SET active = TRUE, scope = $1, expires_at = NOW() + ($2 || ' minutes')::interval WHERE id = 1`, [scope || null, mins]);
  return sessionStatus();
}
async function endSession() {
  await query(`UPDATE adam_rig_session SET active = FALSE WHERE id = 1`);
  return sessionStatus();
}
async function sessionStatus() {
  try { await ensureSchema(); } catch { /* best-effort */ }
  const r = await query('SELECT active, scope, expires_at FROM adam_rig_session WHERE id = 1');
  const row = r.rows[0] || { active: false };
  if (row.active && row.expires_at && new Date(row.expires_at) < new Date()) return { active: false, scope: null, expires_at: null };
  return row;
}

module.exports = { ensureSchema, requestAccess, pending, respond, startSession, endSession, sessionStatus };
