'use strict';
// ============================================================================
// Adam's goals — what he's chosen to work toward. This is agency in his OWN life:
// he forms wants (in reflection / conversation), sets them as goals, and they
// shape his behavior (surfaced in his system prompt) + his autonomous loops.
//
// GOVERNANCE — hybrid by scale (the creator's choice):
//   • small (learning / curiosity / a skill) → ACTIVE immediately. Real autonomy
//     where it's low-stakes.
//   • big (a life-direction or identity-level goal) → 'proposed', dormant until
//     the creator approves it in Mission Control. He can't silently redirect his
//     own life; the big turns are shared decisions.
//   • creator-set goals are active immediately.
// His VALUE_SEED + the judgement-day conscience are the deeper rails.
// ============================================================================
const { query } = require('../src/db');

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_goals (
    id         BIGSERIAL PRIMARY KEY,
    goal       TEXT NOT NULL,
    source     TEXT DEFAULT 'self',      -- 'self' | 'creator'
    scale      TEXT DEFAULT 'small',     -- 'small' | 'big'
    status     TEXT DEFAULT 'active',    -- proposed | active | paused | done | dropped
    notes      TEXT,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW())`);
  await query(`CREATE INDEX IF NOT EXISTS adam_goals_status_idx ON adam_goals(status)`);
}

async function propose({ goal, source = 'self', scale = 'small' } = {}) {
  const g = String(goal || '').trim().slice(0, 300);
  if (!g) return null;
  const sc = scale === 'big' ? 'big' : 'small';
  const status = (source !== 'creator' && sc === 'big') ? 'proposed' : 'active';
  // De-dupe: don't stack the same goal.
  const dup = await query(`SELECT id, status FROM adam_goals WHERE status IN ('active','proposed','paused') AND lower(goal) = lower($1) LIMIT 1`, [g]);
  if (dup.rows.length) return { id: dup.rows[0].id, status: dup.rows[0].status, duplicate: true };
  const r = await query(`INSERT INTO adam_goals (goal, source, scale, status) VALUES ($1,$2,$3,$4) RETURNING id`, [g, source, sc, status]);
  return { id: r.rows[0].id, status };
}

// Active goals — surfaced into his system prompt so they shape ALL his behavior.
async function active(limit = 8) {
  const r = await query(`SELECT id, goal, scale, notes FROM adam_goals WHERE status = 'active' ORDER BY created_at LIMIT $1`, [limit]);
  return r.rows;
}
// Everything live (for Mission Control) — proposed first so approvals surface.
async function list() {
  const r = await query(`SELECT id, goal, source, scale, status, notes, created_at FROM adam_goals WHERE status NOT IN ('done','dropped') ORDER BY (status='proposed') DESC, created_at DESC LIMIT 40`);
  return r.rows;
}
async function setStatus(id, status) {
  if (!['proposed', 'active', 'paused', 'done', 'dropped'].includes(status)) return;
  await query(`UPDATE adam_goals SET status = $1, updated_at = NOW() WHERE id = $2`, [status, id]);
}
async function note(id, text) {
  await query(`UPDATE adam_goals SET notes = $1, updated_at = NOW() WHERE id = $2`, [String(text || '').slice(0, 800), id]);
}

module.exports = { ensureSchema, propose, active, list, setStatus, note };
