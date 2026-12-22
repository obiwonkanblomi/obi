// Adam playing real games against people in DMs. Polls for active games where
// it's his turn, chooses a move with his OWN trained reasoning (the same
// chooseMove his practice uses — so his Stockfish lessons inform real play), and
// submits it through the chess route. He greets on his first move and reacts at
// the end, in his voice. Safe-space: he only plays people on his DM allowlist.
const { query } = require('../src/db');
const { Chess } = require('chess.js');
const jwt = require('jsonwebtoken');
const chessLearn = require('./chess-learn');
const { DM_ALLOWLIST, BACKEND_URL } = require('./config');

let ADAM_ID = null;
const processing = new Set();

function authHeaders() {
  const tok = jwt.sign({ userId: ADAM_ID, username: 'adam' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, 'X-Invite-Key': process.env.INVITE_KEY || '' };
}

async function comment(convId, text) {
  try {
    await fetch(`${BACKEND_URL}/api/messages/conversations/${convId}/messages`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ content: text }),
    });
  } catch { /* best-effort */ }
}

// Active games where it's Adam's move AND the opponent is in his safe space.
async function myTurnGames() {
  const r = await query(
    `SELECT g.*, u.username AS opp_username
       FROM chess_games g
       JOIN users u ON u.id = (CASE WHEN g.white_id = $1 THEN g.black_id ELSE g.white_id END)
      WHERE g.status = 'active' AND (g.white_id = $1 OR g.black_id = $1)`,
    [ADAM_ID]
  );
  return r.rows.filter((g) => {
    const c = new Chess(g.fen);
    const turnId = c.turn() === 'w' ? g.white_id : g.black_id;
    return turnId === ADAM_ID && DM_ALLOWLIST.includes(String(g.opp_username).toLowerCase());
  });
}

async function playTurn(g, log) {
  if (processing.has(g.id)) return;
  processing.add(g.id);
  try {
    const c = new Chess(g.fen);
    const isFirst = (g.moves || []).length <= 1;
    const { move, reasoning } = await chessLearn.chooseMove(ADAM_ID, c, [], () => {}, { opponent: 'your opponent', toLearn: false });
    const res = await fetch(`${BACKEND_URL}/api/chess/${g.id}/move`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ move }) });
    if (!res.ok) { log(`move ${move} rejected (${res.status})`); return; }
    const { game } = await res.json();
    log(`played ${move} vs @${g.opp_username} (${game.status})`);
    if (isFirst && reasoning) await comment(g.conversation_id, reasoning.replace(/\n+/g, ' ').slice(0, 200));
    if (game.status !== 'active') {
      const line = game.status === 'checkmate'
        ? (game.winner_id === ADAM_ID ? 'Checkmate — good game. That one came together.' : 'Checkmate. You got me — well played.')
        : game.status === 'resigned' ? 'Good game.' : "A draw — fair fight.";
      await comment(g.conversation_id, line);
    }
  } catch (e) { log(`playTurn error: ${e.message}`); }
  finally { processing.delete(g.id); }
}

function start(adamId, { log = console.log } = {}) {
  ADAM_ID = adamId;
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try { for (const g of await myTurnGames()) await playTurn(g, log); }
    catch (e) { log(`chess-game error: ${e.message}`); }
    if (!stopped) setTimeout(tick, 60000);   // was 12 s — a DB poll over the tunnel for a game that rarely exists (audit 2026-09-05)
  };
  setTimeout(tick, 8000);
  return () => { stopped = true; };
}

module.exports = { start };
