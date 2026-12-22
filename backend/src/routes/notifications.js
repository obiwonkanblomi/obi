const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');

const router = express.Router();

router.get('/', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT * FROM notifications
       WHERE user_id = $1
       ORDER BY created_at DESC
       LIMIT 50`,
      [req.user.userId]
    );
    res.json({ notifications: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load notifications' });
  }
});

router.get('/unread-count', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT COUNT(*) FROM notifications
       WHERE user_id = $1 AND read = false`,
      [req.user.userId]
    );
    res.json({ count: parseInt(result.rows[0].count) });
  } catch (error) {
    res.status(500).json({ error: 'Failed to get count' });
  }
});

router.put('/read-all', authMiddleware, async (req, res) => {
  try {
    await query(
      `UPDATE notifications SET read = true
       WHERE user_id = $1`,
      [req.user.userId]
    );
    res.json({ message: 'All notifications marked as read' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

router.put('/:id/read', authMiddleware, async (req, res) => {
  try {
    await query(
      `UPDATE notifications SET read = true
       WHERE id = $1 AND user_id = $2`,
      [req.params.id, req.user.userId]
    );
    res.json({ message: 'Notification marked as read' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to mark as read' });
  }
});

module.exports = router;
