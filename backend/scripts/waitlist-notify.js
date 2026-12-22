// Notify the oldest N people on the waitlist that a spot has opened.
// Run on the VPS when you raise MAX_USER_SIGNUPS (or users leave room):
//
//   node scripts/waitlist-notify.js 50          # email the 50 oldest waiters
//   node scripts/waitlist-notify.js 50 --dry    # preview who'd be emailed
//
// Emails are stored encrypted; we decrypt only in-memory here to send, then
// stamp notified_at so nobody is emailed twice. Send failures are left
// un-stamped so a re-run retries them. This does NOT raise the cap — you do
// that in .env; this just tells people there's room.
require('dotenv').config();
const { query } = require('../src/db');
const enc = require('../src/services/crypto');
const { sendEmail } = require('../src/services/email');

const N = parseInt(process.argv[2] || '0', 10);
const DRY = process.argv.includes('--dry');
const SITE = process.env.PUBLIC_SITE_URL || 'https://obi.lat';

const subject = 'A spot opened on Obi 🎉';
const text = (url) =>
  `Good news — a spot just opened up on Obi.\n\nYou can create your account here: ${url}\n\n` +
  `Spots are limited and go to the people who joined the waitlist first, so don't wait too long.\n\n— Obi`;
const html = (url) =>
  `<div style="font-family:system-ui,sans-serif;max-width:480px;margin:auto;line-height:1.5">
     <h2 style="margin:0 0 12px">A spot opened on Obi 🎉</h2>
     <p>Good news — a spot just opened up on Obi.</p>
     <p><a href="${url}" style="display:inline-block;background:#111;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Create your account</a></p>
     <p style="color:#666;font-size:13px">Spots are limited and go to the people who joined the waitlist first, so don't wait too long.</p>
     <p style="color:#666;font-size:13px">— Obi</p>
   </div>`;

(async () => {
  if (!N || N < 1) { console.error('Usage: node scripts/waitlist-notify.js <count> [--dry]'); process.exit(1); }
  if (!enc.isEnabled) console.warn('⚠ crypto disabled (no .enc_key) — emails may be plaintext/passthrough.');

  const rows = (await query(
    `SELECT id, email_enc FROM waitlist
      WHERE notified_at IS NULL AND converted_at IS NULL
      ORDER BY created_at ASC
      LIMIT $1`, [N]
  )).rows;

  console.log(`${rows.length} waiter(s) to notify${DRY ? ' (dry run — no emails, no stamps)' : ''}.`);
  let sent = 0, failed = 0;
  for (const r of rows) {
    const email = enc.decrypt(r.email_enc);
    if (DRY) { console.log('  would email:', email); continue; }
    const out = await sendEmail({ to: email, subject, html: html(SITE), text: text(SITE) });
    if (out.success) {
      await query(`UPDATE waitlist SET notified_at = NOW() WHERE id = $1`, [r.id]);
      sent++;
    } else {
      console.warn('  send failed (left for retry):', out.error || out.reason);
      failed++;
    }
  }
  if (!DRY) console.log(`done — ${sent} notified, ${failed} failed (will retry on next run).`);
  process.exit(0);
})().catch(e => { console.error('waitlist-notify failed:', e.message); process.exit(1); });
