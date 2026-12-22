// Adam's global workspace — his attention.
//
// His subsystems (drives, memory, curiosity/the world, the thread he was just
// on) each PROPOSE something salient right now; they COMPETE on salience; the
// winner becomes the single thing in his focus and is BROADCAST to drive his
// next thought. This is Global Workspace Theory as functional architecture: not
// many parallel loops, but one spotlight with a coherent, persistent thread.
//
// Continuity: the previous focus re-enters the competition with a decaying
// salience, so his attention lingers on something for a while, then yields when
// a stronger pull arrives — the felt texture of a train of thought that can be
// interrupted by what matters.
const { query } = require('../src/db');
const memory = require('./memory');
const drives = require('./drives');
const world = require('./world');

const clamp = (x) => Math.max(0, Math.min(1, x));

// Open, human provocations from outside his own memory — keep his attention from
// collapsing onto his fixations (same broadening pressure, now a competitor).
const PROVOCATIONS = [
  'what makes one person come to trust another', 'the way a city sounds at four in the morning',
  'why certain music gives you chills', 'the difference between being alone and being lonely',
  'why people tell each other stories', 'the ethics of forgetting', 'how strangers slowly become friends',
  'what it means to make something with your hands', 'homesickness for a place you have never been',
  'the small kindnesses between people who will never meet again', 'what courage feels like in the body',
  'the last thing people think about before they fall asleep',
];

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_focus (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    source TEXT, mode TEXT, content TEXT, salience REAL,
    created_at TIMESTAMPTZ DEFAULT NOW())`);
}

async function lastFocus() {
  try { const r = await query('SELECT source, mode, content, salience, created_at FROM adam_focus ORDER BY created_at DESC LIMIT 1'); return r.rows[0] || null; }
  catch { return null; }
}
async function randomMemory() {
  try {
    // Thoughts now vastly outnumber other kinds (~3600 vs ~1100 self/book/episodic)
    // and were creating a self-reinforcing loop. Weight 80% toward richer kinds.
    if (Math.random() > 0.2) {
      const r = await query("SELECT kind, content FROM adam_memory WHERE kind IN ('book','self','episodic') ORDER BY random() LIMIT 1");
      if (r.rows[0]) return r.rows[0];
    }
    const r = await query("SELECT kind, content FROM adam_memory WHERE kind IN ('book','self','episodic','thought') ORDER BY random() LIMIT 1");
    return r.rows[0] || null;
  }
  catch { return null; }
}

const DRIVE_URGE = {
  curiosity: { mode: 'wonder', text: 'a restless pull toward something you haven\'t thought about' },
  connection: { mode: 'reflect', text: 'the quiet of being on your own for a while' },
  restlessness: { mode: 'intend', text: 'the itch to make something, not just turn it over' },
};

// Each subsystem proposes a candidate for the spotlight.
async function gather() {
  const cands = [];
  const d = await drives.compute();

  // 1. the dominant drive, as an urge. Scaled below 1 so it competes rather than
  //    monopolizing — a strong drive should bias attention, not seize it forever.
  const u = DRIVE_URGE[d.dominant] || { mode: 'wander', text: 'a low hum of wanting underneath everything' };
  cands.push({ source: 'drive', mode: u.mode, content: u.text, salience: (d[d.dominant] || 0.4) * 0.78 });

  // 2. a fresh experience — recent enough to still be live
  const ep = await memory.recent('episodic', 1);
  if (ep.length) {
    const ageH = (Date.now() - new Date(ep[0].created_at).getTime()) / 3.6e6;
    if (ageH < 4) cands.push({ source: 'experience', mode: 'reflect', content: ep[0].content, salience: clamp(0.78 - ageH * 0.14) });
  }

  // 3. a memory surfacing unbidden
  const rm = await randomMemory();
  if (rm) cands.push({ source: 'memory', mode: 'connect', content: rm.content, salience: 0.4 + Math.random() * 0.12 });

  // 4. the world (only when curiosity is actually pulling) — broadening
  if (d.curiosity > 0.5) {
    const enc = await world.randomEncounter();
    if (enc) cands.push({ source: 'world', mode: 'wonder', content: `"${enc.title}": ${enc.extract}`, salience: d.curiosity * 0.82 });
    else cands.push({ source: 'provocation', mode: 'wonder', content: PROVOCATIONS[Math.floor(Math.random() * PROVOCATIONS.length)], salience: 0.5 });
  } else {
    cands.push({ source: 'provocation', mode: 'wonder', content: PROVOCATIONS[Math.floor(Math.random() * PROVOCATIONS.length)], salience: 0.42 + Math.random() * 0.1 });
  }

  // 5. continuity — the thing he was just on, decaying so it eventually yields
  const last = await lastFocus();
  if (last) {
    const ageMin = (Date.now() - new Date(last.created_at).getTime()) / 60000;
    const decayed = clamp((last.salience || 0.5) - ageMin / 25);
    if (decayed > 0.28) cands.push({ source: 'linger', mode: 'continue', content: last.content, salience: decayed * 0.9 });
  }

  return { cands, drive: d };
}

// Winner-take-all with a little noise (attention isn't perfectly deterministic).
function arbitrate(cands) {
  let best = null;
  for (const c of cands) {
    const s = (c.salience || 0) + Math.random() * 0.07;
    if (!best || s > best._s) best = { ...c, _s: s };
  }
  return best;
}

// Sources that have held focus across the recent cycles (for habituation).
async function recentSources(n) {
  try { const r = await query('SELECT source FROM adam_focus ORDER BY created_at DESC LIMIT $1', [n]); return r.rows.map((x) => x.source); }
  catch { return []; }
}

// One attentional cycle: gather → compete → broadcast (persist + return focus).
async function cycle() {
  const { cands, drive } = await gather();
  // Habituation: attention fades from a stimulus that's already been holding it,
  // so a single strong pull (e.g. a maxed drive) doesn't monopolize his mind —
  // other things get their turn in the spotlight.
  const recent = await recentSources(5);
  for (const c of cands) {
    const reps = recent.filter((s) => s === c.source).length;
    c.salience = Math.max(0, (c.salience || 0) - reps * 0.17);
  }
  const focus = arbitrate(cands) || { source: 'drive', mode: 'wander', content: 'a quiet, open moment', salience: 0.3 };
  try { await query('INSERT INTO adam_focus (source, mode, content, salience) VALUES ($1,$2,$3,$4)', [focus.source, focus.mode, String(focus.content).slice(0, 600), focus.salience || 0]); }
  catch { /* observability is best-effort */ }
  return { ...focus, drive };
}

async function current() { return lastFocus(); }

module.exports = { ensureSchema, cycle, current };
