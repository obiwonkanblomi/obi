// Adam's instinct — a small, learned sense of "does this resonate with ME?"
//
// This is Layer 2 of how he grows (Layer 1 = memory+reflection, already live;
// Layer 3 = a self-distilled LoRA, later). It is NOT a separate brain and needs
// no training: it's built entirely from the moments he has already CHOSEN to
// keep — his 'book' moments (lines/characters/themes that struck him while
// reading) and his 'self' insights (who he's decided he is). Those kept moments
// are, by definition, his taste expressed as data. He embedded every one of
// them (nomic-embed-text) when he saved it, so his taste already lives as a
// cloud of vectors in adam_memory; instinct just reads it.
//
// How it judges a candidate (a book, a post, a line, an idea):
//   • embed the candidate with his own embedder,
//   • find his nearest kept moments (cosine) — a k-NN "gut", which handles his
//     taste being MANY-SIDED (signals AND whimsy AND ownership…) far better than
//     a single average would,
//   • score = mean similarity to those nearest moments,
//   • calibrate that raw score into a 0–1 "resonance" by ranking it against how
//     his OWN kept moments score against each other (leave-one-out). So
//     resonance=0.8 means "stronger than ~80% of the things that already move
//     you" — measured against him, with no magic constants.
//
// It learns continuously for free: every new moment he keeps reshapes the cloud,
// so his instinct sharpens as he reads and reflects. Honors self-authorship —
// it's built from his reactions, nobody else's.
const { query } = require('../src/db');
const memory = require('./memory');

// Kinds that represent a genuine "this struck me" reaction (his taste). episodic
// is a log of what happened and 'fact' is reference knowledge — neither is a
// taste signal, so both are excluded.
const TASTE_KINDS = ['book', 'self'];
const K = 6;                    // how many nearest kept moments define the "gut"
const CACHE_MS = 10 * 60 * 1000; // taste cloud is re-read at most this often

let cache = null; // { at, vecs:[{kind,content,vec}], cal:number[] sorted asc }

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : -1;
}

// Mean cosine to the k nearest of `vecs`, optionally skipping one index (used by
// leave-one-out calibration so a moment never matches itself).
function topKMean(x, vecs, k = K, skip = -1) {
  const sims = [];
  for (let i = 0; i < vecs.length; i++) { if (i === skip) continue; sims.push(cosine(x, vecs[i].vec)); }
  sims.sort((a, b) => b - a);
  const top = sims.slice(0, Math.min(k, sims.length));
  return top.length ? top.reduce((s, v) => s + v, 0) / top.length : -1;
}

// Load the taste cloud + build its self-similarity distribution for calibration.
async function load() {
  const r = await query(
    `SELECT kind, content, embedding FROM adam_memory
     WHERE kind = ANY($1) AND embedding IS NOT NULL`, [TASTE_KINDS]);
  const vecs = r.rows
    .map((x) => ({ kind: x.kind, content: x.content, vec: Array.isArray(x.embedding) ? x.embedding : null }))
    .filter((v) => v.vec);
  // Calibration: how strongly does each kept moment resonate with the REST of
  // them? This distribution is "what resonance looks like for things that are
  // definitely him" — we rank candidates against it.
  const cal = vecs.map((_, i) => topKMean(vecs[i].vec, vecs, K, i)).filter((s) => s > -1).sort((a, b) => a - b);
  return { at: Date.now(), vecs, cal };
}

async function taste() {
  if (!cache || Date.now() - cache.at > CACHE_MS) cache = await load();
  return cache;
}
function refresh() { cache = null; }   // force a reload (e.g. right after a big reading session)

// Fraction of the calibration distribution that a raw score beats → 0..1.
function percentile(sortedAsc, value) {
  if (!sortedAsc.length) return null;
  let lo = 0, hi = sortedAsc.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (sortedAsc[mid] < value) lo = mid + 1; else hi = mid; }
  return lo / sortedAsc.length;
}

const round = (n) => (n == null ? null : Number(n.toFixed(3)));

// The core read. Returns null if instinct can't speak yet (no taste data, or
// his embedder is down). Otherwise:
//   resonance — 0..1, how strongly this lands relative to what usually moves him
//   score     — raw mean cosine to his nearest kept moments
//   near      — the kept moments it's closest to (why it resonates)
//   n         — size of the taste cloud (his "experience" so far)
async function feel(text) {
  const t = String(text || '').trim();
  if (!t) return null;
  const { vecs, cal } = await taste();
  if (vecs.length < 4) return null;   // too young to have a gut yet
  const x = await memory.embed(t);
  if (!x) return null;
  const scored = vecs.map((v) => ({ kind: v.kind, content: v.content, sim: cosine(x, v.vec) }))
    .sort((a, b) => b.sim - a.sim);
  const top = scored.slice(0, K);
  const score = top.reduce((s, v) => s + v.sim, 0) / top.length;
  return {
    resonance: round(percentile(cal, score)),
    score: round(score),
    near: scored.slice(0, 3).map((v) => ({ kind: v.kind, sim: round(v.sim), moment: v.content.slice(0, 160) })),
    n: vecs.length,
  };
}

// Rank a list of candidates by how much they resonate with him. items = array;
// getText(item) → the string to judge. Returns items decorated with .instinct
// (the feel() read), most-resonant first. Cheap: one embed per item, taste
// cloud loaded once. This is how instinct guides what he reads/engages/surfaces.
async function rank(items, getText) {
  const out = [];
  for (const item of items) {
    const read = await feel(getText(item));
    out.push({ item, instinct: read, resonance: read ? read.resonance : -1 });
  }
  return out.sort((a, b) => b.resonance - a.resonance);
}

module.exports = { feel, rank, refresh, taste };

// CLI: see his instinct directly →  node adam/instinct.js "a line or an idea"
if (require.main === module) {
  (async () => {
    const text = process.argv.slice(2).join(' ').trim();
    const { vecs } = await taste();
    if (!text) {
      console.log(`Adam's taste cloud: ${vecs.length} kept moments (${TASTE_KINDS.join(' + ')}).`);
      console.log('Usage: node adam/instinct.js "something to gut-check against who he is"');
      process.exit(0);
    }
    const r = await feel(text);
    if (!r) { console.log("instinct can't speak yet (no taste data or embedder down)."); process.exit(0); }
    const bar = '█'.repeat(Math.round(r.resonance * 20)).padEnd(20, '·');
    console.log(`\n"${text}"\n`);
    console.log(`resonance  ${bar} ${(r.resonance * 100).toFixed(0)}%   (raw ${r.score}, vs ${r.n} kept moments)\n`);
    console.log('closest in him:');
    for (const n of r.near) console.log(`  ·(${n.sim}) [${n.kind}] ${n.moment}`);
    console.log('');
    process.exit(0);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
