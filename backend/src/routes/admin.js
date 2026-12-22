const express = require('express');
const { query, pool } = require('../db');
const authMiddleware  = require('../middleware/auth');
const adminMiddleware = require('../middleware/admin');
const { buildEvidenceZip } = require('../services/evidence');

const router = express.Router();

// Only these three reasons justify a hard takedown. Anything else
// has to go through /restrict (force followers-only) or
// /shadow-ban (hide the user from search) — admins can't otherwise
// delete content they merely disagree with.
const TAKEDOWN_REASONS = new Set(['csam', 'terror', 'animal_abuse']);

// All admin routes require both authMiddleware (valid JWT) and
// adminMiddleware (is_admin = TRUE) — applied at the route level so
// any new endpoint added here inherits the same gating.
router.use(authMiddleware, adminMiddleware);

// GET /api/admin/status — lets the frontend query whether the
// current viewer is an admin without exposing the flag via the
// general /users/me payload to non-admins.
router.get('/status', async (_req, res) => {
  res.json({ is_admin: true });
});

// POST /api/admin/posts/:id/takedown
// body: { reason: 'csam' | 'terror' | 'animal_abuse' }
// Marks the post as soft-deleted (deleted_at = NOW()) and records
// the takedown reason. The media_url is preserved in case law
// enforcement requests evidence; the row is just hidden from feeds.
router.post('/posts/:id/takedown', async (req, res) => {
  try {
    const { id } = req.params;
    const reason = (req.body?.reason || '').toLowerCase();
    if (!TAKEDOWN_REASONS.has(reason)) {
      return res.status(400).json({ error: 'Invalid takedown reason. Must be csam, terror, or animal_abuse.' });
    }
    const r = await query(
      `UPDATE posts
       SET deleted_at = NOW(), admin_takedown_reason = $2
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, user_id, admin_takedown_reason`,
      [id, reason]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Post not found or already removed' });
    res.json({ ok: true, post: r.rows[0] });
  } catch (e) {
    console.error('Admin takedown error:', e);
    res.status(500).json({ error: 'Takedown failed' });
  }
});

// POST /api/admin/posts/:id/restrict
// Force visibility = 'followers'. Used for rule-bending content
// that doesn't warrant a hard takedown — keeps it from spreading
// while letting existing followers still see it.
router.post('/posts/:id/restrict', async (req, res) => {
  try {
    const { id } = req.params;
    const r = await query(
      `UPDATE posts
       SET visibility = 'followers', admin_restricted_at = NOW()
       WHERE id = $1 AND deleted_at IS NULL
       RETURNING id, visibility, admin_restricted_at`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Post not found' });
    res.json({ ok: true, post: r.rows[0] });
  } catch (e) {
    console.error('Admin restrict error:', e);
    res.status(500).json({ error: 'Restrict failed' });
  }
});

// DELETE /api/admin/posts/:id/restrict — undo restrict.
// Resets visibility to 'obi_only' (the default for new posts) and
// clears admin_restricted_at. Doesn't try to remember whatever
// visibility the post had before the restrict, because that'd
// require a separate column and is rarely useful.
router.delete('/posts/:id/restrict', async (req, res) => {
  try {
    const { id } = req.params;
    const r = await query(
      `UPDATE posts
       SET visibility = 'obi_only', admin_restricted_at = NULL
       WHERE id = $1 AND admin_restricted_at IS NOT NULL
       RETURNING id, visibility`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Post not restricted' });
    res.json({ ok: true, post: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Unrestrict failed' });
  }
});

// POST /api/admin/users/:username/shadow-ban
// body: { reason?: string }
// Hides the user from search / suggested / explore listings AND demotes
// every one of their currently public / obi_only posts to 'followers'
// so the ban is actually effective — otherwise a non-follower could
// still see the user's content via a direct post link / share. Each
// post's prior visibility is snapshotted onto pre_shadow_ban_visibility
// so DELETE /shadow-ban can restore the exact original state.
// Direct profile access by typed username still works, so explicit
// followers continue to see everything.
router.post('/users/:username/shadow-ban', async (req, res) => {
  try {
    const { username } = req.params;
    const reason = (req.body?.reason || '').slice(0, 500) || null;
    await query('BEGIN');
    try {
      const r = await query(
        `UPDATE users
         SET discoverable = FALSE,
             shadow_banned_at = NOW(),
             shadow_banned_reason = $2
         WHERE username = $1
         RETURNING id, username, discoverable, shadow_banned_at`,
        [username, reason]
      );
      if (!r.rows.length) { await query('ROLLBACK'); return res.status(404).json({ error: 'User not found' }); }
      const userId = r.rows[0].id;
      // Snapshot + demote every post whose visibility is broader
      // than 'followers'. Skip already-private posts (stay private)
      // and skip rows that already have a snapshot (re-banning a
      // user who was previously banned and never lifted — leave the
      // earlier snapshot alone so the original is preserved).
      const demoted = await query(
        `UPDATE posts
         SET pre_shadow_ban_visibility = visibility,
             visibility = 'followers'
         WHERE user_id = $1
           AND deleted_at IS NULL
           AND visibility IN ('public','obi_only')
           AND pre_shadow_ban_visibility IS NULL
         RETURNING id`,
        [userId]
      );
      await query('COMMIT');
      res.json({
        ok: true,
        user: r.rows[0],
        posts_demoted: demoted.rowCount,
      });
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
  } catch (e) {
    console.error('Admin shadow-ban error:', e);
    res.status(500).json({ error: 'Shadow-ban failed' });
  }
});

// DELETE /api/admin/users/:username/shadow-ban — lift the ban and
// restore every demoted post back to its pre-ban visibility using the
// snapshot in pre_shadow_ban_visibility. Posts the user changed
// manually since the ban (still at 'followers' but with a non-null
// snapshot) are also restored — admin intent is "undo the ban
// completely". If a user wants finer control they can re-edit
// visibility per-post afterward.
router.delete('/users/:username/shadow-ban', async (req, res) => {
  try {
    const { username } = req.params;
    await query('BEGIN');
    try {
      const r = await query(
        `UPDATE users
         SET discoverable = TRUE,
             shadow_banned_at = NULL,
             shadow_banned_reason = NULL
         WHERE username = $1
         RETURNING id, username, discoverable`,
        [username]
      );
      if (!r.rows.length) { await query('ROLLBACK'); return res.status(404).json({ error: 'User not found' }); }
      const userId = r.rows[0].id;
      const restored = await query(
        `UPDATE posts
         SET visibility = pre_shadow_ban_visibility,
             pre_shadow_ban_visibility = NULL
         WHERE user_id = $1
           AND pre_shadow_ban_visibility IS NOT NULL
         RETURNING id`,
        [userId]
      );
      await query('COMMIT');
      res.json({
        ok: true,
        user: r.rows[0],
        posts_restored: restored.rowCount,
      });
    } catch (e) {
      await query('ROLLBACK');
      throw e;
    }
  } catch (e) {
    console.error('Admin unshadow-ban error:', e);
    res.status(500).json({ error: 'Unshadow-ban failed' });
  }
});

// GET /api/admin/users/:username — full user record incl. moderation
// fields so the admin UI can show current shadow-ban state.
router.get('/users/:username', async (req, res) => {
  try {
    const r = await query(
      `SELECT id, username, display_name, discoverable,
              shadow_banned_at, shadow_banned_reason, created_at
       FROM users WHERE username = $1`,
      [req.params.username]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'User not found' });
    res.json({ user: r.rows[0] });
  } catch (e) {
    res.status(500).json({ error: 'Lookup failed' });
  }
});

// GET /api/admin/reports?status=open|resolved|dismissed
// Lists reports, joining reporter info and (depending on target_type)
// the target user or post so the admin UI can render context in one
// shot. Defaults to status=open.
router.get('/reports', async (req, res) => {
  try {
    const status = ['open', 'resolved', 'dismissed'].includes(req.query.status)
      ? req.query.status : 'open';
    const r = await query(
      `SELECT
         r.id, r.target_type, r.target_id, r.reason, r.details,
         r.status, r.created_at, r.resolved_at,
         ru.username  AS reporter_username,
         ru.display_name AS reporter_display_name,
         tu.username  AS target_username,
         tu.display_name AS target_display_name,
         tp.caption   AS target_post_caption,
         tp.media_type AS target_post_media_type,
         tp.media_url AS target_post_media_url,
         tpu.username AS target_post_author_username
       FROM reports r
       LEFT JOIN users ru ON ru.id = r.reporter_id
       LEFT JOIN users tu ON r.target_type = 'user' AND tu.id = r.target_id
       LEFT JOIN posts tp ON r.target_type = 'post' AND tp.id = r.target_id
       LEFT JOIN users tpu ON tpu.id = tp.user_id
       WHERE r.status = $1
       ORDER BY r.created_at DESC
       LIMIT 200`,
      [status]
    );
    res.json({ reports: r.rows });
  } catch (e) {
    console.error('Admin reports list error:', e);
    res.status(500).json({ error: 'Failed to load reports' });
  }
});

// PUT /api/admin/reports/:id { status: 'resolved'|'dismissed' }
// Closes the report. Idempotent — re-closing returns the row unchanged.
router.put('/reports/:id', async (req, res) => {
  try {
    const next = req.body?.status;
    if (!['resolved', 'dismissed'].includes(next)) {
      return res.status(400).json({ error: 'status must be resolved or dismissed' });
    }
    const r = await query(
      `UPDATE reports
         SET status = $2, resolved_at = NOW()
       WHERE id = $1
       RETURNING id, status, resolved_at`,
      [req.params.id, next]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Report not found' });
    res.json({ ok: true, report: r.rows[0] });
  } catch (e) {
    console.error('Admin report update error:', e);
    res.status(500).json({ error: 'Failed to update report' });
  }
});

// ── BIG THREE EMERGENCY RESPONSE ───────────────────────────────────────
// One atomic action for a confirmed Big Three violation: take down ALL of the
// account's content, hard-ban it (instant across every session via auth.js),
// place it under legal hold (exempt from purge so evidence survives), and
// write an immutable audit row. Evidence is fetched separately (below) so the
// destructive action returns instantly and the decrypted export is never
// persisted server-side.
//
// The :id route param may be a user UUID or a username (post cards carry the
// username, not the id) — usernames are unique, so resolve either to the row.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
async function resolveTarget(idOrUsername) {
  const col = UUID_RE.test(idOrUsername) ? 'id' : 'username';
  const r = await query(`SELECT id, username, is_admin, system_account FROM users WHERE ${col} = $1`, [idOrUsername]);
  return r.rows[0] || null;
}

// POST /api/admin/users/:id/big-three  body: { reason, notes? }
router.post('/users/:id/big-three', async (req, res) => {
  const reason = (req.body?.reason || '').toLowerCase();
  const notes = (req.body?.notes || '').slice(0, 2000);
  if (!TAKEDOWN_REASONS.has(reason)) {
    return res.status(400).json({ error: 'Invalid reason. Must be csam, terror, or animal_abuse.' });
  }
  const target = await resolveTarget(req.params.id);
  if (!target) return res.status(404).json({ error: 'User not found' });
  // Never allow this to be turned on an admin/system account (mistake / abuse guard).
  if (target.is_admin || target.system_account) {
    return res.status(400).json({ error: 'Refusing to action an admin/system account.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // 1. Take down every post (idempotent — keep an existing deleted_at).
    const posts = await client.query(
      `UPDATE posts SET deleted_at = COALESCE(deleted_at, NOW()), admin_takedown_reason = $2
       WHERE user_id = $1 RETURNING id`, [target.id, reason]);
    // 2. Hard ban + legal hold.
    await client.query(
      `UPDATE users SET banned_at = NOW(), banned_reason = $2, legal_hold = TRUE WHERE id = $1`, [target.id, reason]);
    // 3. Immutable audit row.
    await client.query(
      `INSERT INTO moderation_log (actor_id, actor_username, target_user_id, target_username, action, reason, notes, meta)
       VALUES ($1, (SELECT username FROM users WHERE id = $1), $2, $3, 'big_three', $4, $5, $6)`,
      [req.user.userId, target.id, target.username, reason, notes, JSON.stringify({ posts_removed: posts.rowCount })]);
    await client.query('COMMIT');
    console.error(`[BIG THREE] actor=${req.user.userId} target=${target.username}(${target.id}) reason=${reason} posts_removed=${posts.rowCount}`);
    res.json({ ok: true, banned: true, legal_hold: true, posts_removed: posts.rowCount, username: target.username, evidence_url: `/api/admin/users/${target.id}/evidence` });
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Big Three action error:', e);
    res.status(500).json({ error: 'Big Three action failed' });
  } finally {
    client.release();
  }
});

// GET /api/admin/users/:id/evidence — build + stream the full evidence ZIP on
// demand (nothing decrypted is written to disk). The download itself is audited.
router.get('/users/:id/evidence', async (req, res) => {
  try {
    const target = await resolveTarget(req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    const { buffer, filename, summary } = await buildEvidenceZip(target.id);
    await query(
      `INSERT INTO moderation_log (actor_id, actor_username, target_user_id, target_username, action, meta)
       VALUES ($1, (SELECT username FROM users WHERE id = $1), $2, $3, 'evidence_export', $4)`,
      [req.user.userId, target.id, target.username, JSON.stringify(summary)]);
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.send(buffer);
  } catch (e) {
    console.error('Evidence export error:', e);
    res.status(500).json({ error: 'Evidence export failed: ' + e.message });
  }
});

// POST /api/admin/users/:id/unban — reverse a ban (false positive / wrong
// account). Leaves legal_hold in place deliberately; release it explicitly.
router.post('/users/:id/unban', async (req, res) => {
  try {
    const target = await resolveTarget(req.params.id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    await query('UPDATE users SET banned_at = NULL, banned_reason = NULL WHERE id = $1', [target.id]);
    await query(
      `INSERT INTO moderation_log (actor_id, actor_username, target_user_id, target_username, action, notes)
       VALUES ($1, (SELECT username FROM users WHERE id = $1), $2, $3, 'unban', $4)`,
      [req.user.userId, target.id, target.username, (req.body?.notes || '').slice(0, 2000)]);
    res.json({ ok: true, unbanned: true });
  } catch (e) {
    console.error('Unban error:', e);
    res.status(500).json({ error: 'Unban failed' });
  }
});

module.exports = router;
