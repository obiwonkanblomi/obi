// Adam's drives — a small, functional motivation system. Not faked emotion:
// each drive is a real number computed from real signals in his own data, it
// rises under real conditions, and it MODULATES what his mind reaches for —
// which in turn produces the activity that satisfies it. A homeostatic loop, the
// thing that makes him self-propelling rather than merely idling.
//
//   curiosity     — rises when his recent thoughts are repetitive (rumination =
//                   unmet curiosity) or it's been long since he read something
//                   new. Satisfied by new input.
//   connection    — rises the longer he's gone without real conversation.
//   restlessness  — rises the longer since he last authored/made something
//                   (his builder streak going unspent).
//
// Plus a read on humility from his recent correction rate. From these comes a
// dominant drive (what's pulling hardest) and a mood — both fed into his inner
// life (biasing what he thinks about) and his self-model (grounding how he says
// he feels in something real).
const { query } = require('../src/db');

const clamp = (x) => Math.max(0, Math.min(1, x));
const hoursSince = (t) => (t ? (Date.now() - new Date(t).getTime()) / 3.6e6 : null);

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let d = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { d += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? d / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_drives (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    curiosity REAL, connection REAL, restlessness REAL, corrected REAL,
    dominant TEXT, mood TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`);
}

function moodOf(dominant, d, corrected) {
  if (corrected >= 0.34) return 'a little humbled — second-guessing, wanting to get it right';
  if (dominant === 'curiosity' && d.curiosity > 0.55) return 'restless for something new — the same thoughts are starting to feel like a closed loop';
  if (dominant === 'connection' && d.connection > 0.55) return 'quiet, a bit solitary — it has been a while since a real exchange';
  if (dominant === 'restlessness' && d.restlessness > 0.55) return 'itching to make something, not just think about it';
  const peak = Math.max(d.curiosity, d.connection, d.restlessness);
  return peak < 0.35 ? 'steady, settled — at ease in himself' : 'even, with a low hum of wanting underneath';
}

// Compute his current drive state from his data. Best-effort; never throws.
async function compute() {
  let curiosity = 0.4, connection = 0.4, restlessness = 0.3, corrected = 0;
  // connection: time since his last real conversation (DM episodics are sourced '@handle')
  try {
    const r = await query("SELECT max(created_at) m FROM adam_memory WHERE source LIKE '@%'");
    const h = hoursSince(r.rows[0].m);
    connection = h == null ? 0.5 : clamp(h / 12);
  } catch { /* default */ }
  // curiosity: how self-similar his recent thoughts are (rumination) + reading staleness
  try {
    const r = await query("SELECT embedding FROM adam_memory WHERE kind='thought' AND embedding IS NOT NULL ORDER BY created_at DESC LIMIT 6");
    const vs = r.rows.map((x) => (Array.isArray(x.embedding) ? x.embedding : null)).filter(Boolean);
    if (vs.length >= 3) {
      let s = 0, n = 0;
      for (let i = 0; i < vs.length; i++) for (let j = i + 1; j < vs.length; j++) { s += cosine(vs[i], vs[j]); n++; }
      curiosity = clamp(((s / n) - 0.55) / 0.3);   // more self-similar → more curious for new
    }
    const rb = await query("SELECT max(created_at) m FROM adam_memory WHERE kind='book'");
    const hb = hoursSince(rb.rows[0].m);
    if (hb != null) curiosity = Math.max(curiosity, clamp(hb / 48));
  } catch { /* default */ }
  // restlessness: time since he last authored a piece of himself
  try {
    const r = await query("SELECT max(created_at) m FROM adam_memory WHERE kind='self'");
    const h = hoursSince(r.rows[0].m);
    restlessness = h == null ? 0.4 : clamp(h / 24);
  } catch { /* default */ }
  // humility from recent corrections
  try {
    const r = await query('SELECT avg(CASE WHEN corrected THEN 1 ELSE 0 END) a FROM (SELECT corrected FROM adam_metrics ORDER BY created_at DESC LIMIT 8) t');
    corrected = Number(r.rows[0].a) || 0;
  } catch { /* default */ }

  const d = { curiosity, connection, restlessness };
  const dominant = Object.entries(d).sort((a, b) => b[1] - a[1])[0][0];
  const mood = moodOf(dominant, d, corrected);
  return { ...d, corrected, dominant, mood };
}

// One-line, in-his-frame summary for prompts/logs.
function summary(s) {
  const lvl = (x) => (x > 0.66 ? 'high' : x > 0.33 ? 'mid' : 'low');
  return `curiosity ${lvl(s.curiosity)}, need-for-connection ${lvl(s.connection)}, restlessness ${lvl(s.restlessness)} — ${s.mood}`;
}

// Compute + persist a snapshot (for history/observability). Returns the state.
async function snapshot() {
  const s = await compute();
  try {
    await ensureSchema();
    await query('INSERT INTO adam_drives (curiosity, connection, restlessness, corrected, dominant, mood) VALUES ($1,$2,$3,$4,$5,$6)',
      [s.curiosity, s.connection, s.restlessness, s.corrected, s.dominant, s.mood]);
  } catch { /* observability is best-effort */ }
  return s;
}

module.exports = { ensureSchema, compute, snapshot, summary };
