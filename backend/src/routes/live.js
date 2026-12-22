// Live streaming orchestration.
//
// Owns the DB side of the self-hosted live pipeline (services/live.js is the
// provider-pure half). Three audiences hit this router:
//
//   • Creators (JWT auth):  POST /input   get-or-create their ingest endpoint
//                           POST /rotate  rotate the stream key
//                           POST /start   "arm" a broadcast (create the post row)
//   • MediaMTX (shared secret, from the VPS, localhost):
//                           POST /mediamtx-auth   validate a publish/read
//                           POST /event           publish/unpublish lifecycle
//
// Playback itself is NOT here — it reuses the gated GET /posts/:id/stream-url
// live branch. See backend/docs/live-streaming-plan.md (§3, §5).

const express = require('express');
const jwt = require('jsonwebtoken');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const liveSvc = require('../services/live');
const bunnySvc = require('../services/bunny');
const { notifyFollowers } = require('../services/notifications');

const router = express.Router();

// Max simultaneous live broadcasts platform-wide. Bounds VPS #3 ingest +
// origin-pull egress (see plan §11); raise via env after upgrading the box.
const MAX_CONCURRENT = Number(process.env.LIVE_MAX_CONCURRENT || 3);

// Grace period after a stream ends before we pull the recording — lets MediaMTX
// flush the final segment to disk so the playback-server concat is complete.
const RECORDING_FLUSH_DELAY_MS = Number(process.env.LIVE_RECORDING_DELAY_MS || 8000);

// MediaMTX ↔ backend shared secret. The auth/event hooks are called from the
// VPS (normally localhost); the secret stops anything else flipping is_live.
const HOOK_SECRET = process.env.LIVE_AUTH_SHARED_SECRET || '';

// RTMP "user" we expect in the publish credentials (the secret rides `pass`).
const RTMP_USER = 'obi';

function requireHookSecret(req, res, next) {
  if (!HOOK_SECRET || req.headers['x-live-secret'] !== HOOK_SECRET) {
    return res.status(403).json({ error: 'forbidden' });
  }
  next();
}

// Internal hooks are called from the VPS itself (MediaMTX / the origin proxy)
// over localhost. Public API traffic arrives via the Cloudflare tunnel, which
// ALWAYS sets cf-connecting-ip; its presence means "not a local hook" → reject.
// The backend's :3000 must stay firewalled from the internet (only 443/1937 and
// the WHIP ports are exposed), so this is a sound internal boundary. Used for
// the MediaMTX auth call, which can't carry our shared-secret header.
function localOnly(req, res, next) {
  if (req.headers['cf-connecting-ip']) return res.sendStatus(403);
  next();
}

// Assemble the ready-to-paste Streamlabs/OBS "Stream Key" string. The secret is
// embedded as an RTMP query so MediaMTX parses path + user + pass and our auth
// hook can verify it. Only buildable when we hold the plaintext secret (i.e. at
// provision/rotate time) — hence the key is shown to the creator exactly once.
function buildStreamKey(streamPath, secret) {
  return `${streamPath}?user=${RTMP_USER}&pass=${secret}`;
}

// The optional CTA link button on a broadcast (e.g. a donation link). Only
// http(s) URLs; empty/invalid → cleared. Label defaults to a generic verb.
function sanitizeLiveLink(url, label) {
  const u = String(url || '').trim();
  if (!u || !/^https?:\/\//i.test(u)) return { url: null, label: null };
  const l = String(label || '').trim().slice(0, 40) || 'Open link';
  return { url: u.slice(0, 2048), label: l };
}

// Guest-share access: a per-stream code (e.g. USA250) lets non-members watch +
// comment without an account. Normalize to A–Z0–9; sharing needs a real code.
function normalizeGuest(enabled, code) {
  const c = String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 24);
  const on = !!enabled && c.length >= 3;
  return { enabled: on, code: on ? c : null };
}
const normCode = (code) => String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');

// ── Guest sessions (non-members watching a shared stream) ──────────────────
// A guest token is a short-lived JWT scoped to ONE stream: it can watch + chat
// that broadcast and nothing else. Minted only after the per-stream code check.
const GUEST_TTL_SEC = Number(process.env.LIVE_GUEST_TTL_SEC || 6 * 3600); // event window
const GUEST_ADJ = ['Blue', 'Swift', 'Bright', 'Calm', 'Bold', 'Lucky', 'Merry', 'Brave', 'Cosmic', 'Golden', 'Silver', 'Wild', 'Sunny', 'Noble', 'Quick', 'Jolly'];
const GUEST_ANIMAL = ['Fox', 'Hawk', 'Otter', 'Wolf', 'Bear', 'Finch', 'Lynx', 'Heron', 'Puma', 'Crane', 'Robin', 'Moose', 'Falcon', 'Bison', 'Koala', 'Raven'];
function guestName() {
  const a = GUEST_ADJ[Math.floor(Math.random() * GUEST_ADJ.length)];
  const b = GUEST_ANIMAL[Math.floor(Math.random() * GUEST_ANIMAL.length)];
  return `${a}${b}${Math.floor(Math.random() * 90) + 10}`;
}
function signGuestToken(postId, name) {
  return jwt.sign({ guest: true, postId, name }, process.env.JWT_SECRET, { expiresIn: GUEST_TTL_SEC });
}
// Verify a guest token from the Authorization header, scoped to `postId`.
// Returns the payload (with .name) or null. Exported for the live socket (B2).
function verifyGuestToken(bearer, postId) {
  const h = String(bearer || '');
  if (!h.startsWith('Bearer ')) return null;
  try {
    const d = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    if (!d.guest || (postId && d.postId !== postId)) return null;
    return d;
  } catch { return null; }
}

// ── Recording → Bunny VOD handoff ──────────────────────────────────────────
// When a broadcast ends, pull the recorded session from the VPS as ONE mp4 and
// hand the URL to Bunny (copyFromUrl — Bunny fetches it directly, VPS→Bunny, no
// proxy through us). The post then carries a bunny_uid and plays back as a
// normal VOD: the existing stream-url machinery polls its transcode status and
// pre-generates the watermarked download. Fire-and-forget after a flush grace.
function scheduleRecordingHandoff(opts) {
  setTimeout(() => {
    finalizeRecording(opts).catch(e =>
      console.error(`[live] recording handoff failed for ${opts.postId}:`, e.message));
  }, RECORDING_FLUSH_DELAY_MS);
}

async function finalizeRecording({ postId, creatorId, streamPath, startedAt, endedAt }) {
  if (!bunnySvc.isConfigured) {
    return console.warn(`[live] recording handoff skipped for ${postId}: Bunny not configured`);
  }
  if (!startedAt || !endedAt) {
    return console.warn(`[live] recording handoff skipped for ${postId}: missing timestamps`);
  }
  const durationSec = (new Date(endedAt) - new Date(startedAt)) / 1000;
  if (!(durationSec > 0)) {
    return console.warn(`[live] recording handoff skipped for ${postId}: non-positive duration`);
  }
  const url = liveSvc.recordingUrl(streamPath, new Date(startedAt).toISOString(), durationSec);
  if (!url) {
    return console.warn(`[live] recording handoff skipped for ${postId}: no recording URL (LIVE_ORIGIN_HOST?)`);
  }

  const v = await bunnySvc.copyFromUrl({ url, name: 'Live recording', creatorId });
  await query(
    `UPDATE posts SET recording_bunny_uid = $1, bunny_uid = $1, bunny_status = 'queued'
      WHERE id = $2`,
    [v.uid, postId]
  );
  console.log(`[live] recording handoff queued: post ${postId} → bunny ${v.uid}`);
  // TODO(protection-stack): pHash + ownership cert are NOT computed here because
  // the recording bytes go VPS→Bunny directly (we never see them). Add a step
  // that fingerprints the recording once Bunny reports `ready` (download a frame
  // / the mp4) so live recordings get the same protection as uploads (plan §7).
}

// ── Creator: get-or-create ingest endpoint ─────────────────────────────────
// First call provisions the row and returns the plaintext key ONCE. Later calls
// return the server/path + ingest URLs but NOT the key (it can't be recovered —
// rotate to get a new one).
router.post('/input', authMiddleware, async (req, res) => {
  try {
    const creatorId = req.user.userId;
    if (!liveSvc.isConfigured) {
      return res.status(503).json({ error: 'Live streaming is not configured yet.' });
    }

    const existing = await query(
      'SELECT id, stream_path FROM live_inputs WHERE creator_id = $1',
      [creatorId]
    );

    if (existing.rows.length) {
      const { stream_path } = existing.rows[0];
      return res.json({
        provisioned: true,
        streamPath: stream_path,
        ingest: liveSvc.ingestUrls(stream_path),
        // Key already issued once; cannot be re-shown.
        streamKey: null,
        note: 'Stream key was shown once. Use /api/live/rotate if you lost it.',
      });
    }

    const { streamPath, streamKey } = liveSvc.generateCredentials();
    await query(
      `INSERT INTO live_inputs (creator_id, stream_key_hash, stream_path)
       VALUES ($1, $2, $3)`,
      [creatorId, liveSvc.hashStreamKey(streamKey), streamPath]
    );

    return res.json({
      provisioned: true,
      streamPath,
      ingest: liveSvc.ingestUrls(streamPath),
      // Shown ONCE — the creator pastes this into Streamlabs → Custom RTMP.
      streamKey: buildStreamKey(streamPath, streamKey),
    });
  } catch (e) {
    console.error('[live] /input error:', e.message);
    res.status(500).json({ error: 'Failed to provision live input.' });
  }
});

// ── Creator: rotate the stream key ─────────────────────────────────────────
router.post('/rotate', authMiddleware, async (req, res) => {
  try {
    const creatorId = req.user.userId;
    const existing = await query(
      'SELECT id, stream_path FROM live_inputs WHERE creator_id = $1',
      [creatorId]
    );
    if (!existing.rows.length) {
      return res.status(404).json({ error: 'No live input to rotate. Call /input first.' });
    }
    const { stream_path } = existing.rows[0];
    const { streamKey } = liveSvc.generateCredentials(); // keep the same path, new secret
    await query(
      'UPDATE live_inputs SET stream_key_hash = $1, rotated_at = NOW() WHERE creator_id = $2',
      [liveSvc.hashStreamKey(streamKey), creatorId]
    );
    return res.json({
      streamPath: stream_path,
      ingest: liveSvc.ingestUrls(stream_path),
      streamKey: buildStreamKey(stream_path, streamKey), // shown once
    });
  } catch (e) {
    console.error('[live] /rotate error:', e.message);
    res.status(500).json({ error: 'Failed to rotate stream key.' });
  }
});

// ── Creator: arm a broadcast ───────────────────────────────────────────────
// Creates the live post row (is_live=FALSE until the encoder actually connects)
// so the creator can set caption/visibility before going live. The `publish`
// event (below) flips it live. Optional — if a creator just starts streaming
// without arming, the publish event creates a default row.
router.post('/start', authMiddleware, async (req, res) => {
  try {
    const creatorId = req.user.userId;
    const {
      caption = '', visibility = 'obi_only', postToChannels = false,
      ownershipType = 'original', linkUrl = '', linkLabel = '',
      guestEnabled = false, guestCode = '',
    } = req.body || {};
    const ownership = ownershipType === 'free_use' ? 'free_use' : 'original';
    const link = sanitizeLiveLink(linkUrl, linkLabel);
    const guest = normalizeGuest(guestEnabled, guestCode);

    const input = await query('SELECT id FROM live_inputs WHERE creator_id = $1', [creatorId]);
    if (!input.rows.length) {
      return res.status(400).json({ error: 'Provision an ingest endpoint first (/api/live/input).' });
    }
    const inputId = input.rows[0].id;

    // If the encoder is already publishing (OBS started before "Go Live"), don't
    // create a second broadcast — hand back the one that's already live so the
    // viewer lands on the page the stream is actually attached to.
    const liveNow = await query(
      'SELECT id FROM posts WHERE live_input_id = $1 AND is_live = TRUE AND deleted_at IS NULL ORDER BY live_started_at DESC LIMIT 1',
      [inputId]
    );
    if (liveNow.rows.length) {
      return res.json({ postId: liveNow.rows[0].id, status: 'live' });
    }

    const r = await query(
      `INSERT INTO posts
        (user_id, caption, media_type, visibility, post_to_channels,
         ownership_type, perjury_agreed, is_live, live_input_id,
         live_link_url, live_link_label, live_guest_enabled, live_guest_code)
       VALUES ($1,$2,'video',$3,$4,$5,$6,FALSE,$7,$8,$9,$10,$11)
       RETURNING id`,
      [creatorId, caption, visibility, !!postToChannels,
       ownership, ownership === 'original', inputId,
       link.url, link.label, guest.enabled, guest.code]
    );
    return res.json({ postId: r.rows[0].id, status: 'armed' });
  } catch (e) {
    console.error('[live] /start error:', e.message);
    res.status(500).json({ error: 'Failed to start broadcast.' });
  }
});

// ── Creator: edit a broadcast's settings (before OR during the stream) ──────
// Update the CTA link button, ownership badge (Protected/Fair Use), and guest-
// share access on the creator's OWN broadcast. Any subset of fields may be sent
// — so you can, e.g., add a donation link after you're already live.
router.patch('/:id/settings', authMiddleware, async (req, res) => {
  try {
    const creatorId = req.user.userId;
    const { id } = req.params;
    const own = await query('SELECT user_id FROM posts WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!own.rows.length || own.rows[0].user_id !== creatorId) {
      return res.status(404).json({ error: 'Broadcast not found' });
    }
    const b = req.body || {};
    const sets = [], vals = [];
    const push = (col, val) => { vals.push(val); sets.push(`${col} = $${vals.length}`); };

    if (b.linkUrl !== undefined || b.linkLabel !== undefined) {
      const link = sanitizeLiveLink(b.linkUrl, b.linkLabel);
      push('live_link_url', link.url); push('live_link_label', link.label);
    }
    if (b.ownershipType !== undefined) {
      const ownership = b.ownershipType === 'free_use' ? 'free_use' : 'original';
      push('ownership_type', ownership); push('perjury_agreed', ownership === 'original');
    }
    if (b.guestEnabled !== undefined || b.guestCode !== undefined) {
      const guest = normalizeGuest(b.guestEnabled, b.guestCode);
      push('live_guest_enabled', guest.enabled); push('live_guest_code', guest.code);
    }
    if (!sets.length) return res.json({ ok: true });
    vals.push(id);
    await query(`UPDATE posts SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
    res.json({ ok: true });
  } catch (e) {
    console.error('[live] /settings error:', e.message);
    res.status(500).json({ error: 'Failed to update settings.' });
  }
});

// ── Who's live (for the LIVE pill across the app) ──────────────────────────
// Returns currently-live broadcasts so any username in the UI can show a
// tappable LIVE pill linking to the stream. Cheap (concurrent cap is small).
// Excludes private broadcasts. (Admins are real creators too — the main account
// is an admin, so do NOT hide their live streams from the "who's live" list.)
router.get('/active', async (req, res) => {
  try {
    const r = await query(
      `SELECT p.id AS post_id, p.user_id, u.username
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.is_live = TRUE AND p.deleted_at IS NULL
          AND p.visibility <> 'private'`
    );
    res.json({ live: r.rows.map(x => ({ userId: x.user_id, postId: x.post_id, username: x.username })) });
  } catch (e) {
    console.error('[live] /active error:', e.message);
    res.json({ live: [] });
  }
});

// ── Guest: redeem a stream code → guest session ────────────────────────────
// Non-members POST { postId, code }. If the broadcast has guest-share on and the
// code matches, mint a guest token (scoped to this stream) + a random display
// name, and hand back the site invite key so the guest can sign up later WITHOUT
// re-entering a code (they already proved entry with the stream code). This
// route is invite-gate-EXEMPT (see middleware/invite-gate.js) but code-gated.
router.post('/guest-pass', async (req, res) => {
  try {
    const { postId, code } = req.body || {};
    if (!postId || !code) return res.status(400).json({ error: 'A stream code is required.' });
    // No admin-invisibility exclusion here: guest-pass is DIRECT, code-gated
    // redemption (the creator handed out this link + code), not a discovery
    // surface — so an admin can still guest-share their own broadcast.
    const r = await query(
      'SELECT id, live_guest_enabled, live_guest_code FROM posts WHERE id = $1 AND deleted_at IS NULL',
      [postId]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Stream not found.' });
    const post = r.rows[0];
    if (!post.live_guest_enabled || !post.live_guest_code || post.live_guest_code !== normCode(code)) {
      return res.status(403).json({ error: "That code doesn't match this stream." });
    }
    const name = guestName();
    return res.json({
      token: signGuestToken(post.id, name),
      name,
      inviteKey: process.env.INVITE_KEY || '',   // seed so guest signup needs no 2nd code
    });
  } catch (e) {
    console.error('[live] /guest-pass error:', e.message);
    res.status(500).json({ error: 'Could not join the stream.' });
  }
});

// ── Guest: stream metadata (guest-token gated, bypasses follower/visibility —
//    the code was the gate). ─────────────────────────────────────────────────
router.get('/guest/:id/view', async (req, res) => {
  const g = verifyGuestToken(req.headers.authorization, req.params.id);
  if (!g) return res.status(401).json({ error: 'Guest session invalid. Re-enter the code.' });
  try {
    const r = await query(
      `SELECT p.caption, p.visibility, p.ownership_type, p.is_live,
              p.live_link_url, p.live_link_label, p.live_guest_enabled,
              u.username, u.display_name
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [req.params.id]
    );
    if (!r.rows.length || !r.rows[0].live_guest_enabled) return res.status(404).json({ error: 'Not found' });
    const p = r.rows[0];
    res.json({
      guestName: g.name,
      post: {
        username: p.username, display_name: p.display_name, caption: p.caption,
        visibility: p.visibility, ownership_type: p.ownership_type, is_live: p.is_live,
        live_link_url: p.live_link_url, live_link_label: p.live_link_label,
      },
    });
  } catch (e) {
    console.error('[live] /guest/view error:', e.message);
    res.status(500).json({ error: 'Failed to load stream.' });
  }
});

// ── Guest: signed live playback URL (live only — guests don't get the VOD). ──
router.get('/guest/:id/stream-url', async (req, res) => {
  const g = verifyGuestToken(req.headers.authorization, req.params.id);
  if (!g) return res.status(401).json({ error: 'Guest session invalid.' });
  try {
    const r = await query(
      `SELECT p.is_live, p.live_guest_enabled, li.stream_path
         FROM posts p LEFT JOIN live_inputs li ON li.id = p.live_input_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [req.params.id]
    );
    if (!r.rows.length || !r.rows[0].live_guest_enabled) return res.status(404).json({ error: 'Not found' });
    const post = r.rows[0];
    if (!post.is_live) return res.json({ stream: true, live: false });  // ended → player shows "ended"
    if (!post.stream_path || !liveSvc.isConfigured) return res.json({ stream: true, live: true, status: 'starting' });
    const hlsUrl = liveSvc.livePlaybackUrl(post.stream_path, 2 * 3600);
    return res.json({ stream: true, live: true, status: 'live', hlsUrl });
  } catch (e) {
    console.error('[live] /guest/stream-url error:', e.message);
    res.status(500).json({ error: 'Failed to load stream.' });
  }
});

// ── MediaMTX: publish/read authentication ──────────────────────────────────
// MediaMTX POSTs { action, path, user, password, ... } and expects 200 (allow)
// or non-200 (deny). It can't carry our shared-secret header, so this is gated
// by localOnly instead (it's only reachable from the VPS); the real check is the
// stream-key validation below. We authenticate PUBLISH (the broadcaster's key);
// READ is left open here because viewer access is enforced by our stream-url
// gate + the Bunny token, and the origin is network-locked to Bunny's pulls.
router.post('/mediamtx-auth', localOnly, async (req, res) => {
  try {
    const { action, path, user, password } = req.body || {};
    if (action !== 'publish') return res.sendStatus(200); // reads handled elsewhere

    const r = await query(
      'SELECT stream_key_hash FROM live_inputs WHERE stream_path = $1',
      [path]
    );
    if (!r.rows.length) return res.sendStatus(401);
    if (user !== RTMP_USER || !liveSvc.verifyStreamKey(password, r.rows[0].stream_key_hash)) {
      return res.sendStatus(401);
    }

    // Concurrency guardrail: reject the publish if we're already at the cap.
    const live = await query('SELECT COUNT(*)::int AS n FROM posts WHERE is_live = TRUE');
    if (live.rows[0].n >= MAX_CONCURRENT) {
      console.warn(`[live] publish rejected: at MAX_CONCURRENT (${MAX_CONCURRENT})`);
      return res.sendStatus(429);
    }
    return res.sendStatus(200);
  } catch (e) {
    console.error('[live] /mediamtx-auth error:', e.message);
    res.sendStatus(500);
  }
});

// ── MediaMTX: publish/unpublish lifecycle ──────────────────────────────────
// Called by live-hook.sh (runOnPublish/Unpublish), which DOES send the shared
// secret — so this keeps both guards.
router.post('/event', localOnly, requireHookSecret, async (req, res) => {
  try {
    const { event, path } = req.body || {};
    const input = await query(
      'SELECT id, creator_id FROM live_inputs WHERE stream_path = $1',
      [path]
    );
    if (!input.rows.length) return res.sendStatus(404);
    const { id: inputId, creator_id: creatorId } = input.rows[0];

    if (event === 'publish') {
      // Prefer an armed row (creator set caption/visibility via /start); else
      // create a default one. Then flip it live.
      const armed = await query(
        `SELECT id FROM posts
          WHERE live_input_id = $1 AND is_live = FALSE
            AND live_ended_at IS NULL AND recording_bunny_uid IS NULL
            AND created_at > NOW() - INTERVAL '2 hours'
          ORDER BY created_at DESC LIMIT 1`,
        [inputId]
      );

      let postId;
      if (armed.rows.length) {
        postId = armed.rows[0].id;
        await query(
          'UPDATE posts SET is_live = TRUE, live_started_at = NOW() WHERE id = $1',
          [postId]
        );
      } else {
        const ins = await query(
          `INSERT INTO posts
            (user_id, caption, media_type, visibility, ownership_type,
             perjury_agreed, is_live, live_input_id, live_started_at)
           VALUES ($1,'','video','obi_only','original',TRUE,TRUE,$2,NOW())
           RETURNING id`,
          [creatorId, inputId]
        );
        postId = ins.rows[0].id;
      }

      // Notify followers that the creator is live. Fire-and-forget, but the
      // whole fan-out is now a SINGLE INSERT ... SELECT (one row per follower)
      // instead of one round-trip per follower — so a creator with thousands
      // of followers going live no longer stalls the event loop.
      notifyFollowers(req.app, {
        creatorId,
        type: 'live_start',
        title: 'Live now',
        body: 'Someone you follow just went live.',
        data: { postId, creatorId },
      }).catch(() => {});

      return res.json({ ok: true, postId });
    }

    if (event === 'unpublish') {
      const ended = await query(
        `UPDATE posts SET is_live = FALSE, live_ended_at = NOW()
          WHERE live_input_id = $1 AND is_live = TRUE
          RETURNING id, live_started_at, live_ended_at`,
        [inputId]
      );
      // Recording → VOD handoff (async, after a flush grace): each ended
      // broadcast's recording is pulled into Bunny and becomes a normal VOD.
      for (const row of ended.rows) {
        scheduleRecordingHandoff({
          postId: row.id,
          creatorId,
          streamPath: path,
          startedAt: row.live_started_at,
          endedAt: row.live_ended_at,
        });
      }
      return res.json({ ok: true, ended: ended.rows.map(r => r.id) });
    }

    return res.sendStatus(200);
  } catch (e) {
    console.error('[live] /event error:', e.message);
    res.sendStatus(500);
  }
});

// ── Origin proxy: recording-fetch authorization ────────────────────────────
// The TLS origin proxy (Caddy forward_auth, see deploy/Caddyfile) calls this
// before serving the MediaMTX playback server's /get to Bunny. It validates the
// HMAC token in the ORIGINAL request URI (passed as X-Forwarded-Uri) so only
// our short-lived, signed recording URLs are fetchable. 200 → allow, 403 → deny.
router.get('/recording-auth', localOnly, (req, res) => {
  try {
    const fwd = String(req.headers['x-forwarded-uri'] || req.originalUrl || '');
    const q = fwd.includes('?') ? fwd.slice(fwd.indexOf('?') + 1) : '';
    const p = new URLSearchParams(q);
    const ok = liveSvc.verifyRecordingToken({
      path: p.get('path'),
      start: p.get('start'),
      duration: p.get('duration'),
      expires: p.get('expires'),
      token: p.get('token'),
    });
    return res.sendStatus(ok ? 200 : 403);
  } catch {
    return res.sendStatus(403);
  }
});

module.exports = router;
// Exposed for the live socket (guest chat, B2) to validate guest tokens.
module.exports.verifyGuestToken = verifyGuestToken;
