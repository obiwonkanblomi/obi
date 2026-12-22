const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { createNotification } = require('../services/notifications');
const { ensureLineupSlot } = require('./channels');

const router = express.Router();

router.post('/:username', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const followerId = req.user.userId;

    const target = await query(
      `SELECT id, is_admin, system_account, requires_follow_approval
         FROM users WHERE username = $1`,
      [username]
    );

    if (target.rows.length === 0 || target.rows[0].system_account) {
      // Admins are system accounts and stay invisible — return the
      // same 404 a missing user would so the surface can't be probed.
      return res.status(404).json({ error: 'User not found' });
    }

    const followingId = target.rows[0].id;

    if (followerId === followingId) {
      return res.status(400).json({ error: 'You cannot follow yourself' });
    }

    // Block check (either direction) — mirror discovery 404.
    const blocked = await query(
      `SELECT 1 FROM blocks
       WHERE (blocker_id = $1 AND blocked_id = $2)
          OR (blocker_id = $2 AND blocked_id = $1)
       LIMIT 1`,
      [followerId, followingId]
    );
    if (blocked.rows.length) return res.status(404).json({ error: 'User not found' });

    // Approval-required: park in follow_requests and notify the
    // target instead of inserting into follows immediately.
    if (target.rows[0].requires_follow_approval) {
      const already = await query(
        `SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2`,
        [followerId, followingId]
      );
      if (already.rows.length) {
        return res.json({ message: 'Already following', following: true, state: 'following' });
      }
      const reqRow = await query(
        `INSERT INTO follow_requests (requester_id, target_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING requester_id`,
        [followerId, followingId]
      );
      if (reqRow.rows.length) {
        const me = await query('SELECT username FROM users WHERE id = $1', [followerId]);
        await createNotification(req.app, {
          userId: followingId,
          type: 'follow_request',
          title: 'Follow request',
          body: `@${me.rows[0].username} wants to follow you`,
          data: { userId: followerId, username: me.rows[0].username },
        });
      }
      return res.json({ message: 'Follow requested', following: false, state: 'requested' });
    }

    await query(
      `INSERT INTO follows (follower_id, following_id)
       VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [followerId, followingId]
    );

    // Auto-assign the followed creator to the viewer's next free
    // channel slot. Idempotent on re-follow (slot is preserved).
    try { await ensureLineupSlot(followerId, followingId); }
    catch (e) { console.error('lineup auto-assign:', e.message); }

    const follower = await query(
      'SELECT username FROM users WHERE id = $1', [followerId]
    );

    await createNotification(req.app, {
      userId: followingId,
      type: 'follow',
      title: 'New follower',
      body: `@${follower.rows[0].username} started following you`,
      data: { userId: followerId, username: follower.rows[0].username },
    });

    res.json({ message: 'Following', following: true, state: 'following' });
  } catch (error) {
    console.error('Follow error:', error);
    res.status(500).json({ error: 'Failed to follow user' });
  }
});

router.delete('/:username', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const followerId = req.user.userId;

    const target = await query(
      'SELECT id, is_admin, system_account FROM users WHERE username = $1', [username]
    );

    if (target.rows.length === 0 || target.rows[0].system_account) {
      return res.status(404).json({ error: 'User not found' });
    }

    await query(
      'DELETE FROM follows WHERE follower_id = $1 AND following_id = $2',
      [followerId, target.rows[0].id]
    );
    // Also cancel any pending follow_request — same semantic for the
    // user ("I don't want to follow this person any more").
    await query(
      'DELETE FROM follow_requests WHERE requester_id = $1 AND target_id = $2',
      [followerId, target.rows[0].id]
    );

    res.json({ message: 'Unfollowed', following: false });
  } catch (error) {
    res.status(500).json({ error: 'Failed to unfollow user' });
  }
});

router.get('/counts/:username', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;

    const user = await query(
      'SELECT id, is_admin, system_account FROM users WHERE username = $1', [username]
    );

    if (user.rows.length === 0 || user.rows[0].system_account) {
      return res.status(404).json({ error: 'User not found' });
    }

    const userId = user.rows[0].id;

    const [followers, following, isFollowing] = await Promise.all([
      query('SELECT COUNT(*) FROM follows WHERE following_id = $1', [userId]),
      query('SELECT COUNT(*) FROM follows WHERE follower_id = $1', [userId]),
      query(
        `SELECT 1 FROM follows
         WHERE follower_id = $1 AND following_id = $2`,
        [req.user.userId, userId]
      ),
    ]);

    res.json({
      followers: parseInt(followers.rows[0].count),
      following: parseInt(following.rows[0].count),
      isFollowing: isFollowing.rows.length > 0,
    });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get counts' });
  }
});

module.exports = router;
