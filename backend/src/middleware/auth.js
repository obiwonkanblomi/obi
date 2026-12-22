const jwt = require('jsonwebtoken');
const { query } = require('../db');
require('dotenv').config();

module.exports = async (req, res, next) => {
  const authHeader = req.headers.authorization;

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return res.status(401).json({ error: 'No token provided' });
  }

  const token = authHeader.split(' ')[1];

  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);

    const result = await query(
      'SELECT id, banned_at, token_version FROM users WHERE id = $1',
      [decoded.userId]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Account not found', code: 'ACCOUNT_DELETED' });
    }

    // Session revocation: a password change (or "sign out everywhere") bumps
    // token_version, which invalidates every token issued before it.
    const currentVersion = result.rows[0].token_version ?? 0;
    if ((decoded.tv ?? 0) !== currentVersion) {
      return res.status(401).json({ error: 'Session expired. Please sign in again.', code: 'TOKEN_REVOKED' });
    }
    // Hard ban (Big Three enforcement). Checked here so the ban takes effect on
    // the account's very next request across every device — no waiting for a
    // token to expire. A banned account can neither read nor act.
    if (result.rows[0].banned_at) {
      return res.status(403).json({ error: 'This account has been suspended.', code: 'ACCOUNT_BANNED' });
    }

    req.user = decoded;
    next();
  } catch (err) {
    if (err.name === 'TokenExpiredError') {
      return res.status(401).json({ error: 'Token expired', code: 'TOKEN_EXPIRED' });
    }
    return res.status(401).json({ error: 'Invalid token' });
  }
};
