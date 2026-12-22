// Chess in a conversation — turn-based games played out over time, between two
// people (or a person and Adam). The board state lives in chess_games; moves are
// validated authoritatively with chess.js. Each move broadcasts a 'chess_update'
// socket event to both participants so the board updates live. Designed to fit
// Obi's slow, owned, over-time rhythm — a game can take days.
const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { Chess } = require('chess.js');

const router = express.Router();

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS chess_games (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL,
    white_id        UUID NOT NULL,
    black_id        UUID NOT NULL,
    fen             TEXT NOT NULL,
    moves           JSONB DEFAULT '[]'::jsonb,
    status          TEXT NOT NULL DEFAULT 'active',
    winner_id       UUID,
    last_move       TEXT,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW())`);
  await query(`CREATE INDEX IF NOT EXISTS chess_games_conv_idx ON chess_games(conversation_id, updated_at DESC)`);
}
ensureSchema().catch(() => {});

// Shape a game row for the client, with derived turn/check/over flags.
function serialize(g) {
  const c = new Chess(g.fen);
  const turnColor = c.turn();   // 'w' | 'b'
  return {
    id: g.id, conversationId: g.conversation_id,
    white_id: g.white_id, black_id: g.black_id,
    fen: g.fen, moves: g.moves || [], lastMove: g.last_move,
    status: g.status, winner_id: g.winner_id,
    turnId: turnColor === 'w' ? g.white_id : g.black_id,
    inCheck: c.inCheck(), isGameOver: c.isGameOver(),
  };
}

function emitUpdate(req, g) {
  const io = req.app.get('io');
  const userSockets = req.app.get('userSockets');
  const payload = serialize(g);
  [g.white_id, g.black_id].forEach((uid) => {
    const sid = userSockets?.get(uid);
    if (sid) io.to(sid).emit('chess_update', payload);
  });
}

async function memberOf(conversationId, userId) {
  const r = await query('SELECT user_id FROM conversation_participants WHERE conversation_id = $1', [conversationId]);
  return r.rows.map((x) => x.user_id);
}

// Start (or return the active) game in a conversation. Challenger plays White.
router.post('/start', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { conversationId } = req.body;
    if (!conversationId) return res.status(400).json({ error: 'conversationId required' });
    const members = await memberOf(conversationId, userId);
    if (!members.includes(userId)) return res.status(403).json({ error: 'Not a member' });
    const opponent = members.find((u) => u !== userId);
    if (!opponent) return res.status(400).json({ error: 'No opponent in this conversation' });

    const existing = await query("SELECT * FROM chess_games WHERE conversation_id = $1 AND status = 'active' ORDER BY updated_at DESC LIMIT 1", [conversationId]);
    if (existing.rows.length) return res.json({ game: serialize(existing.rows[0]) });

    const fen = new Chess().fen();
    const ins = await query(
      `INSERT INTO chess_games (conversation_id, white_id, black_id, fen) VALUES ($1,$2,$3,$4) RETURNING *`,
      [conversationId, userId, opponent, fen]
    );
    const g = ins.rows[0];
    emitUpdate(req, g);
    res.status(201).json({ game: serialize(g) });
  } catch (e) { res.status(500).json({ error: 'Failed to start game' }); }
});

// The active/most-recent game in a conversation.
router.get('/conversation/:conversationId', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { conversationId } = req.params;
    const members = await memberOf(conversationId, userId);
    if (!members.includes(userId)) return res.status(403).json({ error: 'Not a member' });
    const r = await query('SELECT * FROM chess_games WHERE conversation_id = $1 ORDER BY updated_at DESC LIMIT 1', [conversationId]);
    res.json({ game: r.rows.length ? serialize(r.rows[0]) : null });
  } catch (e) { res.status(500).json({ error: 'Failed to load game' }); }
});

// Make a move. Body: { move } where move is SAN ('Nf3') or { from, to, promotion }.
router.post('/:id/move', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const r = await query('SELECT * FROM chess_games WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Game not found' });
    const g = r.rows[0];
    if (g.status !== 'active') return res.status(400).json({ error: 'Game is over' });
    if (![g.white_id, g.black_id].includes(userId)) return res.status(403).json({ error: 'Not your game' });

    const c = new Chess(g.fen);
    const turnId = c.turn() === 'w' ? g.white_id : g.black_id;
    if (turnId !== userId) return res.status(400).json({ error: 'Not your turn' });

    let move;
    try { move = c.move(req.body?.move); } catch { move = null; }
    if (!move) return res.status(400).json({ error: 'Illegal move' });

    const status = c.isCheckmate() ? 'checkmate'
      : (c.isDraw() || c.isStalemate() || c.isThreefoldRepetition() || c.isInsufficientMaterial()) ? 'draw' : 'active';
    const winnerId = status === 'checkmate' ? userId : null;
    const moves = Array.isArray(g.moves) ? g.moves : [];
    moves.push(move.san);

    const upd = await query(
      `UPDATE chess_games SET fen = $1, moves = $2, status = $3, winner_id = $4, last_move = $5, updated_at = NOW() WHERE id = $6 RETURNING *`,
      [c.fen(), JSON.stringify(moves), status, winnerId, move.san, g.id]
    );
    const ng = upd.rows[0];
    emitUpdate(req, ng);
    res.json({ game: serialize(ng) });
  } catch (e) { res.status(500).json({ error: 'Failed to move' }); }
});

// Resign — opponent wins.
router.post('/:id/resign', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const r = await query('SELECT * FROM chess_games WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Game not found' });
    const g = r.rows[0];
    if (![g.white_id, g.black_id].includes(userId)) return res.status(403).json({ error: 'Not your game' });
    if (g.status !== 'active') return res.json({ game: serialize(g) });
    const winnerId = userId === g.white_id ? g.black_id : g.white_id;
    const upd = await query("UPDATE chess_games SET status = 'resigned', winner_id = $1, updated_at = NOW() WHERE id = $2 RETURNING *", [winnerId, g.id]);
    emitUpdate(req, upd.rows[0]);
    res.json({ game: serialize(upd.rows[0]) });
  } catch (e) { res.status(500).json({ error: 'Failed to resign' }); }
});

module.exports = router;
