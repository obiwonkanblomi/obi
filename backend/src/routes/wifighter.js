// WiFighter: in-Obi content theft detection.
//
//   GET  /api/wifighter/protected     — viewer's scannable posts
//   GET  /api/wifighter/scan/:postId  — find Obi posts matching the pHash
//                                       (also returns past-decisions history)
//   POST /api/wifighter/decide        — record action; auto-takedown if
//                                       take_down, email obi-admin otherwise
//   GET  /api/wifighter/dossier/:postId — PDF audit report (creator + the
//                                       protected work + every infringement
//                                       the creator has acted on)
//
// Visibility override: WiFighter scans expose shadowbanned, private, and
// blocked accounts — the whole point is catching thieves who hide behind
// those flags. is_admin=TRUE accounts remain invisible (see
// project-admin-invisibility).

const express = require('express');
const PDFDocument = require('pdfkit');
const { query } = require('../db');
const authenticate = require('../middleware/auth');
const { deliverEmail } = require('./emails');
const { createNotification } = require('../services/notifications');
const { hammingHex, verdictFor, MATCH_THRESHOLD } = require('../utils/hamming');

const router = express.Router();
const TAKEDOWN_REASON = 'WiFighter: original creator requested takedown';

router.use(authenticate);

router.get('/protected', async (req, res) => {
  try {
    const r = await query(
      `SELECT p.id, p.caption, p.media_type, p.media_url, p.created_at,
              p.phash_image, p.phash_video
       FROM posts p
       WHERE p.user_id = $1
         AND p.ownership_type = 'original'
         AND (p.phash_image IS NOT NULL OR p.phash_video IS NOT NULL)
         AND p.admin_restricted_at IS NULL
       ORDER BY p.created_at DESC
       LIMIT 200`,
      [req.user.userId]
    );
    res.json({ posts: r.rows });
  } catch (e) {
    console.error('[wifighter] /protected error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.get('/scan/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(postId)) {
      return res.status(400).json({ error: 'Invalid post id' });
    }

    const ownerCheck = await query(
      `SELECT phash_image, phash_video, phash_image_variants,
              media_type, ownership_type, created_at
       FROM posts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [postId, req.user.userId]
    );
    if (ownerCheck.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found or not yours' });
    }
    const orig = ownerCheck.rows[0];
    const origCreatedAt = new Date(orig.created_at);
    if (orig.ownership_type !== 'original') {
      return res.status(400).json({ error: 'Only original posts can be scanned' });
    }
    const isVideo = orig.media_type === 'video';
    const targetHash = isVideo ? orig.phash_video : orig.phash_image;
    const hashCol = isVideo ? 'phash_video' : 'phash_image';
    // Original-side hash list: primary + variants (image only). Video
    // doesn't have multi-region variants yet (spatial + temporal cropping
    // is a bigger lift). Build the list defensively so old posts with
    // only the primary still participate.
    const origHashList = isVideo
      ? (orig.phash_video ? [orig.phash_video] : [])
      : [orig.phash_image, ...((orig.phash_image_variants || []))].filter(Boolean);
    if (origHashList.length === 0) {
      return res.json({
        original: { id: postId, hash: null, media_type: orig.media_type },
        matches: [],
        history: await loadHistoryForPost(postId, req.user.userId),
      });
    }

    // Candidate pool: all posts with a hash of the same kind, minus
    // the viewer's own, legitimate rebroadcasts of this exact original
    // (fair use), admin accounts, and already-restricted posts. We do
    // NOT apply blocks / discoverable / profile_public — WiFighter
    // sees shadowbanned and private accounts by design.
    const variantsCol = isVideo ? null : 'phash_image_variants';
    const cand = await query(
      `SELECT p.id, p.user_id, p.${hashCol} AS phash,
              ${variantsCol ? `p.${variantsCol} AS variants,` : ''}
              p.caption, p.media_type, p.created_at, p.original_post_id,
              p.visibility, p.ownership_type,
              u.username, u.display_name, u.avatar_url
       FROM posts p
       JOIN users u ON u.id = p.user_id
       WHERE p.${hashCol} IS NOT NULL
         AND p.id != $1
         AND p.user_id != $2
         AND (p.original_post_id IS NULL OR p.original_post_id != $1)
         AND u.is_admin = FALSE
         AND p.admin_restricted_at IS NULL
       ORDER BY p.created_at DESC
       LIMIT 5000`,
      [postId, req.user.userId]
    );

    const previous = await query(
      `SELECT matched_post_id FROM wifighter_actions
       WHERE original_post_id = $1 AND reporter_id = $2`,
      [postId, req.user.userId]
    );
    const skip = new Set(previous.rows.map(r => r.matched_post_id));

    const matches = [];
    for (const c of cand.rows) {
      if (skip.has(c.id)) continue;
      // Chronological protection: hide every post uploaded BEFORE
      // (or at the same time as) the scanner's. The older post is
      // presumptively the real original, and we don't want to give
      // a thief any surface at all to act against it — not a
      // takedown, not a "report theft" appeal, nothing. The
      // legitimate creator runs their own scan; they'll see the
      // newer thief posts and act there. /decide enforces the same
      // gate so a direct POST can't bypass this.
      if (new Date(c.created_at) <= origCreatedAt) continue;
      const candHashList = isVideo
        ? [c.phash]
        : [c.phash, ...((c.variants || []))].filter(Boolean);
      // Min distance across every pair of (orig variant × candidate
      // variant). Catches the "screenshot with bars" bypass because
      // even if the full-image hashes are too far apart, one of the
      // cropped variants typically nails the actual content region.
      let bestDist = Infinity;
      for (const oh of origHashList) {
        for (const ch of candHashList) {
          const d = hammingHex(oh, ch);
          if (d != null && d < bestDist) bestDist = d;
        }
      }
      if (bestDist <= MATCH_THRESHOLD) {
        matches.push({
          post_id: c.id,
          thief_id: c.user_id,
          thief_username: c.username,
          thief_display_name: c.display_name,
          thief_avatar_url: c.avatar_url,
          caption: c.caption,
          media_type: c.media_type,
          created_at: c.created_at,
          distance: bestDist,
          verdict: verdictFor(bestDist),
          thief_visibility: c.visibility,
          thief_ownership_type: c.ownership_type,
        });
      }
    }

    matches.sort((a, b) => a.distance - b.distance);

    // Pull the viewer's past decisions on this original — the frontend
    // renders them as "PREVIOUSLY ACTED" cards (status banner instead
    // of action buttons) so the user keeps a navigable audit trail
    // and can revisit the thief's profile to spot repeat offenders.
    const history = await loadHistoryForPost(postId, req.user.userId);
    res.json({
      original: { id: postId, hash: targetHash, media_type: orig.media_type },
      matches: matches.slice(0, 100),
      history,
    });
  } catch (e) {
    console.error('[wifighter] /scan error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// Shared between /scan (returns history alongside live matches) and
// /history (returns just past decisions, for the cheap auto-load
// when the user opens the detail view without explicitly scanning).
async function loadHistoryForPost(postId, viewerId) {
  const r = await query(
    `SELECT wa.matched_post_id, wa.action, wa.status,
            wa.distance, wa.created_at AS decided_at,
            p.caption, p.media_type, p.created_at AS post_created_at,
            p.visibility, p.ownership_type,
            p.admin_restricted_at IS NOT NULL AS restricted,
            u.username AS thief_username,
            u.display_name AS thief_display_name,
            u.avatar_url AS thief_avatar_url
     FROM wifighter_actions wa
     JOIN posts p ON p.id = wa.matched_post_id
     JOIN users u ON u.id = wa.thief_id
     WHERE wa.original_post_id = $1 AND wa.reporter_id = $2
     ORDER BY wa.created_at DESC`,
    [postId, viewerId]
  );
  return r.rows.map(r => ({
    post_id: r.matched_post_id,
    thief_id: undefined,
    thief_username: r.thief_username,
    thief_display_name: r.thief_display_name,
    thief_avatar_url: r.thief_avatar_url,
    caption: r.caption,
    media_type: r.media_type,
    created_at: r.post_created_at,
    distance: r.distance,
    verdict: verdictFor(r.distance),
    action: r.action,
    status: r.status,
    restricted: r.restricted,
    thief_visibility: r.visibility,
    thief_ownership_type: r.ownership_type,
    decided_at: r.decided_at,
  }));
}

// GET /history/:postId — cheap auto-load for the detail view. Just
// returns past decisions (no Hamming work). The active "Run Scan"
// path still uses /scan to find new matches; this powers the
// always-visible PREVIOUSLY ACTED ON section the moment the user
// opens a protected post, so the audit trail doesn't depend on the
// user remembering to re-scan.
router.get('/history/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(postId)) {
      return res.status(400).json({ error: 'Invalid post id' });
    }
    const owns = await query(
      `SELECT 1 FROM posts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [postId, req.user.userId]
    );
    if (owns.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found or not yours' });
    }
    const history = await loadHistoryForPost(postId, req.user.userId);
    res.json({ history });
  } catch (e) {
    console.error('[wifighter] /history error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

router.post('/decide', async (req, res) => {
  try {
    const { originalPostId, matchedPostId, action } = req.body || {};
    const valid = new Set(['leave_up', 'followers_only', 'take_down']);
    if (!valid.has(action)) return res.status(400).json({ error: 'Invalid action' });
    if (!originalPostId || !matchedPostId) {
      return res.status(400).json({ error: 'Missing post ids' });
    }

    const orig = await query(
      `SELECT id, media_type, phash_image, phash_video, ownership_type, created_at
       FROM posts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [originalPostId, req.user.userId]
    );
    if (orig.rows.length === 0) {
      return res.status(404).json({ error: 'Original post not found or not yours' });
    }
    if (orig.rows[0].ownership_type !== 'original') {
      return res.status(403).json({ error: 'Only original posts can issue actions' });
    }

    const matched = await query(
      `SELECT p.id, p.user_id, p.phash_image, p.phash_video, p.media_type, p.created_at,
              u.username
       FROM posts p JOIN users u ON u.id = p.user_id
       WHERE p.id = $1 LIMIT 1`,
      [matchedPostId]
    );
    if (matched.rows.length === 0) {
      return res.status(404).json({ error: 'Matched post not found' });
    }
    const m = matched.rows[0];
    const origP = orig.rows[0];

    // Anti-tamper: re-verify the pair is actually within threshold so
    // a client can't decide takedowns on arbitrary post pairs.
    const targetHash = origP.media_type === 'video' ? origP.phash_video : origP.phash_image;
    const matchHash = m.media_type === 'video' ? m.phash_video : m.phash_image;
    const dist = hammingHex(targetHash, matchHash);
    if (dist == null || dist > MATCH_THRESHOLD) {
      return res.status(400).json({ error: 'Match no longer holds' });
    }

    // Chronological protection: a scanner cannot act on a match
    // that was uploaded BEFORE (or at the same time as) their own
    // post. The older post is presumptively the real original, and
    // WiFighter refuses to give a thief any path to suppress it,
    // claim it, or escalate it. /scan filters these matches out
    // before they reach the client; this gate is the defense-in-
    // depth so a direct POST with a known-older matchedPostId
    // still fails.
    if (new Date(m.created_at) <= new Date(origP.created_at)) {
      return res.status(403).json({
        error: 'This post was uploaded before yours and is not a valid target for WiFighter actions.',
        code: 'MATCHED_POST_IS_OLDER',
      });
    }

    if (action === 'take_down') {
      // Take-down removes the post from every public surface. We set
      // deleted_at so the same filter that hides user-deleted posts
      // (deleted_at IS NULL, threaded through every feed/profile/search
      // query) also hides this one — no need to chase a separate flag
      // through dozens of call sites. admin_restricted_at is kept set
      // so existing history/dossier views still flag the row as
      // "admin-affected". The thief still reaches it via the
      // wifighter_takedown notification path.
      await query(
        `UPDATE posts
           SET deleted_at = NOW(),
               admin_restricted_at = NOW(),
               admin_takedown_reason = $2
         WHERE id = $1`,
        [matchedPostId, TAKEDOWN_REASON]
      );
    }

    // Persist the decision. ON CONFLICT preserves the first action —
    // no double-deciding on the same pair.
    await query(
      `INSERT INTO wifighter_actions
         (original_post_id, matched_post_id, reporter_id, thief_id,
          distance, action, status, resolved_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (original_post_id, matched_post_id) DO NOTHING`,
      [
        originalPostId, matchedPostId, req.user.userId, m.user_id,
        dist, action,
        action === 'take_down' ? 'executed' : 'pending',
        action === 'take_down' ? new Date() : null,
      ]
    );

    // Fan to every admin: email (red subject for takedowns) + notification.
    const senderRes = await query(`SELECT username FROM users WHERE id = $1`, [req.user.userId]);
    const senderUsername = senderRes.rows[0]?.username || 'unknown';
    const adminsRes = await query(`SELECT id FROM users WHERE is_admin = TRUE`);
    const isTakedown = action === 'take_down';
    const actionLabel = {
      take_down: 'TAKE DOWN',
      followers_only: 'restrict to followers',
      leave_up: 'leave up',
    }[action];
    const verdict = verdictFor(dist);
    const subject = `[WIFIGHTER] @${senderUsername} → ${actionLabel} @${m.username}`;
    const body =
      `WiFighter match — ${verdict} (Hamming distance ${dist})\n\n` +
      `Original creator: @${senderUsername}\n` +
      `Original post:    ${originalPostId}\n` +
      `Alleged thief:    @${m.username}\n` +
      `Matched post:     ${matchedPostId}\n\n` +
      `Action requested: ${actionLabel}\n` +
      `Status: ${isTakedown
        ? 'AUTO-EXECUTED — matched post taken down.'
        : 'PENDING — awaiting admin review.'}\n`;

    for (const admin of adminsRes.rows) {
      try {
        await deliverEmail({
          senderId: req.user.userId,
          recipientId: admin.id,
          subject,
          body,
          subjectColor: isTakedown ? '#DC2626' : null,
          skipSenderFolder: true,
        });
        await createNotification(req.app, {
          userId: admin.id,
          type: 'wifighter',
          title: subject,
          body: `Hamming ${dist} (${verdict}) · ${actionLabel}`,
          data: { originalPostId, matchedPostId, action, distance: dist },
        });
      } catch (e) {
        console.error('[wifighter] admin fan failed:', e);
      }
    }

    // Notify the thief on takedown so they aren't left guessing why a
    // post disappeared. The notification routes to /wifighter-notice
    // which shows the removed post + detection details + an appeal
    // button. Other actions (leave_up, followers_only) don't notify —
    // leave_up is a no-op and followers_only currently goes through
    // admin review rather than auto-executing on the thief's account.
    if (isTakedown) {
      try {
        await createNotification(req.app, {
          userId: m.user_id,
          type: 'wifighter_takedown',
          title: 'Post taken down — WiFighter match',
          body: `One of your posts was removed after matching @${senderUsername}'s protected work (Hamming ${dist} · ${verdict}). Tap to see why or appeal.`,
          data: { matchedPostId, originalPostId, distance: dist, verdict },
        });
      } catch (e) {
        console.error('[wifighter] thief notify failed:', e);
      }
    }

    res.json({ ok: true, autoExecuted: isTakedown, distance: dist, verdict });
  } catch (e) {
    console.error('[wifighter] /decide error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /notice/:postId — thief-facing view of a post taken down via
// WiFighter. Returns the (otherwise-hidden) post details plus the
// detection metadata so the user can see *why* their post was
// removed. Access is gated to the post's owner; admins reach the
// same data through the admin tools. Posts taken down by routes
// other than WiFighter (e.g. admin-side moderation) deliberately
// don't surface here.
router.get('/notice/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(postId)) {
      return res.status(400).json({ error: 'Invalid post id' });
    }
    const r = await query(
      `SELECT p.id, p.user_id, p.caption, p.media_url, p.media_type,
              p.created_at, p.deleted_at, p.admin_takedown_reason,
              wa.original_post_id, wa.distance, wa.created_at AS decided_at,
              wa.action,
              op.caption AS original_caption,
              op.media_type AS original_media_type,
              ou.username AS original_username,
              ou.display_name AS original_display_name,
              ou.avatar_url AS original_avatar_url
       FROM posts p
       LEFT JOIN wifighter_actions wa
         ON wa.matched_post_id = p.id AND wa.action = 'take_down'
       LEFT JOIN posts op ON op.id = wa.original_post_id
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.id = $1
       LIMIT 1`,
      [postId]
    );
    if (r.rows.length === 0) return res.status(404).json({ error: 'Post not found' });
    const row = r.rows[0];
    if (row.user_id !== req.user.userId) {
      return res.status(403).json({ error: 'Not your post' });
    }
    if (!row.deleted_at || !row.admin_takedown_reason ||
        !String(row.admin_takedown_reason).toLowerCase().startsWith('wifighter')) {
      return res.status(404).json({ error: 'No WiFighter takedown on this post' });
    }
    res.json({
      post: {
        id: row.id,
        caption: row.caption,
        media_url: row.media_url,
        media_type: row.media_type,
        created_at: row.created_at,
        deleted_at: row.deleted_at,
      },
      match: {
        original_post_id: row.original_post_id,
        distance: row.distance,
        verdict: row.distance != null ? verdictFor(row.distance) : null,
        decided_at: row.decided_at,
        threshold: MATCH_THRESHOLD,
        original: row.original_username ? {
          username: row.original_username,
          display_name: row.original_display_name,
          avatar_url: row.original_avatar_url,
          caption: row.original_caption,
          media_type: row.original_media_type,
        } : null,
      },
    });
  } catch (e) {
    console.error('[wifighter] /notice error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /appeal/:postId — owner of a WiFighter-removed post sends a
// written appeal to every admin. Lands in admin inboxes via the
// internal email system + a notification. Admins can lift the
// takedown manually if the appeal is valid. One open appeal per
// (post, user) pair so the thief can't spam every admin's inbox.
router.post('/appeal/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    const { message } = req.body || {};
    if (!/^[0-9a-f-]{36}$/i.test(postId)) {
      return res.status(400).json({ error: 'Invalid post id' });
    }
    const text = String(message || '').trim();
    if (text.length < 20) {
      return res.status(400).json({ error: 'Appeal message must be at least 20 characters.' });
    }
    if (text.length > 4000) {
      return res.status(400).json({ error: 'Appeal message is too long (max 4000 chars).' });
    }
    // Confirm the viewer owns a WiFighter-removed post AND pull match
    // metadata in one shot for the admin email.
    const r = await query(
      `SELECT p.user_id, p.caption, wa.original_post_id, wa.distance,
              u.username AS thief_username,
              ou.username AS original_username
       FROM posts p
       LEFT JOIN wifighter_actions wa
         ON wa.matched_post_id = p.id AND wa.action = 'take_down'
       LEFT JOIN posts op ON op.id = wa.original_post_id
       LEFT JOIN users ou ON ou.id = op.user_id
       JOIN users u ON u.id = p.user_id
       WHERE p.id = $1 AND p.deleted_at IS NOT NULL
         AND p.admin_takedown_reason ILIKE 'wifighter%'
       LIMIT 1`,
      [postId]
    );
    if (r.rows.length === 0) {
      return res.status(404).json({ error: 'No WiFighter takedown on this post' });
    }
    const row = r.rows[0];
    if (row.user_id !== req.user.userId) {
      return res.status(403).json({ error: 'Not your post' });
    }

    // Throttle to one open appeal per post per user.
    const open = await query(
      `SELECT 1 FROM wifighter_appeals
       WHERE post_id = $1 AND appellant_id = $2 AND resolved_at IS NULL
       LIMIT 1`,
      [postId, req.user.userId]
    );
    if (open.rows.length > 0) {
      return res.status(409).json({ error: 'You already have an open appeal for this post.' });
    }

    await query(
      `INSERT INTO wifighter_appeals (post_id, appellant_id, message)
       VALUES ($1, $2, $3)`,
      [postId, req.user.userId, text]
    );

    const subject = `[WIFIGHTER APPEAL] @${row.thief_username} appeals takedown by @${row.original_username || 'unknown'}`;
    const body =
      `WiFighter takedown appeal\n\n` +
      `Appellant:     @${row.thief_username}\n` +
      `Removed post:  ${postId}\n` +
      `Caption:       ${row.caption || '(none)'}\n` +
      `Matched against post: ${row.original_post_id || '(unknown)'}\n` +
      `Original creator:     @${row.original_username || 'unknown'}\n` +
      `Detection distance:   ${row.distance != null ? row.distance + ' bits' : 'unknown'}\n\n` +
      `--- Appellant's message ---\n${text}\n`;

    const adminsRes = await query(`SELECT id FROM users WHERE is_admin = TRUE`);
    for (const admin of adminsRes.rows) {
      try {
        await deliverEmail({
          senderId: req.user.userId,
          recipientId: admin.id,
          subject,
          body,
          subjectColor: '#B45309',
          skipSenderFolder: true,
        });
        await createNotification(req.app, {
          userId: admin.id,
          type: 'wifighter_appeal',
          title: subject,
          body: text.slice(0, 140),
          data: { postId, originalPostId: row.original_post_id },
        });
      } catch (e) {
        console.error('[wifighter] appeal fan failed:', e);
      }
    }

    res.json({ ok: true });
  } catch (e) {
    console.error('[wifighter] /appeal error:', e);
    res.status(500).json({ error: 'Server error' });
  }
});

// GET /dossier/:postId — PDF audit report for one protected post.
// Includes the creator's identity, the protected work's details, and
// every infringement they've acted on (with action, status, distance,
// timestamps). Suitable as evidence of repeat infringement or to
// attach to an external DMCA notice.
router.get('/dossier/:postId', async (req, res) => {
  try {
    const { postId } = req.params;
    if (!/^[0-9a-f-]{36}$/i.test(postId)) {
      return res.status(400).json({ error: 'Invalid post id' });
    }

    const u = await query(
      `SELECT id, username, email, obi_email, created_at
       FROM users WHERE id = $1`,
      [req.user.userId]
    );
    if (u.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const user = u.rows[0];

    const p = await query(
      `SELECT id, caption, media_type, media_url, fingerprint,
              phash_image, phash_video, ownership_type,
              created_at, admin_restricted_at
       FROM posts WHERE id = $1 AND user_id = $2 LIMIT 1`,
      [postId, req.user.userId]
    );
    if (p.rows.length === 0) {
      return res.status(404).json({ error: 'Protected post not found or not yours' });
    }
    const post = p.rows[0];

    const acts = await query(
      `SELECT wa.id, wa.matched_post_id, wa.action, wa.status,
              wa.distance, wa.created_at AS decided_at, wa.resolved_at,
              mp.caption AS matched_caption, mp.media_type AS matched_media_type,
              mp.created_at AS matched_created_at,
              mp.admin_restricted_at IS NOT NULL AS matched_restricted,
              tu.username AS thief_username
       FROM wifighter_actions wa
       JOIN posts mp ON mp.id = wa.matched_post_id
       JOIN users tu ON tu.id = wa.thief_id
       WHERE wa.original_post_id = $1 AND wa.reporter_id = $2
       ORDER BY wa.created_at ASC`,
      [postId, req.user.userId]
    );
    const actions = acts.rows;

    const doc = new PDFDocument({
      size: 'A4',
      margin: 50,
      info: {
        Title: `WiFighter Dossier — @${user.username} — ${post.id}`,
        Author: 'Obi Platform',
        Subject: 'WiFighter content-theft audit',
        Creator: 'Obi — obi.lat',
      },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="wifighter-dossier-${user.username}-${post.id.slice(0,8)}.pdf"`
    );
    doc.pipe(res);

    // ── Header ─────────────────────────────────────────────────────────
    doc.fontSize(28).font('Helvetica-Bold').fillColor('#000000').text('OBI', 50, 50);
    doc.fontSize(7).font('Helvetica').fillColor('#888888')
       .text('OPEN BROADCAST INITIATIVE', 50, 82, { characterSpacing: 2 });
    doc.fontSize(9).font('Helvetica').fillColor('#DC2626')
       .text('WIFIGHTER DOSSIER', 50, 97, { characterSpacing: 2 });
    doc.moveTo(50, 116).lineTo(545, 116).strokeColor('#E0E0E0').lineWidth(0.5).stroke();
    doc.moveDown(2);

    // ── Creator ────────────────────────────────────────────────────────
    doc.fontSize(10).font('Helvetica-Bold').fillColor('#000000')
       .text('REPORTING CREATOR', { characterSpacing: 1 });
    doc.moveDown(0.5);
    const creatorRows = [
      ['Username', `@${user.username}`],
      ['Obi Email', user.obi_email || '—'],
      ['Personal Email', user.email || '—'],
      ['Member Since', new Date(user.created_at).toLocaleDateString()],
      ['Dossier Generated', new Date().toLocaleString()],
    ];
    creatorRows.forEach(([label, value]) => {
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#888888')
         .text(`${label.toUpperCase()}   `, { continued: true })
         .font('Helvetica').fillColor('#000000').text(value);
      doc.moveDown(0.3);
    });
    doc.moveDown(0.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#E0E0E0').lineWidth(0.5).stroke();
    doc.moveDown(1);

    // ── Protected work ─────────────────────────────────────────────────
    doc.fontSize(10).font('Helvetica-Bold').fillColor('#000000')
       .text('PROTECTED WORK', { characterSpacing: 1 });
    doc.moveDown(0.5);
    const phash = post.phash_image || post.phash_video || '—';
    const workRows = [
      ['Caption', post.caption || '(untitled)'],
      ['Post ID', post.id],
      ['Media Type', post.media_type],
      ['Ownership', post.ownership_type],
      ['Fingerprint', post.fingerprint || '—'],
      ['Perceptual Hash', phash],
      ['Published', new Date(post.created_at).toLocaleString()],
    ];
    workRows.forEach(([label, value]) => {
      doc.fontSize(8).font('Helvetica-Bold').fillColor('#888888')
         .text(`${label.toUpperCase()}   `, { continued: true })
         .font('Helvetica').fillColor('#000000').text(value);
      doc.moveDown(0.3);
    });
    doc.moveDown(0.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#E0E0E0').lineWidth(0.5).stroke();
    doc.moveDown(1);

    // ── Infringements ──────────────────────────────────────────────────
    doc.fontSize(10).font('Helvetica-Bold').fillColor('#000000')
       .text(`INFRINGEMENT ACTIONS  (${actions.length})`, { characterSpacing: 1 });
    doc.moveDown(0.5);

    if (actions.length === 0) {
      doc.fontSize(9).font('Helvetica-Oblique').fillColor('#888888')
         .text('No infringements acted on for this work yet.');
    } else {
      actions.forEach((a, i) => {
        // Box header — thief + action + status
        const actionLabel = a.action === 'take_down' ? 'TAKE DOWN'
          : a.action === 'followers_only' ? 'RESTRICT TO FOLLOWERS'
          : 'LEAVE UP';
        const actionColor = a.action === 'take_down' ? '#DC2626'
          : a.action === 'followers_only' ? '#B45309'
          : '#555555';
        doc.fontSize(10).font('Helvetica-Bold').fillColor('#000000')
           .text(`${i + 1}.  @${a.thief_username}`, { continued: true })
           .font('Helvetica').fillColor(actionColor)
           .text(`   ${actionLabel}`);
        doc.moveDown(0.2);

        const infringeRows = [
          ['Their post', a.matched_post_id],
          ['Their caption', a.matched_caption || '(untitled)'],
          ['Distance / Verdict', `${a.distance} bits · ${verdictFor(a.distance)}`],
          ['Status', `${a.status}${a.matched_restricted ? ' · post restricted' : ''}`],
          ['Their post date', new Date(a.matched_created_at).toLocaleString()],
          ['Action decided', new Date(a.decided_at).toLocaleString()],
        ];
        infringeRows.forEach(([label, value]) => {
          doc.fontSize(8).font('Helvetica-Bold').fillColor('#888888')
             .text(`${label.toUpperCase()}   `, { continued: true })
             .font('Helvetica').fillColor('#333333').text(String(value));
          doc.moveDown(0.2);
        });
        doc.moveDown(0.6);
      });
    }

    doc.moveDown(1.5);
    doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor('#E0E0E0').lineWidth(0.5).stroke();
    doc.moveDown(0.5);

    // ── Footer ─────────────────────────────────────────────────────────
    doc.fontSize(7).font('Helvetica').fillColor('#888888')
       .text(
         'Generated by Obi WiFighter — obi.lat. This document is a contemporaneous ' +
         'record of detected pHash matches and the creator\'s requested remediation. ' +
         'DMCA agent: legal@obi.lat. AI training use is expressly prohibited.',
         50, doc.y, { width: 495, align: 'left' }
       );

    doc.end();
  } catch (e) {
    console.error('[wifighter] /dossier error:', e);
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
  }
});

module.exports = router;
