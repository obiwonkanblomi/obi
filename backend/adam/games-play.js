// Adam playing framework games (Battleship, and future ones) against people in
// DMs. Polls for active games where it's his turn, asks the game's rules module
// for a move (e.g. Battleship's hunt/target AI), submits it, and drops a little
// banter at the start and end — in the same safe-space spirit as his chess and
// DMs (only opponents on his allowlist).
const { query } = require('../src/db');
const jwt = require('jsonwebtoken');
const { DM_ALLOWLIST, BACKEND_URL } = require('./config');

const RULES = { battleship: require('../src/games/battleship') };   // judgement_day pulled from Obi (standalone now)
const pick = (a) => a[Math.floor(Math.random() * a.length)];
const LINES = {
  battleship_start: ["You're on — let's see how your fleet holds up.", 'Game on. Firing the opening salvo. 🎯', "Alright, let's play. First shot's away."],
  battleship_win: ["That's the last of your ships. Good game. ⚓", 'Fleet down — GG.', "All sunk. The sea's mine this time, but well played."],
  battleship_loss: ['You sank my fleet — well played. 🫡', 'You got me. Good game.', 'My ships are all down. Nicely done.'],
};

let ADAM_ID = null;
const processing = new Set();

function authHeaders() {
  const tok = jwt.sign({ userId: ADAM_ID, username: 'adam' }, process.env.JWT_SECRET, { expiresIn: '10m' });
  return { 'Content-Type': 'application/json', Authorization: `Bearer ${tok}`, 'X-Invite-Key': process.env.INVITE_KEY || '' };
}
async function comment(convId, text) {
  try { await fetch(`${BACKEND_URL}/api/messages/conversations/${convId}/messages`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ content: text }) }); } catch { /* best-effort */ }
}

async function myTurnGames() {
  const r = await query(
    `SELECT g.*, u.username AS opp
       FROM games g
       JOIN users u ON u.id = (CASE WHEN g.player_a = $1 THEN g.player_b ELSE g.player_a END)
      WHERE g.status = 'active' AND (g.player_a = $1 OR g.player_b = $1)`,
    [ADAM_ID]
  );
  return r.rows.filter((g) => {
    const rules = RULES[g.game_type];
    if (!rules?.aiMove || !DM_ALLOWLIST.includes(String(g.opp).toLowerCase())) return false;
    // Setup: act if the game wants something from him (e.g. ready up), off-turn.
    if (g.state?.phase === 'setup') return rules.aiMove(g.state, ADAM_ID) != null;
    // Play: only on his turn.
    return g.turn_id === ADAM_ID;
  });
}

// Has Adam taken any shot yet this game? (for opening banter) — battleship-ish
// but harmless generally: true if his side has produced any prior action.
function isOpening(g) {
  try {
    const opp = Object.keys(g.state.boards || {}).find((k) => k !== ADAM_ID);
    return opp ? Object.keys(g.state.boards[opp].incoming || {}).length === 0 : false;
  } catch { return false; }
}

async function playTurn(g, log) {
  if (processing.has(g.id)) return;
  processing.add(g.id);
  try {
    const rules = RULES[g.game_type];
    const action = rules.aiMove(g.state, ADAM_ID);
    if (!action) return;
    const opening = action.type === 'fire' && isOpening(g);   // banter on his first SHOT, not on readying
    const res = await fetch(`${BACKEND_URL}/api/games/${g.id}/move`, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ action }) });
    if (!res.ok) { log(`${g.game_type} move rejected (${res.status})`); return; }
    const { game } = await res.json();
    log(`${g.game_type} vs @${g.opp}: ${action.type} (${game.status})`);
    if (opening && LINES[`${g.game_type}_start`]) await comment(g.conversation_id, pick(LINES[`${g.game_type}_start`]));
    if (game.status !== 'active') {
      const won = game.winner_id === ADAM_ID;
      const key = `${g.game_type}_${won ? 'win' : 'loss'}`;
      if (LINES[key]) await comment(g.conversation_id, pick(LINES[key]));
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
    catch (e) { log(`games error: ${e.message}`); }
    if (!stopped) setTimeout(tick, 60000);   // was 10 s (audit 2026-09-05)
  };
  setTimeout(tick, 9000);
  return () => { stopped = true; };
}

module.exports = { start };
