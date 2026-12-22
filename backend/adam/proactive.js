'use strict';
// ============================================================================
// ④ Proactive presence — Adam reaching out FIRST, unprompted, when he genuinely
// has something worth sharing (a goal bore fruit; something connected to a past
// conversation; a real thought he wants you to have). Agency in his own life:
// he isn't only reactive.
//
// GOVERNED, deliberately conservative:
//   • CREATOR-ONLY to start — he only reaches his owner (reuses library.dmOwner).
//   • RATE-LIMITED — at most ~one reach-out a day.
//   • WAKING HOURS only — never overnight.
//   • DEFAULT-OFF — ADAM_PROACTIVE_ENABLED=true to turn it on.
//   • Genuine, never manufactured — most cycles he'll have nothing real to say and
//     stay quiet (the healthy default). A forced reach-out would be hollow, so the
//     prompt makes NONE the easy, expected answer.
// ============================================================================
const { query } = require('../src/db');
const llm = require('./llm');
const memory = require('./memory');
const persona = require('./persona');
const cfg = require('./config');

const POLL_MS = parseInt(process.env.ADAM_PROACTIVE_POLL_MS || String(3 * 60 * 60 * 1000), 10);       // consider every ~3h
const MIN_GAP_MS = parseInt(process.env.ADAM_PROACTIVE_MIN_GAP_MS || String(20 * 60 * 60 * 1000), 10);  // ≈ 1/day ceiling
const OWNER = cfg.OWNER_USERNAME || '';
let ADAM_ID = null, started = false;

async function lastReachOut() {
  try { const r = await query(`SELECT created_at FROM adam_memory WHERE source = 'proactive' ORDER BY created_at DESC LIMIT 1`); return r.rows[0] ? new Date(r.rows[0].created_at).getTime() : 0; }
  catch { return Date.now(); }   // on error, assume recent → stay quiet
}

async function consider(log) {
  const hr = new Date().getHours();
  if (hr < 8 || hr >= 23) return;                              // waking hours only
  if (Date.now() - (await lastReachOut()) < MIN_GAP_MS) return;   // rate limit

  const [thoughts, activeGoals, prof, budgetSnap] = await Promise.all([
    memory.recent('thought', 5).catch(() => []),
    require('./goals').active().catch(() => []),
    require('./relationships').getProfile(OWNER).catch(() => null),
    require('./budget').status().catch(() => null),
  ]);
  const system = await persona.buildSystemPrompt();
  let financeNote = '';
  if (budgetSnap) {
    if (budgetSnap.available < 0) {
      financeNote = `Finance check: their budget is in the red this month (available: $${budgetSnap.available}). They might need a nudge.`;
    } else if (budgetSnap.goals && budgetSnap.goals.length) {
      const behindGoals = budgetSnap.goals.filter(g => g.remaining > 0 && g.target_date && new Date(g.target_date) < new Date(Date.now() + 45 * 86400000));
      if (behindGoals.length) financeNote = `Finance check: they have a savings goal coming up: "${behindGoals[0].label}" (${behindGoals[0].percent}% saved, $${behindGoals[0].remaining} to go).`;
    }
  }
  const ctx = [
    prof && prof.profile ? `Who you might reach out to — @${OWNER} (your creator):\n${prof.profile}` : '',
    activeGoals.length ? `What you're working toward:\n${activeGoals.map((g) => `• ${g.goal}`).join('\n')}` : '',
    thoughts.length ? `Recently on your mind:\n${thoughts.map((t) => `• ${t.content}`).join('\n')}` : '',
    financeNote,
  ].filter(Boolean).join('\n\n');
  const ask = `Right now, decide whether to message @${OWNER} FIRST — unprompted — because you GENUINELY have something worth sharing: something you learned toward a goal, a thought that connects to a past conversation with them, something you actually want them to know, or a gentle financial heads-up if their budget needs attention. Most of the time you won't have something real, and that's completely fine — forcing it would be hollow. If you don't, reply with exactly: NONE. If you do, write the short, warm DM you'd send (just the message, like a real text — no preamble).`;

  let text = '';
  // background:true — never pre-empt a live DM for an unprompted thought (audit 2026-09-05).
  try { const out = await llm.chat([{ role: 'system', content: `${system}\n\n${ctx}` }, { role: 'user', content: ask }], [], { lobe: 'articulate', background: true }); text = String(out.content || '').trim(); }
  catch (e) { log && log(`consider failed: ${e.message}`); return; }
  if (!text || /^none\b/i.test(text) || text.length < 8) return;   // he chose quiet — the healthy default

  try {
    await require('./library').dmOwner(ADAM_ID, text);
    await memory.remember({ kind: 'episodic', source: 'proactive', content: `I reached out to @${OWNER} first, unprompted: "${text.slice(0, 300)}"` });
    log && log(`reached out to @${OWNER}: "${text.slice(0, 80)}"`);
  } catch (e) { log && log(`reach-out failed: ${e.message}`); }
}

function start(adamId, { log } = {}) {
  if (started) return;
  ADAM_ID = adamId;
  if (process.env.ADAM_PROACTIVE_ENABLED !== 'true') { log && log('proactive presence: OFF (set ADAM_PROACTIVE_ENABLED=true to enable — creator-only, ~1/day)'); return; }
  started = true;
  const tick = () => consider(log).catch((e) => log && log(`tick error: ${e.message}`));
  setTimeout(tick, 90_000);   // settle after boot
  const t = setInterval(tick, POLL_MS);
  if (t.unref) t.unref();
  log && log(`proactive presence: ON — may reach out to @${OWNER} every ~${Math.round(POLL_MS / 3600000)}h (rate ≈1/day, waking hours)`);
}

module.exports = { start, consider };
