const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { createNotification } = require('../services/notifications');
const { detectLang, queueTranslation, attachTranslations } = require('../services/translate');

const router = express.Router();

router.post('/posts/:id/like', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    const postResult = await query(
      'SELECT user_id FROM posts WHERE id = $1', [id]
    );
    if (postResult.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const existing = await query(
      'SELECT 1 FROM likes WHERE user_id = $1 AND post_id = $2',
      [userId, id]
    );

    if (existing.rows.length > 0) {
      await query(
        'DELETE FROM likes WHERE user_id = $1 AND post_id = $2',
        [userId, id]
      );
      const count = await query(
        'SELECT COUNT(*) FROM likes WHERE post_id = $1', [id]
      );
      return res.json({
        liked: false,
        count: parseInt(count.rows[0].count),
      });
    }

    await query(
      'INSERT INTO likes (user_id, post_id) VALUES ($1, $2)',
      [userId, id]
    );

    const count = await query(
      'SELECT COUNT(*) FROM likes WHERE post_id = $1', [id]
    );

    const liker = await query(
      'SELECT username FROM users WHERE id = $1', [userId]
    );

    const postOwnerId = postResult.rows[0].user_id;
    if (postOwnerId !== userId) {
      await createNotification(req.app, {
        userId: postOwnerId,
        type: 'like',
        title: 'New like',
        body: `@${liker.rows[0].username} liked your post`,
        data: {
          postId: id,
          userId,
          username: liker.rows[0].username,
        },
      });
    }

    res.json({ liked: true, count: parseInt(count.rows[0].count) });
  } catch (error) {
    console.error('Like error:', error);
    res.status(500).json({ error: 'Failed to toggle like' });
  }
});

router.get('/posts/:id/comments', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const result = await query(
      `SELECT c.id, c.content, c.content_lang, c.created_at,
        c.parent_id, c.gif_url,
        u.username, u.display_name, u.avatar_url,
        COUNT(cl.user_id)::int AS like_count,
        COALESCE(BOOL_OR(cl.user_id = $2), false) AS liked_by_me
       FROM comments c
       JOIN users u ON c.user_id = u.id
       LEFT JOIN comment_likes cl ON cl.comment_id = c.id
       WHERE c.post_id = $1
       GROUP BY c.id, u.username, u.display_name, u.avatar_url
       ORDER BY c.created_at ASC`,
      [id, req.user.userId]
    );

    // Translate each comment into the viewer's preferred language.
    const langRow = await query('SELECT preferred_language FROM users WHERE id = $1', [req.user.userId]);
    const viewerLang = langRow.rows[0]?.preferred_language || 'en';
    await attachTranslations(result.rows, [
      { textField: 'content', langField: 'content_lang' },
    ], viewerLang);

    // Build threaded structure
    const topLevel = result.rows.filter(c => !c.parent_id);
    const replies  = result.rows.filter(c => !!c.parent_id);

    const threaded = topLevel.map(comment => ({
      ...comment,
      replies: replies.filter(r => r.parent_id === comment.id),
    }));

    res.json({ comments: threaded });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load comments' });
  }
});

router.post('/posts/:id/comments', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { content, parentId, gifUrl } = req.body;
    const userId = req.user.userId;

    if (!content?.trim() && !gifUrl) {
      return res.status(400).json({ error: 'Comment cannot be empty' });
    }

    const postResult = await query(
      'SELECT user_id FROM posts WHERE id = $1', [id]
    );
    if (postResult.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found' });
    }

    const trimmed = content.trim();
    const commentLang = detectLang(trimmed);
    const result = await query(
      `INSERT INTO comments (user_id, post_id, content, parent_id, gif_url, content_lang)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id, content, created_at, parent_id, gif_url, content_lang`,
      [userId, id, trimmed, parentId || null, gifUrl || null, commentLang]
    );
    if (trimmed && commentLang) queueTranslation(trimmed, commentLang);

    const userResult = await query(
      'SELECT username, display_name, avatar_url FROM users WHERE id = $1',
      [userId]
    );

    const postOwnerId = postResult.rows[0].user_id;
    if (postOwnerId !== userId) {
      await createNotification(req.app, {
        userId: postOwnerId,
        type: 'comment',
        title: parentId ? 'New reply' : 'New comment',
        body: `@${userResult.rows[0].username} ${parentId ? 'replied' : 'commented'}: "${content.trim().substring(0, 50)}${content.length > 50 ? '...' : ''}"`,
        data: {
          postId: id,
          userId,
          username: userResult.rows[0].username,
        },
      });
    }

    res.status(201).json({
      comment: { ...result.rows[0], ...userResult.rows[0], like_count: 0, liked_by_me: false },
    });
  } catch (error) {
    console.error('Comment error:', error);
    res.status(500).json({ error: 'Failed to add comment' });
  }
});

// Toggle a like on a comment or reply. Mirrors POST /posts/:id/like.
router.post('/comments/:id/like', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    const c = await query('SELECT user_id, post_id FROM comments WHERE id = $1', [id]);
    if (c.rows.length === 0) return res.status(404).json({ error: 'Comment not found' });

    const existing = await query(
      'SELECT 1 FROM comment_likes WHERE comment_id = $1 AND user_id = $2', [id, userId]);

    if (existing.rows.length > 0) {
      await query('DELETE FROM comment_likes WHERE comment_id = $1 AND user_id = $2', [id, userId]);
      const count = await query('SELECT COUNT(*) FROM comment_likes WHERE comment_id = $1', [id]);
      return res.json({ liked: false, count: parseInt(count.rows[0].count) });
    }

    await query('INSERT INTO comment_likes (comment_id, user_id) VALUES ($1, $2)', [id, userId]);
    const count = await query('SELECT COUNT(*) FROM comment_likes WHERE comment_id = $1', [id]);

    // Notify the comment author (not on self-like).
    const authorId = c.rows[0].user_id;
    if (authorId !== userId) {
      const liker = await query('SELECT username FROM users WHERE id = $1', [userId]);
      await createNotification(req.app, {
        userId: authorId,
        type: 'like',
        title: 'New like',
        body: `@${liker.rows[0].username} liked your comment`,
        data: { postId: c.rows[0].post_id, userId, username: liker.rows[0].username },
      });
    }

    res.json({ liked: true, count: parseInt(count.rows[0].count) });
  } catch (error) {
    console.error('Comment like error:', error);
    res.status(500).json({ error: 'Failed to toggle comment like' });
  }
});

router.delete('/comments/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;

    const comment = await query(
      'SELECT * FROM comments WHERE id = $1 AND user_id = $2',
      [id, userId]
    );

    if (comment.rows.length === 0) {
      return res.status(404).json({ error: 'Comment not found' });
    }

    await query('DELETE FROM comments WHERE id = $1', [id]);
    res.json({ message: 'Comment deleted' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to delete comment' });
  }
});

module.exports = router;
