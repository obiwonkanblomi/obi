const { query } = require('../db');

// Layers on top of authMiddleware — assumes req.user.userId is set.
// Verifies the row exists and is_admin = TRUE before letting the
// request through. Anyone without the flag gets a 403 with no extra
// info (so a curious user can't probe for whether they're admin).
module.exports = async (req, res, next) => {
  try {
    if (!req.user?.userId) return res.status(401).json({ error: 'Unauthorized' });
    const r = await query('SELECT is_admin FROM users WHERE id = $1', [req.user.userId]);
    if (!r.rows.length || !r.rows[0].is_admin) {
      return res.status(403).json({ error: 'Forbidden' });
    }
    next();
  } catch (e) {
    res.status(500).json({ error: 'Admin check failed' });
  }
};
