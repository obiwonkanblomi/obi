const express = require('express');
const bcrypt = require('bcrypt');
const { sensitiveLimiter } = require('../middleware/security');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { ensureLineupSlot } = require('./channels');
const { notBlockedSql } = require('../db/visibility');

const router = express.Router();

router.get('/search', authMiddleware, async (req, res) => {
  try {
    const { q } = req.query;
    if (!q || q.trim().length < 2) return res.json({ users: [] });

    // Shadow-banned users (discoverable = FALSE) drop out of fuzzy
    // search results — but if the viewer types the exact username
    // we still surface them, so direct follows by typed handle keep
    // working. That's the shadow-ban semantic admins want.
    //
    // Admin accounts are the exception: they're system accounts and
    // must NOT surface anywhere, exact match included.
    const exact = q.trim();
    const result = await query(
      `SELECT
        u.id, u.username, u.display_name, u.avatar_url, u.bio,
        COUNT(DISTINCT p.id) as post_count,
        COUNT(DISTINCT f.follower_id) as follower_count,
        EXISTS(
          SELECT 1 FROM follows
          WHERE follower_id = $2 AND following_id = u.id
        ) as is_following
       FROM users u
       LEFT JOIN posts p ON p.user_id = u.id AND p.deleted_at IS NULL
       LEFT JOIN follows f ON f.following_id = u.id
       WHERE (u.username ILIKE $1 OR u.display_name ILIKE $1)
         AND u.id != $2
         AND u.system_account = FALSE
         AND (u.discoverable = TRUE OR u.username = $3)
         AND (u.profile_public = TRUE OR u.username = $3)
         AND ${notBlockedSql('$2', 'u.id')}
       GROUP BY u.id
       ORDER BY follower_count DESC
       LIMIT 20`,
      [`%${exact}%`, req.user.userId, exact]
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error('Search error:', error);
    res.status(500).json({ error: 'Search failed' });
  }
});

router.get('/suggested', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT
        u.id, u.username, u.display_name, u.avatar_url, u.bio,
        COUNT(DISTINCT p.id) as post_count,
        COUNT(DISTINCT f.follower_id) as follower_count,
        EXISTS(
          SELECT 1 FROM follows
          WHERE follower_id = $1 AND following_id = u.id
        ) as is_following
       FROM users u
       LEFT JOIN posts p ON p.user_id = u.id AND p.deleted_at IS NULL
       LEFT JOIN follows f ON f.following_id = u.id
       WHERE u.id != $1
         AND u.discoverable = TRUE
         AND u.system_account = FALSE
         AND u.profile_public = TRUE
         AND ${notBlockedSql('$1', 'u.id')}
         AND u.id NOT IN (
           SELECT following_id FROM follows WHERE follower_id = $1
         )
       GROUP BY u.id
       ORDER BY follower_count DESC, post_count DESC
       LIMIT 20`,
      [req.user.userId]
    );
    res.json({ users: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load suggestions' });
  }
});

router.get('/me', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT id, username, email, obi_email, display_name,
        bio, avatar_url, created_at, is_admin FROM users WHERE id = $1`,
      [req.user.userId]
    );
    res.json({ user: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load user' });
  }
});

router.put('/me', authMiddleware, async (req, res) => {
  try {
    const { displayName, bio } = req.body;
    const result = await query(
      `UPDATE users SET
        display_name = $1, bio = $2, updated_at = NOW()
       WHERE id = $3
       RETURNING id, username, email, obi_email,
         display_name, bio, avatar_url, created_at`,
      [displayName || null, bio || null, req.user.userId]
    );
    res.json({ user: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update profile' });
  }
});

router.put('/me/avatar', authMiddleware, async (req, res) => {
  try {
    const { avatarUrl } = req.body;
    const result = await query(
      `UPDATE users SET avatar_url = $1, updated_at = NOW()
       WHERE id = $2
       RETURNING id, username, email, obi_email,
         display_name, bio, avatar_url, created_at`,
      [avatarUrl, req.user.userId]
    );
    res.json({ user: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Failed to update avatar' });
  }
});

router.get('/me/posts', authMiddleware, async (req, res) => {
  try {
    const ip = req.ip || req.socket.remoteAddress;
    try {
      await query(
        `INSERT INTO data_card_access_log (user_id, ip_address)
         VALUES ($1, $2)`,
        [req.user.userId, ip]
      );
    } catch (e) {
      console.error('Audit log error:', e);
    }

    const result = await query(
      `SELECT
        p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.created_at,
        p.deleted_at, p.ownership_type, p.visibility,
        p.phash_image, p.phash_video, p.watermark_enabled, p.downloads_enabled,
        oc.id as certificate_id,
        oc.certificate_data,
        oc.signature,
        oc.created_at as cert_issued_at
       FROM posts p
       LEFT JOIN ownership_certificates oc ON oc.post_id = p.id
       WHERE p.user_id = $1
       ORDER BY p.created_at DESC`,
      [req.user.userId]
    );
    res.json({ posts: result.rows });
  } catch (error) {
    console.error('Error loading posts:', error);
    res.status(500).json({ error: 'Failed to load posts' });
  }
});


router.get('/explore/channels', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const result = await query(
      `SELECT
          u.id, u.username, u.display_name, u.avatar_url,
          COUNT(DISTINCT p.id) as broadcast_count,
          COALESCE(SUM(p.repost_count), 0) as total_rebroadcasts,
          EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = u.id) as is_following
        FROM users u
        JOIN posts p ON p.user_id = u.id AND p.post_to_channels = true AND p.deleted_at IS NULL
        WHERE u.id != $1
          AND u.discoverable = TRUE
          AND u.system_account = FALSE
          AND u.profile_public = TRUE
          AND ${notBlockedSql('$1', 'u.id')}
        GROUP BY u.id
        ORDER BY total_rebroadcasts DESC, broadcast_count DESC
        LIMIT 50`,
      [userId]
    );
    res.json({ creators: result.rows });
  } catch (error) {
    console.error('Channel explore error:', error);
    res.status(500).json({ error: 'Failed to load creators' });
  }
});



router.post('/:username/follow', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const followerId = req.user.userId;
    const target = await query(
      `SELECT id, is_admin, system_account, requires_follow_approval FROM users WHERE username = $1`,
      [username]
    );
    if (!target.rows.length) return res.status(404).json({ error: 'User not found' });
    // Admin accounts must be invisible — mirror the discovery 404 so
    // a caller can't probe for the account by handle.
    if (target.rows[0].system_account) return res.status(404).json({ error: 'User not found' });
    const followingId = target.rows[0].id;
    if (followerId === followingId) return res.status(400).json({ error: 'Cannot follow yourself' });
    // Block check (either direction). Return 404 to match the
    // discovery surface — the blocked party should never know the
    // block exists from outside.
    const blocked = await query(
      `SELECT 1 FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2)
          OR (blocker_id = $2 AND blocked_id = $1)
       LIMIT 1`,
      [followerId, followingId]
    );
    if (blocked.rows.length) return res.status(404).json({ error: 'User not found' });
    // If the target requires approval, park this attempt as a
    // pending follow_request and notify the target. Idempotent on
    // duplicate request — repeat clicks just re-fire the notification.
    if (target.rows[0].requires_follow_approval) {
      // No-op if the follower is already following (shouldn't be
      // possible after a clean toggle, but be defensive).
      const already = await query(
        `SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2`,
        [followerId, followingId]
      );
      if (already.rows.length) return res.json({ message: 'Already following', state: 'following' });
      const reqRow = await query(
        `INSERT INTO follow_requests (requester_id, target_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING requester_id`,
        [followerId, followingId]
      );
      if (reqRow.rows.length) {
        const me = await query(`SELECT username FROM users WHERE id = $1`, [followerId]);
        try {
          const { createNotification } = require('../services/notifications');
          await createNotification(req.app, {
            userId: followingId,
            type: 'follow_request',
            title: 'Follow request',
            body: `@${me.rows[0].username} wants to follow you`,
            data: { userId: followerId, username: me.rows[0].username },
          });
        } catch (e) { console.error('follow_request notify:', e.message); }
      }
      return res.json({ message: 'Follow requested', state: 'requested' });
    }
    await query(
      'INSERT INTO follows (follower_id, following_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [followerId, followingId]
    );
    // Auto-assign the followed creator to the viewer's next free
    // channel slot. Idempotent on re-follow.
    try { await ensureLineupSlot(followerId, followingId); }
    catch (e) { console.error('lineup auto-assign:', e.message); }
    res.json({ message: 'Followed', state: 'following' });
  } catch (error) {
    console.error('Follow error:', error);
    res.status(500).json({ error: 'Failed to follow' });
  }
});

router.delete('/:username/follow', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const followerId = req.user.userId;
    const target = await query('SELECT id FROM users WHERE username = $1', [username]);
    if (!target.rows.length) return res.status(404).json({ error: 'User not found' });
    await query(
      'DELETE FROM follows WHERE follower_id = $1 AND following_id = $2',
      [followerId, target.rows[0].id]
    );
    res.json({ message: 'Unfollowed' });
  } catch (error) {
    console.error('Unfollow error:', error);
    res.status(500).json({ error: 'Failed to unfollow' });
  }
});

// POST /api/users/:username/block — block another user.
// Side effects, all in one transaction so a half-applied block can't
// leave stale follows or lineup rows linking the two users:
//   * Insert blocks(viewer, target).
//   * Drop both follow rows (either direction).
//   * Drop both channel_lineup pinnings (either direction).
//   * Drop any pending follow_requests in either direction.
// The blocker can still fetch the target's profile shell so they
// can find and lift the block; everything else (posts, search, DMs,
// follow) treats the pair as mutually invisible.
router.post('/:username/block', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const viewerId = req.user.userId;
    const target = await query(
      'SELECT id, is_admin, system_account FROM users WHERE username = $1', [username]
    );
    if (!target.rows.length || target.rows[0].system_account) {
      return res.status(404).json({ error: 'User not found' });
    }
    const targetId = target.rows[0].id;
    if (targetId === viewerId) {
      return res.status(400).json({ error: 'Cannot block yourself' });
    }
    await query('BEGIN');
    try {
      await query(
        `INSERT INTO blocks (blocker_id, blocked_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [viewerId, targetId]
      );
      await query(
        `DELETE FROM follows
         WHERE (follower_id = $1 AND following_id = $2)
            OR (follower_id = $2 AND following_id = $1)`,
        [viewerId, targetId]
      );
      await query(
        `DELETE FROM channel_lineup
         WHERE (viewer_id = $1 AND creator_id = $2)
            OR (viewer_id = $2 AND creator_id = $1)`,
        [viewerId, targetId]
      );
      await query(
        `DELETE FROM follow_requests
         WHERE (requester_id = $1 AND target_id = $2)
            OR (requester_id = $2 AND target_id = $1)`,
        [viewerId, targetId]
      );
      await query('COMMIT');
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
    res.json({ message: 'Blocked', blocked: true });
  } catch (error) {
    console.error('Block error:', error);
    res.status(500).json({ error: 'Failed to block user' });
  }
});

router.delete('/:username/block', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const viewerId = req.user.userId;
    const target = await query(
      'SELECT id FROM users WHERE username = $1', [username]
    );
    if (!target.rows.length) return res.status(404).json({ error: 'User not found' });
    await query(
      'DELETE FROM blocks WHERE blocker_id = $1 AND blocked_id = $2',
      [viewerId, target.rows[0].id]
    );
    res.json({ message: 'Unblocked', blocked: false });
  } catch (error) {
    console.error('Unblock error:', error);
    res.status(500).json({ error: 'Failed to unblock user' });
  }
});

router.get('/:username/followers', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const userId = req.user.userId;
    const result = await query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url,
          EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = u.id) as is_following
         FROM follows f
         JOIN users u ON u.id = f.follower_id
         WHERE f.following_id = (SELECT id FROM users WHERE username = $2)
         ORDER BY f.created_at DESC`,
      [userId, username]
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error('Followers error:', error);
    res.status(500).json({ error: 'Failed to load followers' });
  }
});

router.get('/:username/following', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const userId = req.user.userId;
    const result = await query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url,
          EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = u.id) as is_following
         FROM follows f
         JOIN users u ON u.id = f.following_id
         WHERE f.follower_id = (SELECT id FROM users WHERE username = $2)
         ORDER BY f.created_at DESC`,
      [userId, username]
    );
    res.json({ users: result.rows });
  } catch (error) {
    console.error('Following error:', error);
    res.status(500).json({ error: 'Failed to load following' });
  }
});

router.get('/public-explore', async (req, res) => {
  try {
    const { q } = req.query;
    let result;
    if (q && q.trim().length >= 2) {
      const exact = q.trim();
      result = await query(
        `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio,
          COUNT(DISTINCT p.id) as post_count,
          COUNT(DISTINCT f.follower_id) as follower_count
         FROM users u
         LEFT JOIN posts p ON p.user_id = u.id AND p.deleted_at IS NULL
         LEFT JOIN follows f ON f.following_id = u.id
         WHERE (u.username ILIKE $1 OR u.display_name ILIKE $1)
           AND u.system_account = FALSE
           AND (u.discoverable = TRUE OR u.username = $2)
           AND (u.profile_public = TRUE OR u.username = $2)
         GROUP BY u.id
         ORDER BY follower_count DESC
         LIMIT 20`,
        [`%${exact}%`, exact]
      );
    } else {
      result = await query(
        `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio,
          COUNT(DISTINCT p.id) as post_count,
          COUNT(DISTINCT f.follower_id) as follower_count
         FROM users u
         LEFT JOIN posts p ON p.user_id = u.id AND p.deleted_at IS NULL
         LEFT JOIN follows f ON f.following_id = u.id
         WHERE u.discoverable = TRUE
           AND u.system_account = FALSE
           AND u.profile_public = TRUE
         GROUP BY u.id
         ORDER BY follower_count DESC, post_count DESC
         LIMIT 20`,
        []
      );
    }
    res.json({ users: result.rows });
  } catch (error) {
    console.error('Public explore error:', error);
    res.status(500).json({ error: 'Failed to load explore' });
  }
});

// Public, unauthenticated profile view for the logged-out "browse"
// experience. Only discoverable + public + non-admin accounts resolve;
// everything else 404s so private/admin accounts never leak. Returns
// just the safe display fields and a PUBLIC-only post count (the actual
// posts come from GET /api/posts/public/user/:username).
router.get('/:username/public', async (req, res) => {
  try {
    const { username } = req.params;
    const result = await query(
      `SELECT u.id, u.username, u.display_name, u.avatar_url, u.bio,
        COUNT(DISTINCT p.id) FILTER (WHERE p.visibility = 'public') as post_count,
        COUNT(DISTINCT f.follower_id) as follower_count,
        (SELECT COUNT(*) FROM follows WHERE follower_id = u.id) as following_count
       FROM users u
       LEFT JOIN posts p ON p.user_id = u.id AND p.deleted_at IS NULL
       LEFT JOIN follows f ON f.following_id = u.id
       WHERE LOWER(u.username) = LOWER($1)
         AND u.system_account = FALSE
         AND u.discoverable = TRUE
         AND u.profile_public = TRUE
       GROUP BY u.id`,
      [username]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    res.json({ user: result.rows[0] });
  } catch (error) {
    console.error('Public profile error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

router.get('/:username', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const viewerId = req.user.userId;
    const result = await query(
      `SELECT
        u.id, u.username, u.display_name, u.avatar_url, u.bio,
        u.created_at, u.is_admin, u.system_account,
        u.profile_public, u.requires_follow_approval,
        -- Scalar subqueries, NOT joins: the old posts × follows × follows
        -- LEFT JOINs materialized posts·followers·following intermediate rows
        -- (millions for an established account) just to dedup three counts.
        (SELECT COUNT(*) FROM posts p WHERE p.user_id = u.id AND p.deleted_at IS NULL) as post_count,
        (SELECT COUNT(*) FROM follows f1 WHERE f1.following_id = u.id) as follower_count,
        (SELECT COUNT(*) FROM follows f2 WHERE f2.follower_id = u.id) as following_count,
        EXISTS(
          SELECT 1 FROM follows
          WHERE follower_id = $2 AND following_id = u.id
        ) as is_following,
        EXISTS(
          SELECT 1 FROM blocks
          WHERE blocker_id = $2 AND blocked_id = u.id
        ) as is_blocked,
        EXISTS(
          SELECT 1 FROM blocks
          WHERE blocker_id = u.id AND blocked_id = $2
        ) as is_blocked_by,
        EXISTS(
          SELECT 1 FROM follow_requests
          WHERE requester_id = $2 AND target_id = u.id
        ) as follow_request_pending
       FROM users u
       WHERE u.username = $1`,
      [username, viewerId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found' });
    }
    const row = result.rows[0];
    // Admin accounts are system accounts — invisible to anyone who
    // isn't that same admin. Return 404 so the client renders the
    // standard "not found" state instead of leaking the profile.
    if (row.system_account && row.id !== viewerId) {
      return res.status(404).json({ error: 'User not found' });
    }
    // If the *target* has blocked the viewer, mirror the 404 — the
    // blocked party should not see the profile at all. The blocker
    // direction (viewer has blocked target) still surfaces the
    // shell so they can find the Unblock action.
    if (row.is_blocked_by && row.id !== viewerId) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Compute "is the profile content visible to this viewer?"
    // Visible if: it's the viewer's own profile, the profile is
    // public, OR the viewer is already a follower. A block by the
    // viewer also hides content (but keeps the shell).
    const isOwn = row.id === viewerId;
    const isPrivate = !row.profile_public && !isOwn && !row.is_following;
    const contentHidden = row.is_blocked || isPrivate;
    delete row.is_admin;
    res.json({
      user: {
        ...row,
        is_private: isPrivate,
        content_hidden: contentHidden,
      },
    });
  } catch (error) {
    console.error('Profile fetch error:', error);
    res.status(500).json({ error: 'Failed to load profile' });
  }
});

// GET /me/settings
router.get('/me/settings', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT profile_public, default_post_protection,
        notify_copyright, notify_followers, notify_messages,
        default_visibility, content_filter, preferred_language,
        requires_follow_approval, allow_adam_follow,
        -- profile_public is locked by an admin shadow-ban. The
        -- frontend disables the toggle when this is true and shows
        -- an explanatory hint.
        (shadow_banned_at IS NOT NULL) AS profile_public_locked
       FROM users WHERE id = $1`,
      [req.user.userId]
    );
    res.json({ settings: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load settings' });
  }
});

// PUT /me/settings
router.put('/me/settings', authMiddleware, async (req, res) => {
  try {
    const {
      profilePublic, defaultPostProtection,
      notifyCopyright, notifyFollowers, notifyMessages,
      defaultVisibility,
      contentFilter,
      preferredLanguage,
      requiresFollowApproval,
      allowAdamFollow,
    } = req.body;
    // Whitelist supported languages so a stray value can't poison the
    // translation cache lookup later.
    const validLang = (preferredLanguage === 'en' || preferredLanguage === 'es')
      ? preferredLanguage : null;

    // Admin shadow-ban locks the user's profile_public toggle to
    // FALSE (forced followers-only). Reject any client attempt to
    // flip it back while the ban is in effect.
    if (profilePublic !== undefined && profilePublic !== null) {
      const lockCheck = await query(
        `SELECT shadow_banned_at FROM users WHERE id = $1`,
        [req.user.userId]
      );
      if (lockCheck.rows[0]?.shadow_banned_at) {
        return res.status(403).json({
          error: 'Profile visibility is locked by an administrator',
          code: 'profile_public_locked',
        });
      }
    }

    // Detect a toggle of requires_follow_approval from TRUE → FALSE
    // so we can auto-approve any pending follow_requests after the
    // UPDATE — leaving stale rows would strand requesters.
    let wasRequiringApproval = false;
    if (requiresFollowApproval === false) {
      const prev = await query(
        `SELECT requires_follow_approval FROM users WHERE id = $1`,
        [req.user.userId]
      );
      wasRequiringApproval = prev.rows[0]?.requires_follow_approval === true;
    }

    const result = await query(
      `UPDATE users SET
        profile_public = COALESCE($1, profile_public),
        default_post_protection = COALESCE($2, default_post_protection),
        notify_copyright = COALESCE($3, notify_copyright),
        notify_followers = COALESCE($4, notify_followers),
        notify_messages = COALESCE($5, notify_messages),
        default_visibility = COALESCE($7, default_visibility),
        content_filter = COALESCE($8, content_filter),
        preferred_language = COALESCE($9, preferred_language),
        requires_follow_approval = COALESCE($10, requires_follow_approval),
        allow_adam_follow = COALESCE($11, allow_adam_follow),
        updated_at = NOW()
       WHERE id = $6
       RETURNING profile_public, default_post_protection,
         notify_copyright, notify_followers, notify_messages,
         default_visibility, content_filter, preferred_language,
         requires_follow_approval, allow_adam_follow,
         (shadow_banned_at IS NOT NULL) AS profile_public_locked`,
      [
        profilePublic ?? null,
        defaultPostProtection ?? null,
        notifyCopyright ?? null,
        notifyFollowers ?? null,
        notifyMessages ?? null,
        req.user.userId,
        defaultVisibility ?? null,
        contentFilter ?? null,
        validLang,
        requiresFollowApproval ?? null,
        allowAdamFollow ?? null,
      ]
    );

    // Auto-approve all pending follow_requests when the user just
    // turned approval back off. Insert the corresponding follow rows
    // (idempotent) and emit a notification per requester so they
    // know they're now following.
    if (wasRequiringApproval) {
      const pending = await query(
        `SELECT requester_id FROM follow_requests WHERE target_id = $1`,
        [req.user.userId]
      );
      if (pending.rows.length) {
        await query(
          `INSERT INTO follows (follower_id, following_id)
           SELECT requester_id, $1 FROM follow_requests WHERE target_id = $1
           ON CONFLICT DO NOTHING`,
          [req.user.userId]
        );
        await query(`DELETE FROM follow_requests WHERE target_id = $1`, [req.user.userId]);
        // Best-effort: ensure each new follower gets a lineup slot
        // (matches /follow auto-assign behavior).
        try {
          for (const row of pending.rows) {
            await ensureLineupSlot(row.requester_id, req.user.userId);
          }
        } catch (e) { console.error('approval-flush lineup:', e.message); }
      }
    }

    res.json({ settings: result.rows[0] });
  } catch (error) {
    console.error('Settings PUT error:', error);
    res.status(500).json({ error: 'Failed to update settings' });
  }
});

// GET /me/follow-requests — pending requests targeting the viewer.
// Used by the notifications inbox to render Accept/Decline rows even
// if the original notification got cleared.
router.get('/me/follow-requests', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT fr.requester_id, fr.created_at,
              u.username, u.display_name, u.avatar_url
         FROM follow_requests fr
         JOIN users u ON u.id = fr.requester_id
        WHERE fr.target_id = $1
        ORDER BY fr.created_at DESC`,
      [req.user.userId]
    );
    res.json({ requests: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load follow requests' });
  }
});

// POST /me/follow-requests/:requesterId/approve — approve a pending
// follow request: move it from follow_requests into follows,
// auto-assign a lineup slot, and notify the requester.
router.post('/me/follow-requests/:requesterId/approve', authMiddleware, async (req, res) => {
  try {
    const { requesterId } = req.params;
    const targetId = req.user.userId;
    await query('BEGIN');
    try {
      const r = await query(
        `DELETE FROM follow_requests
         WHERE requester_id = $1 AND target_id = $2
         RETURNING requester_id`,
        [requesterId, targetId]
      );
      if (!r.rows.length) {
        await query('ROLLBACK');
        return res.status(404).json({ error: 'Request not found' });
      }
      await query(
        `INSERT INTO follows (follower_id, following_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING`,
        [requesterId, targetId]
      );
      await query('COMMIT');
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
    // Best-effort lineup assignment for the new follower.
    try { await ensureLineupSlot(requesterId, targetId); }
    catch (e) { console.error('lineup auto-assign:', e.message); }

    // Notify the requester that they're now following.
    try {
      const { createNotification } = require('../services/notifications');
      const me = await query('SELECT username FROM users WHERE id = $1', [targetId]);
      await createNotification(req.app, {
        userId: requesterId,
        type: 'follow_request_approved',
        title: 'Follow request approved',
        body: `@${me.rows[0].username} approved your follow request`,
        data: { userId: targetId, username: me.rows[0].username },
      });
    } catch (e) { console.error('approve notify:', e.message); }
    res.json({ message: 'Approved', following: true });
  } catch (error) {
    console.error('Approve follow request error:', error);
    res.status(500).json({ error: 'Failed to approve' });
  }
});

// POST /me/follow-requests/:requesterId/reject — silently drop a
// pending request. No notification to the requester (Instagram model).
router.post('/me/follow-requests/:requesterId/reject', authMiddleware, async (req, res) => {
  try {
    const { requesterId } = req.params;
    const r = await query(
      `DELETE FROM follow_requests
       WHERE requester_id = $1 AND target_id = $2
       RETURNING requester_id`,
      [requesterId, req.user.userId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Request not found' });
    res.json({ message: 'Rejected' });
  } catch (error) {
    console.error('Reject follow request error:', error);
    res.status(500).json({ error: 'Failed to reject' });
  }
});

// DELETE /me — delete account
router.delete('/me', authMiddleware, sensitiveLimiter, async (req, res) => {
  try {
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Password required' });
    const result = await query('SELECT * FROM users WHERE id = $1', [req.user.userId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const valid = await bcrypt.compare(password, result.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Incorrect password' });
    await query('DELETE FROM users WHERE id = $1', [req.user.userId]);
    res.json({ message: 'Account deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete account' });
  }
});


module.exports = router;
