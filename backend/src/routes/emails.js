const express = require('express');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const { encrypt, maybeDecrypt } = require('../services/crypto');

const router = express.Router();

const FOLDERS = new Set(['inbox', 'sent', 'spam', 'trash']);
const MAX_SUBJECT = 200;
const MAX_BODY = 50_000; // generous but bounded — keep the DB sane.

// Internal email send. Body fields:
//   to        — either "alice" or "alice@obi.lat"
//   subject   — required, ≤200 chars
//   body      — optional, ≤50k chars
//   subjectColor — optional hex (used internally by /reports → admin
//                  so reports stand out red in the inbox)
//
// Two-row insert into email_folders puts the message in the sender's
// Sent folder and the recipient's Inbox in one transaction.
router.post('/', authMiddleware, async (req, res) => {
  try {
    const senderId = req.user.userId;
    const { to, subject, body, subjectColor } = req.body || {};

    if (!to || typeof to !== 'string') {
      return res.status(400).json({ error: 'Recipient required' });
    }
    if (!subject || typeof subject !== 'string' || subject.trim().length === 0) {
      return res.status(400).json({ error: 'Subject required' });
    }
    const trimmedSubject = subject.trim().slice(0, MAX_SUBJECT);
    const trimmedBody = (body && typeof body === 'string') ? body.slice(0, MAX_BODY) : '';
    const color = (subjectColor && typeof subjectColor === 'string' && /^#[0-9A-Fa-f]{6}$/.test(subjectColor))
      ? subjectColor : null;

    // Resolve recipient. Accept "alice" or "alice@obi.lat" (any case)
    // and strip the @obi.lat suffix if present so the lookup hits the
    // canonical username column.
    const handle = to.trim().toLowerCase().replace(/@obi\.lat$/, '');
    const r = await query(
      `SELECT id, is_admin FROM users WHERE LOWER(username) = $1 OR LOWER(obi_email) = $2`,
      [handle, to.trim().toLowerCase()]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Recipient not found' });
    const recipient = r.rows[0];
    if (recipient.id === senderId) {
      return res.status(400).json({ error: 'Cannot email yourself' });
    }
    // Admins can RECEIVE mail (the reports flow depends on it), but
    // they remain undiscoverable through this endpoint to non-admin
    // senders. Mirror the 404 surface.
    if (recipient.is_admin) {
      return res.status(404).json({ error: 'Recipient not found' });
    }

    await query('BEGIN');
    try {
      const ins = await query(
        `INSERT INTO emails (sender_id, recipient_id, subject, body, subject_color)
         VALUES ($1, $2, $3, $4, $5) RETURNING id, created_at`,
        // Subject + body encrypted at rest; subject_color is just a flag.
        [senderId, recipient.id, encrypt(trimmedSubject), encrypt(trimmedBody), color]
      );
      const emailId = ins.rows[0].id;
      await query(
        `INSERT INTO email_folders (email_id, user_id, folder)
         VALUES ($1, $2, 'sent'), ($1, $3, 'inbox')`,
        [emailId, senderId, recipient.id]
      );
      await query('COMMIT');
      res.status(201).json({ message: 'Sent', email: { id: emailId, created_at: ins.rows[0].created_at } });
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
  } catch (e) {
    console.error('Email send error:', e);
    res.status(500).json({ error: 'Failed to send' });
  }
});

// Internal helper used by other backend modules (notably reports) to
// drop a message into a user's inbox without going through the
// authenticated POST handler. Returns the new email id. Caller is
// responsible for permission.
//
// skipSenderFolder=true omits the sender's Sent-folder row — used by
// the reports flow, where the "sender" is just the system attribution
// (the reporter shouldn't see the auto-generated admin email in their
// own Sent folder).
async function deliverEmail({ senderId, recipientId, subject, body = '', subjectColor = null, skipSenderFolder = false }) {
  const ins = await query(
    `INSERT INTO emails (sender_id, recipient_id, subject, body, subject_color)
     VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [senderId, recipientId, encrypt(subject), encrypt(body), subjectColor]
  );
  const emailId = ins.rows[0].id;
  if (skipSenderFolder) {
    await query(
      `INSERT INTO email_folders (email_id, user_id, folder) VALUES ($1, $2, 'inbox')`,
      [emailId, recipientId]
    );
  } else {
    await query(
      `INSERT INTO email_folders (email_id, user_id, folder)
       VALUES ($1, $2, 'sent'), ($1, $3, 'inbox')`,
      [emailId, senderId, recipientId]
    );
  }
  return emailId;
}

// GET /api/emails/folder/:folder — list emails in one of the four
// folders for the current user. Includes a count of total + unread
// in the headers for the inbox UI's sidebar badges.
router.get('/folder/:folder', authMiddleware, async (req, res) => {
  try {
    const folder = req.params.folder;
    if (!FOLDERS.has(folder)) return res.status(400).json({ error: 'Invalid folder' });
    const userId = req.user.userId;
    const r = await query(
      `SELECT
         e.id, e.subject, e.subject_color, e.body, e.created_at,
         ef.folder, ef.read_at, ef.moved_at,
         e.sender_id, e.recipient_id,
         su.username  AS sender_username,
         su.display_name AS sender_display_name,
         su.avatar_url AS sender_avatar_url,
         ru.username  AS recipient_username,
         ru.display_name AS recipient_display_name,
         ru.avatar_url AS recipient_avatar_url
       FROM email_folders ef
       JOIN emails e ON e.id = ef.email_id
       LEFT JOIN users su ON su.id = e.sender_id
       LEFT JOIN users ru ON ru.id = e.recipient_id
       WHERE ef.user_id = $1 AND ef.folder = $2
       ORDER BY ef.moved_at DESC, e.created_at DESC
       LIMIT 200`,
      [userId, folder]
    );
    // Decrypt subject + body (stored encrypted at rest).
    r.rows.forEach(e => { e.subject = maybeDecrypt(e.subject); e.body = maybeDecrypt(e.body); });
    res.json({ emails: r.rows });
  } catch (e) {
    console.error('Email list error:', e);
    res.status(500).json({ error: 'Failed to load emails' });
  }
});

// GET /api/emails/folder-counts — totals + unread per folder so the
// sidebar can render badges with one call instead of four.
router.get('/folder-counts', authMiddleware, async (req, res) => {
  try {
    const r = await query(
      `SELECT folder,
              COUNT(*)::int                                   AS total,
              COUNT(*) FILTER (WHERE read_at IS NULL)::int    AS unread
         FROM email_folders
        WHERE user_id = $1
        GROUP BY folder`,
      [req.user.userId]
    );
    const counts = { inbox: { total: 0, unread: 0 }, sent: { total: 0, unread: 0 },
                     spam: { total: 0, unread: 0 }, trash: { total: 0, unread: 0 } };
    for (const row of r.rows) counts[row.folder] = { total: row.total, unread: row.unread };
    res.json({ counts });
  } catch (e) {
    console.error('Folder counts error:', e);
    res.status(500).json({ error: 'Failed to load counts' });
  }
});

// GET /api/emails/:id — one email; also flips read_at if the viewer
// owns the corresponding email_folders row.
router.get('/:id', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const r = await query(
      `SELECT
         e.id, e.subject, e.subject_color, e.body, e.created_at,
         e.sender_id, e.recipient_id,
         ef.folder, ef.read_at,
         su.username AS sender_username, su.display_name AS sender_display_name,
         su.avatar_url AS sender_avatar_url, su.obi_email AS sender_obi_email,
         ru.username AS recipient_username, ru.display_name AS recipient_display_name,
         ru.avatar_url AS recipient_avatar_url, ru.obi_email AS recipient_obi_email
       FROM emails e
       JOIN email_folders ef ON ef.email_id = e.id AND ef.user_id = $1
       LEFT JOIN users su ON su.id = e.sender_id
       LEFT JOIN users ru ON ru.id = e.recipient_id
       WHERE e.id = $2`,
      [userId, req.params.id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Email not found' });
    const email = r.rows[0];
    email.subject = maybeDecrypt(email.subject);
    email.body = maybeDecrypt(email.body);
    // Flip read once we hand the body over.
    if (!email.read_at) {
      await query(
        `UPDATE email_folders SET read_at = NOW() WHERE email_id = $1 AND user_id = $2`,
        [email.id, userId]
      );
      email.read_at = new Date().toISOString();
    }
    res.json({ email });
  } catch (e) {
    console.error('Email fetch error:', e);
    res.status(500).json({ error: 'Failed to load email' });
  }
});

// PUT /api/emails/:id/folder { folder } — move to a folder.
router.put('/:id/folder', authMiddleware, async (req, res) => {
  try {
    const folder = req.body?.folder;
    if (!FOLDERS.has(folder)) return res.status(400).json({ error: 'Invalid folder' });
    const r = await query(
      `UPDATE email_folders
          SET folder = $3, moved_at = NOW()
        WHERE email_id = $1 AND user_id = $2
        RETURNING folder`,
      [req.params.id, req.user.userId, folder]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Email not found' });
    res.json({ ok: true, folder: r.rows[0].folder });
  } catch (e) {
    console.error('Email move error:', e);
    res.status(500).json({ error: 'Failed to move email' });
  }
});

// PUT /api/emails/:id/read — explicit mark-read. (GET also flips it,
// but the inbox preview list might want to mark-as-read without
// opening the body.)
router.put('/:id/read', authMiddleware, async (req, res) => {
  try {
    await query(
      `UPDATE email_folders
          SET read_at = COALESCE(read_at, NOW())
        WHERE email_id = $1 AND user_id = $2`,
      [req.params.id, req.user.userId]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: 'Failed to mark read' });
  }
});

module.exports = { router, deliverEmail };
