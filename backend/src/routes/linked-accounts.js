const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../db');

const router = express.Router();

const SUPPORTED_PLATFORMS = [
  'obi', 'instagram', 'twitter', 'tiktok',
  'youtube', 'facebook', 'pinterest', 'other',
];

function getUser(req) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) return null;
  try {
    return jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
  } catch { return null; }
}

// GET all linked accounts
router.get('/', async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const result = await query(
      'SELECT * FROM linked_accounts WHERE user_id = $1 ORDER BY created_at ASC',
      [user.userId]
    );
    res.json({ accounts: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load linked accounts' });
  }
});

// POST add a linked account
router.post('/', async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  const { platform, username, url } = req.body;

  if (!platform || !username) {
    return res.status(400).json({ error: 'Platform and username are required' });
  }
  if (!SUPPORTED_PLATFORMS.includes(platform.toLowerCase())) {
    return res.status(400).json({ error: 'Unsupported platform' });
  }
  if (username.length > 255) {
    return res.status(400).json({ error: 'Username too long' });
  }

  try {
    const result = await query(
      `INSERT INTO linked_accounts (user_id, platform, username, url)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (user_id, platform, username) DO NOTHING
       RETURNING *`,
      [user.userId, platform.toLowerCase(), username.trim(), url?.trim() || null]
    );

    if (result.rows.length === 0) {
      return res.status(409).json({ error: 'Account already linked' });
    }

    res.status(201).json({ account: result.rows[0] });
  } catch (error) {
    res.status(500).json({ error: 'Failed to add linked account' });
  }
});

// DELETE remove a linked account
router.delete('/:id', async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const result = await query(
      'DELETE FROM linked_accounts WHERE id = $1 AND user_id = $2 RETURNING id',
      [req.params.id, user.userId]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Account not found' });
    }

    res.json({ message: 'Account removed' });
  } catch (error) {
    res.status(500).json({ error: 'Failed to remove account' });
  }
});

// GET all trusted usernames across all linked accounts (for crawler)
router.get('/trusted', async (req, res) => {
  const user = getUser(req);
  if (!user) return res.status(401).json({ error: 'Unauthorized' });

  try {
    const result = await query(
      'SELECT platform, username, url FROM linked_accounts WHERE user_id = $1',
      [user.userId]
    );
    res.json({ trusted: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load trusted accounts' });
  }
});

module.exports = router;
