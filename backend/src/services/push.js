// Web Push notifications — PWA-only (no native app), so this is the standard
// browser Push API: a VAPID keypair identifies the server, each subscribed
// browser hands back an endpoint + keys, and we POST an encrypted payload to
// that endpoint via web-push. Works on Android/desktop for any open or closed
// PWA; on iOS it ONLY works if Obi has been added to the home screen as a
// standalone PWA (Safari does not deliver push to a page open in a plain tab).
const webpush = require('web-push');
const { query } = require('../db');

const VAPID_PUBLIC = process.env.VAPID_PUBLIC_KEY || '';
const VAPID_PRIVATE = process.env.VAPID_PRIVATE_KEY || '';
const configured = !!(VAPID_PUBLIC && VAPID_PRIVATE);
if (configured) {
  webpush.setVapidDetails('mailto:admin@obi.lat', VAPID_PUBLIC, VAPID_PRIVATE);
} else {
  console.log('[push] VAPID keys not set (VAPID_PUBLIC_KEY/VAPID_PRIVATE_KEY) — push notifications disabled');
}

async function ensureSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      endpoint   TEXT NOT NULL UNIQUE,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )`);
  await query(`CREATE INDEX IF NOT EXISTS push_subscriptions_user_idx ON push_subscriptions(user_id)`);
}

async function subscribe(userId, sub) {
  const endpoint = sub && sub.endpoint;
  const p256dh = sub && sub.keys && sub.keys.p256dh;
  const auth = sub && sub.keys && sub.keys.auth;
  if (!endpoint || !p256dh || !auth) throw new Error('malformed subscription');
  await query(
    `INSERT INTO push_subscriptions (user_id, endpoint, p256dh, auth)
     VALUES ($1,$2,$3,$4)
     ON CONFLICT (endpoint) DO UPDATE SET user_id = $1, p256dh = $3, auth = $4`,
    [userId, endpoint, p256dh, auth],
  );
}

async function unsubscribe(endpoint) {
  if (!endpoint) return;
  await query(`DELETE FROM push_subscriptions WHERE endpoint = $1`, [endpoint]);
}

// Send a notification to every device a user has subscribed on. Prunes dead
// subscriptions (410 Gone / 404) as it goes — a browser that unregistered
// or a stale endpoint shouldn't linger and get retried forever.
async function sendToUser(userId, { title, body, url }) {
  if (!configured || !userId) return { sent: 0 };
  let subs;
  try { subs = (await query(`SELECT endpoint, p256dh, auth FROM push_subscriptions WHERE user_id = $1`, [userId])).rows; }
  catch { return { sent: 0 }; }
  const payload = JSON.stringify({ title: title || 'Obi', body: body || '', url: url || '/' });
  let sent = 0;
  await Promise.all(subs.map(async (s) => {
    try {
      await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload);
      sent++;
    } catch (e) {
      if (e && (e.statusCode === 410 || e.statusCode === 404)) { try { await unsubscribe(s.endpoint); } catch { /* best-effort */ } }
    }
  }));
  return { sent };
}

module.exports = { ensureSchema, subscribe, unsubscribe, sendToUser, configured, VAPID_PUBLIC };
