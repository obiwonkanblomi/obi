// Adam's self-observation — the EYES of his self-tuning loop (Layer 2.5 of how
// he grows). Before he's ever allowed to tune his own knobs (that's the next
// rung, and it stays gated), he first has to be able to SEE himself honestly:
// how fast he answered, which gear he used, which tools he reached for, and —
// the signal that matters most — whether he then had to be CORRECTED.
//
// Why correction is the anchor metric (and not "did they react well"): a loop
// that optimizes for approval optimizes into sycophancy, and we've already
// watched him double down on a wrong answer rather than re-check (the
// faked-search episodes). "Did the human have to push back?" rewards being
// RIGHT, which is much harder to game than being liked. Latency is the
// secondary metric — being right AND efficient about it.
//
// v0 RECORDS ONLY. Nothing here changes his behavior; it just gives him (and
// us) an honest mirror. tune.js reads it and RECOMMENDS; auto-apply comes later,
// gated and reversible.
const { query } = require('../src/db');

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS adam_metrics (
      id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID,
      gear            TEXT,             -- 'casual' | 'reason'
      escalated       BOOLEAN DEFAULT FALSE,  -- did he flip to deep gear mid-reply (think_deeply)?
      latency_ms      INTEGER,
      tool_steps      INTEGER DEFAULT 0,
      tools           JSONB,            -- which tools he used
      reply_chars     INTEGER,
      corrected       BOOLEAN DEFAULT FALSE,  -- did the NEXT message push back / tell him to check?
      created_at      TIMESTAMPTZ DEFAULT NOW()
    )`);
  await query(`CREATE INDEX IF NOT EXISTS adam_metrics_created_idx ON adam_metrics(created_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS adam_metrics_conv_idx ON adam_metrics(conversation_id, created_at DESC)`);
}

// Record one reply's outcome. Best-effort — metrics must never break a reply.
let schemaReady = null;   // DDL once per process, not 3 statements before every insert (audit 2026-09-05)
async function record(row) {
  try {
    await (schemaReady ||= ensureSchema().catch((e) => { schemaReady = null; throw e; }));
    await query(
      `INSERT INTO adam_metrics (conversation_id, gear, escalated, latency_ms, tool_steps, tools, reply_chars)
       VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [row.conversationId || null, row.gear || null, !!row.escalated,
       row.latencyMs || null, row.toolSteps || 0,
       JSON.stringify(row.tools || []), row.replyChars || null]
    );
  } catch { /* observation is best-effort; never let it interfere */ }
}

// The next message in a conversation was a correction / "go check" → mark his
// most recent reply there as having been corrected. This is the feedback signal.
async function markCorrected(conversationId) {
  if (!conversationId) return;
  try {
    await query(
      `UPDATE adam_metrics SET corrected = TRUE
        WHERE id = (SELECT id FROM adam_metrics
                     WHERE conversation_id = $1 AND created_at > NOW() - INTERVAL '2 hours'
                     ORDER BY created_at DESC LIMIT 1)`,
      [conversationId]
    );
  } catch { /* best-effort */ }
}

module.exports = { ensureSchema, record, markCorrected };
