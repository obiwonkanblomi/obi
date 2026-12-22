const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { detectLang, attachTranslations } = require('../services/translate');
const { encrypt, maybeDecrypt } = require('../services/crypto');

const router = express.Router();

// Get all conversations for current user
router.get('/conversations', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT
        c.id,
        c.updated_at,
        u.id as other_user_id,
        u.username as other_username,
        u.display_name as other_display_name,
        u.avatar_url as other_avatar_url,
        m.content as last_message,
        m.created_at as last_message_at,
        m.sender_id as last_sender_id,
        COUNT(unread.id) as unread_count
       FROM conversations c
       JOIN conversation_participants cp
         ON cp.conversation_id = c.id
         AND cp.user_id = $1
       JOIN conversation_participants cp2
         ON cp2.conversation_id = c.id
         AND cp2.user_id != $1
       JOIN users u ON u.id = cp2.user_id
       LEFT JOIN messages m ON m.id = (
         SELECT id FROM messages
         WHERE conversation_id = c.id
         ORDER BY created_at DESC
         LIMIT 1
       )
       LEFT JOIN messages unread
         ON unread.conversation_id = c.id
         AND unread.read = false
         AND unread.sender_id != $1
       WHERE NOT EXISTS (
         SELECT 1 FROM blocks
         WHERE (blocker_id = $1 AND blocked_id = cp2.user_id)
            OR (blocker_id = cp2.user_id AND blocked_id = $1)
       )
       GROUP BY c.id, c.updated_at, u.id, u.username,
         u.display_name, u.avatar_url,
         m.content, m.created_at, m.sender_id
       ORDER BY c.updated_at DESC`,
      [req.user.userId]
    );
    // Decrypt the last-message preview (stored encrypted at rest).
    result.rows.forEach(r => { r.last_message = maybeDecrypt(r.last_message); });
    res.json({ conversations: result.rows });
  } catch (error) {
    console.error('Conversations error:', error);
    res.status(500).json({ error: 'Failed to load conversations' });
  }
});

// Get or create a conversation with a user
router.post('/conversations', authMiddleware, async (req, res) => {
  try {
    const { username } = req.body;
    const userId = req.user.userId;

    const targetResult = await query(
      'SELECT id, is_admin, system_account FROM users WHERE username = $1', [username]
    );

    if (targetResult.rows.length === 0 || targetResult.rows[0].is_admin) {
      // Admins are system accounts — mirror the not-found surface
      // so the existence of the account can't be probed via DMs.
      return res.status(404).json({ error: 'User not found' });
    }
    if (targetResult.rows[0].system_account) {
      // System accounts (incl. Adam, 1.3) are invisible to strangers — same
      // not-found mirror — but the owner can still open a thread with Adam.
      const { OWNER_USERNAME } = require('../../adam/config');
      const meRow = await query('SELECT username FROM users WHERE id = $1', [userId]);
      const isOwner = meRow.rows.length && meRow.rows[0].username === OWNER_USERNAME;
      if (!isOwner) return res.status(404).json({ error: 'User not found' });
    }

    const targetId = targetResult.rows[0].id;

    // Block check (either direction). Same 404 as the discovery
    // surface so existence isn't probable through DMs.
    const blocked = await query(
      `SELECT 1 FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2)
          OR (blocker_id = $2 AND blocked_id = $1)
       LIMIT 1`,
      [userId, targetId]
    );
    if (blocked.rows.length) return res.status(404).json({ error: 'User not found' });

    if (targetId === userId) {
      return res.status(400).json({
        error: 'Cannot message yourself',
      });
    }

    // Check if conversation already exists
    const existing = await query(
      `SELECT c.id FROM conversations c
       JOIN conversation_participants cp1
         ON cp1.conversation_id = c.id AND cp1.user_id = $1
       JOIN conversation_participants cp2
         ON cp2.conversation_id = c.id AND cp2.user_id = $2`,
      [userId, targetId]
    );

    if (existing.rows.length > 0) {
      return res.json({ conversationId: existing.rows[0].id });
    }

    // Create new conversation
    const convo = await query(
      `INSERT INTO conversations DEFAULT VALUES
       RETURNING id`
    );
    const conversationId = convo.rows[0].id;

    await query(
      `INSERT INTO conversation_participants
        (conversation_id, user_id)
       VALUES ($1, $2), ($1, $3)`,
      [conversationId, userId, targetId]
    );

    res.status(201).json({ conversationId });
  } catch (error) {
    console.error('Create conversation error:', error);
    res.status(500).json({ error: 'Failed to create conversation' });
  }
});

// Get messages in a conversation
router.get('/conversations/:id/messages', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    // Verify user is in this conversation
    const member = await query(
      `SELECT 1 FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2`,
      [id, userId]
    );

    if (member.rows.length === 0) {
      return res.status(403).json({ error: 'Not a member' });
    }

    const result = await query(
      `SELECT
        m.id, m.content, m.content_lang, m.created_at, m.read, m.media_url, m.sources, m.gif_url,
        u.id as sender_id,
        u.username as sender_username,
        u.display_name as sender_display_name,
        u.avatar_url as sender_avatar_url
       FROM messages m
       JOIN users u ON u.id = m.sender_id
       WHERE m.conversation_id = $1
       ORDER BY m.created_at ASC`,
      [id]
    );

    // Decrypt message bodies + media/gif refs (stored encrypted at rest) before
    // anything else touches them.
    result.rows.forEach(r => { r.content = maybeDecrypt(r.content); r.media_url = r.media_url ? maybeDecrypt(r.media_url) : null; r.gif_url = r.gif_url ? maybeDecrypt(r.gif_url) : null; });

    // Translate to the viewer's preferred language. NOTE: new DMs are no
    // longer queued for translation (see the send handler) so message text
    // never lands in the shared translations cache as plaintext — this only
    // surfaces any historically-cached translation, else the original shows.
    const langRow = await query('SELECT preferred_language FROM users WHERE id = $1', [userId]);
    const viewerLang = langRow.rows[0]?.preferred_language || 'en';
    await attachTranslations(result.rows, [
      { textField: 'content', langField: 'content_lang' },
    ], viewerLang);

    // Mark messages as read
    await query(
      `UPDATE messages SET read = true
       WHERE conversation_id = $1
         AND sender_id != $2
         AND read = false`,
      [id, userId]
    );

    await query(
      `UPDATE conversation_participants
       SET last_read_at = NOW()
       WHERE conversation_id = $1 AND user_id = $2`,
      [id, userId]
    );

    res.json({ messages: result.rows });
  } catch (error) {
    console.error('Messages error:', error);
    res.status(500).json({ error: 'Failed to load messages' });
  }
});

// Send a message
router.post('/conversations/:id/messages', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { content, mediaUrl, sources, gifUrl } = req.body;
    const userId = req.user.userId;
    // GIFs are Giphy CDN URLs only — never an arbitrary external URL.
    const hasGif = typeof gifUrl === 'string' && /^https:\/\/[a-z0-9.-]*\.giphy\.com\//i.test(gifUrl) && gifUrl.length <= 600;
    // Source cards (clickable site refs) — public metadata, NOT encrypted. Sanitized + capped.
    const cleanSources = Array.isArray(sources)
      ? sources.filter((s) => s && typeof s.url === 'string').slice(0, 3)
        .map((s) => ({ url: String(s.url).slice(0, 600), title: String(s.title || '').slice(0, 200), image: s.image ? String(s.image).slice(0, 600) : null }))
      : null;

    // A message needs text OR an image (or both). media must be one of our
    // own /api/media paths — never an arbitrary external URL.
    const hasMedia = typeof mediaUrl === 'string' && mediaUrl.startsWith('/api/media/');
    if (!content?.trim() && !hasMedia && !hasGif) {
      return res.status(400).json({ error: 'Message cannot be empty' });
    }

    // Verify user is in this conversation
    const member = await query(
      `SELECT 1 FROM conversation_participants
       WHERE conversation_id = $1 AND user_id = $2`,
      [id, userId]
    );

    if (member.rows.length === 0) {
      return res.status(403).json({ error: 'Not a member' });
    }

    // Block check against every other participant. If either side has
    // a block on the other, refuse the send — same 403 surface as
    // not-a-member so clients handle it uniformly.
    const blocked = await query(
      `SELECT 1 FROM conversation_participants cp
       JOIN blocks b ON
         (b.blocker_id = $2 AND b.blocked_id = cp.user_id)
         OR (b.blocker_id = cp.user_id AND b.blocked_id = $2)
       WHERE cp.conversation_id = $1 AND cp.user_id <> $2
       LIMIT 1`,
      [id, userId]
    );
    if (blocked.rows.length) {
      return res.status(403).json({ error: 'Cannot send message' });
    }

    const trimmed = (content || '').trim();
    const msgLang = trimmed ? detectLang(trimmed) : null;
    // Encrypt the body AND the media reference at rest. We do NOT queue a
    // translation: that would write the plaintext message into the shared
    // translations cache, defeating the encryption. content_lang is just a
    // language code, kept for display.
    const result = await query(
      `INSERT INTO messages
        (conversation_id, sender_id, content, content_lang, media_url, sources, gif_url)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING id, content, created_at, read, content_lang, media_url, sources, gif_url`,
      [id, userId, encrypt(trimmed), msgLang, hasMedia ? encrypt(mediaUrl) : null, cleanSources ? JSON.stringify(cleanSources) : null, hasGif ? encrypt(gifUrl) : null]
    );

    const message = result.rows[0];
    // Hand the client back the plaintext (the row + socket emit must not
    // leak the ciphertext we just stored).
    message.content = trimmed;
    message.media_url = hasMedia ? mediaUrl : null;
    message.gif_url = hasGif ? gifUrl : null;

    // Update conversation timestamp
    await query(
      `UPDATE conversations SET updated_at = NOW()
       WHERE id = $1`,
      [id]
    );

    // Get sender info
    const sender = await query(
      `SELECT username, display_name, avatar_url
       FROM users WHERE id = $1`,
      [userId]
    );

    const fullMessage = {
      ...message,
      sender_id: userId,
      sender_username: sender.rows[0].username,
      sender_display_name: sender.rows[0].display_name,
      sender_avatar_url: sender.rows[0].avatar_url,
    };

    // Emit to all participants via socket
    const io = req.app.get('io');
    const userSockets = req.app.get('userSockets');

    const participants = await query(
      `SELECT user_id FROM conversation_participants
       WHERE conversation_id = $1 AND user_id != $2`,
      [id, userId]
    );

    participants.rows.forEach(({ user_id }) => {
      const socketId = userSockets.get(user_id);
      if (socketId) {
        io.to(socketId).emit('new_message', {
          conversationId: id,
          message: fullMessage,
        });
      }
    });

    // Push notification — PWA-only (see src/services/push.js). Scoped
    // specifically to Adam's own replies, not every DM in general.
    if (sender.rows[0].username === 'adam') {
      const push = require('../services/push');
      // The owner gets Adam pushes ONLY from his /adam app (lab.js, and only when it isn't
      // open) — not for Obi DMs (owner's call, 2026-09-05). Other people who DM Adam here
      // still get notified when he answers.
      const OWNER = process.env.ADAM_OWNER_USERNAME || '';   // unset → no owner exemption
      const owner = await query('SELECT id FROM users WHERE username = $1', [OWNER]).then((r) => r.rows[0]?.id).catch(() => null);
      participants.rows.forEach(({ user_id }) => {
        if (owner && user_id === owner) return;
        push.sendToUser(user_id, { title: 'Obi', body: 'Adam sent you a message', url: `/conversation/${id}` }).catch(() => {});
      });
    }

    res.status(201).json({ message: fullMessage });
  } catch (error) {
    console.error('Send message error:', error);
    res.status(500).json({ error: 'Failed to send message' });
  }
});

// Ephemeral presence in a conversation — "thinking" / "typing" / "idle".
// Emits a live socket event to the other participants (no DB write). Used by
// Adam to show he's working on a reply, like a live chat.
router.post('/conversations/:id/status', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const status = ['seen', 'thinking', 'reading', 'watching', 'generating', 'gut', 'articulating', 'typing'].includes(req.body?.status) ? req.body.status : 'idle';

    const member = await query(
      `SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (member.rows.length === 0) return res.status(403).json({ error: 'Not a member' });

    const io = req.app.get('io');
    const userSockets = req.app.get('userSockets');
    const sender = await query('SELECT username FROM users WHERE id = $1', [userId]);
    const participants = await query(
      `SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id != $2`,
      [id, userId]
    );
    participants.rows.forEach(({ user_id }) => {
      const socketId = userSockets?.get(user_id);
      if (socketId) io.to(socketId).emit('message_status', { conversationId: id, userId, username: sender.rows[0]?.username, status });
    });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to set status' });
  }
});

// Live reply streaming — pushes a sender's partial reply text to the other
// participants so they watch it type in real time. Ephemeral (no DB write); the
// real persisted message is sent separately via the normal route. done:true
// tells the client to clear the live bubble.
router.post('/conversations/:id/stream', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const text = String(req.body?.text || '').slice(0, 6000);
    const done = !!req.body?.done;

    const member = await query(
      `SELECT 1 FROM conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
      [id, userId]
    );
    if (member.rows.length === 0) return res.status(403).json({ error: 'Not a member' });

    const io = req.app.get('io');
    const userSockets = req.app.get('userSockets');
    const sender = await query('SELECT username FROM users WHERE id = $1', [userId]);
    const participants = await query(
      `SELECT user_id FROM conversation_participants WHERE conversation_id = $1 AND user_id != $2`,
      [id, userId]
    );
    participants.rows.forEach(({ user_id }) => {
      const socketId = userSockets?.get(user_id);
      if (socketId) io.to(socketId).emit('message_stream', { conversationId: id, userId, username: sender.rows[0]?.username, text, done });
    });
    res.json({ ok: true });
  } catch (error) {
    res.status(500).json({ error: 'Failed to stream' });
  }
});

// Get total unread message count
router.get('/unread-count', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT COUNT(m.id) as count
       FROM messages m
       JOIN conversation_participants cp
         ON cp.conversation_id = m.conversation_id
         AND cp.user_id = $1
       WHERE m.sender_id != $1
         AND m.read = false`,
      [req.user.userId]
    );
    res.json({ count: parseInt(result.rows[0].count) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get count' });
  }
});

// POST /api/messages/adam-feedback — a 👍/👎 (+ optional note) on one of Adam's
// replies, from the Lab or a DM. Builds a preference dataset for training him
// (DPO later); a 👎 in a DM also feeds his immediate correction/tuning signal.
router.post('/adam-feedback', authMiddleware, async (req, res) => {
  const { rating, prompt, reply, note, source, conversationId } = req.body || {};
  if (rating !== 'up' && rating !== 'down') return res.status(400).json({ error: 'rating must be up or down' });
  try {
    await query(`CREATE TABLE IF NOT EXISTS adam_feedback (
      id BIGSERIAL PRIMARY KEY,
      user_id UUID, source TEXT, conversation_id UUID, rating TEXT NOT NULL,
      prompt TEXT, reply TEXT, note TEXT, created_at TIMESTAMPTZ DEFAULT NOW())`);
    const r = await query(
      `INSERT INTO adam_feedback (user_id, source, conversation_id, rating, prompt, reply, note)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [req.user.userId, source || 'lab', conversationId || null, rating,
       String(prompt || '').slice(0, 4000), String(reply || '').slice(0, 8000), note ? String(note).slice(0, 1000) : null]
    );
    // Immediate signal: a 👎 in a DM is a correction — feed his existing tuning loop.
    if (rating === 'down' && conversationId) { try { await require('../../adam/metrics').markCorrected(conversationId); } catch { /* best-effort */ } }
    res.json({ ok: true, id: r.rows[0].id });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// PATCH /api/messages/adam-feedback/:id — attach an optional "why" note to a
// rating (the reason is gold for training: WHAT to reward, not just yes/no).
router.patch('/adam-feedback/:id', authMiddleware, async (req, res) => {
  try {
    await query('UPDATE adam_feedback SET note = $1 WHERE id = $2 AND user_id = $3',
      [String(req.body?.note || '').slice(0, 1000), req.params.id, req.user.userId]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

module.exports = router;
