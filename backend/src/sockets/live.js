// Live broadcast rooms — chat, hearts, and viewer count over Socket.IO.
//
// Registered per-connection from the io.on('connection') handler in index.js.
// One Socket.IO room per live post ('live:<postId>'); membership IS the viewer
// count, so we get it for free from the room size.
//
// Access is gated on JOIN with the SAME visibility/block/follow rules as
// GET /posts/:id/stream-url, so chat can't surface a stream a viewer couldn't
// otherwise watch. Chat is EPHEMERAL (not persisted) — like IG Live and like
// Obi's existing live message_stream events.
//
// Client → server:  live:join {postId} · live:leave {postId}
//                    live:chat {postId, text} · live:heart {postId}
// Server → client:  live:viewers {postId, count} · live:chat {...}
//                    live:heart {postId, ts} · live:error {message}

const { query } = require('../db');
// Module-ref (not destructured) so guest-token verification resolves at call
// time regardless of route/socket load order.
const liveRoutes = require('../routes/live');

const ROOM = (postId) => `live:${postId}`;
const MAX_CHAT_LEN = 500;
// Simple per-socket throttle: at most CHAT_BURST messages per CHAT_WINDOW_MS.
const CHAT_BURST = 5;
const CHAT_WINDOW_MS = 5000;
const HEART_WINDOW_MS = 500; // one heart per 0.5s per socket

function roomCount(io, postId) {
  return io.sockets.adapter.rooms.get(ROOM(postId))?.size || 0;
}

// Replicates the stream-url gate (posts.js). Returns { ok } or { ok:false }.
// viewerId may be null (anonymous viewer with an invite-gated socket).
async function canWatch(viewerId, postId) {
  const r = await query(
    `SELECT p.user_id, p.visibility, p.is_live, u.profile_public
       FROM posts p JOIN users u ON u.id = p.user_id
      WHERE p.id = $1 AND p.deleted_at IS NULL`,
    [postId]
  );
  if (!r.rows.length) return { ok: false };
  const post = r.rows[0];
  if (!post.is_live) return { ok: false }; // chat rooms exist only while live

  const isOwner = viewerId && viewerId === post.user_id;
  if (isOwner) return { ok: true, post };
  if (post.visibility === 'private') return { ok: false };

  if (viewerId) {
    const b = await query(
      `SELECT EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$1 AND blocked_id=$2) AS a,
              EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$2 AND blocked_id=$1) AS b`,
      [post.user_id, viewerId]
    );
    if (b.rows[0].a || b.rows[0].b) return { ok: false };
  }

  const needsFollow = !post.profile_public || post.visibility === 'followers';
  if (post.visibility === 'obi_only' && !viewerId) return { ok: false };
  if (needsFollow) {
    if (!viewerId) return { ok: false };
    const f = await query(
      'SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2',
      [viewerId, post.user_id]
    );
    if (!f.rows.length) return { ok: false };
  }
  return { ok: true, post };
}

// In-memory token check for chat spam (per socket, ephemeral).
function chatAllowed(socket) {
  const now = Date.now();
  const hits = (socket.data.liveChatHits || []).filter(t => now - t < CHAT_WINDOW_MS);
  if (hits.length >= CHAT_BURST) { socket.data.liveChatHits = hits; return false; }
  hits.push(now);
  socket.data.liveChatHits = hits;
  return true;
}

function sanitize(text) {
  return String(text || '')
    .replace(/<[^>]*>/g, '')   // strip HTML tags
    .replace(/\s+/g, ' ')       // collapse whitespace/newlines
    .trim()
    .slice(0, MAX_CHAT_LEN);
}

function registerLiveHandlers(io, socket) {
  socket.data.liveRooms = socket.data.liveRooms || new Set();

  socket.on('live:join', async ({ postId, guestToken } = {}) => {
    try {
      if (!postId) return;
      let guestNm = null;
      if (guestToken) {
        // Guest path: a valid per-stream guest token replaces the member gate
        // (the code was already checked at guest-pass). The stream must still be
        // live + guest-enabled.
        const g = liveRoutes.verifyGuestToken('Bearer ' + guestToken, postId);
        if (g) {
          const r = await query('SELECT is_live, live_guest_enabled FROM posts WHERE id = $1 AND deleted_at IS NULL', [postId]);
          if (r.rows.length && r.rows[0].is_live && r.rows[0].live_guest_enabled) guestNm = g.name;
        }
        if (!guestNm) return socket.emit('live:error', { message: 'Cannot join this stream.' });
      } else {
        const gate = await canWatch(socket.userId || null, postId);
        if (!gate.ok) return socket.emit('live:error', { message: 'Cannot join this stream.' });
      }

      socket.join(ROOM(postId));
      socket.data.liveRooms.add(postId);

      if (guestNm) {
        // Remember the guest's display name per room (a socket could, in theory,
        // be in more than one room).
        socket.data.liveGuest = socket.data.liveGuest || {};
        socket.data.liveGuest[postId] = guestNm;
      } else if (socket.userId && !socket.data.liveIdentity) {
        // Cache the member identity once per socket (avoids a DB hit per message).
        const u = await query('SELECT username, display_name, avatar_url FROM users WHERE id = $1', [socket.userId]);
        if (u.rows.length) socket.data.liveIdentity = u.rows[0];
      }

      io.to(ROOM(postId)).emit('live:viewers', { postId, count: roomCount(io, postId) });
    } catch (e) {
      console.error('[live-socket] join error:', e.message);
      socket.emit('live:error', { message: 'Join failed.' });
    }
  });

  socket.on('live:leave', ({ postId } = {}) => {
    if (!postId || !socket.data.liveRooms.has(postId)) return;
    socket.leave(ROOM(postId));
    socket.data.liveRooms.delete(postId);
    io.to(ROOM(postId)).emit('live:viewers', { postId, count: roomCount(io, postId) });
  });

  socket.on('live:chat', ({ postId, text } = {}) => {
    // In the room, under the rate cap, with real text — as a MEMBER or a valid
    // GUEST for this room (guest name captured at join).
    if (!postId || !socket.rooms.has(ROOM(postId))) return;
    const guestNm = socket.data.liveGuest?.[postId];
    const isMember = !!socket.userId;
    if (!isMember && !guestNm) return;
    const clean = sanitize(text);
    if (!clean) return;
    if (!chatAllowed(socket)) {
      return socket.emit('live:error', { message: 'You\'re sending messages too fast.' });
    }
    const id = socket.data.liveIdentity || {};
    io.to(ROOM(postId)).emit('live:chat', {
      postId,
      userId: isMember ? socket.userId : null,
      username: isMember ? (id.username || null) : null,
      displayName: isMember ? (id.display_name || null) : guestNm,
      avatarUrl: isMember ? (id.avatar_url || null) : null,
      guest: !isMember,
      text: clean,
      ts: Date.now(),
    });
    // NOTE: ephemeral by design (not persisted). TODO(moderation): per-viewer
    // block filtering + creator mute/kick land in the moderation slice (plan §10).
  });

  socket.on('live:heart', ({ postId } = {}) => {
    if (!postId || !socket.rooms.has(ROOM(postId))) return;
    const now = Date.now();
    if (now - (socket.data.lastHeart || 0) < HEART_WINDOW_MS) return;
    socket.data.lastHeart = now;
    io.to(ROOM(postId)).emit('live:heart', { postId, ts: now });
  });

  // On disconnect the socket auto-leaves its rooms; recompute each room's count
  // (subtract this socket, which is still counted during 'disconnecting').
  socket.on('disconnecting', () => {
    for (const postId of socket.data.liveRooms) {
      const count = Math.max(0, roomCount(io, postId) - 1);
      socket.to(ROOM(postId)).emit('live:viewers', { postId, count });
    }
  });
}

module.exports = { registerLiveHandlers };
