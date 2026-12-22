// Web Push subscription management — see src/services/push.js for the send
// side and the PWA-only caveat (iOS requires the home-screen install).
const express = require('express');
const authMiddleware = require('../middleware/auth');
const push = require('../services/push');

const router = express.Router();

router.get('/vapid-public-key', (_req, res) => {
  res.json({ key: push.VAPID_PUBLIC, configured: push.configured });
});

router.post('/subscribe', authMiddleware, async (req, res) => {
  try {
    await push.ensureSchema();
    await push.subscribe(req.user.userId, req.body);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

router.post('/unsubscribe', authMiddleware, async (req, res) => {
  try {
    await push.unsubscribe((req.body || {}).endpoint);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

module.exports = router;
