// Adam learns chess — by playing, not by being handed an engine's moves.
//
// He plays games against Stockfish as a sparring partner. HE chooses every move
// with his own reasoning; Stockfish is (a) the opponent, at a beatable strength
// so he can win sometimes and learn, and (b) the COACH — after each of his moves
// a full-strength eval says whether it was strong, an inaccuracy, or a blunder,
// fed back so he learns within the game. At the end he reflects and documents
// what he learned (kind 'chess' memories) — real, accumulating chess knowledge
// that will inform how he plays humans later. Chess as self-cultivation, the way
// his reading is. Runs on his learning brain (lfm2/comprehend), background.
const { Chess } = require('chess.js');
const engine = require('./chess-engine');
const llm = require('./llm');
const memory = require('./memory');
const { buildSystemPrompt } = require('./persona');

const SKILL = parseInt(process.env.ADAM_CHESS_SKILL || '3', 10);   // opponent strength 0–20 (beatable → he learns + wins sometimes)

function coachNote(lossCp) {
  if (lossCp <= 25) return 'a strong move';
  if (lossCp <= 90) return 'solid';
  if (lossCp <= 200) return 'a slight inaccuracy';
  if (lossCp <= 450) return 'a real mistake';
  return 'a blunder';
}

// Eval a position from ADAM's point of view (positive = good for Adam).
async function adamEval(fen, adamColor) {
  const r = await engine.analyze(fen, { movetime: 300, skill: 20 });
  let s = engine.scoreForMover(r);
  const stm = fen.split(' ')[1];   // side to move in this FEN
  if (stm !== adamColor) s = -s;
  return s;
}

// Pull a legal SAN move out of his reasoning; retry-friendly.
function extractMove(text, legal) {
  const norm = (s) => s.replace(/[+#]/g, '').trim().toLowerCase();
  const byNorm = new Map(legal.map((m) => [norm(m), m]));
  const tagged = text.match(/MOVE:\s*([a-zA-Z][a-zA-Z0-9=+#x-]*)/);
  if (tagged) { const c = byNorm.get(norm(tagged[1])); if (c) return c; }
  for (const mv of legal) {   // fallback: any legal token appearing in the text
    const re = new RegExp('(^|[\\s`(])' + mv.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[\\s.,!`)])');
    if (re.test(text)) return mv;
  }
  return null;
}

async function chooseMove(adamId, game, history, log, opts = {}) {
  const legal = game.moves();
  const system = await buildSystemPrompt();
  const recentCoach = history.filter((h) => h.by === 'adam').slice(-3).map((h) => `· you played ${h.san} — ${h.coach}`).join('\n');
  // His accumulated chess lessons inform every move — his training compounds.
  const lessons = (await memory.recent('chess', 6)).map((m) => `· ${m.content}`).join('\n');
  const opponent = opts.opponent || 'Stockfish';
  const base =
    `You're playing chess against ${opponent}${opts.toLearn !== false ? ' to LEARN' : ''}. You are ${game.turn() === 'w' ? 'White' : 'Black'}.\n\n` +
    `Board:\n${game.ascii()}\n\n` +
    `Moves so far: ${game.history().join(' ') || '(opening move)'}\n` +
    (lessons ? `\nWhat you've learned about chess so far:\n${lessons}\n` : '') +
    (recentCoach ? `\nYour coach's read on your recent moves:\n${recentCoach}\n` : '') +
    `\nLegal moves: ${legal.join(', ')}\n\n` +
    `Reason it through as yourself — a sentence or two of real chess thinking (center, development, threats, king safety, what your opponent might reply), drawing on what you've learned. Then pick ONE move EXACTLY from the legal list and end with:\nMOVE: <move>`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const prompt = attempt ? `${base}\n\n(That wasn't a legal move — choose EXACTLY one from: ${legal.join(', ')})` : base;
    const out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content: prompt }], null, { background: true, lobe: 'comprehend' });
    const mv = extractMove(out.content || '', legal);
    if (mv) return { move: mv, reasoning: (out.content || '').replace(/MOVE:[\s\S]*$/i, '').trim() };
  }
  return { move: legal[0], reasoning: '(fell back to a safe legal move)' };
}

function gameResult(game, adamColor) {
  if (game.isCheckmate()) return game.turn() === adamColor ? 'loss (checkmated)' : 'win (checkmate!)';
  if (game.isDraw() || game.isStalemate() || game.isThreefoldRepetition()) return 'draw';
  return 'unfinished';
}

async function documentLearning(adamId, game, history, result, log) {
  const moves = history.filter((h) => h.by === 'adam').map((h) => `${h.san} (${h.coach})`).join(', ');
  const system = await buildSystemPrompt();
  const user =
    `You just finished a training game against Stockfish. Result: ${result}.\n\n` +
    `Your moves and your coach's read on each:\n${moves}\n\nFull game: ${game.pgn()}\n\n` +
    `Reflect honestly, as a beginner getting better. Write the 1–3 most useful chess lessons you take from THIS game — each on its own line starting with "- ", specific and concrete (a principle that worked, a pattern, a mistake to avoid; e.g. "- Don't move the same piece twice in the opening without a reason"). ` +
    `Then a final line starting with "Takeaway:" — one sentence in your own voice.`;
  const out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content: user }], null, { background: true, lobe: 'comprehend' });
  const text = (out.content || '').trim();
  const lessons = text.split(/\n+/).map((l) => l.trim())
    .filter((l) => /^[-•*]\s+/.test(l))
    .map((l) => l.replace(/^[-•*]\s+/, '').replace(/\*\*/g, '').trim().slice(0, 300))
    .filter((l) => l.length > 8).slice(0, 3);
  let kept = 0;
  for (const l of lessons) { await memory.remember({ kind: 'chess', content: l, source: 'chess' }); kept++; log(`  learned: ${l.slice(0, 110)}`); }
  if (!kept && text.length > 20) { await memory.remember({ kind: 'chess', content: text.slice(0, 300), source: 'chess' }); kept = 1; }   // fallback: keep the reflection
  const tk = (text.match(/Takeaway:\s*(.+)/i) || [])[1] || '';
  await memory.remember({ kind: 'episodic', source: 'chess', content: `Played a training game vs Stockfish (skill ${SKILL}) — ${result}. ${tk.slice(0, 160)}` }).catch(() => {});
  if (tk) log(`takeaway: ${tk.slice(0, 160)}`);
  return kept;
}

async function practice(adamId, { log = console.log, skill = SKILL, maxPlies = 40 } = {}) {
  const game = new Chess();
  const adamColor = 'w';   // Adam plays White
  log(`new training game — Adam (White) vs Stockfish (skill ${skill})`);
  const history = [];
  while (!game.isGameOver() && game.history().length < maxPlies) {
    if (game.turn() === adamColor) {
      const e0 = await adamEval(game.fen(), adamColor);
      const { move, reasoning } = await chooseMove(adamId, game, history, log);
      try { game.move(move); } catch { log(`couldn't apply ${move} — stopping`); break; }
      const e1 = await adamEval(game.fen(), adamColor);
      const coach = coachNote(Math.round(e0 - e1));
      history.push({ by: 'adam', san: move, coach });
      log(`Adam: ${move} (${coach}) — ${reasoning.replace(/\n+/g, ' ').slice(0, 90)}`);
    } else {
      const r = await engine.analyze(game.fen(), { movetime: 350, skill });
      if (!r.bestmove || r.bestmove === '(none)') break;
      try { game.move({ from: r.bestmove.slice(0, 2), to: r.bestmove.slice(2, 4), promotion: r.bestmove[4] || undefined }); }
      catch { break; }
      history.push({ by: 'sf', san: game.history().slice(-1)[0] });
      log(`Stockfish: ${game.history().slice(-1)[0]}`);
    }
  }
  const result = gameResult(game, adamColor);
  log(`game over — ${result} (${game.history().length} plies)`);
  const kept = await documentLearning(adamId, game, history, result, log);
  log(`documented ${kept} chess lesson(s)`);
  return { result, plies: game.history().length, kept };
}

module.exports = { practice, chooseMove };
