// Generic turn-based games framework. Game-agnostic: it owns persistence, turn
// tracking, membership/turn enforcement, per-viewer redaction, and live socket
// updates. Each game plugs in a rules module (init/move/view/aiMove) — see
// src/games/. Adding a game = a rules module + a UI component, no route changes.
const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');

const RULES = {
  battleship: require('../games/battleship'),
  // judgement_day pulled from Obi — now a standalone build (~/judgement-day).
};

const router = express.Router();

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS games (
    id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    conversation_id UUID NOT NULL,
    game_type       TEXT NOT NULL,
    player_a        UUID NOT NULL,
    player_b        UUID NOT NULL,
    state           JSONB NOT NULL,
    turn_id         UUID,
    status          TEXT NOT NULL DEFAULT 'active',
    winner_id       UUID,
    created_at      TIMESTAMPTZ DEFAULT NOW(),
    updated_at      TIMESTAMPTZ DEFAULT NOW())`);
  await query(`CREATE INDEX IF NOT EXISTS games_conv_idx ON games(conversation_id, updated_at DESC)`);
}
ensureSchema().catch(() => {});

// Shape a game for one viewer — runs the rules' view() so hidden info stays hidden.
function serialize(g, viewerId) {
  const rules = RULES[g.game_type];
  return {
    id: g.id, conversationId: g.conversation_id, gameType: g.game_type,
    playerA: g.player_a, playerB: g.player_b, you: viewerId,
    turnId: g.turn_id, status: g.status, winner_id: g.winner_id,
    view: rules ? rules.view(g.state, viewerId) : null,
  };
}

function emitUpdate(req, g) {
  const io = req.app.get('io');
  const userSockets = req.app.get('userSockets');
  [g.player_a, g.player_b].forEach((uid) => {
    const sid = userSockets?.get(uid);
    if (sid) io.to(sid).emit('game_update', serialize(g, uid));
  });
}

async function members(conversationId) {
  const r = await query('SELECT user_id FROM conversation_participants WHERE conversation_id = $1', [conversationId]);
  return r.rows.map((x) => x.user_id);
}

// Start (or return the active) game of a type in a conversation.
router.post('/start', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { conversationId, gameType, config } = req.body;
    const rules = RULES[gameType];
    if (!rules) return res.status(400).json({ error: 'Unknown game' });
    const mem = await members(conversationId);
    if (!mem.includes(userId)) return res.status(403).json({ error: 'Not a member' });
    const opponent = mem.find((u) => u !== userId);
    if (!opponent) return res.status(400).json({ error: 'No opponent' });

    const existing = await query("SELECT * FROM games WHERE conversation_id = $1 AND game_type = $2 AND status = 'active' ORDER BY updated_at DESC LIMIT 1", [conversationId, gameType]);
    if (existing.rows.length) return res.json({ game: serialize(existing.rows[0], userId) });

    const { state, turnId } = rules.init(userId, opponent, config && typeof config === 'object' ? config : {});
    const ins = await query(
      `INSERT INTO games (conversation_id, game_type, player_a, player_b, state, turn_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING *`,
      [conversationId, gameType, userId, opponent, JSON.stringify(state), turnId]
    );
    emitUpdate(req, ins.rows[0]);
    res.status(201).json({ game: serialize(ins.rows[0], userId) });
  } catch (e) { res.status(500).json({ error: 'Failed to start' }); }
});

router.get('/conversation/:conversationId', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { conversationId } = req.params;
    const { type } = req.query;
    const mem = await members(conversationId);
    if (!mem.includes(userId)) return res.status(403).json({ error: 'Not a member' });
    const r = type
      ? await query('SELECT * FROM games WHERE conversation_id = $1 AND game_type = $2 ORDER BY updated_at DESC LIMIT 1', [conversationId, type])
      : await query('SELECT * FROM games WHERE conversation_id = $1 ORDER BY updated_at DESC LIMIT 1', [conversationId]);
    res.json({ game: r.rows.length ? serialize(r.rows[0], userId) : null });
  } catch (e) { res.status(500).json({ error: 'Failed to load' }); }
});

router.post('/:id/move', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const r = await query('SELECT * FROM games WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Game not found' });
    const g = r.rows[0];
    const rules = RULES[g.game_type];
    if (g.status !== 'active') return res.status(400).json({ error: 'Game is over' });
    if (![g.player_a, g.player_b].includes(userId)) return res.status(403).json({ error: 'Not your game' });
    // Turn enforcement is delegated to the game (e.g. Battleship allows both
    // players to place ships off-turn during setup); default = strict turn.
    const allowed = rules.canAct ? rules.canAct(g.state, userId, req.body?.action, g.turn_id) : (g.turn_id === userId);
    if (!allowed) return res.status(400).json({ error: 'Not your turn' });

    let out;
    try { out = rules.move(g.state, userId, req.body?.action); }
    catch (e) { return res.status(400).json({ error: e.message || 'Illegal move' }); }

    const upd = await query(
      `UPDATE games SET state = $1, turn_id = $2, status = $3, winner_id = $4, updated_at = NOW() WHERE id = $5 RETURNING *`,
      [JSON.stringify(out.state), out.turnId, out.status, out.winnerId || null, g.id]
    );
    emitUpdate(req, upd.rows[0]);
    res.json({ game: serialize(upd.rows[0], userId) });
  } catch (e) { res.status(500).json({ error: 'Failed to move' }); }
});

router.post('/:id/resign', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const r = await query('SELECT * FROM games WHERE id = $1', [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'Game not found' });
    const g = r.rows[0];
    if (![g.player_a, g.player_b].includes(userId)) return res.status(403).json({ error: 'Not your game' });
    if (g.status !== 'active') return res.json({ game: serialize(g, userId) });
    const winnerId = userId === g.player_a ? g.player_b : g.player_a;
    const upd = await query("UPDATE games SET status = 'resigned', winner_id = $1, updated_at = NOW() WHERE id = $2 RETURNING *", [winnerId, g.id]);
    emitUpdate(req, upd.rows[0]);
    res.json({ game: serialize(upd.rows[0], userId) });
  } catch (e) { res.status(500).json({ error: 'Failed to resign' }); }
});

module.exports = router;
