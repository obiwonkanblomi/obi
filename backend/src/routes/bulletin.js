const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const router = express.Router();

const POST_FIELDS = `
  p.id, p.caption, p.media_url, p.media_type, p.fingerprint,
  p.crawler_enabled, p.ownership_type, p.created_at, p.visibility,
  p.original_post_id, p.repost_count,
  u.username, u.display_name, u.avatar_url,
  COUNT(DISTINCT l.user_id) as like_count,
  COUNT(DISTINCT c.id) as comment_count,
  EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $1) as liked_by_me,
  EXISTS(SELECT 1 FROM posts WHERE original_post_id = p.id AND user_id = $1 AND deleted_at IS NULL) as reposted_by_me,
  true as pinned_to_bulletin,
  sp.pinned_at
`;

// Public (logged-out) bulletin — read-only, mirrors GET /:username but only
// for a discoverable public account and only its PUBLIC pinned posts. Backs
// the bulletin view on the logged-out public profile.
router.get('/public/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const userResult = await query(
      `SELECT id FROM users
        WHERE LOWER(username) = LOWER($1)
          AND system_account = FALSE AND discoverable = TRUE AND profile_public = TRUE`,
      [username]
    );
    if (!userResult.rows.length) return res.json({ posts: [] });
    const profileUserId = userResult.rows[0].id;
    const result = await query(
      `SELECT ${POST_FIELDS}
       FROM street_pins sp
       JOIN posts p ON p.id = sp.post_id AND p.deleted_at IS NULL
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       WHERE sp.pinner_id = $2
         AND p.visibility = 'public'
       GROUP BY p.id, u.id, sp.pinned_at
       ORDER BY sp.pinned_at DESC
       LIMIT 3`,
      [null, profileUserId]
    );
    res.json({ posts: result.rows });
  } catch (error) {
    console.error('Public bulletin fetch error:', error);
    res.status(500).json({ error: 'Failed to load bulletin' });
  }
});

router.get('/:username', authMiddleware, async (req, res) => {
  try {
    const { username } = req.params;
    const viewerId = req.user.userId;
    const userResult = await query('SELECT id FROM users WHERE username = $1', [username]);
    if (!userResult.rows.length) return res.status(404).json({ error: 'User not found' });
    const profileUserId = userResult.rows[0].id;
    const result = await query(
      `SELECT ${POST_FIELDS}
       FROM street_pins sp
       JOIN posts p ON p.id = sp.post_id AND p.deleted_at IS NULL
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       WHERE sp.pinner_id = $2
         AND (
           p.visibility IN ('public', 'obi_only')
           OR p.user_id = $1
           OR (p.visibility = 'followers' AND sp.pinner_id = p.user_id)
         )
       GROUP BY p.id, u.id, sp.pinned_at
       ORDER BY sp.pinned_at DESC
       LIMIT 3`,
      [viewerId, profileUserId]
    );
    res.json({ posts: result.rows });
  } catch (error) {
    console.error('Bulletin fetch error:', error);
    res.status(500).json({ error: 'Failed to load bulletin' });
  }
});

router.post('/:postId', authMiddleware, async (req, res) => {
  try {
    const { postId } = req.params;
    const userId = req.user.userId;
    const countResult = await query(
      'SELECT COUNT(*) FROM street_pins WHERE pinner_id = $1',
      [userId]
    );
    if (parseInt(countResult.rows[0].count) >= 3) {
      return res.status(400).json({ error: 'Maximum 3 posts on your bulletin' });
    }
    const postResult = await query(
      'SELECT * FROM posts WHERE id = $1 AND deleted_at IS NULL',
      [postId]
    );
    if (!postResult.rows.length) return res.status(404).json({ error: 'Post not found' });
    const post = postResult.rows[0];
    if (post.user_id !== userId && post.visibility === 'followers') {
      return res.status(403).json({ error: 'Cannot pin followers-only posts from others' });
    }
    await query(
      'INSERT INTO street_pins (pinner_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
      [userId, postId]
    );
    res.json({ message: 'Pinned to bulletin' });
  } catch (error) {
    console.error('Bulletin pin error:', error);
    res.status(500).json({ error: 'Failed to pin' });
  }
});

router.delete('/:postId', authMiddleware, async (req, res) => {
  try {
    const { postId } = req.params;
    const userId = req.user.userId;
    await query(
      'DELETE FROM street_pins WHERE pinner_id = $1 AND post_id = $2',
      [userId, postId]
    );
    res.json({ message: 'Unpinned from bulletin' });
  } catch (error) {
    console.error('Bulletin unpin error:', error);
    res.status(500).json({ error: 'Failed to unpin' });
  }
});

module.exports = router;
