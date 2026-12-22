const express = require('express');
const { query, pool } = require('../db');
const authMiddleware = require('../middleware/auth');
const { notBlockedSql } = require('../db/visibility');

const router = express.Router();

const MAX_SLOT = 100;        // testing cap; raise later for production
const MAX_PLAYLIST = 10;
// Per-type cap: the video (movie) channel and the music channel each hold
// at most this many LIVE broadcasts (own original posts, post_to_channels,
// NOT private). They're counted SEPARATELY, so a creator can have up to 10
// movies AND 10 music broadcasts. Private videos are an unlimited stash and
// don't count — rotate by toggling private <-> public/obi_only. Cloudflare
// Stream serves the bytes now, so this is a curation cap, not a hardware one.
const MAX_LIVE_BROADCASTS = 10;

// Count a creator's current live (non-private, own-original) channel
// broadcasts of a single media_type ('video' or 'album').
async function countLiveBroadcasts(userId, mediaType) {
  const r = await query(
    `SELECT COUNT(*)::int AS n FROM posts
      WHERE user_id = $1 AND deleted_at IS NULL
        AND post_to_channels = true
        AND original_post_id IS NULL
        AND media_type = $2
        AND visibility <> 'private'`,
    [userId, mediaType]
  );
  return r.rows[0].n;
}

// How many of a creator's broadcasts of `mediaType` are currently AIRING —
// i.e. sitting in their broadcast lineup. This (not the count of public
// videos) is what the 10-slot channel cap is measured against.
async function countAiredBroadcasts(userId, mediaType) {
  const r = await query(
    `SELECT COUNT(*)::int AS n
       FROM broadcast_playlist bp
       JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL
      WHERE bp.creator_id = $1 AND p.media_type = $2`,
    [userId, mediaType]
  );
  return r.rows[0].n;
}

// ── Schema bootstrap (runs once at module load) ────────────────────────────
// Per-viewer channel lineup (which creator sits on which slot for the
// viewer). Decoupled from follow state: unfollowing keeps the slot so
// you can re-follow without losing the assignment.
//
// Per-creator broadcast playlist (curated ordered set of up to 10 of
// the creator's own posts to broadcast on their channel). When unset,
// the channel falls back to "latest 10 channel posts".
(async () => {
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS channel_lineup (
        viewer_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        slot_number INT  NOT NULL CHECK (slot_number BETWEEN 1 AND ${MAX_SLOT}),
        creator_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (viewer_id, slot_number),
        UNIQUE (viewer_id, creator_id)
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS broadcast_playlist (
        creator_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        position   INT  NOT NULL CHECK (position BETWEEN 1 AND ${MAX_PLAYLIST}),
        post_id    UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        created_at TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (creator_id, position),
        UNIQUE (creator_id, post_id)
      )
    `);
    // Purge any pre-existing lineup rows that pin an admin to a
    // slot. Admins are system accounts and must be invisible — see
    // matching follows purge in src/index.js. Run BEFORE the backfill
    // so the backfill doesn't re-introduce them from leftover follows.
    await query(`DELETE FROM channel_lineup WHERE creator_id IN (SELECT id FROM users WHERE system_account = TRUE)`);
    // One-time backfill: any viewer with existing follows but no
    // lineup rows gets their existing follows mapped to slots 1..N
    // by follow order. After that, ensureLineupSlot handles new
    // follows. We only backfill viewers with zero lineup rows so
    // re-running this is a no-op.
    await query(`
      INSERT INTO channel_lineup (viewer_id, slot_number, creator_id)
      SELECT
        f.follower_id,
        ROW_NUMBER() OVER (PARTITION BY f.follower_id ORDER BY f.created_at ASC),
        f.following_id
      FROM follows f
      JOIN users u ON u.id = f.following_id
      WHERE u.system_account = FALSE
        AND NOT EXISTS (
          SELECT 1 FROM channel_lineup cl WHERE cl.viewer_id = f.follower_id
        )
      ON CONFLICT DO NOTHING
    `);
  } catch (e) {
    console.error('channels schema bootstrap error:', e.message);
  }
})();

// ── Helpers ─────────────────────────────────────────────────────────────────

// Insert the given creator into the viewer's next free slot (1..MAX_SLOT).
// Idempotent: no-op if the creator already occupies a slot. No-op if all
// MAX_SLOT slots are full. Exported as a helper so the follow routes can
// call it directly when a viewer follows a creator.
async function ensureLineupSlot(viewerId, creatorId) {
  await query(
    `WITH next_slot AS (
       SELECT MIN(n) AS slot FROM generate_series(1, ${MAX_SLOT}) n
       WHERE NOT EXISTS (
         SELECT 1 FROM channel_lineup
         WHERE viewer_id = $1 AND slot_number = n
       )
     )
     INSERT INTO channel_lineup (viewer_id, slot_number, creator_id)
     SELECT $1, slot, $2 FROM next_slot WHERE slot IS NOT NULL
     ON CONFLICT (viewer_id, creator_id) DO NOTHING`,
    [viewerId, creatorId]
  );
}

// Merged view of a viewer's lineup: their manual `channel_lineup` rows
// plus a deterministic random fill of every remaining slot up to
// MAX_SLOT. The random fill is keyed by (viewer_id, today's Central
// date), so it stays stable across requests within a day and rotates
// at midnight America/Chicago. Eligible creators are non-viewer users
// who have a profile pic and at least one channel-eligible post.
async function loadMergedLineup(viewerId) {
  const slots = await query(
    `WITH params AS (
       SELECT to_char((NOW() AT TIME ZONE 'America/Chicago')::date, 'YYYY-MM-DD') AS day
     ),
     manual AS (
       -- Hide manually-assigned slots whose creator is no longer
       -- discoverable (admin shadow-ban / "followers only"), unless
       -- the viewer is actually following them. We filter at read
       -- time rather than deleting channel_lineup rows so the slot
       -- returns intact if the ban is later lifted. Filtered slots
       -- fall through to the empty_slots CTE and get auto-filled.
       -- Also drop any pair under a mutual block — block clears the
       -- pinning at block-time, but defend the read path too.
       SELECT cl.slot_number, cl.creator_id, FALSE AS is_auto
       FROM channel_lineup cl
       JOIN users u ON u.id = cl.creator_id
       WHERE cl.viewer_id = $1
         AND ${notBlockedSql('$1', 'cl.creator_id')}
         AND (
           u.discoverable = TRUE
           OR EXISTS (
             SELECT 1 FROM follows f
             WHERE f.follower_id = $1 AND f.following_id = cl.creator_id
           )
         )
         -- Only surface a pinned creator once they have actual channel
         -- content. Until then the slot falls through to auto-fill; the
         -- pin is preserved and reappears at its slot when they post.
         AND EXISTS (
           SELECT 1 FROM posts p
           WHERE p.user_id = cl.creator_id
             AND p.deleted_at IS NULL
             AND p.post_to_channels = TRUE
             AND p.media_type IN ('video', 'album')
             AND p.visibility <> 'private'
         )
     ),
     empty_slots AS (
       SELECT n AS slot_number FROM generate_series(1, $2::int) n
       WHERE NOT EXISTS (SELECT 1 FROM manual m WHERE m.slot_number = n)
     ),
     eligible AS (
       SELECT u.id AS creator_id FROM users u
       WHERE u.id <> $1
         AND u.avatar_url IS NOT NULL AND u.avatar_url <> ''
         AND u.discoverable = TRUE
         AND u.system_account = FALSE
         AND u.profile_public = TRUE
         AND ${notBlockedSql('$1', 'u.id')}
         AND NOT EXISTS (SELECT 1 FROM manual m WHERE m.creator_id = u.id)
         AND EXISTS (
           SELECT 1 FROM posts p
           WHERE p.user_id = u.id
             AND p.deleted_at IS NULL
             AND p.post_to_channels = TRUE
             AND p.media_type IN ('video', 'album')
             AND p.visibility <> 'private'
         )
     ),
     shuffled AS (
       SELECT e.creator_id,
              ROW_NUMBER() OVER (
                ORDER BY hashtextextended(
                  e.creator_id::text || $1::text || (SELECT day FROM params), 0
                )
              ) AS rn
       FROM eligible e
     ),
     slot_seq AS (
       SELECT slot_number,
              ROW_NUMBER() OVER (ORDER BY slot_number ASC) AS rn
       FROM empty_slots
     ),
     auto AS (
       SELECT s.slot_number, sh.creator_id, TRUE AS is_auto
       FROM slot_seq s
       JOIN shuffled sh ON sh.rn = s.rn
     )
     SELECT slot_number, creator_id, is_auto FROM manual
     UNION ALL
     SELECT slot_number, creator_id, is_auto FROM auto
     ORDER BY slot_number ASC`,
    [viewerId, MAX_SLOT]
  );
  if (slots.rows.length === 0) return [];
  const creatorIds = slots.rows.map(r => r.creator_id);
  const info = await query(
    `SELECT u.id, u.username, u.display_name, u.avatar_url,
            EXISTS(
              SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = u.id
            ) AS is_following,
            (SELECT COUNT(*)::int FROM broadcast_playlist bp WHERE bp.creator_id = u.id) AS playlist_count
     FROM users u
     WHERE u.id = ANY($2::uuid[])`,
    [viewerId, creatorIds]
  );
  const byId = new Map(info.rows.map(r => [r.id, r]));
  return slots.rows.map(s => {
    const u = byId.get(s.creator_id);
    return {
      slot_number: s.slot_number,
      creator_id: s.creator_id,
      creator_username: u?.username ?? null,
      creator_display_name: u?.display_name ?? null,
      creator_avatar_url: u?.avatar_url ?? null,
      is_following: !!u?.is_following,
      playlist_count: u?.playlist_count ?? 0,
      is_auto: s.is_auto,
    };
  });
}

// ── Lineup endpoints ────────────────────────────────────────────────────────

// GET /api/channels/lineup — the viewer's full slot lineup. Manual rows
// from channel_lineup are returned with is_auto=false; every remaining
// slot up to MAX_SLOT is filled with a deterministic random creator
// (is_auto=true) that rotates daily at midnight America/Chicago.
router.get('/lineup', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const merged = await loadMergedLineup(userId);
    res.json({ lineup: merged });
  } catch (e) {
    console.error('lineup get error:', e);
    res.status(500).json({ error: 'Failed to load lineup' });
  }
});

// PUT /api/channels/lineup — replace the lineup atomically with the
// provided set of {slot_number, creator_id} assignments. Used by the
// Guide editor when the viewer drags creators between slots.
router.put('/lineup', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { assignments } = req.body;
    if (!Array.isArray(assignments)) {
      return res.status(400).json({ error: 'assignments must be an array' });
    }
    // Validate
    const slotsSeen = new Set();
    const creatorsSeen = new Set();
    for (const a of assignments) {
      const slot = parseInt(a?.slot_number, 10);
      const creator = a?.creator_id;
      if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) {
        return res.status(400).json({ error: `Invalid slot ${a?.slot_number}` });
      }
      if (!creator || typeof creator !== 'string') {
        return res.status(400).json({ error: 'Each entry needs a creator_id' });
      }
      if (slotsSeen.has(slot)) {
        return res.status(400).json({ error: `Duplicate slot ${slot}` });
      }
      if (creatorsSeen.has(creator)) {
        return res.status(400).json({ error: `Duplicate creator ${creator}` });
      }
      slotsSeen.add(slot);
      creatorsSeen.add(creator);
    }
    // Reject any attempt to pin an admin (system account) to a slot.
    // Single-batch check so the error matches the per-slot endpoint.
    if (creatorsSeen.size > 0) {
      const admins = await query(
        `SELECT 1 FROM users WHERE id = ANY($1::uuid[]) AND system_account = TRUE LIMIT 1`,
        [Array.from(creatorsSeen)]
      );
      if (admins.rows.length) {
        return res.status(404).json({ error: 'Unknown creator' });
      }
    }
    // Atomic replace
    await query('BEGIN');
    try {
      await query('DELETE FROM channel_lineup WHERE viewer_id = $1', [userId]);
      for (const a of assignments) {
        await query(
          `INSERT INTO channel_lineup (viewer_id, slot_number, creator_id)
           VALUES ($1, $2, $3)`,
          [userId, a.slot_number, a.creator_id]
        );
      }
      await query('COMMIT');
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
    res.json({ message: 'Lineup updated' });
  } catch (e) {
    console.error('lineup put error:', e);
    // Foreign-key / unique violations bubble up here with PG error codes;
    // surface a clear 400 for the obvious user-side cases.
    if (e.code === '23503') return res.status(400).json({ error: 'Unknown creator' });
    if (e.code === '23505') return res.status(400).json({ error: 'Duplicate slot or creator' });
    res.status(500).json({ error: 'Failed to update lineup' });
  }
});

// PUT /api/channels/lineup/:slot — drop creator_id onto a specific
// slot. One-tap action from the Guide's "Add" buttons. Behaviors:
//   * auto-follows the creator if not already
//   * if the creator was already on a different slot AND the new slot
//     is occupied → swap (occupant goes to the creator's old slot)
//   * if the creator was on a different slot AND the new slot is free
//     → move (UPDATE)
//   * if the creator was not in the lineup AND the new slot is occupied
//     → evict the occupant (the user explicitly chose to put someone
//     new on that slot — destructive but minimal-surprise)
//   * if both are free / new → INSERT
router.put('/lineup/:slot', authMiddleware, async (req, res) => {
  try {
    const viewerId = req.user.userId;
    const slot = parseInt(req.params.slot, 10);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) {
      return res.status(400).json({ error: 'Invalid slot' });
    }
    const { creator_id } = req.body || {};
    if (!creator_id) return res.status(400).json({ error: 'creator_id required' });
    if (creator_id === viewerId) {
      return res.status(400).json({ error: 'Channel 0 is reserved for your own broadcast' });
    }
    const u = await query('SELECT id, is_admin, system_account FROM users WHERE id = $1', [creator_id]);
    if (!u.rows.length) return res.status(404).json({ error: 'Creator not found' });
    // Admin accounts are invisible to other users. Reject any
    // attempt to pin them to a slot — match the discovery 404.
    if (u.rows[0].system_account) return res.status(404).json({ error: 'Creator not found' });

    await query('BEGIN');
    try {
      // Auto-follow so the lineup row is consistent with the follow state.
      await query(
        'INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
        [viewerId, creator_id]
      );
      const oldRes = await query(
        'SELECT slot_number FROM channel_lineup WHERE viewer_id = $1 AND creator_id = $2',
        [viewerId, creator_id]
      );
      const oldSlot = oldRes.rows[0]?.slot_number ?? null;
      if (oldSlot === slot) {
        await query('COMMIT');
        return res.json({ message: 'Already at slot', slot_number: slot });
      }
      const occRes = await query(
        'SELECT creator_id FROM channel_lineup WHERE viewer_id = $1 AND slot_number = $2',
        [viewerId, slot]
      );
      const occupantId = occRes.rows[0]?.creator_id ?? null;

      if (occupantId && oldSlot != null) {
        // Swap occupant into the creator's old slot.
        await query(
          'DELETE FROM channel_lineup WHERE viewer_id = $1 AND slot_number IN ($2, $3)',
          [viewerId, slot, oldSlot]
        );
        await query(
          'INSERT INTO channel_lineup (viewer_id, slot_number, creator_id) VALUES ($1, $2, $3)',
          [viewerId, oldSlot, occupantId]
        );
        await query(
          'INSERT INTO channel_lineup (viewer_id, slot_number, creator_id) VALUES ($1, $2, $3)',
          [viewerId, slot, creator_id]
        );
      } else if (occupantId) {
        // Creator is new; evict the existing occupant from the lineup.
        await query(
          'DELETE FROM channel_lineup WHERE viewer_id = $1 AND slot_number = $2',
          [viewerId, slot]
        );
        await query(
          'INSERT INTO channel_lineup (viewer_id, slot_number, creator_id) VALUES ($1, $2, $3)',
          [viewerId, slot, creator_id]
        );
      } else if (oldSlot != null) {
        // Slot is free; just move the existing row.
        await query(
          'UPDATE channel_lineup SET slot_number = $1 WHERE viewer_id = $2 AND creator_id = $3',
          [slot, viewerId, creator_id]
        );
      } else {
        await query(
          'INSERT INTO channel_lineup (viewer_id, slot_number, creator_id) VALUES ($1, $2, $3)',
          [viewerId, slot, creator_id]
        );
      }
      await query('COMMIT');
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
    res.json({ message: 'Slot set', slot_number: slot });
  } catch (e) {
    console.error('lineup place error:', e);
    res.status(500).json({ error: 'Failed to set slot' });
  }
});

// DELETE /api/channels/lineup/:slot — remove a single slot assignment.
router.delete('/lineup/:slot', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const slot = parseInt(req.params.slot, 10);
    if (!Number.isInteger(slot) || slot < 1 || slot > MAX_SLOT) {
      return res.status(400).json({ error: 'Invalid slot' });
    }
    const result = await query(
      `DELETE FROM channel_lineup
       WHERE viewer_id = $1 AND slot_number = $2 RETURNING slot_number`,
      [userId, slot]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Slot not assigned' });
    }
    res.json({ message: 'Slot cleared', slot_number: slot });
  } catch (e) {
    console.error('lineup delete error:', e);
    res.status(500).json({ error: 'Failed to clear slot' });
  }
});

// ── Playlist endpoints ──────────────────────────────────────────────────────

// GET /api/channels/playlist/me — your own broadcast playlist (custom).
// If you haven't set one explicitly, the channels system falls back to
// "latest 10 channel posts" at render time — this endpoint reports only
// your explicit choices (or an empty array if none).
router.get('/playlist/me', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    // The lineup is the creator's curated SELECTION (broadcast_playlist) of
    // which broadcasts air on their channel, in order. It is independent of
    // how many videos they've published — they pick up to 10 here. Removing a
    // row frees a slot; the dropped video stays in their library.
    const result = await query(
      `SELECT
         bp.position,
         p.id AS post_id, p.caption, p.media_url, p.media_type,
         p.album_title, p.visibility, p.ownership_type, p.created_at
       FROM broadcast_playlist bp
       JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL
       WHERE bp.creator_id = $1
       ORDER BY bp.position ASC`,
      [userId]
    );
    res.json({ playlist: result.rows });
  } catch (e) {
    console.error('playlist get error:', e);
    res.status(500).json({ error: 'Failed to load playlist' });
  }
});

// PUT /api/channels/playlist/me — replace your playlist atomically.
// Body: { post_ids: [string, ...] } in broadcast order, max 10. Each
// post must be one of your own posts (deleted posts are rejected).
// Hard cap on the combined byte size of what plays on a single
// channel — keeps a creator's curated lineup from being prohibitively
// expensive to stream. Sum is enforced both at curation save time
// (rejecting the PUT) and in the fallback path that picks the
// "latest 10 originals" when no playlist is set.
const MAX_CHANNEL_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB

router.put('/playlist/me', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const { post_ids } = req.body;
    if (!Array.isArray(post_ids)) {
      return res.status(400).json({ error: 'post_ids must be an array' });
    }
    if (post_ids.length > MAX_PLAYLIST) {
      return res.status(400).json({ error: `Playlist is limited to ${MAX_PLAYLIST} posts` });
    }
    // De-dup and validate ownership in one shot
    const seen = new Set();
    for (const id of post_ids) {
      if (typeof id !== 'string') return res.status(400).json({ error: 'Invalid post_id' });
      if (seen.has(id)) return res.status(400).json({ error: 'Duplicate post in playlist' });
      seen.add(id);
    }
    if (post_ids.length > 0) {
      const owned = await query(
        `SELECT id, COALESCE(media_bytes, 0)::bigint AS media_bytes
         FROM posts
         WHERE id = ANY($1::uuid[])
           AND user_id = $2
           AND deleted_at IS NULL`,
        [post_ids, userId]
      );
      if (owned.rows.length !== post_ids.length) {
        return res.status(400).json({ error: 'One or more posts are not yours or no longer exist' });
      }
      // Sum the byte sizes (returned as strings from BIGINT) and reject
      // if it'd push the channel over the 10 GB stream cap.
      const total = owned.rows.reduce((s, r) => s + Number(r.media_bytes || 0), 0);
      if (total > MAX_CHANNEL_BYTES) {
        const totalGb = (total / (1024 ** 3)).toFixed(2);
        return res.status(400).json({
          error: `Channel stream limit: 10 GB max. Selected playlist is ${totalGb} GB. Drop a heavier broadcast to fit.`,
        });
      }
    }
    await query('BEGIN');
    try {
      await query('DELETE FROM broadcast_playlist WHERE creator_id = $1', [userId]);
      for (let i = 0; i < post_ids.length; i++) {
        await query(
          `INSERT INTO broadcast_playlist (creator_id, position, post_id)
           VALUES ($1, $2, $3)`,
          [userId, i + 1, post_ids[i]]
        );
      }
      await query('COMMIT');
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
    res.json({ message: 'Playlist updated', length: post_ids.length });
  } catch (e) {
    console.error('playlist put error:', e);
    res.status(500).json({ error: 'Failed to update playlist' });
  }
});

// GET /api/channels/capacity — storage headroom, plus how full each
// channel's airing LINEUP is (broadcast_playlist), per type. Publishing is
// no longer capped by count (only storage), so these counts are
// informational — the hard 10-slot cap lives on PUT /channels/playlist/me.
router.get('/capacity', authMiddleware, async (req, res) => {
  try {
    const uid = req.user.userId;
    const { getVideoStorage, BYTES_PER_GB } = require('./upload');
    const [video, album, vs] = await Promise.all([
      countAiredBroadcasts(uid, 'video'),
      countAiredBroadcasts(uid, 'album'),
      getVideoStorage(uid),
    ]);
    res.json({
      max: MAX_PLAYLIST,
      video: { count: video, full: video >= MAX_PLAYLIST },
      music: { count: album, full: album >= MAX_PLAYLIST },
      storage: {
        usedGb: +(vs.used / BYTES_PER_GB).toFixed(2),
        quotaGb: vs.quotaGb,
        full: vs.used >= vs.quota,
      },
    });
  } catch (e) {
    console.error('capacity error:', e);
    res.status(500).json({ error: 'Failed to load channel capacity' });
  }
});

// GET /api/channels/playlist/:username — read another creator's
// playlist. The viewer's visibility is enforced per-post (private posts
// are dropped; obi_only/followers gated like the rest of the feed).
router.get('/playlist/:username', authMiddleware, async (req, res) => {
  try {
    const viewerId = req.user.userId;
    const { username } = req.params;
    const u = await query('SELECT id FROM users WHERE username = $1', [username]);
    if (!u.rows.length) return res.status(404).json({ error: 'User not found' });
    const creatorId = u.rows[0].id;
    // A viewer's channel airs the creator's curated lineup (broadcast_playlist)
    // in order, gated by per-viewer visibility (private never airs; obi_only/
    // public always; followers-only only to followers).
    const result = await query(
      `SELECT
         bp.position,
         p.id AS post_id, p.caption, p.media_url, p.media_type,
         p.album_title, p.visibility, p.ownership_type, p.created_at
       FROM broadcast_playlist bp
       JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL
       WHERE bp.creator_id = $1
         AND p.visibility != 'private'
         AND (
           p.visibility IN ('public', 'obi_only')
           OR p.user_id = $2
           OR (p.visibility = 'followers' AND EXISTS (
             SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = bp.creator_id
           ))
         )
       ORDER BY bp.position ASC`,
      [creatorId, viewerId]
    );
    res.json({ playlist: result.rows });
  } catch (e) {
    console.error('playlist read error:', e);
    res.status(500).json({ error: 'Failed to load playlist' });
  }
});

// Slot a freshly-uploaded channel original into position 1 of the creator's
// CURATED broadcast lineup, shifting the rest down and capping at MAX_PLAYLIST
// (the oldest curated slot falls off). Returns true if it touched a playlist.
// No-op when the creator has no curated playlist — the channel-content
// fallback already shows their latest originals newest-first, so a new upload
// already leads without any rows. Runs in a real transaction on a dedicated
// client, because the shared `query` helper checks out a pooled connection
// per call, so BEGIN/COMMIT across separate query() calls would not be atomic.
async function prependBroadcastSlot(creatorId, postId) {
  const client = await pool.connect();
  try {
    // Existing curated slots (skip soft-deleted posts), with their byte sizes.
    const existing = await client.query(
      `SELECT bp.post_id, COALESCE(p.media_bytes, 0)::bigint AS bytes
         FROM broadcast_playlist bp
         JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL
        WHERE bp.creator_id = $1
        ORDER BY bp.position`,
      [creatorId]
    );
    if (!existing.rows.length) return false;   // no curated lineup → fallback handles it

    const newBytes = Number(
      (await client.query('SELECT COALESCE(media_bytes, 0)::bigint AS bytes FROM posts WHERE id = $1', [postId])).rows[0]?.bytes || 0
    );
    // New post leads; then prior slots (minus any dup), capped at MAX_PLAYLIST.
    let cand = [{ post_id: postId, bytes: newBytes }]
      .concat(existing.rows.filter((r) => r.post_id !== postId).map((r) => ({ post_id: r.post_id, bytes: Number(r.bytes) })))
      .slice(0, MAX_PLAYLIST);
    // Trim from the end (oldest first) so the lineup stays under the 10 GB
    // stream cap the manual curation path enforces. Always keep the new post.
    let sum = cand.reduce((s, r) => s + r.bytes, 0);
    while (cand.length > 1 && sum > MAX_CHANNEL_BYTES) { sum -= cand[cand.length - 1].bytes; cand.pop(); }
    const ordered = cand.map((r) => r.post_id);

    await client.query('BEGIN');
    await client.query('DELETE FROM broadcast_playlist WHERE creator_id = $1', [creatorId]);
    for (let i = 0; i < ordered.length; i++) {
      await client.query(
        'INSERT INTO broadcast_playlist (creator_id, position, post_id) VALUES ($1, $2, $3)',
        [creatorId, i + 1, ordered[i]]
      );
    }
    await client.query('COMMIT');
    return true;
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch (_) { /* ignore */ }
    throw e;
  } finally {
    client.release();
  }
}

module.exports = { router, ensureLineupSlot, loadMergedLineup, countLiveBroadcasts, MAX_LIVE_BROADCASTS, prependBroadcastSlot };
