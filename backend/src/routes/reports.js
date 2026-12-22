const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { deliverEmail } = require('./emails');
const { createNotification } = require('../services/notifications');

const router = express.Router();

// Per-reason subject prefix + color used when fanning the report
// out to the admin inbox. BIG THREE renders red so the admin's eye
// lands on it; the rest follow the same labels the user sees in the
// Report sheet.
const REASON_META = {
  'BIG THREE VIOLATION':              { color: '#DC2626', priority: 1 },
  'Obi Protect Material':             { color: null,     priority: 2 },
  'Outside Copy Right Infringement':  { color: null,     priority: 3 },
  'Obi Site Abuse':                   { color: null,     priority: 4 },
};

const ALLOWED_TARGET_TYPES = new Set(['user', 'post']);
// Hard cap so a free-text "details" field can't be used to dump
// megabytes into the DB via an automated client.
const MAX_DETAILS = 1000;
const MAX_REASON = 80;

// POST /api/reports
// body: { targetType: 'user'|'post', targetId, reason, details? }
// Idempotent on (reporter, target_type, target_id, status='open') via
// the unique partial index — re-reporting an already-open ticket
// returns the existing row rather than creating duplicates.
router.post('/', authMiddleware, async (req, res) => {
  try {
    const reporterId = req.user.userId;
    const { targetType, targetId, reason, details } = req.body || {};

    if (!ALLOWED_TARGET_TYPES.has(targetType)) {
      return res.status(400).json({ error: 'Invalid targetType' });
    }
    if (!targetId || typeof targetId !== 'string') {
      return res.status(400).json({ error: 'targetId required' });
    }
    if (!reason || typeof reason !== 'string' || reason.trim().length === 0) {
      return res.status(400).json({ error: 'reason required' });
    }
    const trimmedReason = reason.trim().slice(0, MAX_REASON);
    const trimmedDetails = (details && typeof details === 'string')
      ? details.trim().slice(0, MAX_DETAILS) || null
      : null;

    // Verify the target exists. The polymorphic FK can't be enforced
    // in Postgres, so do it here.
    if (targetType === 'user') {
      const u = await query('SELECT id, is_admin FROM users WHERE id = $1', [targetId]);
      if (!u.rows.length) return res.status(404).json({ error: 'Target user not found' });
      // No reporting admins — they're invisible system accounts. Mirror
      // the 404 surface so existence can't be probed.
      if (u.rows[0].is_admin) return res.status(404).json({ error: 'Target user not found' });
      if (u.rows[0].id === reporterId) {
        return res.status(400).json({ error: 'Cannot report yourself' });
      }
    } else {
      const p = await query('SELECT id, user_id FROM posts WHERE id = $1 AND deleted_at IS NULL', [targetId]);
      if (!p.rows.length) return res.status(404).json({ error: 'Target post not found' });
      if (p.rows[0].user_id === reporterId) {
        return res.status(400).json({ error: 'Cannot report your own post' });
      }
    }

    // Try to insert. On conflict with the open-unique partial index,
    // return the existing open row so the client gets a stable shape
    // and a "you've already reported this" UX is possible.
    const ins = await query(
      `INSERT INTO reports (reporter_id, target_type, target_id, reason, details)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (reporter_id, target_type, target_id) WHERE status = 'open'
       DO NOTHING
       RETURNING id, status, created_at`,
      [reporterId, targetType, targetId, trimmedReason, trimmedDetails]
    );

    if (ins.rows.length) {
      // Fan the report out to every admin: an internal email so it
      // lands in their inbox with a colored subject when relevant,
      // plus a notification so the unread badge flips immediately.
      // Best-effort — a delivery failure must not roll the report
      // back, the row in `reports` is still authoritative.
      try {
        await fanReportToAdmins({
          app: req.app,
          reporterId,
          targetType,
          targetId,
          reason: trimmedReason,
          details: trimmedDetails,
        });
      } catch (e) {
        console.error('Report fan-out:', e.message);
      }
      return res.status(201).json({ message: 'Reported', report: ins.rows[0] });
    }

    // Duplicate open report — return the existing row.
    const existing = await query(
      `SELECT id, status, created_at FROM reports
       WHERE reporter_id = $1 AND target_type = $2 AND target_id = $3 AND status = 'open'
       LIMIT 1`,
      [reporterId, targetType, targetId]
    );
    return res.status(200).json({
      message: 'Already reported',
      report: existing.rows[0],
      duplicate: true,
    });
  } catch (e) {
    console.error('Report error:', e);
    res.status(500).json({ error: 'Failed to submit report' });
  }
});

// Fan a freshly-filed report out to every admin user. Each admin
// gets (a) an internal email in their inbox with the report context
// in the body and (b) a notification so the unread badge flips.
//
// The subject is prefixed with the reason category so the admin can
// scan their inbox at a glance. BIG THREE VIOLATION subjects get a
// red subject_color so the inbox UI can render them in big red text
// per the brief.
async function fanReportToAdmins({ app, reporterId, targetType, targetId, reason, details }) {
  const admins = await query(`SELECT id, username FROM users WHERE is_admin = TRUE`);
  if (!admins.rows.length) return;

  // Reporter + target snapshots so the email body is self-contained
  // (admin doesn't have to chase IDs back into the schema).
  const reporter = (await query(
    `SELECT username, display_name, obi_email FROM users WHERE id = $1`,
    [reporterId]
  )).rows[0];

  let targetSummary;
  let targetLink;
  if (targetType === 'user') {
    const t = (await query(
      `SELECT username, display_name FROM users WHERE id = $1`, [targetId]
    )).rows[0];
    targetSummary = t ? `@${t.username}${t.display_name ? ` (${t.display_name})` : ''}` : `user ${targetId}`;
    targetLink = t ? `/user/${t.username}` : null;
  } else {
    const t = (await query(
      `SELECT p.caption, p.media_type, p.post_to_channels, u.username
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1`,
      [targetId]
    )).rows[0];
    if (t) {
      const kind = t.post_to_channels ? 'broadcast' : 'post';
      const caption = (t.caption || '').slice(0, 80);
      targetSummary = `${kind} by @${t.username}${caption ? ` — "${caption}${caption.length === 80 ? '…' : ''}"` : ''}`;
      targetLink = t.post_to_channels ? `/broadcast/${targetId}` : `/post/${targetId}`;
    } else {
      targetSummary = `post ${targetId}`;
      targetLink = null;
    }
  }

  const meta = REASON_META[reason] || { color: null, priority: 5 };
  const subject = `[${reason}] ${targetSummary}`;
  const body = [
    `Reason: ${reason}`,
    '',
    `Reporter: @${reporter?.username || 'unknown'}${reporter?.display_name ? ` (${reporter.display_name})` : ''}`,
    `Target: ${targetSummary}`,
    targetLink ? `Link: ${targetLink}` : null,
    '',
    details ? `Reporter details:\n${details}` : '(No additional details provided.)',
  ].filter(Boolean).join('\n');

  for (const admin of admins.rows) {
    try {
      await deliverEmail({
        senderId: reporterId,
        recipientId: admin.id,
        subject,
        body,
        subjectColor: meta.color,
        skipSenderFolder: true,
      });
    } catch (e) {
      console.error(`Report email to @${admin.username} failed:`, e.message);
    }
    try {
      await createNotification(app, {
        userId: admin.id,
        type: 'report',
        title: `Report: ${reason}`,
        body: targetSummary,
        data: { targetType, targetId, reason, reporterId },
      });
    } catch (e) {
      console.error(`Report notification to @${admin.username} failed:`, e.message);
    }
  }
}

module.exports = router;
