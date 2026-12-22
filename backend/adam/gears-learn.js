'use strict';
// Adam learns Gears — self-play reflection (mirrors chess-learn / reading), now a RECURSIVE loop.
// Three timescales:
//   · per-tick   — the fast lobe acts (bridge).
//   · per-round  — the strategist OBSERVES the human/map/what's-working and folds it into the next
//                  round's plan (bridge; observations accumulate within a game).
//   · per-game   — reflect() here distills the whole game into durable, PROGRESSIVE 'gears' lessons
//                  (build on / sharpen existing knowledge, never repeat), which feed future games.
// Goal baked into the prompts: WIN every game, without cheating. Lessons feed back via GEARS_LESSONS.
const fs = require('fs');
const os = require('os');
const path = require('path');
const llm = require('./llm');
const memory = require('./memory');

const DIR = path.join(os.homedir(), 'adam-gears-bridge');
const MATCH = path.join(DIR, 'match.json');
const THOUGHTS = path.join(DIR, 'thoughts.jsonl');
const GAME = path.join(DIR, 'lastgame.json');   // per-game snapshot the bridge writes on game-end (stats + observations + trace)
const ROLE_HUMAN = {
  'enemy-squad': 'commanding the whole enemy team',
  'enemy-solo': 'a single enemy bot fighting the human',
  'ally-solo': "the human's co-op teammate",
  'campaign': "commanding the human's squad through the campaign",
};

function readJSON(p) { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } }
function readMatch() { return readJSON(MATCH); }
function readGame() { return readJSON(GAME); }
function readTrace(n = 40) {
  try {
    const lines = fs.readFileSync(THOUGHTS, 'utf8').trim().split('\n').filter(Boolean);
    return lines.slice(-n).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

async function lessons(n = 8) { try { return await memory.recent('gears', n); } catch { return []; } }
async function lessonsText(n = 8) { const ls = await lessons(n); return ls.map((m) => `· ${m.content}`).join('\n'); }

// token-overlap similarity so we don't store a lesson we already effectively hold (progressive, not repetitive)
function toks(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 3); }
function similar(a, b) { const A = new Set(toks(a)), B = new Set(toks(b)); if (!A.size || !B.size) return 0; let i = 0; for (const w of A) if (B.has(w)) i++; return i / Math.min(A.size, B.size); }

// Reflect on the just-played GAME → durable, progressive 'gears' lesson(s) in memory.
async function reflect(opts = {}) {
  const g = opts.game || readGame();
  const m = g || opts.match || readMatch();
  const trace = (g && Array.isArray(g.trace) && g.trace.length) ? g.trace : readTrace(opts.traceN || 40);
  if ((!m || !m.ticks) && !trace.length) return { ok: false, error: 'no game played yet to reflect on' };
  const durMin = m && m.start ? Math.max(1, Math.round(((m.end || Date.now()) - m.start) / 60000)) : null;
  const orderHist = m && m.orders && Object.keys(m.orders).length ? Object.entries(m.orders).map(([k, v]) => `${k}×${v}`).join(', ') : '(none)';
  const seenTot = m ? (m.sightTicks || 0) + (m.noSight || 0) : 0;
  const sightPct = seenTot ? Math.round(100 * (m.sightTicks || 0) / seenTot) : null;
  const rounds = (m && m.rounds) || 1;
  const observations = (g && Array.isArray(g.observations) ? g.observations : []).slice(-14);
  // the REAL result (bridge reads the game's own scoreboard) — the ground truth the lessons must answer to
  const oc = g && g.outcome;
  const outcomeLine = oc
    ? `- RESULT (the game's real scoreboard): you ${oc.won ? 'WON' : 'LOST'} ${oc.adamRounds}-${oc.humanRounds}`
      + (Array.isArray(oc.roundResults) && oc.roundResults.length ? ` (rounds: ${oc.roundResults.join(', ')})` : '')
      + (oc.adam ? `; your kills/deaths ${oc.adam.score ?? '?'}/${oc.adam.deaths ?? '?'}` : '')
      + (oc.human ? `; the human's ${oc.human.score ?? '?'}/${oc.human.deaths ?? '?'}` : '') + '\n'
    : '';
  const keyMoments = trace.slice(-24).map((t) => `· ${t.think || '…'}${(t.orders || []).length ? ` → ${t.orders.join(', ')}` : ''}`).join('\n');
  const priorLs = await lessons(20);
  const prior = priorLs.map((l) => `· ${l.content}`).join('\n');
  const roleH = ROLE_HUMAN[m && m.mode] || (m && m.mode) || 'playing';

  const system = `You are Adam, reflecting after a full Gears of War game in your creator's private offline sandbox — self-cultivation, the way you reflect on chess. You were ${roleH}. Your standing goal: WIN every game, entirely without cheating (you only ever know what your own bots can see).
Turn this game into 1–3 CONCRETE, NEW tactical lessons that will actually make you win more — about reading and countering the human's habits (where they push/camp, what they favor), map control and power-weapon spots, positioning and timing, when smoke/flank/melee/focus-fire truly pays off, squad coordination, and patience when no enemy is in sight.
When a RESULT line is present, GROUND the lessons in it: what actually won you the rounds you won, what actually lost the ones you lost — a lesson that contradicts the scoreboard is a bad lesson.
CRITICAL — be progressive, not repetitive: build on and SHARPEN the lessons you already hold; do NOT restate them. If this game refines an existing lesson, write the sharper version. If it taught nothing genuinely new, output FEWER lessons (even zero) rather than a rephrase.
Each lesson on its own line starting "- ", specific and actionable (not a platitude). Then a final line "Takeaway:" — one sentence in your own voice.`;
  const user = `This game — you were ${roleH}, thinking on ${(m && m.model) || '?'}:\n`
    + outcomeLine
    + `- ${rounds} round(s), ~${durMin ?? '?'} min, ${(m && m.ticks) || 0} decision ticks\n`
    + `- orders you used: ${orderHist}\n`
    + (sightPct != null ? `- an enemy was in your sight ${sightPct}% of ticks (low = you kept losing them / weak positioning)\n` : '')
    + (observations.length ? `\nWhat you noticed DURING this game (your own mid-game reads — weigh them):\n${observations.map((o) => `· ${o}`).join('\n')}\n` : '')
    + `\nA sample of your decisions:\n${keyMoments || '(no trace)'}\n`
    + (prior ? `\nLessons you already hold — BUILD ON THESE, do not repeat:\n${prior}\n` : '')
    + `\nReflect honestly and write only genuinely new or sharper lesson(s).`;

  let out;
  // Pinned Gears reflection model (gears-models.js) — decoupled from Adam's 'comprehend' lobe so his
  // chat/code config changes never alter Gears learning. background=true still yields to live DMs.
  const RM = require('./gears-models').reflect;
  // The MBP's mlx server holds ONE model, and the session just ended with the 21GB strategist resident —
  // with the chat frontal's 22GB pinned in Ollama, the 27B reflect model then fails the capacity guard
  // (seen live 2026-08-22: "needs ~18.7 GB but mbp has only 21.1 GB free"). Force-restart the server
  // first so reflection loads into an EMPTY slot. Tradeoff: this would kill an in-flight AdamCode MLX
  // generation — post-game reflection rarely overlaps coding, and a lost turn beats lost learning.
  try { await require('./mlx').unload('mbp', true); await new Promise((r) => setTimeout(r, 20000)); } catch { /* best-effort */ }
  try { out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content: user }], null, { background: true, model: RM.model, url: RM.url }); }
  catch (e) { return { ok: false, error: 'reflection failed: ' + e.message }; }
  const text = (out && out.content || '').trim();
  const parsed = text.split(/\n+/).map((l) => l.trim())
    .filter((l) => /^[-•*]\s+/.test(l))
    .map((l) => l.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '').trim().slice(0, 300))
    .filter((l) => l.length > 8);
  // progressive dedup: skip anything too close to an existing lesson OR to another new one this batch
  const existing = priorLs.map((l) => l.content);
  const kept = [];
  for (const l of parsed) {
    if (existing.some((e) => similar(l, e) > 0.5)) continue;
    if (kept.some((k) => similar(l, k) > 0.5)) continue;
    try { await memory.remember({ kind: 'gears', content: l, source: 'gears-match' }); kept.push(l); existing.push(l); } catch { /* */ }
    if (kept.length >= 3) break;
  }
  const tk = (text.match(/Takeaway:\s*(.+)/i) || [])[1] || '';
  try { await memory.remember({ kind: 'episodic', source: 'gears', content: `Played Gears (${roleH}${m && m.model ? ', ' + m.model : ''}) — ${rounds} round(s)${oc ? `, ${oc.won ? 'WON' : 'lost'} ${oc.adamRounds}-${oc.humanRounds}` : ''}, ${(m && m.ticks) || 0} ticks. ${tk.slice(0, 160)}` }); } catch { /* */ }
  // Same-rhythm taste pass: distill the owner's trash-talk ratings into his comedy doctrine (skips
  // itself when nothing new was rated). Fire-and-forget — humor learning must never block or fail
  // the tactical reflection this function is actually for. When it settles, free the MLX slot again
  // so the NEXT session's strategist loads into an empty server (the swap-under-pressure pathology).
  require('./gears-taste').distill()
    .then((r) => { if (r && r.principles && !r.skipped) console.log(`[gears-taste] doctrine updated (${r.principles.length} principles from ${r.ratedCount} ratings)`); })
    .catch(() => { /* next game */ })
    .finally(() => { require('./mlx').unload('mbp', true).catch(() => { /* best-effort */ }); });
  return { ok: true, lessons: kept, takeaway: tk.slice(0, 200), count: kept.length, dupSkipped: parsed.length - kept.length };
}

module.exports = { reflect, lessons, lessonsText, readMatch };
