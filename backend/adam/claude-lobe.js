'use strict';
// Claude as Adam's depth lobe — a high-quality reasoning resource he can reach
// for when local models aren't enough. Budget-gated so it doesn't run away.
//
// Design: Claude never IS Adam. It produces SUBSTANCE (the considered reasoning,
// the key insight, the honest answer) that Adam's own voice lobe then speaks in
// his warmth and register. Identity lives in Adam's memories + persona; Claude
// contributes the depth of thought, not the personality.
//
// Usage:
//   const claude = require('./claude-lobe');
//   const substance = await claude.think({ context, question, tone });
//   // → a few plain sentences Adam's speak() step can voice
//
// The caller (agent-v11.js) always passes the result through deEssay + speak(),
// so the output is Adam's voice regardless of Claude's phrasing.

const Anthropic = require('@anthropic-ai/sdk');
const { query } = require('../src/db');

const DAILY_BUDGET = parseInt(process.env.ADAM_CLAUDE_DAILY_CALLS || '20', 10);
const MODEL = process.env.ADAM_CLAUDE_MODEL || 'claude-sonnet-4-6';
const TIMEOUT_MS = 30000;

let client;
function getClient() {
  if (!client) client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  return client;
}

// ── Budget tracking ──────────────────────────────────────────────────────────

let schemaReady = null;   // DDL once per process (audit 2026-09-05)
async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_claude_calls (
    id         SERIAL PRIMARY KEY,
    call_date  DATE NOT NULL DEFAULT CURRENT_DATE,
    purpose    TEXT,
    input_tok  INT,
    output_tok INT,
    created_at TIMESTAMPTZ DEFAULT NOW()
  )`);
  await query(`CREATE INDEX IF NOT EXISTS adam_claude_calls_date_idx ON adam_claude_calls(call_date)`);
}

async function callsToday() {
  try {
    await (schemaReady ||= ensureSchema().catch((e) => { schemaReady = null; throw e; }));
    const r = await query("SELECT COUNT(*) n FROM adam_claude_calls WHERE call_date = CURRENT_DATE");
    return parseInt(r.rows[0].n, 10);
  } catch { return 0; }
}

async function logCall(purpose, inputTok, outputTok) {
  try {
    await (schemaReady ||= ensureSchema().catch((e) => { schemaReady = null; throw e; }));
    await query('INSERT INTO adam_claude_calls (purpose, input_tok, output_tok) VALUES ($1,$2,$3)',
      [purpose || null, inputTok || 0, outputTok || 0]);
  } catch { /* observability is best-effort */ }
}

// ── Core call ────────────────────────────────────────────────────────────────

// context  — Adam's assembled context: persona excerpt + gathered memories/facts
// question — the specific thing to reason about
// tone     — 'warm' | 'analytical' | 'honest' (shapes the substance brief)
// purpose  — label for the call log (e.g. 'dm_deep', 'inner_oracle', 'code_reason')
async function think({ context = '', question = '', tone = 'warm', purpose = 'dm_deep' } = {}) {
  if (!process.env.ANTHROPIC_API_KEY) return null;

  const today = await callsToday();
  if (today >= DAILY_BUDGET) return null;   // budget exhausted — fall back to local

  const brief = tone === 'analytical'
    ? 'You are producing REASONING SUBSTANCE — the considered insight, the key point, the honest assessment — for another system that will voice it in warm, human prose. Be precise and complete. Output ONLY the substance: a few plain sentences. No preamble, no labels, no meta-commentary.'
    : tone === 'honest'
    ? 'You are producing REASONING SUBSTANCE that will be delivered honestly in a warm voice. Prioritize accuracy over comfort. Output ONLY the substance: a few plain sentences. No preamble, no labels.'
    : 'You are producing REASONING SUBSTANCE — the thoughtful, considered core of an answer — for another system that speaks it in a warm, conversational voice. Output ONLY the substance: a few plain sentences. No preamble, no labels, no meta-commentary.';

  const messages = [
    { role: 'user', content: (context ? `CONTEXT:\n${context.slice(0, 2000)}\n\n` : '') + `QUESTION/TASK:\n${question.slice(0, 800)}` },
  ];

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const resp = await getClient().messages.create({
      model: MODEL, max_tokens: 512,
      system: brief,
      messages,
    }, { signal: controller.signal }).finally(() => clearTimeout(timer));

    const text = (resp.content[0]?.text || '').trim();
    await logCall(purpose, resp.usage?.input_tokens, resp.usage?.output_tokens);
    return text || null;
  } catch (e) {
    if (e.name === 'AbortError') return null;   // timeout — fall back silently
    return null;
  }
}

// Convenience: quick budget status for ops/reporting.
async function status() {
  const used = await callsToday();
  return { used, budget: DAILY_BUDGET, remaining: Math.max(0, DAILY_BUDGET - used), model: MODEL };
}

module.exports = { think, status, callsToday };
