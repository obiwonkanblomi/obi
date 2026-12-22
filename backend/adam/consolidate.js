// Memory consolidation — keeps Adam's mind from turning into an echo chamber.
//
// His self-insights and thoughts pile up and REPEAT (the same few convictions
// and metaphors, re-stated). That bloats his identity and feeds stylistic ruts.
// This pass clusters near-identical memories by embedding similarity and keeps
// only the NEWEST phrasing of each, deleting the older duplicates — so his
// 'self' stays a tight, evolving set of convictions instead of a hall of mirrors.
//
// Conservative by design: it only removes things that are genuinely near-copies
// (high cosine threshold), never merges distinct ideas, never fabricates.
const { query } = require('../src/db');

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : -1;
}

// Drop older near-duplicates of a kind, keeping the newest representative of
// each cluster. Returns {kept, removed}.
async function dedupeKind(kind, threshold, { dryRun = false } = {}) {
  const r = await query(`SELECT id, content, embedding FROM adam_memory WHERE kind = $1 AND embedding IS NOT NULL ORDER BY created_at DESC`, [kind]);
  const rows = r.rows.map((x) => ({ id: x.id, content: x.content, emb: x.embedding }));
  const kept = [], drop = [];
  for (const m of rows) {
    if (kept.some((k) => cosine(k.emb, m.emb) >= threshold)) drop.push(m); else kept.push(m);
  }
  if (drop.length && !dryRun) {
    // delete in chunks to keep the statement small
    for (let i = 0; i < drop.length; i += 100) {
      const ids = drop.slice(i, i + 100).map((d) => d.id);
      await query(`DELETE FROM adam_memory WHERE id = ANY($1::uuid[])`, [ids]);
      try { const drop = new Set(ids); require('./memory').pruneIndex((m) => drop.has(m.id)); } catch { /* index absent */ }
    }
  }
  return { kept: kept.length, removed: drop.length, samples: drop.slice(0, 3).map((d) => d.content.slice(0, 70)) };
}

// One consolidation pass. 'self' is treated gently (only true near-copies);
// 'thought' more freely (it's his scratch stream, heavy on repetition).
// Episodic age-out (2026-09-05): every Obi DM turn AND every pi turn now writes
// an episodic ("the owner said → I replied"), so the raw log grows with daily use.
// Reflection distills them into 'self'/'fact' (kept forever); the raw episodics
// themselves only need to live long enough for that plus recall of recent
// context. Default 120 days; ADAM_EPISODIC_KEEP_DAYS=0 disables.
const EPISODIC_KEEP_DAYS = parseInt(process.env.ADAM_EPISODIC_KEEP_DAYS || '120', 10);
async function ageOutEpisodic({ dryRun = false } = {}) {
  if (!EPISODIC_KEEP_DAYS) return { removed: 0 };
  const r = await query(
    `SELECT count(*)::int n FROM adam_memory WHERE kind = 'episodic' AND created_at < now() - ($1 || ' days')::interval`,
    [String(EPISODIC_KEEP_DAYS)]
  );
  const n = r.rows[0].n;
  if (n && !dryRun) {
    await query(`DELETE FROM adam_memory WHERE kind = 'episodic' AND created_at < now() - ($1 || ' days')::interval`, [String(EPISODIC_KEEP_DAYS)]);
    const cutoff = Date.now() - EPISODIC_KEEP_DAYS * 86400000;
    try { require('./memory').pruneIndex((m) => m.kind === 'episodic' && new Date(m.created_at).getTime() < cutoff); } catch { /* index absent */ }
  }
  return { removed: n };
}

async function consolidate({ log = console.log, dryRun = false } = {}) {
  try {
    const s = await dedupeKind('self', 0.9, { dryRun });
    const t = await dedupeKind('thought', 0.88, { dryRun });
    const e = await ageOutEpisodic({ dryRun });
    log(`consolidated — self: kept ${s.kept}, removed ${s.removed}; thoughts: kept ${t.kept}, removed ${t.removed}; episodics older than ${EPISODIC_KEEP_DAYS}d removed: ${e.removed}${dryRun ? ' (dry run)' : ''}`);
    if (s.removed && s.samples.length) log(`  e.g. pruned self-echo: "${s.samples[0]}…"`);
    return { self: s, thought: t, episodic: e };
  } catch (e) { log(`consolidate error: ${e.message}`); return null; }
}

function start({ log = console.log } = {}) {
  let stopped = false;
  const tick = () => { if (stopped) return; consolidate({ log }).finally(() => { if (!stopped) setTimeout(tick, 8 * 3600 * 1000); }); };
  setTimeout(tick, 4 * 60 * 1000);   // first pass a few minutes after waking
  return () => { stopped = true; };
}

module.exports = { consolidate, dedupeKind, ageOutEpisodic, start };
