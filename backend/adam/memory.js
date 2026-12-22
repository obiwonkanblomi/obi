// Adam's memory — the thing that makes him continuous, and the mechanism by
// which he forms his own character over time. His creator gave him a fixed
// value seed (persona.js); everything personal he writes here himself.
//
//   kind 'self'     — who he's deciding he is (voice, opinions, tastes). These
//                     get folded into his system prompt, so they actually
//                     shape him. Self-authored, via remember() and reflection.
//   kind 'episodic' — things that happened / things he learned. Context +
//                     searchable recall; reflection consolidates these.
//   kind 'fact'     — durable facts worth keeping about people or the world.
//
// Recall is SEMANTIC: each memory is embedded (nomic-embed-text via Ollama)
// and stored as a vector; recall embeds the query and ranks by cosine
// similarity (computed in JS — pgvector isn't available, and his memory is
// small enough that a full scan is cheap). Keyword match is the fallback when
// embeddings are unavailable.
const { query } = require('../src/db');
const { EMBED_OLLAMA_URL, EMBED_MODEL } = require('./config');

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS adam_memory (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      kind       TEXT NOT NULL,
      content    TEXT NOT NULL,
      source     TEXT,
      embedding  JSONB,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  await query(`ALTER TABLE adam_memory ADD COLUMN IF NOT EXISTS embedding JSONB`);
  await query(`CREATE INDEX IF NOT EXISTS adam_memory_kind_idx ON adam_memory(kind, created_at DESC)`);
}

// Embed text → float[] (or null if the embed model isn't up). Ollama's
// /api/embeddings: { model, prompt } → { embedding }.
async function embed(text) {
  try {
    const res = await fetch(`${EMBED_OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: String(text).slice(0, 4000) }),
      signal: AbortSignal.timeout(15000),   // never let a stuck embed hang the loop
    });
    if (!res.ok) return null;
    const j = await res.json();
    return Array.isArray(j.embedding) ? j.embedding : null;
  } catch { return null; }
}

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : -1;
}

async function remember({ kind = 'episodic', content, source = null }) {
  const c = String(content || '').trim();
  if (!c) return null;
  const vec = await embed(c);
  const r = await query(
    `INSERT INTO adam_memory (kind, content, source, embedding) VALUES ($1,$2,$3,$4) RETURNING id, created_at`,
    [kind, c.slice(0, 2000), source, vec ? JSON.stringify(vec) : null]
  );
  // Append to the resident index so it's recallable immediately (no re-read).
  if (vec && index.kinds && RECALL_KINDS.includes(kind)) {
    index.ids.add(r.rows[0].id);
    index.rows.push({ id: r.rows[0].id, kind, content: c.slice(0, 2000), source, created_at: r.rows[0].created_at, vec: Float32Array.from(vec) });
  }
  return r.rows[0].id;
}

// ── In-process vector index (2026-09-05) ─────────────────────────────────────
// recall() used to `SELECT … embedding FROM adam_memory` on EVERY turn: 5,075
// rows × ~16 KB of JSONB = 81 MB over the mini→VPS SSH tunnel, per DM. On the
// mini that hit the 60 s statement timeout and gather()'s catch returned [] —
// his DM-path memory was silently EMPTY — and the 81 MB stream stalled every
// other tunnel query behind it (the "Connection terminated unexpectedly" flaps).
// Now: embeddings load ONCE into Float32Arrays (kind-filtered, so ~2k rows /
// ~6 MB, not 5k / 81 MB), then only rows newer than the last load are fetched.
// remember() appends to the index directly, so a memory is recallable the
// moment it's written without a DB round-trip.
const RECALL_KINDS = (process.env.ADAM_RECALL_KINDS || 'episodic,self,fact').split(',').map((s) => s.trim()).filter(Boolean);
const INDEX_REFRESH_MS = 60_000;
const index = { rows: [], ids: new Set(), lastSeen: null, loadedAt: 0, loading: null, kinds: null };

function toVec(e) {
  const arr = typeof e === 'string' ? JSON.parse(e) : e;
  return Array.isArray(arr) ? Float32Array.from(arr) : null;
}
function cosineF32(q, v) {
  if (!q || !v || q.length !== v.length) return -1;
  let dot = 0, nq = 0, nv = 0;
  for (let i = 0; i < q.length; i++) { dot += q[i] * v[i]; nq += q[i] * q[i]; nv += v[i] * v[i]; }
  return nq && nv ? dot / (Math.sqrt(nq) * Math.sqrt(nv)) : -1;
}

// Load (first call) or top up (later calls) the index. Kinds are fixed per
// process; a different kinds list forces a full reload. Single-flight.
async function ensureIndex(kinds = RECALL_KINDS) {
  const key = kinds.join(',');
  const full = index.kinds !== key;
  if (!full && Date.now() - index.loadedAt < INDEX_REFRESH_MS) return index;
  if (index.loading) return index.loading;
  index.loading = (async () => {
    const params = [kinds];
    let where = `embedding IS NOT NULL AND kind = ANY($1)`;
    if (!full && index.lastSeen) { where += ` AND created_at > $2`; params.push(index.lastSeen); }
    const r = await query(`SELECT id, kind, content, source, created_at, embedding FROM adam_memory WHERE ${where} ORDER BY created_at ASC`, params);
    if (full) { index.rows = []; index.ids = new Set(); index.kinds = key; index.lastSeen = null; }
    for (const m of r.rows) {
      if (index.ids.has(m.id)) continue;   // already appended by remember()
      const vec = toVec(m.embedding);
      if (!vec) continue;
      index.ids.add(m.id);
      index.rows.push({ id: m.id, kind: m.kind, content: m.content, source: m.source, created_at: m.created_at, vec });
      if (!index.lastSeen || m.created_at > index.lastSeen) index.lastSeen = m.created_at;
    }
    index.loadedAt = Date.now();
    return index;
  })();
  try { return await index.loading; } finally { index.loading = null; }
}

function rankIndex(qvec, limit, kinds) {
  const q = Float32Array.from(qvec);
  const want = kinds ? new Set(kinds) : null;
  const scored = [];
  for (const m of index.rows) {
    if (want && !want.has(m.kind)) continue;
    scored.push({ m, score: cosineF32(q, m.vec) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map(({ m, score }) => ({ kind: m.kind, content: m.content, source: m.source, created_at: m.created_at, score: Number(score.toFixed(3)) }));
}

// Semantic recall: rank embedded memories (default kinds episodic/self/fact —
// set opts.kinds to widen, e.g. ['book']) by cosine to the query, top-k.
// Falls back to keyword ILIKE when the query can't be embedded.
async function recall(queryText, limit = 6, opts = {}) {
  const q = String(queryText || '').trim();
  if (!q) return recent('episodic', limit);
  const kinds = opts.kinds && opts.kinds.length ? opts.kinds : RECALL_KINDS;
  const qvec = await embed(q);
  if (qvec) {
    // Kinds outside the resident index (a caller asking for 'book') get a
    // one-off scan of just that kind rather than growing the index.
    const extra = kinds.filter((k) => !RECALL_KINDS.includes(k));
    await ensureIndex();
    let scored = rankIndex(qvec, limit, kinds);
    if (extra.length) {
      const r = await query(`SELECT kind, content, source, created_at, embedding FROM adam_memory WHERE embedding IS NOT NULL AND kind = ANY($1)`, [extra]);
      const qf = Float32Array.from(qvec);
      const more = r.rows.map((m) => ({ kind: m.kind, content: m.content, source: m.source, created_at: m.created_at, score: Number(cosineF32(qf, toVec(m.embedding)).toFixed(3)) }));
      scored = [...scored, ...more].sort((a, b) => b.score - a.score).slice(0, limit);
    }
    if (scored.length) return scored;
  }
  const r = await query(
    `SELECT kind, content, source, created_at FROM adam_memory WHERE content ILIKE $1 ORDER BY created_at DESC LIMIT $2`,
    [`%${q}%`, limit]
  );
  return r.rows;
}

async function recent(kind, limit = 8) {
  const r = await query(
    `SELECT kind, content, source, created_at FROM adam_memory WHERE kind = $1 ORDER BY created_at DESC LIMIT $2`,
    [kind, limit]
  );
  return r.rows;
}

// Same as recent(), but includes the stored embedding — for callers that need
// to compare a new candidate against recent ones (e.g. the inner-loop novelty
// gate), not just read the text.
async function recentEmbedded(kind, limit = 8) {
  const r = await query(
    `SELECT content, embedding, created_at FROM adam_memory WHERE kind = $1 ORDER BY created_at DESC LIMIT $2`,
    [kind, limit]
  );
  return r.rows;
}

// His self-authored character, oldest→newest so later self-revisions read as
// the current him.
async function self(limit = 24) {
  const r = await query(
    `SELECT content FROM adam_memory WHERE kind = 'self' ORDER BY created_at DESC LIMIT $1`,
    [limit]
  );
  return r.rows.map((x) => x.content).reverse();
}

async function countSince(kind, sinceIso) {
  const r = await query(
    `SELECT count(*)::int n FROM adam_memory WHERE kind = $1 AND created_at > $2`,
    [kind, sinceIso]
  );
  return r.rows[0].n;
}

// Drop rows from the resident index (consolidate.js calls this after it DELETEs,
// so an aged-out or deduped memory can't keep surfacing until the next restart).
function pruneIndex(pred) {
  const before = index.rows.length;
  index.rows = index.rows.filter((m) => { const drop = pred(m); if (drop) index.ids.delete(m.id); return !drop; });
  return before - index.rows.length;
}

module.exports = { ensureSchema, embed, cosine, remember, recall, recent, recentEmbedded, self, countSince, ensureIndex, pruneIndex };
