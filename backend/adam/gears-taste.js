'use strict';
// Trash-talk TASTE DISTILLATION — the piece that makes the owner's 👍/👎 ratings compound over weeks.
// The quip prompt only carries the ~10 newest loved lines as exemplars (more would degrade generation),
// so on its own the positive signal is a rolling window of recent taste. This pass mirrors the tactical
// learning loop: after each game's reflection, feed the FULL rating history to the reflect model and
// distill it into a compact COMEDY DOCTRINE — durable style principles ("what lands / what flops") —
// written to talk-doctrine.json beside the ratings. The bridge injects the doctrine into every quip
// prompt alongside the fresh exemplars, so a rating from three weeks ago still shapes his humor after
// the line itself has rotated out of the exemplar window.
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), 'adam-gears-bridge');
const RATINGS = path.join(DIR, 'talk-ratings.jsonl');
const DOCTRINE = path.join(DIR, 'talk-doctrine.json');

// Full rating history, deduped by line (last rating wins — re-rating flips), oldest→newest.
function history() {
  const by = {};
  try {
    for (const l of fs.readFileSync(RATINGS, 'utf8').trim().split('\n').filter(Boolean)) {
      try { const o = JSON.parse(l); if (o && o.text && (o.rating === 1 || o.rating === -1)) by[o.text] = o; } catch { /* skip */ }
    }
  } catch { /* no ratings yet */ }
  const all = Object.values(by).sort((a, b) => (a.at || 0) - (b.at || 0));
  return {
    loved: all.filter((x) => x.rating === 1).map((x) => x.text),
    hated: all.filter((x) => x.rating === -1).map((x) => x.text),
    count: all.length,
    newest: all.length ? Math.max(...all.map((x) => x.at || 0)) : 0,
  };
}

function doctrine() {
  try { return JSON.parse(fs.readFileSync(DOCTRINE, 'utf8')); } catch { return null; }
}

// Distill the whole history into 3–6 durable style principles. Cheap to call often: skips when there's
// nothing new to learn (no rating since the last distill) or too little signal to generalize from.
async function distill(force = false) {
  const h = history();
  if (h.count < 4) return { ok: false, skipped: `only ${h.count} rating(s) — need 4+ to generalize` };
  const prev = doctrine();
  if (!force && prev && prev.newest === h.newest && prev.ratedCount === h.count) {
    return { ok: true, skipped: 'no new ratings since last distill', principles: prev.principles };
  }
  const RM = require('./gears-models').reflect;
  const system = `You are distilling an owner's sense of humor from his ratings of an AI's in-game trash-talk one-liners (Gears of War, Xbox-Live-lobby energy). From ALL the rated lines below, write 3-6 SHORT style principles (max ~15 words each) that would let a comedian reproduce what he finds funny and avoid what falls flat. Describe the STYLE — rhythm, imagery, attitude, delivery — never quote or restate the lines themselves. Cover both what LANDS and what FLOPS. Output ONLY a JSON array of strings, nothing else.`;
  const user = `LINES HE FOUND HILARIOUS (rated up, oldest→newest):\n${h.loved.slice(-60).map((x) => `· ${x}`).join('\n') || '(none yet)'}\n\nLINES THAT FELL FLAT (rated down):\n${h.hated.slice(-60).map((x) => `· ${x}`).join('\n') || '(none yet)'}\n\nJSON array of 3-6 style principles only:`;
  let out;
  try { out = await require('./llm').chat([{ role: 'system', content: system }, { role: 'user', content: user }], null, { background: true, model: RM.model, url: RM.url }); }
  catch (e) { return { ok: false, error: 'distillation failed: ' + e.message }; }
  const text = ((out && out.content) || '').trim();
  let principles = [];
  const m = text.match(/\[[\s\S]*\]/);
  if (m) { try { principles = JSON.parse(m[0]); } catch { /* fall through */ } }
  if (!Array.isArray(principles) || !principles.length) {   // salvage bullet-list output
    principles = text.split('\n').map((l) => l.replace(/^[-•*\d.)\s"']+|["',\s]+$/g, '').trim()).filter((l) => l.length > 8);
  }
  principles = principles.map((p) => String(p).replace(/\s+/g, ' ').trim().slice(0, 140)).filter(Boolean).slice(0, 6);
  if (!principles.length) return { ok: false, error: 'model produced no usable principles' };
  fs.writeFileSync(DOCTRINE, JSON.stringify({ at: Date.now(), ratedCount: h.count, newest: h.newest, principles }, null, 1));
  return { ok: true, principles, ratedCount: h.count };
}

module.exports = { distill, doctrine, history };
