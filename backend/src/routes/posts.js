const express = require('express');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { query } = require('../db');
const { sendCertificateEmail } = require('../services/email');
const authMiddleware = require('../middleware/auth');
const { loadMergedLineup, countLiveBroadcasts, MAX_LIVE_BROADCASTS, prependBroadcastSlot } = require('./channels');
const { detectLang, queueTranslation, attachTranslations } = require('../services/translate');
const { notBlockedSql } = require('../db/visibility');
const { hashMedia } = require('../services/phash-client');
const { hammingHex } = require('../utils/hamming');
const { minioClient, BUCKET, transcodeR2TrackToAac } = require('./upload');
const r2 = require('../services/r2');
const streamSvc = require('../services/stream');
const bunnySvc = require('../services/bunny');
const liveSvc = require('../services/live');
const videoWatermark = require('../services/video-watermark');
const fs = require('fs');

const router = express.Router();

// Ensure the rebroadcast schema column exists BEFORE any request lands.
// The rebroadcast routes SELECT on original_track_id, so doing this
// inside the handler (as it was before) failed on a fresh DB because
// the SELECT ran before the ALTER.
(async () => {
  try {
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS original_track_id UUID');
    // Track how long each piece of channel content runs so we can
    // enforce the per-channel 4-hour cap server-side at post time.
    // Set by the upload route after ffprobe finishes; null on non-
    // media posts. Stored in whole seconds.
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS duration_seconds INTEGER');
    // Cloudflare Stream: channel videos transcode to adaptive HLS on
    // Cloudflare. stream_uid is the Stream video id; stream_status tracks
    // transcode progress (pendingupload→queued→inprogress→ready|error) so
    // the player can show "processing" until it's playable. Null for
    // non-Stream posts (images, music, legacy R2 videos).
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS stream_uid TEXT');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS stream_status TEXT');
    // Bunny Stream: the GB-priced provider we're migrating video to. Kept
    // in SEPARATE columns from Cloudflare's so existing CF videos keep
    // playing untouched during the transition — playback dispatches on
    // whichever uid a post carries (bunny_uid → Bunny, else stream_uid →
    // CF, else legacy R2). New uploads land on Bunny when it's configured.
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS bunny_uid TEXT');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS bunny_status TEXT');
    // Live streaming. A live broadcast is a post row with is_live=TRUE; while
    // live it plays from the self-hosted MediaMTX/Bunny pipeline (see
    // services/live.js), gated like any video. live_input_id → live_inputs (the
    // creator's persistent ingest endpoint). When the stream ends the recording
    // is handed to Bunny via copyFromUrl and the row becomes a normal VOD post
    // (recording_bunny_uid set, is_live flipped FALSE).
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS is_live BOOLEAN DEFAULT FALSE');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_input_id UUID');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_started_at TIMESTAMPTZ');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_ended_at TIMESTAMPTZ');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS recording_bunny_uid TEXT');
    // Live extras: a single call-to-action link button, and guest-share access
    // (a per-stream code lets non-members watch/comment without signing up).
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_link_url TEXT');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_link_label TEXT');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_guest_enabled BOOLEAN DEFAULT FALSE');
    await query('ALTER TABLE posts ADD COLUMN IF NOT EXISTS live_guest_code TEXT');
    await query('CREATE INDEX IF NOT EXISTS idx_posts_live ON posts(is_live) WHERE is_live = TRUE');
    // One persistent ingest endpoint per creator (so their Streamlabs config is
    // set once). stream_key_hash = HMAC of the secret key (never plaintext, see
    // services/live.js); stream_path is the opaque, unguessable URL/HLS segment.
    await query(`
      CREATE TABLE IF NOT EXISTS live_inputs (
        id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        creator_id      UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE UNIQUE,
        stream_key_hash TEXT NOT NULL,
        stream_path     TEXT NOT NULL UNIQUE,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        rotated_at      TIMESTAMPTZ
      )
    `);
    // Per-creator video storage quota override (GB). NULL = use the env
    // default (VIDEO_QUOTA_GB). Lets us grant "pro" creators more room
    // and stops one account filling the shared video pool.
    await query('ALTER TABLE users ADD COLUMN IF NOT EXISTS video_quota_gb NUMERIC');
    // Street-post file attachments. Up to 10 files per post enforced
    // at the route level; per-post total size capped at 1 GB. We do
    // not validate file contents — the UI shows an upload + download
    // warning ("Obi cannot protect files") so this is opt-in trust.
    await query(`
      CREATE TABLE IF NOT EXISTS post_files (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        file_name TEXT NOT NULL,
        file_url TEXT NOT NULL,
        mime_type TEXT,
        size_bytes BIGINT NOT NULL,
        created_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS post_files_post_idx ON post_files (post_id)`);
    // One-time correction: rebroadcasts of individual tracks used to
    // inherit the album's visibility instead of the track's, which
    // leaked followers-only tracks through public-album rebroadcasts.
    // Re-align any mismatched rows with the track's visibility so the
    // /videos filter correctly hides them from non-followers of the
    // original creator.
    await query(`
      UPDATE posts p SET visibility = at.visibility
      FROM album_tracks at
      WHERE p.original_track_id IS NOT NULL
        AND p.original_track_id = at.id
        AND p.visibility IS DISTINCT FROM at.visibility
        AND p.deleted_at IS NULL
    `);
  } catch (e) {
    console.error('original_track_id migration error:', e.message);
  }
})();

router.post('/check-duplicate', authMiddleware, async (req, res) => {
  try {
    const { fingerprint } = req.body;
    if (!fingerprint) return res.json({ isDuplicate: false });
    const result = await query(
      `SELECT p.id, p.created_at, u.username
       FROM posts p JOIN users u ON p.user_id = u.id
       WHERE p.fingerprint = $1
         AND p.ownership_type = 'original'
         AND p.user_id != $2
         AND p.deleted_at IS NULL
       LIMIT 1`,
      [fingerprint, req.user.userId]
    );
    if (result.rows.length > 0) {
      return res.json({ isDuplicate: true, original: result.rows[0] });
    }
    res.json({ isDuplicate: false });
  } catch (error) {
    res.status(500).json({ error: 'Check failed' });
  }
});

// NOTE: upload-time channel post / duration caps were removed —
// creators may upload as many broadcasts as they want. The "only 10
// playing at once" rule is now enforced at playback time via the
// broadcast_playlist table (curated picks, max 10) with an automatic
// fallback to the latest 10 originals when no playlist is set. See
// loadCreatorChannelContent below and /api/channels/playlist/me.
// duration_seconds is still recorded on each post for sorting / UI
// hints but no longer gates the upload.

router.post('/', authMiddleware, async (req, res) => {
  try {
    const {
      caption, mediaUrl, mediaType = 'text',
      crawlerEnabled = true, ownershipType = 'original',
      perjuryAgreed = false, attributionSource = null,
      shareable = false, postToChannels = false,
      mediaItems = [], visibility = 'obi_only',
      isSensitive = false, files = [],
      durationSeconds = null,
      mediaBytes = null,
      streamUid = null, // Cloudflare Stream video id (channel videos)
      bunnyUid = null, // Bunny Stream video guid (channel videos)
    } = req.body;

    const userId = req.user.userId;

    if (!caption?.trim() && !mediaUrl && !streamUid && !bunnyUid && (!files || files.length === 0)) {
      return res.status(400).json({ error: 'Post cannot be empty' });
    }

    // Publishing a broadcast is NOT capped by count — upload as many as your
    // storage allows; they land in your library. What AIRS on your channel is
    // the broadcast lineup (broadcast_playlist, capped at 10 by PUT
    // /channels/playlist/me), curated separately. So there's no live-count
    // gate here anymore.

    // File attachment limits — at most 10 files and 1 GB total per
    // post. We trust the client-reported byte count for the cap (the
    // bytes are already in MinIO by the time we get here), but we
    // also validate that the URL points into our /api/media bucket so
    // a client can't sneak in an external URL as an attachment.
    if (Array.isArray(files) && files.length > 0) {
      if (files.length > 10) {
        return res.status(400).json({ error: 'A post can have at most 10 files' });
      }
      let total = 0;
      for (const f of files) {
        if (!f || typeof f.url !== 'string' || !f.url.startsWith('/api/media/')) {
          return res.status(400).json({ error: 'Invalid file URL' });
        }
        if (!f.name || typeof f.name !== 'string') {
          return res.status(400).json({ error: 'File needs a name' });
        }
        const size = Number(f.size) || 0;
        if (!Number.isFinite(size) || size < 0) {
          return res.status(400).json({ error: 'Invalid file size' });
        }
        total += size;
      }
      if (total > 1024 * 1024 * 1024) {
        return res.status(400).json({ error: 'Files exceed 1 GB total per post' });
      }
    }
    // Posts with file attachments are ALWAYS Fair Use. We can't inspect
    // arbitrary file payloads (and even the .obi container we now wrap
    // collections in just preserves the user's files verbatim), so we
    // can't honestly fingerprint or issue a copyright certificate for
    // them. Reject any Protected claim here so a custom client can't
    // sneak past the UI gate.
    if (ownershipType === 'original' && Array.isArray(files) && files.length > 0) {
      return res.status(400).json({
        error: 'Posts with file attachments must be Fair Use. Obi cannot certify ownership of arbitrary file contents.',
      });
    }

    if (ownershipType === 'original' && !perjuryAgreed) {
      return res.status(400).json({ error: 'You must agree to the ownership declaration.' });
    }

    // (Channel post / duration quotas removed — curation happens
    //  via the broadcast_playlist editor instead. See top of file.)

    // Copyrightability floor: text-only posts (no media, no files,
    // no attached media items) need at least 500 words before we'll
    // accept an Original / Protected claim. Below that threshold the
    // material isn't substantial enough to copyright meaningfully, so
    // we force the user toward Fair Use instead of issuing a
    // certificate that wouldn't hold up.
    const hasNoMedia =
      !mediaUrl &&
      !streamUid &&
      (!Array.isArray(mediaItems) || mediaItems.length === 0) &&
      (!Array.isArray(files) || files.length === 0) &&
      (mediaType === 'text' || !mediaType);
    if (ownershipType === 'original' && hasNoMedia) {
      const wordCount = (caption || '').trim().split(/\s+/).filter(Boolean).length;
      if (wordCount < 500) {
        return res.status(400).json({
          error: `Text-only posts need at least 500 words to be marked Protected (this one is ${wordCount}). Pick Fair Use, or add media.`,
        });
      }
    }

    const userResult = await query('SELECT * FROM users WHERE id = $1', [userId]);
    const user = userResult.rows[0];

    const salt = crypto.randomBytes(16).toString('hex');
    const fingerprintData = `${userId}:${caption || ''}:${mediaUrl || ''}:${Date.now()}:${salt}`;
    const fingerprint = 'sha256:' + crypto.createHash('sha256').update(fingerprintData).digest('hex');

    const captionTrim = caption?.trim() || null;
    const captionLang = captionTrim ? detectLang(captionTrim) : null;

    // Layer 1 content protection — perceptual hash of the primary
    // media. We fetch the freshly-uploaded bytes out of MinIO and
    // hand them to the phash sidecar. Failure here is silent (NULL
    // hash) so a phash-service outage cannot block a user's post.
    let phashImage = null, phashVideo = null, phashImageVariants = null;
    if (mediaUrl && (mediaType === 'image' || mediaType === 'video') &&
        mediaUrl.startsWith('/api/media/')) {
      try {
        const key = mediaUrl.replace(/^\/api\/media\//, '');
        const stream = await minioClient.getObject(BUCKET, key);
        const chunks = [];
        for await (const c of stream) chunks.push(c);
        const buf = Buffer.concat(chunks);
        const out = await hashMedia(buf, key, mediaType === 'image' ? 'image/webp' : 'video/mp4');
        phashImage = out.phash_image;
        phashVideo = out.phash_video;
        phashImageVariants = out.phash_image_variants;
      } catch (e) {
        console.warn(`[phash] fetch/hash failed for ${mediaUrl}: ${e.message}`);
      }
    }

    // Pre-upload WiFighter check: if any of this post's pHash variants
    // is in the identical band (Hamming ≤ 3) of ANY existing
    // ownership_type='original' post owned by a different user, reject.
    // Multi-region matching: we cross every variant on the new upload
    // against every variant on each candidate so the "screenshot with
    // bars/chrome" bypass — where the full-image hash misses but one
    // of the center crops matches — still trips the gate.
    if (mediaType === 'image' || mediaType === 'video') {
      const newHashes = mediaType === 'image'
        ? (phashImageVariants && phashImageVariants.length > 0
            ? phashImageVariants
            : (phashImage ? [phashImage] : []))
        : (phashVideo ? [phashVideo] : []);
      if (newHashes.length > 0) {
        const hashCol = mediaType === 'image' ? 'phash_image' : 'phash_video';
        const variantsCol = mediaType === 'image' ? 'phash_image_variants' : null;
        const originals = await query(
          `SELECT p.id, p.${hashCol} AS phash,
                  ${variantsCol ? `p.${variantsCol} AS variants,` : ''}
                  u.username
           FROM posts p
           JOIN users u ON u.id = p.user_id
           WHERE p.ownership_type = 'original'
             AND p.${hashCol} IS NOT NULL
             AND p.user_id != $1
             AND p.admin_restricted_at IS NULL
             AND u.system_account = FALSE`,
          [userId]
        );
        for (const orig of originals.rows) {
          const origHashes = [orig.phash, ...((orig.variants || []))];
          let bestDist = Infinity;
          for (const oh of origHashes) {
            if (!oh) continue;
            for (const nh of newHashes) {
              const d = hammingHex(oh, nh);
              if (d != null && d < bestDist) bestDist = d;
            }
          }
          if (bestDist <= 3) {
            return res.status(409).json({
              error: `This appears to be a re-upload of @${orig.username}'s protected work (Hamming distance ${bestDist}). If you have rights to it, contact them; otherwise please post your own original content.`,
              code: 'PROTECTED_CONTENT_MATCH',
              originalUsername: orig.username,
              originalPostId: orig.id,
              distance: bestDist,
            });
          }
        }
      }
    }

    const postResult = await query(
      `INSERT INTO posts
        (user_id, caption, media_url, media_type, fingerprint,
         crawler_enabled, ownership_type, perjury_agreed,
         attribution_source, shareable, post_to_channels, visibility, is_sensitive,
         caption_lang, duration_seconds, media_bytes,
         phash_image, phash_video, phash_image_variants,
         stream_uid, stream_status, bunny_uid, bunny_status)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23)
       RETURNING *`,
      [
        userId, captionTrim, mediaUrl || null,
        mediaType, fingerprint,
        ownershipType === 'original' ? crawlerEnabled : false,
        ownershipType, perjuryAgreed, attributionSource || null,
        false, postToChannels || false,
        visibility || 'obi_only', isSensitive || false,
        captionLang,
        Number.isFinite(Number(durationSeconds)) && Number(durationSeconds) > 0
          ? Math.round(Number(durationSeconds))
          : null,
        Number.isFinite(Number(mediaBytes)) && Number(mediaBytes) > 0
          ? Math.round(Number(mediaBytes))
          : null,
        phashImage, phashVideo,
        phashImageVariants && phashImageVariants.length > 0 ? phashImageVariants : null,
        streamUid || null,
        streamUid ? 'queued' : null,
        bunnyUid || null,
        bunnyUid ? 'queued' : null,
      ]
    );
    const post = postResult.rows[0];
    // Fire-and-forget: translate caption into every other supported
    // language so cross-language viewers see it pre-translated.
    if (captionTrim && captionLang) queueTranslation(captionTrim, captionLang);

    if (mediaItems && mediaItems.length > 0) {
      for (let i = 0; i < mediaItems.length; i++) {
        const item = mediaItems[i];
        await query(
          `INSERT INTO post_media (post_id, media_url, media_type, position) VALUES ($1,$2,$3,$4)`,
          [post.id, item.url, item.type, i]
        );
      }
    }

    if (Array.isArray(files) && files.length > 0) {
      // Rename .obi attachments after the post caption so the downloader
      // sees a meaningful name in their file system instead of a UUID
      // or "collection-N-files.obi". Sanitized to filesystem-safe chars
      // and capped at 50 chars of caption (plus the .obi suffix).
      const caption0 = (caption || '').trim();
      const slug = caption0
        ? caption0
            .replace(/[\\/:*?"<>|\x00-\x1F]+/g, ' ')
            .replace(/\s+/g, ' ')
            .trim()
            .slice(0, 50)
            .trim()
        : '';
      for (const f of files) {
        const isContainer = typeof f.url === 'string' && /\.(zip|obi)$/i.test(f.url);
        const ext = typeof f.url === 'string' && /\.obi$/i.test(f.url) ? '.obi' : '.zip';
        const renamed = isContainer && slug ? `${slug}${ext}` : f.name;
        await query(
          `INSERT INTO post_files (post_id, file_name, file_url, mime_type, size_bytes)
           VALUES ($1,$2,$3,$4,$5)`,
          [post.id, renamed, f.url, f.mime_type || null, Number(f.size) || 0]
        );
      }
    }

    let certificate = null;
    if (ownershipType === 'original') {
      certificate = {
        version: '1.0', platform: 'Obi',
        certificate_id: crypto.randomUUID(),
        issued_at: new Date().toISOString(),
        owner: { user_id: user.id, username: user.username, obi_email: user.obi_email },
        content: { post_id: post.id, fingerprint, content_type: mediaType, created_at: post.created_at },
        legal: {
          copyright: `© ${new Date().getFullYear()} ${user.username}. All rights reserved.`,
          license: 'No license granted without explicit written permission.',
          ai_training_prohibited: true, crawler_prohibited: true,
          dmca_agent: 'legal@obi.lat',
          perjury_declaration: 'Owner declared original authorship under penalty of perjury.',
        },
      };
      const certSignature = crypto.createHash('sha256').update(JSON.stringify(certificate)).digest('hex');
      await query(
        `INSERT INTO ownership_certificates (user_id, post_id, fingerprint, certificate_data, signature)
         VALUES ($1,$2,$3,$4,$5)`,
        [userId, post.id, fingerprint, certificate, certSignature]
      );
    }

    if (ownershipType === 'original') {
      try {
        const u2 = (await query('SELECT email, obi_email FROM users WHERE id = $1', [userId])).rows[0];
        await sendCertificateEmail(
          { username: req.user.username, email: u2.email, obiEmail: u2.obi_email },
          { fingerprint, caption, certificateId: post.id }
        );
      } catch (e) { console.error('Cert email error:', e.message); }
    }

    // Auto-slot a new channel original into the creator's curated broadcast
    // lineup (position 1) so a fresh upload leads their channel without manual
    // re-curation. No-op when they have no curated playlist — the channel
    // fallback already shows newest-first. Fire-and-forget: never blocks or
    // fails the upload response.
    if (postToChannels && (mediaType === 'video' || mediaType === 'album')) {
      prependBroadcastSlot(userId, post.id).catch((e) =>
        console.warn(`[broadcast] auto-slot failed for ${post.id}: ${e.message}`));
    }

    res.status(201).json({
      message: 'Post created',
      post: {
        id: post.id, caption: post.caption, fingerprint: post.fingerprint,
        crawlerEnabled: post.crawler_enabled, ownershipType: post.ownership_type,
        createdAt: post.created_at,
        user: { username: user.username, displayName: user.display_name, avatarUrl: user.avatar_url },
      },
      certificate,
    });
  } catch (error) {
    console.error('Create post error:', error);
    res.status(500).json({ error: 'Failed to create post' });
  }
});

router.get('/feed', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const street = req.query.street || 'main';
    const streetFilter = street === 'private'
      ? `AND p.visibility = 'followers'`
      : `AND p.visibility != 'followers'`;

    // "Last seen" read marker for this street. Posts created after it are NEW:
    // they float to the top (newest-first) and carry an is_new flag; everything
    // already seen shuffles below. NULL (never checked) → nothing flagged new →
    // pure shuffle, so a first-time viewer isn't hit with a wall of NEW pills.
    const seenCol = street === 'private' ? 'street_seen_private' : 'street_seen_main';
    const seenRow = await query(`SELECT ${seenCol} AS last_seen FROM users WHERE id = $1`, [userId]);
    const lastSeen = seenRow.rows[0]?.last_seen || null;   // $2

    // Optional shuffle. Client passes ?seed=<int> on each page load and gets a
    // deterministic shuffle for that seed. New posts anchor at the very top
    // (after pinned), newest-first; the seen remainder reorders unpredictably.
    const rawSeed = req.query.seed;
    const seed = rawSeed != null && /^-?\d+$/.test(String(rawSeed))
      ? String(rawSeed)
      : null;
    // A post counts as "new" only if it's BOTH unseen (newer than the marker)
    // AND less than 24h old — so a returning-after-a-while user or a fresh
    // signup isn't flooded with a giant NEW batch; anything older than a day
    // just shuffles in normally even if technically unseen.
    const newCond = `(p.created_at > $2::timestamptz AND p.created_at > NOW() - INTERVAL '24 hours')`;
    const orderClause = seed
      ? `ORDER BY p.pinned DESC,
                ${newCond} DESC,
                CASE WHEN ${newCond} THEN p.created_at END DESC,
                hashtextextended((p.id::text || $3), 0)`
      : `ORDER BY p.pinned DESC,
                ${newCond} DESC,
                p.created_at DESC`;
    const params = seed ? [userId, lastSeen, seed] : [userId, lastSeen];
    const result = await query(
      `SELECT
        p.id, p.caption, p.caption_lang, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.created_at,
        p.ownership_type, p.attribution_source, p.visibility,
        p.is_sensitive, p.sensitive_score, p.pinned,
        p.original_post_id, p.admin_restricted_at,
        p.post_to_channels as is_channels,
        p.bunny_uid, p.album_title,
        ${newCond} AS is_new,
        COALESCE(op.repost_count, p.repost_count) as repost_count,
        u.username, u.display_name, u.avatar_url,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) as like_count,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) as comment_count,
        (SELECT COUNT(*) FROM post_media pm WHERE pm.post_id = p.id) as media_count,
        EXISTS(SELECT 1 FROM post_files pf WHERE pf.post_id = p.id) as has_files,
        CASE WHEN p.post_to_channels THEN (
          SELECT cl.slot_number FROM channel_lineup cl
          WHERE cl.viewer_id = $1 AND cl.creator_id = p.user_id LIMIT 1
        ) END as lineup_slot,
        EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $1) as liked_by_me,
        EXISTS(
          SELECT 1 FROM posts
          WHERE original_post_id = COALESCE(p.original_post_id, p.id)
            AND user_id = $1 AND deleted_at IS NULL
        ) as reposted_by_me,
        op.id as orig_id,
        op.caption as orig_caption,
        op.media_url as orig_media_url,
        op.media_type as orig_media_type,
        op.ownership_type as orig_ownership_type,
        op.created_at as orig_created_at,
        op.fingerprint as orig_fingerprint,
        op.crawler_enabled as orig_crawler_enabled,
        ou.username as orig_username,
        ou.display_name as orig_display_name,
        ou.avatar_url as orig_avatar_url
       FROM posts p
       JOIN users u ON p.user_id = u.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.deleted_at IS NULL
         -- Channels ORIGINALS ride the street feeds as broadcast cards that
         -- deep-link into the Channels player; channel REBROADCASTS stay off
         -- the street (they'd double every popular broadcast).
         AND (p.post_to_channels = false OR p.original_post_id IS NULL)
         -- Hide not-yet-playable live broadcasts: a video post with no VOD
         -- source (armed but not streamed, or currently live) has nothing the
         -- feed card can render. Once it ends and a recording lands (bunny_uid),
         -- it reappears as a normal VOD. Watch live via /live/:id, not the feed.
         -- Channels posts are exempt — their card is a tune-in link, not a
         -- player, so it renders fine without a direct media_url.
         AND NOT (p.media_type = 'video' AND p.media_url IS NULL AND p.original_post_id IS NULL AND p.post_to_channels = false)
         AND NOT (p.original_post_id IS NOT NULL AND p.user_id = $1)
         AND (
           p.user_id = $1 OR
           p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1)
         )
         AND p.visibility != 'private'
         ${streetFilter}
         AND (
           p.visibility IN ('public', 'obi_only')
           OR p.user_id = $1
           OR (
             p.visibility = 'followers'
             AND (
               (p.original_post_id IS NULL AND EXISTS (
                 SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = p.user_id
               ))
               OR
               (p.original_post_id IS NOT NULL AND (
                 (SELECT user_id FROM posts WHERE id = p.original_post_id) = $1
                 OR EXISTS (
                   SELECT 1 FROM follows WHERE follower_id = $1
                   AND following_id = (SELECT user_id FROM posts WHERE id = p.original_post_id)
                 )
               ))
             )
           )
         )
       ${orderClause}
       LIMIT 50`,
      params
    );
    // Attach cached translations of each caption (and the orig_caption
    // on rebroadcasts) into the viewer's preferred language. The
    // client renders <field>_translated when present; tapping "See
    // original" falls back to the raw <field>.
    const langRow = await query('SELECT preferred_language FROM users WHERE id = $1', [userId]);
    const viewerLang = langRow.rows[0]?.preferred_language || 'en';
    await attachTranslations(result.rows, [
      { textField: 'caption', langField: 'caption_lang' },
    ], viewerLang);
    // Channels rows: attach a signed Bunny poster URL so the street card
    // shows a real thumbnail instead of a placeholder. The raw bunny_uid
    // stays server-side. Legacy CF-Stream / still-processing broadcasts
    // simply have no thumb and the card falls back to its ▶ frame.
    for (const row of result.rows) {
      if (row.is_channels && row.bunny_uid) {
        row.thumb_url = bunnySvc.thumbnailUrl(row.bunny_uid);
      }
      delete row.bunny_uid;
    }
    // served_at anchors the "seen" marker: when the client leaves the feed it
    // posts this back, so only posts that existed at load time are marked seen
    // (anything that arrives afterward stays NEW).
    res.json({ posts: result.rows, served_at: new Date().toISOString() });
  } catch (error) {
    console.error('Feed error:', error);
    res.status(500).json({ error: 'Failed to load feed' });
  }
});

// Advance the Street "last seen" marker (called when the client leaves the
// feed). GREATEST so it only ever moves forward — a stale/re-ordered request
// can't rewind it and re-flag already-seen posts as NEW. ts = the feed's
// served_at from load time.
router.post('/feed/seen', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const street = req.body?.street === 'private' ? 'private' : 'main';
    const col = street === 'private' ? 'street_seen_private' : 'street_seen_main';
    const ts = req.body?.ts;
    if (!ts || Number.isNaN(Date.parse(ts))) {
      return res.status(400).json({ error: 'Invalid timestamp' });
    }
    await query(
      `UPDATE users SET ${col} = GREATEST(COALESCE(${col}, 'epoch'::timestamptz), $2::timestamptz) WHERE id = $1`,
      [userId, ts]
    );
    res.json({ ok: true });
  } catch (error) {
    console.error('Feed seen error:', error);
    res.status(500).json({ error: 'Failed to update seen marker' });
  }
});

// Advance the Channels "last seen" marker — same contract as /feed/seen
// (GREATEST so it only moves forward; ts = when the guide data was served).
router.post('/channels/seen', authMiddleware, async (req, res) => {
  try {
    const ts = req.body?.ts;
    if (!ts || Number.isNaN(Date.parse(ts))) {
      return res.status(400).json({ error: 'Invalid timestamp' });
    }
    await query(
      `UPDATE users SET channels_seen = GREATEST(COALESCE(channels_seen, 'epoch'::timestamptz), $2::timestamptz) WHERE id = $1`,
      [req.user.userId, ts]
    );
    res.json({ ok: true });
  } catch (error) {
    console.error('Channels seen error:', error);
    res.status(500).json({ error: 'Failed to update seen marker' });
  }
});

// Lightweight "anything new?" probe behind the tab-bar notification dots.
// Dot-only semantics (no counts): a surface lights up when someone the
// viewer FOLLOWS (never the viewer themselves) posted there since the
// viewer's last visit — bounded by a recency window so a long-absent user
// isn't greeted by a wall of dots (24 h for the streets, matching the feed's
// NEW pill; 72 h for Channels, where broadcast cadence is slower). A NULL
// marker (never visited) lights nothing, mirroring the feed's NEW logic.
// Returns { street: { main, private }, channels: { any, users: [...] } } —
// channels.users names the creators with fresh broadcasts so the guide can
// dot the individual channel rows.
router.get('/activity/dots', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const m = await query(
      `SELECT street_seen_main, street_seen_private, channels_seen FROM users WHERE id = $1`,
      [userId]
    );
    const markers = m.rows[0] || {};
    const followedBase = `
      FROM posts p
      WHERE p.deleted_at IS NULL
        AND p.user_id <> $1
        AND p.user_id IN (SELECT following_id FROM follows WHERE follower_id = $1)
        AND p.visibility != 'private'
        AND p.created_at > $2::timestamptz`;

    const streetDot = async (marker, streetFilter) => {
      if (!marker) return false;
      const r = await query(
        `SELECT EXISTS(
           SELECT 1 ${followedBase}
             AND p.post_to_channels = false
             AND p.created_at > NOW() - INTERVAL '24 hours'
             ${streetFilter}
         ) AS has_new`,
        [userId, marker]
      );
      return !!r.rows[0]?.has_new;
    };

    const [mainNew, privateNew] = await Promise.all([
      streetDot(markers.street_seen_main, `AND p.visibility != 'followers'`),
      streetDot(markers.street_seen_private, `AND p.visibility = 'followers'`),
    ]);

    let channelUsers = [];
    if (markers.channels_seen) {
      const r = await query(
        `SELECT DISTINCT u.username
           ${followedBase.replace('FROM posts p', 'FROM posts p JOIN users u ON u.id = p.user_id')}
           AND p.post_to_channels = true
           AND p.original_post_id IS NULL
           AND p.created_at > NOW() - INTERVAL '72 hours'`,
        [userId, markers.channels_seen]
      );
      channelUsers = r.rows.map(x => x.username);
    }

    res.json({
      street: { main: mainNew, private: privateNew },
      channels: { any: channelUsers.length > 0, users: channelUsers },
    });
  } catch (error) {
    console.error('Activity dots error:', error);
    res.status(500).json({ error: 'Failed to load activity' });
  }
});

router.delete('/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const post = await query('SELECT * FROM posts WHERE id = $1 AND user_id = $2', [id, userId]);
    if (post.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found or you do not have permission to delete it.' });
    }
    await query('UPDATE posts SET deleted_at = NOW() WHERE id = $1', [id]);
    // Free the provider's storage — a deleted broadcast's video would
    // otherwise keep counting toward the account's quota. Best-effort +
    // fire-and-forget so it never blocks the delete response. Dispatch on
    // whichever provider the post landed on (Bunny for new uploads, CF for
    // pre-migration ones).
    const del = post.rows[0];
    if (del.bunny_uid) {
      bunnySvc.deleteVideo(del.bunny_uid)
        .catch(e => console.warn(`[bunny] delete ${del.bunny_uid} failed: ${e.message}`));
    } else if (del.stream_uid) {
      streamSvc.deleteVideo(del.stream_uid)
        .catch(e => console.warn(`[stream] delete ${del.stream_uid} failed: ${e.message}`));
    }
    res.json({ message: 'Post deleted' });
  } catch (error) {
    console.error('Delete error:', error);
    res.status(500).json({ error: 'Failed to delete post' });
  }
});

// PATCH /:id — owner edits caption / album_title / visibility on
// their own post. Rebroadcasts (original_post_id NOT NULL) inherit
// their metadata from the original and can't be edited here — the
// real creator edits the source. Media, ownership, fingerprint, and
// pHash are immutable: changing them would invalidate the ownership
// cert and the WiFighter index.
router.patch('/:id', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const { caption, album_title, visibility, downloads_enabled } = req.body || {};

    const cur = await query(
      `SELECT id, original_post_id, media_type, visibility, post_to_channels FROM posts
       WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL`,
      [id, userId]
    );
    if (cur.rows.length === 0) {
      return res.status(404).json({ error: 'Post not found or you do not have permission to edit it.' });
    }
    if (cur.rows[0].original_post_id) {
      return res.status(403).json({ error: 'Rebroadcasts cannot be edited — edit the original instead.' });
    }

    // Changing a post's visibility is not channel-capped: public/obi_only vs
    // private just controls who can view it. What airs on the channel is the
    // broadcast lineup (capped at 10 in the lineup editor), independent of how
    // many videos you've made public.

    const sets = [];
    const vals = [];
    let i = 1;
    if (caption !== undefined) {
      if (caption !== null && typeof caption !== 'string') {
        return res.status(400).json({ error: 'caption must be a string' });
      }
      if (typeof caption === 'string' && caption.length > 10000) {
        return res.status(400).json({ error: 'caption too long (max 10000 chars)' });
      }
      sets.push(`caption = $${i++}`);
      vals.push(caption);
      // Recompute caption_lang so any future translation pass starts
      // from the right source language. caption_translated is NOT a
      // column on posts — translations are looked up at read time via
      // attachTranslations against the `translations` cache keyed by
      // content hash, so a changed caption naturally misses the old
      // cache entry with no explicit invalidation needed.
      sets.push(`caption_lang = $${i++}`);
      vals.push(typeof caption === 'string' && caption.trim() ? detectLang(caption.trim()) : null);
    }
    if (album_title !== undefined) {
      if (album_title !== null && typeof album_title !== 'string') {
        return res.status(400).json({ error: 'album_title must be a string' });
      }
      if (typeof album_title === 'string' && album_title.length > 500) {
        return res.status(400).json({ error: 'album_title too long (max 500 chars)' });
      }
      sets.push(`album_title = $${i++}`);
      vals.push(album_title);
    }
    if (visibility !== undefined) {
      if (!['public', 'obi_only', 'followers', 'private'].includes(visibility)) {
        return res.status(400).json({ error: 'Invalid visibility' });
      }
      sets.push(`visibility = $${i++}`);
      vals.push(visibility);
    }
    if (downloads_enabled !== undefined) {
      // "Let other people download this broadcast" toggle. The owner can
      // always download their own video regardless; this only controls
      // whether NON-owners may (enforced in GET /:id/download).
      sets.push(`downloads_enabled = $${i++}`);
      vals.push(!!downloads_enabled);
    }
    if (sets.length === 0) {
      return res.status(400).json({ error: 'No editable fields provided' });
    }
    vals.push(id);
    const updated = await query(
      `UPDATE posts SET ${sets.join(', ')} WHERE id = $${i} RETURNING
         id, caption, album_title, visibility, media_type, ownership_type, downloads_enabled`,
      vals
    );

    // If this is an album cover and visibility changed, cascade to its
    // tracks so the same re-alignment the boot migration performs
    // happens immediately (otherwise album tracks would leak under the
    // old visibility until the next server boot).
    if (visibility !== undefined && cur.rows[0].media_type === 'album') {
      await query(
        `UPDATE album_tracks SET visibility = $1 WHERE post_id = $2`,
        [visibility, id]
      );
      await query(
        `UPDATE posts p SET visibility = $1
         FROM album_tracks at
         WHERE p.original_track_id = at.id AND at.post_id = $2
           AND p.deleted_at IS NULL`,
        [visibility, id]
      );
    }

    // Visibility is baked into the downloaded marks, so a change invalidates
    // the pre-generated file's cache key. Re-warm it in the background for
    // videos so the next ⤓ tap stays an instant cache hit.
    if (visibility !== undefined && updated.rows[0].media_type === 'video') {
      preGenerateDownload(id).catch(() => {});
    }

    res.json({ post: updated.rows[0] });
  } catch (error) {
    console.error('Edit error:', error);
    res.status(500).json({ error: 'Failed to edit post' });
  }
});

router.post('/:id/pin', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const post = await query('SELECT * FROM posts WHERE id = $1 AND user_id = $2 AND deleted_at IS NULL', [id, userId]);
    if (!post.rows.length) return res.status(404).json({ error: 'Post not found' });
    await query('UPDATE posts SET pinned = false WHERE user_id = $1 AND pinned = true', [userId]);
    await query('UPDATE posts SET pinned = true WHERE id = $1', [id]);
    res.json({ message: 'Post pinned' });
  } catch (error) {
    console.error('Pin error:', error);
    res.status(500).json({ error: 'Failed to pin post' });
  }
});

router.delete('/:id/pin', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    await query('UPDATE posts SET pinned = false WHERE id = $1 AND user_id = $2', [id, userId]);
    res.json({ message: 'Post unpinned' });
  } catch (error) {
    console.error('Unpin error:', error);
    res.status(500).json({ error: 'Failed to unpin post' });
  }
});

router.post('/:id/repost', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const original = await query('SELECT * FROM posts WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!original.rows.length) return res.status(404).json({ error: 'Post not found' });
    const originalPost = original.rows[0];
    if (originalPost.visibility === 'followers' && userId !== originalPost.user_id) {
      const followCheck = await query(
        'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
        [userId, originalPost.user_id]
      );
      if (!followCheck.rows.length) {
        return res.status(403).json({ error: 'You cannot repost a followers-only post' });
      }
    }
    const existing = await query(
      'SELECT id FROM posts WHERE original_post_id = $1 AND user_id = $2 AND deleted_at IS NULL AND post_to_channels = false',
      [id, userId]
    );
    if (existing.rows.length) return res.status(400).json({ error: 'Already reposted' });
    const fingerprint = 'sha256:repost-' + crypto.randomBytes(8).toString('hex');
    const repost = await query(
      `INSERT INTO posts (user_id, original_post_id, visibility, ownership_type, media_type, fingerprint, perjury_agreed, post_to_channels)
       VALUES ($1, $2, $3, 'repost', 'text', $4, false, false) RETURNING *`,
      [userId, id, originalPost.visibility, fingerprint]
    );
    await query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [id]);
    res.json({ message: 'Reposted', repost: repost.rows[0] });
  } catch (error) {
    console.error('Repost error:', error);
    res.status(500).json({ error: 'Failed to repost' });
  }
});

router.delete('/:id/repost', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const repost = await query(
      'SELECT id FROM posts WHERE original_post_id = $1 AND user_id = $2 AND deleted_at IS NULL AND post_to_channels = false',
      [id, userId]
    );
    if (!repost.rows.length) return res.status(404).json({ error: 'Repost not found' });
    await query('UPDATE posts SET deleted_at = NOW() WHERE id = $1', [repost.rows[0].id]);
    await query('UPDATE posts SET repost_count = GREATEST(repost_count - 1, 0) WHERE id = $1', [id]);
    res.json({ message: 'Repost removed' });
  } catch (error) {
    console.error('Unrepost error:', error);
    res.status(500).json({ error: 'Failed to remove repost' });
  }
});

router.post('/:id/rebroadcast', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { trackId } = req.body;
    const userId = req.user.userId;

    const original = await query(
      'SELECT * FROM posts WHERE id = $1 AND deleted_at IS NULL AND post_to_channels = true', [id]
    );
    if (!original.rows.length) return res.status(404).json({ error: 'Channel video not found' });
    const originalPost = original.rows[0];

    // For a track-specific rebroadcast the effective visibility is
    // the TRACK's, not the album's. Otherwise rebroadcasting a
    // followers-only track out of an otherwise-public album would
    // surface the rebroadcast row to viewers who can't actually
    // access the track — they'd see "something is there" without the
    // ability to play it. We gate both access AND inheritance on the
    // track's own visibility.
    let effectiveVisibility = originalPost.visibility;
    if (trackId) {
      const tr = await query(
        'SELECT * FROM album_tracks WHERE id = $1 AND post_id = $2',
        [trackId, id]
      );
      if (!tr.rows.length) return res.status(404).json({ error: 'Track not found' });
      effectiveVisibility = tr.rows[0].visibility || originalPost.visibility;
    }

    if (effectiveVisibility === 'followers' && userId !== originalPost.user_id) {
      const followCheck = await query(
        'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
        [userId, originalPost.user_id]
      );
      if (!followCheck.rows.length) {
        return res.status(403).json({ error: 'You cannot rebroadcast a followers-only broadcast' });
      }
    }

    // Block duplicate rebroadcasts only while a previous one is still
    // "live" on the creator's channel (within the 24h auto-expire
    // window). After that, the previous rebroadcast row no longer
    // shows in the feed and the creator can rebroadcast the same
    // content again if they encounter it later.
    const existingQuery = trackId
      ? `SELECT id FROM posts
         WHERE original_post_id = $1 AND user_id = $2 AND original_track_id = $3
           AND deleted_at IS NULL AND post_to_channels = true
           AND created_at > NOW() - INTERVAL '24 hours'`
      : `SELECT id FROM posts
         WHERE original_post_id = $1 AND user_id = $2 AND original_track_id IS NULL
           AND deleted_at IS NULL AND post_to_channels = true
           AND created_at > NOW() - INTERVAL '24 hours'`;
    const existingParams = trackId ? [id, userId, trackId] : [id, userId];
    const existing = await query(existingQuery, existingParams);
    if (existing.rows.length) return res.status(400).json({ error: 'Already rebroadcast' });

    // Inherit the original's duration so the rebroadcast row still
    // carries it (useful for UI ordering / hints). No quota check —
    // rebroadcasts air automatically alongside the curated playlist.
    const inheritedDuration = Number(originalPost.duration_seconds) || 0;

    const fingerprint = 'sha256:rebroadcast-' + crypto.randomBytes(8).toString('hex');
    const mediaType = trackId ? 'album' : (originalPost.media_type || 'video');
    const rebroadcast = await query(
      `INSERT INTO posts (user_id, original_post_id, original_track_id, visibility, ownership_type, media_type, fingerprint, perjury_agreed, post_to_channels, duration_seconds)
       VALUES ($1, $2, $3, $4, 'repost', $5, $6, false, true, $7) RETURNING *`,
      [userId, id, trackId || null, effectiveVisibility, mediaType, fingerprint,
       inheritedDuration > 0 ? inheritedDuration : null]
    );
    await query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [id]);
    res.json({ message: 'Rebroadcast', rebroadcast: rebroadcast.rows[0] });
  } catch (error) {
    console.error('Rebroadcast error:', error);
    res.status(500).json({ error: 'Failed to rebroadcast' });
  }
});

router.delete('/:id/rebroadcast', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const { trackId } = req.body;
    const rebroadcastQuery = trackId
      ? 'SELECT id FROM posts WHERE original_post_id = $1 AND user_id = $2 AND original_track_id = $3 AND deleted_at IS NULL AND post_to_channels = true'
      : 'SELECT id FROM posts WHERE original_post_id = $1 AND user_id = $2 AND original_track_id IS NULL AND deleted_at IS NULL AND post_to_channels = true';
    const rebroadcastParams = trackId ? [id, userId, trackId] : [id, userId];
    const rebroadcast = await query(rebroadcastQuery, rebroadcastParams);
    if (!rebroadcast.rows.length) return res.status(404).json({ error: 'Rebroadcast not found' });
    await query('UPDATE posts SET deleted_at = NOW() WHERE id = $1', [rebroadcast.rows[0].id]);
    await query('UPDATE posts SET repost_count = GREATEST(repost_count - 1, 0) WHERE id = $1', [id]);
    res.json({ message: 'Rebroadcast removed' });
  } catch (error) {
    console.error('Undo rebroadcast error:', error);
    res.status(500).json({ error: 'Failed to remove rebroadcast' });
  }
});

router.get('/channels/guide', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    // Surface creators the viewer FOLLOWS at the top (then most-recent),
    // so a followed channel isn't buried under hundreds of discovery/bot
    // channels. The inner DISTINCT ON picks each creator's latest
    // broadcast; the outer query re-sorts the creators.
    const result = await query(
      `SELECT * FROM (
        SELECT DISTINCT ON (u.id)
          u.id as user_id, u.username, u.display_name, u.avatar_url,
          p.id as latest_post_id, p.caption as latest_title, p.created_at as latest_at,
          EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = u.id) as is_following
         FROM posts p
         JOIN users u ON u.id = p.user_id
         WHERE p.deleted_at IS NULL
           AND p.post_to_channels = true
           AND p.visibility != 'private'
           AND u.system_account = FALSE
           AND ${notBlockedSql('$1', 'p.user_id')}
           AND (u.profile_public = TRUE OR p.user_id = $1
                OR EXISTS (SELECT 1 FROM follows
                           WHERE follower_id = $1 AND following_id = p.user_id))
           AND (
             p.visibility IN ('public', 'obi_only')
             OR p.user_id = $1
             OR (p.visibility = 'followers' AND EXISTS (
               SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = p.user_id
             ))
           )
         ORDER BY u.id, p.created_at DESC
       ) g
       ORDER BY g.is_following DESC, g.latest_at DESC`,
      [userId]
    );
    res.json({ channels: result.rows });
  } catch (error) {
    console.error('Guide error:', error);
    res.status(500).json({ error: 'Failed to load guide' });
  }
});

router.get('/user/:username', async (req, res) => {
  try {
    const { username } = req.params;
    const { tab } = req.query;
    const isChannels = tab === 'channels';

    let viewerId = null;
    const authHeader = req.headers.authorization;
    if (authHeader?.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
        viewerId = decoded.userId;
      } catch {}
    }

    // Fetch the profile with every gate we need in one shot.
    const userResult = await query(
      `SELECT id, is_admin, system_account, profile_public,
         EXISTS(SELECT 1 FROM blocks WHERE blocker_id = $2 AND blocked_id = id) as viewer_blocked,
         EXISTS(SELECT 1 FROM blocks WHERE blocker_id = id AND blocked_id = $2) as blocked_viewer,
         EXISTS(SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = id) as is_following
       FROM users WHERE username = $1`,
      [username, viewerId]
    );
    if (userResult.rows.length === 0) return res.status(404).json({ error: 'User not found' });
    const profile = userResult.rows[0];
    const profileUserId = profile.id;
    // Admin accounts are system accounts — invisible to anyone who
    // isn't the admin themselves. Mirror the 404 returned by
    // GET /users/:username so the surface is uniform.
    if (profile.system_account && viewerId !== profileUserId) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Profile-owner blocked the viewer → mirror 404 from GET /users.
    if (profile.blocked_viewer && viewerId !== profileUserId) {
      return res.status(404).json({ error: 'User not found' });
    }
    // Viewer has blocked this profile → keep the profile shell route
    // (404 isn't right) but return zero posts so they don't leak
    // content the viewer chose not to see.
    if (profile.viewer_blocked) return res.json({ posts: [] });
    // Private account → non-followers see nothing.
    if (!profile.profile_public && viewerId !== profileUserId && !profile.is_following) {
      return res.json({ posts: [] });
    }

    let visibilityClause;
    if (!viewerId) {
      visibilityClause = `p.visibility = 'public'`;
    } else if (viewerId === profileUserId) {
      visibilityClause = `1=1`;
    } else {
      visibilityClause = profile.is_following
        ? `p.visibility IN ('public', 'obi_only', 'followers')`
        : `p.visibility IN ('public', 'obi_only')`;
    }

    if (req.query.tab === 'all') {
      // Unified profile page (2026-09-06): street posts AND original channel
      // broadcasts in ONE list, upload-date order (pinned first) — the
      // profile no longer splits Street/Channels. Only the new client sends
      // ?tab=all; the legacy street/channels responses below stay untouched
      // so older bundles keep working. Originals only (no reposts, no
      // rebroadcasts), mirroring both legacy tabs' original-only rule.
      const result = await query(
        `SELECT
          p.id, p.caption, p.media_url, p.media_type,
          p.fingerprint, p.ownership_type, p.crawler_enabled,
          p.created_at, p.visibility, p.is_sensitive, p.sensitive_score,
          p.original_post_id, p.pinned, p.repost_count,
          p.post_to_channels as is_channels,
          p.bunny_uid, p.album_title,
          u.username, u.display_name, u.avatar_url,
          (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) as like_count,
          (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) as comment_count,
          (SELECT COUNT(*) FROM post_media pm WHERE pm.post_id = p.id) as media_count,
          EXISTS(SELECT 1 FROM post_files pf WHERE pf.post_id = p.id) as has_files,
          EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $2) as liked_by_me,
          EXISTS(
            SELECT 1 FROM posts
            WHERE original_post_id = p.id AND user_id = $2 AND deleted_at IS NULL
          ) as reposted_by_me
         FROM posts p
         JOIN users u ON p.user_id = u.id
         WHERE p.user_id = $1
           AND p.deleted_at IS NULL
           AND p.original_post_id IS NULL
           -- Not-yet-playable live posts hide like on the street tab;
           -- channels rows are exempt (their card is a tune-in poster).
           AND NOT (p.media_type = 'video' AND p.media_url IS NULL AND p.post_to_channels = false)
           AND (${visibilityClause})
         ORDER BY p.pinned DESC, p.created_at DESC
         LIMIT 200`,
        [profileUserId, viewerId || profileUserId]
      );
      for (const row of result.rows) {
        if (row.is_channels && row.bunny_uid) row.thumb_url = bunnySvc.thumbnailUrl(row.bunny_uid);
        delete row.bunny_uid;
      }
      return res.json({ posts: result.rows });
    }

    if (isChannels) {
      // Channels tab — channel videos including rebroadcasts
      const result = await query(
        `SELECT
          p.id, p.caption, p.media_url, p.media_type,
          p.fingerprint, p.ownership_type, p.crawler_enabled,
          p.created_at, p.visibility, p.original_post_id,
          p.repost_count, p.pinned, p.media_bytes, p.bunny_uid,
          u.username, u.display_name, u.avatar_url,
          (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) as like_count,
          (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) as comment_count,
          EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $2) as liked_by_me,
          EXISTS(SELECT 1 FROM posts WHERE original_post_id = p.id AND user_id = $2 AND deleted_at IS NULL AND post_to_channels = true) as rebroadcast_by_me,
          op.id as orig_id,
          op.caption as orig_caption,
          op.media_url as orig_media_url,
          op.ownership_type as orig_ownership_type,
          op.crawler_enabled as orig_crawler_enabled,
          op.fingerprint as orig_fingerprint,
          ou.username as orig_username
         FROM posts p
         JOIN users u ON p.user_id = u.id
         LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
         LEFT JOIN users ou ON ou.id = op.user_id
         WHERE p.user_id = $1
           AND p.deleted_at IS NULL
           AND p.post_to_channels = true
           AND (${visibilityClause})
         ORDER BY p.pinned DESC, p.created_at DESC
         LIMIT 100`,
        [profileUserId, viewerId || profileUserId]
      );
      // Signed Bunny poster per broadcast (same treatment as /feed) so the
      // profile's channel cards show real thumbnails.
      for (const row of result.rows) {
        if (row.bunny_uid) row.thumb_url = bunnySvc.thumbnailUrl(row.bunny_uid);
        delete row.bunny_uid;
      }
      return res.json({ posts: result.rows });
    }

    // Street tab — original posts only, no reposts
    const result = await query(
      `SELECT
        p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.ownership_type, p.crawler_enabled,
        p.created_at, p.visibility, p.is_sensitive, p.sensitive_score,
        p.original_post_id, p.pinned,
        COALESCE(op.repost_count, p.repost_count) as repost_count,
        u.username, u.display_name, u.avatar_url,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) as like_count,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) as comment_count,
        (SELECT COUNT(*) FROM post_media pm WHERE pm.post_id = p.id) as media_count,
        EXISTS(SELECT 1 FROM post_files pf WHERE pf.post_id = p.id) as has_files,
        EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $2) as liked_by_me,
        EXISTS(
          SELECT 1 FROM posts
          WHERE original_post_id = COALESCE(p.original_post_id, p.id)
            AND user_id = $2 AND deleted_at IS NULL
        ) as reposted_by_me,
        op.id as orig_id,
        op.caption as orig_caption,
        op.media_url as orig_media_url,
        op.media_type as orig_media_type,
        op.ownership_type as orig_ownership_type,
        op.created_at as orig_created_at,
        op.fingerprint as orig_fingerprint,
        op.crawler_enabled as orig_crawler_enabled,
        ou.username as orig_username,
        ou.display_name as orig_display_name,
        ou.avatar_url as orig_avatar_url
       FROM posts p
       JOIN users u ON p.user_id = u.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.user_id = $1
         AND p.deleted_at IS NULL
         AND p.post_to_channels = false
         -- Hide not-yet-playable live broadcasts (see /feed). They reappear as
         -- VODs once recorded; live is watched via /live/:id.
         AND NOT (p.media_type = 'video' AND p.media_url IS NULL AND p.original_post_id IS NULL)
         AND p.original_post_id IS NULL
         AND (${visibilityClause})
       ORDER BY p.pinned DESC, p.created_at DESC
       LIMIT 100`,
      [profileUserId, viewerId || profileUserId]
    );

    res.json({ posts: result.rows });
  } catch (error) {
    console.error('User posts error:', error);
    res.status(500).json({ error: 'Failed to load posts' });
  }
});


// Map a stored media URL (`/api/media/<key>`) back to its R2 object key,
// or null if it isn't R2-hosted (e.g. a MinIO image or an already-
// transcoded track).
function r2KeyFromMediaUrl(mediaUrl) {
  if (typeof mediaUrl !== 'string') return null;
  const key = mediaUrl.replace(/^\/api\/media\//, '');
  return r2.isR2Key(key) ? key : null;
}

// Best-effort background job: album tracks are PUT straight to R2 by the
// browser, so each `audio_url` initially points at the raw original on
// R2. This pulls each one back, transcodes to AAC, swaps `audio_url` to
// the MinIO copy, and backfills the album's total duration (which the
// R2 upload path can't probe client-side). Failures leave the original
// R2 URL in place — it still plays (MP3/M4A everywhere; the 302→R2 GET
// handler serves it), so a transcode miss degrades to "no normalization"
// rather than a broken track.
async function transcodeAlbumAudio(postId) {
  const { rows } = await query(
    'SELECT id, audio_url FROM album_tracks WHERE post_id = $1 ORDER BY track_number',
    [postId],
  );
  let totalDuration = 0;
  let anyDuration = false;
  for (const track of rows) {
    const key = r2KeyFromMediaUrl(track.audio_url);
    if (!key) continue;
    try {
      const { url, duration } = await transcodeR2TrackToAac(key);
      await query('UPDATE album_tracks SET audio_url = $1 WHERE id = $2', [url, track.id]);
      if (Number.isFinite(duration) && duration > 0) {
        totalDuration += duration;
        anyDuration = true;
      }
    } catch (err) {
      console.error(`Album track transcode failed (track ${track.id}):`, err.message);
    }
  }
  if (anyDuration) {
    await query(
      'UPDATE posts SET duration_seconds = $1 WHERE id = $2',
      [Math.round(totalDuration), postId],
    );
  }
}

router.post('/album', authMiddleware, async (req, res) => {
  try {
    const { caption, albumTitle, artworkUrl, tracks = [] } = req.body;
    const userId = req.user.userId;
    // Album-level visibility. 'private' makes the whole album a stash (only
    // the owner sees it) and exempts it from the music-channel cap.
    const albumVisibility = req.body.visibility === 'private' ? 'private' : 'obi_only';

    if (!artworkUrl) return res.status(400).json({ error: 'Album artwork is required' });
    if (!tracks.length) return res.status(400).json({ error: 'At least one track is required' });
    if (tracks.length > 20) return res.status(400).json({ error: 'Maximum 20 tracks per album' });

    // Publishing an album is not capped by count — your storage is the limit.
    // What airs on your music channel is the broadcast lineup (curated, max
    // 10), independent of how many albums you've published.

    for (const track of tracks) {
      if (!track.title?.trim()) return res.status(400).json({ error: 'Each track must have a title' });
      if (!track.audioUrl) return res.status(400).json({ error: 'Each track must have an audio file' });
      if (track.ownershipType === 'original' && !track.perjuryAgreed) {
        return res.status(400).json({ error: 'Ownership declaration required for: ' + track.title });
      }
    }

    // Sum the per-track durations + byte sizes so we can store the
    // totals on the album post row (used for UI hints, sorting, and
    // the per-channel 10 GB stream cap).
    const albumDuration = tracks.reduce((acc, t) => {
      const n = Number(t.durationSeconds);
      return acc + (Number.isFinite(n) && n > 0 ? n : 0);
    }, 0);
    const albumBytes = tracks.reduce((acc, t) => {
      const n = Number(t.bytes);
      return acc + (Number.isFinite(n) && n > 0 ? n : 0);
    }, 0);

    const userResult = await query('SELECT * FROM users WHERE id = $1', [userId]);
    const user = userResult.rows[0];

    const salt = crypto.randomBytes(16).toString('hex');
    const fingerprintData = userId + ':' + (caption || '') + ':' + artworkUrl + ':' + Date.now() + ':' + salt;
    const fingerprint = 'sha256:' + crypto.createHash('sha256').update(fingerprintData).digest('hex');

    const postResult = await query(
      `INSERT INTO posts
        (user_id, caption, album_title, media_url, media_type, fingerprint,
         crawler_enabled, ownership_type, perjury_agreed, shareable, post_to_channels, visibility,
         duration_seconds, media_bytes)
       VALUES ($1,$2,$3,$4,'album',$5,$6,$7,false,false,true,$10,$8,$9)
       RETURNING *`,
      [
        userId, caption?.trim() || null, albumTitle?.trim() || null, artworkUrl, fingerprint,
        tracks.some(t => t.ownershipType === 'original'),
        tracks.some(t => t.ownershipType === 'original') ? 'original' : 'free_use',
        albumDuration > 0 ? Math.round(albumDuration) : null,
        albumBytes > 0 ? Math.round(albumBytes) : null,
        albumVisibility,
      ]
    );
    const post = postResult.rows[0];

    const createdTracks = [];
    for (let i = 0; i < tracks.length; i++) {
      const track = tracks[i];
      const tSalt = crypto.randomBytes(16).toString('hex');
      const tFpData = userId + ':' + track.title + ':' + track.audioUrl + ':' + Date.now() + ':' + tSalt;
      const tFingerprint = 'sha256:' + crypto.createHash('sha256').update(tFpData).digest('hex');

      const trackResult = await query(
        `INSERT INTO album_tracks
          (post_id, track_number, title, audio_url, fingerprint,
           visibility, ownership_type, perjury_agreed, crawler_enabled)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
         RETURNING *`,
        [
          post.id, i + 1, track.title.trim(), track.audioUrl, tFingerprint,
          track.visibility || 'obi_only',
          track.ownershipType || 'original',
          track.perjuryAgreed || false,
          track.ownershipType === 'original',
        ]
      );
      const createdTrack = trackResult.rows[0];

      if (track.ownershipType === 'original') {
        const cert = {
          version: '1.0', platform: 'Obi',
          certificate_id: crypto.randomUUID(),
          issued_at: new Date().toISOString(),
          owner: { user_id: user.id, username: user.username, obi_email: user.obi_email },
          content: {
            post_id: post.id, track_id: createdTrack.id,
            track_number: i + 1, track_title: track.title,
            fingerprint: tFingerprint, content_type: 'audio',
            created_at: createdTrack.created_at,
          },
          legal: {
            copyright: '© ' + new Date().getFullYear() + ' ' + user.username + '. All rights reserved.',
            license: 'No license granted without explicit written permission.',
            ai_training_prohibited: true, crawler_prohibited: true,
            dmca_agent: 'legal@obi.lat',
            perjury_declaration: 'Owner declared original authorship under penalty of perjury.',
          },
        };
        const certSig = crypto.createHash('sha256').update(JSON.stringify(cert)).digest('hex');
        await query(
          `INSERT INTO ownership_certificates (user_id, post_id, fingerprint, certificate_data, signature)
           VALUES ($1,$2,$3,$4,$5)`,
          [userId, post.id, tFingerprint, cert, certSig]
        );
      }

      createdTracks.push(createdTrack);
    }

    res.status(201).json({
      message: 'Album posted',
      post: {
        id: post.id, caption: post.caption, albumTitle: post.album_title,
        fingerprint: post.fingerprint, createdAt: post.created_at,
        user: { username: user.username, displayName: user.display_name, avatarUrl: user.avatar_url },
      },
      tracks: createdTracks,
    });

    // Post is live with the raw R2 originals; normalize to AAC in the
    // background so the user's upload completes immediately instead of
    // blocking on a synchronous transcode (the old hang). Detached on
    // purpose — never awaited, never affects the response.
    transcodeAlbumAudio(post.id).catch(err =>
      console.error('Album audio transcode job failed:', err.message),
    );
  } catch (error) {
    console.error('Create album error:', error);
    res.status(500).json({ error: 'Failed to create album post' });
  }
});


router.get('/:id/tracks', authMiddleware, async (req, res) => {
  // Check if this post is a single-track rebroadcast
  try {
    const post = await query('SELECT original_track_id FROM posts WHERE id = $1', [req.params.id]);
    if (post.rows[0]?.original_track_id) {
      const track = await query('SELECT * FROM album_tracks WHERE id = $1', [post.rows[0].original_track_id]);
      return res.json({ tracks: track.rows });
    }
  } catch {}
  // Otherwise fall through to normal tracks fetch
  
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const result = await query(
      `SELECT t.* FROM album_tracks t
       JOIN posts p ON p.id = t.post_id
       WHERE t.post_id = $1
         AND p.deleted_at IS NULL
         AND (
           t.visibility IN ('public','obi_only')
           OR p.user_id = $2
           OR (t.visibility = 'followers' AND EXISTS (
             SELECT 1 FROM follows WHERE follower_id = $2 AND following_id = p.user_id
           ))
         )
       ORDER BY t.track_number ASC`,
      [id, userId]
    );
    res.json({ tracks: result.rows });
  } catch (error) {
    console.error('Tracks error:', error);
    res.status(500).json({ error: 'Failed to load tracks' });
  }
});


router.get('/:id/share-recipients', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const post = await query('SELECT * FROM posts WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!post.rows.length) return res.status(404).json({ error: 'Post not found' });
    const p = post.rows[0];
    let recipients;
    if (p.visibility === 'followers') {
      recipients = await query(
        `SELECT u.id, u.username, u.display_name, u.avatar_url
         FROM follows f JOIN users u ON u.id = f.follower_id
         WHERE f.following_id = $1 AND u.id != $2
         ORDER BY u.username ASC`,
        [p.user_id, userId]
      );
    } else {
      recipients = await query(
        `SELECT id, username, display_name, avatar_url FROM users
         WHERE id != $1 ORDER BY username ASC LIMIT 100`,
        [userId]
      );
    }
    res.json({ recipients: recipients.rows });
  } catch (error) {
    console.error('Share recipients error:', error);
    res.status(500).json({ error: 'Failed to load recipients' });
  }
});

router.post('/:id/share', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { recipientId } = req.body;
    const senderId = req.user.userId;
    if (!recipientId) return res.status(400).json({ error: 'Recipient required' });
    const post = await query('SELECT * FROM posts WHERE id = $1 AND deleted_at IS NULL', [id]);
    if (!post.rows.length) return res.status(404).json({ error: 'Post not found' });
    const sender = await query('SELECT username FROM users WHERE id = $1', [senderId]);
    await query(
      `INSERT INTO shares (sender_id, recipient_id, post_id)
       VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
      [senderId, recipientId, id]
    );
    const senderUsername = sender.rows[0].username;
    await query(
      `INSERT INTO notifications (user_id, type, title, body, data)
       VALUES ($1,'share',$2,$3,$4::jsonb)`,
      [
        recipientId,
        'New share from @' + senderUsername,
        '@' + senderUsername + ' shared a post with you',
        JSON.stringify({ post_id: id, sender: senderUsername }),
      ]
    );
    res.json({ message: 'Shared' });
  } catch (error) {
    console.error('Share error:', error);
    res.status(500).json({ error: 'Failed to share' });
  }
});


router.get('/:id/single', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.userId;
    const result = await query(
      `SELECT p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.ownership_type,
        p.created_at, p.visibility, p.original_post_id, p.repost_count,
        p.user_id,
        u.username, u.display_name, u.avatar_url, u.profile_public,
        COUNT(DISTINCT l.user_id) as like_count,
        COUNT(DISTINCT c.id) as comment_count,
        EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $1) as liked_by_me,
        false as reposted_by_me,
        EXISTS(SELECT 1 FROM blocks WHERE blocker_id = p.user_id AND blocked_id = $1) as author_blocked_viewer,
        EXISTS(SELECT 1 FROM blocks WHERE blocker_id = $1 AND blocked_id = p.user_id) as viewer_blocked_author,
        EXISTS(SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = p.user_id) as viewer_follows_author
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       WHERE p.id = $2 AND p.deleted_at IS NULL
       GROUP BY p.id, u.id`,
      [userId, id]
    );
    if (!result.rows.length) return res.status(404).json({ error: 'Post not found' });
    const post = result.rows[0];
    // Block / private-account gates. 404 for blocks (mirror discovery);
    // 404 for private-account when viewer isn't owner or follower.
    if (post.author_blocked_viewer || post.viewer_blocked_author) {
      return res.status(404).json({ error: 'Post not found' });
    }
    if (!post.profile_public && post.user_id !== userId && !post.viewer_follows_author) {
      return res.status(404).json({ error: 'Post not found' });
    }
    // Strip the internal flag columns before returning.
    delete post.author_blocked_viewer;
    delete post.viewer_blocked_author;
    delete post.viewer_follows_author;
    delete post.profile_public;
    delete post.user_id;
    res.json({ post });
  } catch (error) {
    console.error('Single post error:', error);
    res.status(500).json({ error: 'Failed to load post' });
  }
});


router.get('/:id/view', async (req, res) => {
  try {
    const { id } = req.params;
    let viewerId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
        viewerId = decoded.userId;
      } catch {}
    }

    const params = [id];
    const likedClause = viewerId
      ? 'EXISTS(SELECT 1 FROM likes WHERE post_id = p.id AND user_id = $2) as liked_by_me,'
      : 'false as liked_by_me,';
    if (viewerId) params.push(viewerId);

    const result = await query(
      `SELECT p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.ownership_type,
        p.created_at, p.visibility, p.original_post_id,
        p.is_live, p.live_link_url, p.live_link_label, p.live_guest_enabled, p.live_guest_code,
        COALESCE(op.repost_count, p.repost_count) as repost_count,
        u.username, u.display_name, u.avatar_url,
        COUNT(DISTINCT l.user_id) as like_count,
        COUNT(DISTINCT c.id) as comment_count,
        ${likedClause}
        false as reposted_by_me,
        op.id as orig_id, op.caption as orig_caption,
        op.media_url as orig_media_url, op.media_type as orig_media_type,
        op.ownership_type as orig_ownership_type, op.created_at as orig_created_at,
        op.fingerprint as orig_fingerprint, op.crawler_enabled as orig_crawler_enabled,
        ou.username as orig_username, ou.display_name as orig_display_name,
        ou.avatar_url as orig_avatar_url
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.id = $1 AND p.deleted_at IS NULL
       GROUP BY p.id, u.id, op.id, ou.id`,
      params
    );

    if (!result.rows.length) return res.status(404).json({ error: 'Post not found' });
    const post = result.rows[0];

    if (post.visibility === 'private') {
      return res.status(404).json({ error: 'Post not found' });
    }

    // Author privacy gates — block + private-account. Applied before
    // the per-post visibility branches so private-profile content
    // doesn't escape via a 'public'/'obi_only' visibility.
    if (viewerId) {
      // profile_public lives on users, not posts — join it in (querying
      // posts.profile_public threw "column does not exist", 500-ing /view
      // for every post and surfacing as "Broadcast not found").
      const ownerCheck = await query(
        `SELECT p.user_id, u.profile_public,
           EXISTS(SELECT 1 FROM blocks WHERE blocker_id = p.user_id AND blocked_id = $2) as author_blocked_viewer,
           EXISTS(SELECT 1 FROM blocks WHERE blocker_id = $2 AND blocked_id = p.user_id) as viewer_blocked_author
         FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = $1`,
        [id, viewerId]
      );
      const o = ownerCheck.rows[0];
      if (o.author_blocked_viewer || o.viewer_blocked_author) {
        return res.status(404).json({ error: 'Post not found' });
      }
      if (!o.profile_public && viewerId !== o.user_id) {
        const f = await query(
          'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
          [viewerId, o.user_id]
        );
        if (!f.rows.length) {
          return res.json({ gated: true, reason: 'followers', username: post.username });
        }
      }
    } else {
      // Unauthenticated: a private-account post is never accessible
      // without logging in and following.
      const ownerCheck = await query(
        'SELECT p.user_id, u.profile_public FROM posts p JOIN users u ON u.id = p.user_id WHERE p.id = $1', [id]
      );
      const o = ownerCheck.rows[0];
      if (!o.profile_public) {
        return res.json({ gated: true, reason: 'followers', username: post.username });
      }
    }

    if (post.visibility === 'obi_only' && !viewerId) {
      return res.json({ gated: true, reason: 'obi_only', username: post.username });
    }

    if (post.visibility === 'followers') {
      if (!viewerId) {
        return res.json({ gated: true, reason: 'followers', username: post.username });
      }
      const ownerCheck = await query('SELECT user_id FROM posts WHERE id = $1', [id]);
      const ownerId = ownerCheck.rows[0]?.user_id;
      if (viewerId !== ownerId) {
        const followCheck = await query(
          'SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = $2',
          [viewerId, ownerId]
        );
        if (!followCheck.rows.length) {
          return res.json({ gated: true, reason: 'followers', username: post.username });
        }
      }
    }

    res.json({ post });
  } catch (error) {
    console.error('View post error:', error);
    res.status(500).json({ error: 'Failed to load post' });
  }
});

// Signed adaptive-HLS URL for a Cloudflare Stream channel video. The web
// player calls this when a video card activates. Applies the same
// visibility gates as /view before minting a signed (expiring) playback
// URL, so obi_only / followers / private movies stay gated. Legacy R2
// videos (no stream_uid) return { stream: false } and the player uses the
// existing media_url path. While Cloudflare is still transcoding, returns
// { stream: true, status: 'processing' } so the UI can show a spinner.
router.get('/:id/stream-url', async (req, res) => {
  try {
    const { id } = req.params;
    let viewerId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try { viewerId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).userId; } catch {}
    }

    const r = await query(
      `SELECT p.id, p.user_id, p.visibility,
              p.stream_uid, p.stream_status, p.bunny_uid, p.bunny_status,
              p.is_live, p.live_input_id, li.stream_path,
              p.duration_seconds, u.profile_public
         FROM posts p
         JOIN users u ON u.id = p.user_id
         LEFT JOIN live_inputs li ON li.id = p.live_input_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const post = r.rows[0];
    // Pick the provider this post lives on: live for an in-progress broadcast,
    // Bunny for new uploads, CF for pre-migration ones, neither (legacy R2 /
    // image) → not a stream video.
    // A live broadcast = currently live, OR armed/waiting (has an ingest input
    // but no recording yet). Both go through the live branch so the player keeps
    // polling ("starting") until the encoder connects — instead of giving up.
    const provider = (post.is_live || (post.live_input_id && !post.bunny_uid)) ? 'live'
      : post.bunny_uid ? 'bunny'
      : post.stream_uid ? 'cf'
      : null;
    if (!provider) return res.json({ stream: false });

    // ── Gates (mirror /view) ──────────────────────────────────────────
    const isOwner = viewerId && viewerId === post.user_id;
    if (post.visibility === 'private' && !isOwner) {
      return res.status(404).json({ error: 'Not found' });
    }
    if (viewerId && !isOwner) {
      const b = await query(
        `SELECT EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$1 AND blocked_id=$2) AS a,
                EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$2 AND blocked_id=$1) AS b`,
        [post.user_id, viewerId]
      );
      if (b.rows[0].a || b.rows[0].b) return res.status(404).json({ error: 'Not found' });
    }
    if (!isOwner) {
      const needsFollow = !post.profile_public || post.visibility === 'followers';
      if (post.visibility === 'obi_only' && !viewerId) return res.status(403).json({ gated: true });
      if (needsFollow) {
        if (!viewerId) return res.status(403).json({ gated: true });
        const f = await query(
          'SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2',
          [viewerId, post.user_id]
        );
        if (!f.rows.length) return res.status(403).json({ gated: true });
      }
    }

    // ── Status + signed playback URL ──────────────────────────────────
    // Live: an in-progress broadcast off the self-hosted MediaMTX pipeline,
    // delivered through a Bunny pull zone. Same directory-token scheme as VOD,
    // just a SHORT TTL (the player re-hits this endpoint to refresh). The gates
    // above already applied — identical visibility/block/follow rules as VOD.
    if (provider === 'live') {
      if (!post.is_live || !post.stream_path || !liveSvc.isConfigured) {
        // Armed but the encoder hasn't connected yet (or not configured) → tell
        // the player to keep waiting/polling rather than declaring it dead.
        return res.json({ stream: true, live: true, status: 'starting' });
      }
      // 2h TTL: a Bunny directory token must outlive the session or segments
      // start 401-ing mid-stream. The player re-fetches a fresh URL before this
      // expires for longer broadcasts (see LivePlayer).
      const hlsUrl = liveSvc.livePlaybackUrl(post.stream_path, 2 * 3600);
      return res.json({ stream: true, live: true, status: 'live', hlsUrl });
    }

    // Bunny: GB-priced provider for new uploads. Status is normalized to
    // the same state strings as CF, and playbackUrl() returns a fully
    // signed directory-token HLS URL (covers the playlist + .ts segments).
    if (provider === 'bunny') {
      let status = post.bunny_status;
      let pct = null;
      try {
        const v = await bunnySvc.getVideo(post.bunny_uid);
        status = v?.status?.state || status;
        pct = v?.status?.pctComplete != null ? Math.round(Number(v.status.pctComplete)) : null;
        if (status && status !== post.bunny_status) {
          query('UPDATE posts SET bunny_status=$1 WHERE id=$2', [status, id]).catch(() => {});
        }
        if (v?.readyToStream && status === 'ready') {
          if (post.bunny_status !== 'ready') {
            // First poll that sees this video go ready → pre-encode the
            // default-accent watermarked download in the background so the
            // first ⤓ tap is an instant cache hit, not a ~90s encode.
            preGenerateDownload(id).catch(() => {});
          }
          const hlsUrl = bunnySvc.playbackUrl(post.bunny_uid, 4 * 3600);
          // Backfill duration (null at upload for stream videos) so the
          // client can gate the CRT frame (on only for videos > 10 min).
          const durationSeconds = v?.duration || null;
          if (durationSeconds && durationSeconds !== post.duration_seconds) {
            query('UPDATE posts SET duration_seconds=$1 WHERE id=$2', [durationSeconds, id]).catch(() => {});
          }
          return res.json({ stream: true, status: 'ready', hlsUrl, durationSeconds });
        }
      } catch (e) {
        console.warn(`[stream-url] bunny status/sign failed for ${id}: ${e.message}`);
      }
      return res.json({ stream: true, status: status || 'processing', pct });
    }

    // Cloudflare Stream (pre-migration videos).
    let status = post.stream_status;
    let pct = null;
    try {
      const v = await streamSvc.getVideo(post.stream_uid);
      status = v?.status?.state || status;
      pct = v?.status?.pctComplete != null ? Math.round(Number(v.status.pctComplete)) : null;
      if (status && status !== post.stream_status) {
        query('UPDATE posts SET stream_status=$1 WHERE id=$2', [status, id]).catch(() => {});
      }
      if (v?.readyToStream && status === 'ready') {
        const token = await streamSvc.signPlayback(post.stream_uid, 4 * 3600);
        // Build the signed URL from Cloudflare's OWN playback.hls (correct
        // customer subdomain guaranteed) by swapping the uid for the signed
        // token; fall back to the configured subdomain only if absent.
        const baseHls = v?.playback?.hls;
        const hlsUrl = baseHls
          ? baseHls.replace(post.stream_uid, token)
          : streamSvc.hlsUrl(token);
        const durationSeconds = v?.duration || null;
        if (durationSeconds && durationSeconds !== post.duration_seconds) {
          query('UPDATE posts SET duration_seconds=$1 WHERE id=$2', [durationSeconds, id]).catch(() => {});
        }
        return res.json({ stream: true, status: 'ready', hlsUrl, durationSeconds });
      }
    } catch (e) {
      console.warn(`[stream-url] status/sign failed for ${id}: ${e.message}`);
    }
    return res.json({ stream: true, status: status || 'processing', pct });
  } catch (error) {
    console.error('stream-url error:', error.message);
    res.status(500).json({ error: 'Failed to load video' });
  }
});


// ── Download a broadcast with the channel marks burned in ───────────────
// One-tap "grab my video with the Obi chrome baked in" so a creator can
// repost elsewhere without screen-recording the app. The downloaded file
// looks like a screen-grab of the broadcast: @handle + visibility badge +
// Protected/Fair Use badge (see services/video-watermark.js).
//
// Gating: the OWNER can always download their own video. A non-owner can
// only download when the creator flipped downloads_enabled on AND they pass
// the same visibility gate as playback.
//
// Pipeline: source MP4 (Bunny MP4-fallback, or a legacy direct-R2 video) →
// ffmpeg overlay → cache in R2 under downloads/{id}-{markFingerprint}.mp4 →
// hand back a presigned, attachment-disposition URL. The encode is the
// heavy step, so it's cached (one encode per video+marks) and de-duped
// across concurrent taps via an in-flight promise map.
const downloadInflight = new Map();

// Bunny exposes MP4 fallbacks per available resolution (play_720p.mp4 etc).
// Pick the highest available, capped at 1080p, defaulting to 720 when Bunny
// doesn't report the list.
function pickBunnyHeight(availableResolutions) {
  const heights = String(availableResolutions || '')
    .split(',')
    .map((s) => parseInt(s, 10))
    .filter((n) => Number.isFinite(n) && n > 0);
  if (!heights.length) return 720;
  return Math.min(1080, Math.max(...heights));
}

// Resolve a source URL ffmpeg can read for a post's video. Returns { url }
// on success, or { reason } when it can't be downloaded:
//   'processing'  Bunny video not ready yet
//   'legacy_cf'   pre-migration Cloudflare Stream (no clean MP4)
//   'unavailable' no usable source
async function resolveDownloadSourceUrl(post) {
  if (post.bunny_uid) {
    const v = await bunnySvc.getVideo(post.bunny_uid).catch((e) => {
      console.warn(`[download] bunny getVideo failed for ${post.id}: ${e.message}`);
      return null;
    });
    if (v && !v.readyToStream) return { reason: 'processing' };
    // Prefer the MP4 fallback when present (already H.264, smaller); else the
    // retained original (present whenever hasOriginal). ffmpeg reads either;
    // we re-encode to H.264 regardless. If getVideo failed, optimistically
    // try the original rather than hard-fail.
    if (v?.raw?.hasMP4Fallback) {
      return { url: bunnySvc.mp4DownloadUrl(post.bunny_uid, pickBunnyHeight(v.raw.availableResolutions), 3600) };
    }
    if (v?.raw?.hasOriginal || !v) {
      return { url: bunnySvc.originalUrl(post.bunny_uid, 3600) };
    }
    return { reason: 'unavailable' };
  }
  if (post.stream_uid) return { reason: 'legacy_cf' };
  // Legacy direct-R2 video: media_url is the proxied `/api/media/r2/<key>`
  // path, so normalize it back to the bare R2 object key before signing.
  const r2key = r2KeyFromMediaUrl(post.media_url);
  if (r2key) return { url: await r2.presignDownload(r2key, { expiresIn: 3600 }) };
  return { reason: 'unavailable' };
}

// Ensure the watermarked MP4 for (post, markOpts) exists in R2, encoding it
// once if absent. De-dupes concurrent encodes of the same key via the
// in-flight map. Returns { cacheKey } when the file is present/created, or
// { reason } when the source can't be resolved. Shared by the on-demand
// download route and the publish-time pre-generation path.
async function ensureWatermarkedFile(post, markOpts) {
  const fp = videoWatermark.markFingerprint(markOpts);
  const cacheKey = `downloads/${post.id}-${fp}.mp4`;

  try {
    await r2.objectStore.statObject(BUCKET, cacheKey);   // already encoded?
    return { cacheKey };
  } catch (_) { /* miss → encode below */ }

  const src = await resolveDownloadSourceUrl(post);
  if (!src.url) return { reason: src.reason || 'unavailable' };

  if (!downloadInflight.has(cacheKey)) {
    downloadInflight.set(cacheKey, (async () => {
      const out = await videoWatermark.watermarkVideo(src.url, markOpts);
      try {
        await r2.objectStore.putObject(
          BUCKET, cacheKey, fs.createReadStream(out.path), out.bytes,
          { 'Content-Type': 'video/mp4' },
        );
      } finally {
        try { fs.unlinkSync(out.path); } catch (_) { /* ignore */ }
      }
    })());
  }
  try {
    await downloadInflight.get(cacheKey);
  } finally {
    downloadInflight.delete(cacheKey);
  }
  return { cacheKey };
}

// Pre-generate the DEFAULT-accent watermarked download for a post as soon as
// its video is ready (and on visibility changes, which alter the marks), so
// the owner's — and any default-accent viewer's — first tap is an instant
// cache hit instead of a ~90s on-demand encode. Fire-and-forget; custom
// accents still encode on demand. Best-effort: logs and swallows errors.
async function preGenerateDownload(postId) {
  try {
    const r = await query(
      `SELECT p.id, p.user_id, p.visibility, p.ownership_type,
              p.bunny_uid, p.stream_uid, p.media_url, u.username
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [postId]
    );
    if (!r.rows.length) return;
    const post = r.rows[0];
    const out = await ensureWatermarkedFile(post, {
      username: post.username,
      visibility: post.visibility,
      ownershipType: post.ownership_type,
      accent: videoWatermark.DEFAULT_ACCENT,
    });
    if (out.cacheKey) console.log(`[pre-gen] download ready: ${out.cacheKey}`);
    else console.log(`[pre-gen] skipped ${postId}: ${out.reason}`);
  } catch (e) {
    console.warn(`[pre-gen] failed ${postId}: ${e.message}`);
  }
}

router.get('/:id/download', async (req, res) => {
  try {
    const { id } = req.params;
    let viewerId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try { viewerId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).userId; } catch {}
    }
    if (!viewerId) return res.status(401).json({ error: 'Sign in to download' });

    const r = await query(
      `SELECT p.id, p.user_id, p.visibility, p.ownership_type, p.downloads_enabled,
              p.bunny_uid, p.stream_uid, p.media_url, p.media_type,
              u.username, u.profile_public
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [id]
    );
    if (!r.rows.length) return res.status(404).json({ error: 'Not found' });
    const post = r.rows[0];

    if (post.media_type !== 'video') {
      return res.status(400).json({ error: 'Only videos can be downloaded' });
    }

    // ── Gates ─────────────────────────────────────────────────────────
    const isOwner = viewerId === post.user_id;
    if (!isOwner) {
      if (!post.downloads_enabled) {
        return res.status(403).json({ error: 'Downloads are off for this broadcast' });
      }
      if (post.visibility === 'private') return res.status(404).json({ error: 'Not found' });
      const b = await query(
        `SELECT EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$1 AND blocked_id=$2) AS a,
                EXISTS(SELECT 1 FROM blocks WHERE blocker_id=$2 AND blocked_id=$1) AS b`,
        [post.user_id, viewerId]
      );
      if (b.rows[0].a || b.rows[0].b) return res.status(404).json({ error: 'Not found' });
      const needsFollow = !post.profile_public || post.visibility === 'followers';
      if (needsFollow) {
        const f = await query(
          'SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2',
          [viewerId, post.user_id]
        );
        if (!f.rows.length) return res.status(403).json({ error: 'Follow to download' });
      }
    }

    // ── Marks ─────────────────────────────────────────────────────────
    // accent (optional) lets the burn-in match the viewer's in-app accent;
    // the default-accent version is pre-generated at publish, so default
    // viewers get an instant cache hit (custom accents encode on demand).
    const accent = /^#?[0-9a-fA-F]{6}$/.test(req.query.accent || '')
      ? req.query.accent
      : videoWatermark.DEFAULT_ACCENT;
    const downloadName = `obi-${post.username}-${id.slice(0, 8)}.mp4`;

    // Serve from cache, encoding once on a miss (shared with pre-gen).
    const result = await ensureWatermarkedFile(post, {
      username: post.username,
      visibility: post.visibility,
      ownershipType: post.ownership_type,
      accent,
    });
    if (!result.cacheKey) {
      const msg = {
        processing: 'Video still processing',
        legacy_cf: 'Download not available for this older video',
        unavailable: 'Download not available for this video',
      }[result.reason] || 'Download not available for this video';
      return res.status(409).json({ error: msg });
    }

    const url = await r2.presignDownload(result.cacheKey, { downloadName, expiresIn: 6 * 3600 });
    return res.json({ url, filename: downloadName });
  } catch (error) {
    console.error('download error:', error.message);
    res.status(500).json({ error: 'Failed to prepare download' });
  }
});


router.get('/public-feed', async (req, res) => {
  try {
    const result = await query(
      `SELECT p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.ownership_type,
        p.created_at, p.visibility,
        u.username, u.display_name, u.avatar_url,
        COUNT(DISTINCT l.user_id) as like_count,
        COUNT(DISTINCT c.id) as comment_count
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       WHERE p.deleted_at IS NULL
         AND p.visibility = 'public'
         AND p.post_to_channels = false
         AND p.original_post_id IS NULL
         AND u.system_account = FALSE
         AND u.profile_public = TRUE
         AND u.discoverable = TRUE
       GROUP BY p.id, u.id
       ORDER BY p.created_at DESC
       LIMIT 30`
    );
    res.json({ posts: result.rows });
  } catch (error) {
    console.error('Public feed error:', error);
    res.status(500).json({ error: 'Failed to load feed' });
  }
});


// Public channels for the logged-out "browse" experience. Mirrors the
// signed-in lineup model where each CREATOR is a channel: broadcasts are
// grouped per creator so flipping moves between channels, not between one
// creator's own posts. A creator's PUBLIC broadcasts come back playable;
// their non-public broadcasts (obi_only / followers) come back as LOCKED
// teasers — visibility tier + that the broadcast exists, never the media
// URL or caption — so a visitor can see there's more behind sign-up.
// Only creators with at least one public broadcast are listed.
router.get('/public-channels', async (req, res) => {
  try {
    // Most channel broadcasts are rebroadcasts — the rebroadcast row has
    // no media of its own; the media lives on the ORIGINAL post. We
    // resolve it via COALESCE(p.media_url, op.media_url), but ONLY when
    // the original is itself publicly viewable (public + a public,
    // discoverable, non-admin author). A public rebroadcast of a
    // non-public original must NOT surface that original's media or
    // caption — the gate below keeps both null in that case.
    const ORIG_PUBLIC = `(
      p.original_post_id IS NULL
      OR (op.visibility = 'public'
          AND ou.system_account = FALSE
          AND ou.profile_public = TRUE
          AND ou.discoverable = TRUE)
    )`;
    const result = await query(
      `SELECT p.id, p.media_type, p.created_at, p.visibility,
        p.crawler_enabled, p.ownership_type, p.repost_count,
        CASE WHEN p.visibility = 'public' AND ${ORIG_PUBLIC}
          THEN COALESCE(p.media_url, op.media_url) ELSE NULL END AS media_url,
        CASE WHEN p.visibility = 'public' AND ${ORIG_PUBLIC}
          THEN COALESCE(p.caption, op.caption)     ELSE NULL END AS caption,
        u.id AS user_id, u.username, u.display_name, u.avatar_url
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.deleted_at IS NULL
         AND p.post_to_channels = true
         AND p.visibility != 'private'
         AND (p.media_type IN ('video','album') OR p.original_post_id IS NOT NULL)
         AND u.system_account = FALSE
         AND u.profile_public = TRUE
         AND u.discoverable = TRUE
         AND EXISTS (
           SELECT 1 FROM posts pp
           WHERE pp.user_id = u.id AND pp.deleted_at IS NULL
             AND pp.post_to_channels = true AND pp.visibility = 'public'
             AND (pp.media_type IN ('video','album') OR pp.original_post_id IS NOT NULL)
         )
       ORDER BY u.id, p.created_at DESC`
    );
    // Group rows into per-creator channels. Rows arrive newest-first
    // within each creator (ORDER BY u.id, created_at DESC); we then sort
    // the channels themselves by their most-recent broadcast.
    const byCreator = new Map();
    for (const r of result.rows) {
      let ch = byCreator.get(r.user_id);
      if (!ch) {
        ch = {
          user_id: r.user_id, username: r.username,
          display_name: r.display_name, avatar_url: r.avatar_url,
          latest: r.created_at, broadcasts: [],
        };
        byCreator.set(r.user_id, ch);
      }
      if (ch.broadcasts.length >= 12) continue;
      ch.broadcasts.push({
        id: r.id, media_type: r.media_type, media_url: r.media_url,
        caption: r.caption, visibility: r.visibility,
        crawler_enabled: r.crawler_enabled, ownership_type: r.ownership_type,
        repost_count: r.repost_count, created_at: r.created_at,
        locked: r.visibility !== 'public',
      });
    }
    const channels = Array.from(byCreator.values())
      .sort((a, b) => new Date(b.latest) - new Date(a.latest))
      .slice(0, 30);
    res.json({ channels });
  } catch (error) {
    console.error('Public channels error:', error);
    res.status(500).json({ error: 'Failed to load channels' });
  }
});

// A single public account's PUBLIC posts — backs the logged-out profile
// view (GET /api/users/:username/public). Gated on the account being
// discoverable + public + non-admin, and only ever returns
// visibility='public' rows (no obi_only / followers leak). Includes both
// street posts and broadcasts; rebroadcasts are excluded so the grid
// shows the creator's own work.
router.get('/public/user/:username', async (req, res) => {
  try {
    const { username } = req.params;
    // The public profile has the same Street / Channels split as the signed-in
    // profile, but only ever exposes PUBLIC posts. ?tab=channels returns the
    // creator's public channel broadcasts; the default returns public street
    // posts. The post_to_channels filter also keeps broadcasts OUT of the
    // street grid (previously both were returned and a broadcast rendered as a
    // plain street thumb). Only the creator's own originals — no rebroadcasts.
    const isChannels = req.query.tab === 'channels';
    // ?tab=all — the unified profile list (street + original broadcasts,
    // date order); the legacy split responses stay for older bundles.
    const tabAll = req.query.tab === 'all';
    const owner = await query(
      `SELECT id FROM users
       WHERE LOWER(username) = LOWER($1) AND system_account = FALSE
         AND discoverable = TRUE AND profile_public = TRUE`,
      [username]
    );
    if (owner.rows.length === 0) return res.json({ posts: [] });
    const result = await query(
      `SELECT p.id, p.caption, p.media_url, p.media_type,
        p.fingerprint, p.crawler_enabled, p.ownership_type,
        p.created_at, p.visibility, p.post_to_channels, p.pinned,
        p.original_post_id,
        p.post_to_channels as is_channels,
        p.bunny_uid, p.album_title,
        u.username, u.display_name, u.avatar_url,
        (SELECT COUNT(*) FROM likes l WHERE l.post_id = p.id) as like_count,
        (SELECT COUNT(*) FROM comments c WHERE c.post_id = p.id) as comment_count,
        (SELECT COUNT(*) FROM post_media pm WHERE pm.post_id = p.id) as media_count,
        EXISTS(SELECT 1 FROM post_files pf WHERE pf.post_id = p.id) as has_files
       FROM posts p
       JOIN users u ON u.id = p.user_id
       WHERE p.user_id = $1
         AND p.deleted_at IS NULL
         AND p.visibility = 'public'
         AND p.original_post_id IS NULL
         ${tabAll ? '' : `AND p.post_to_channels = ${isChannels ? 'TRUE' : 'FALSE'}`}
       ORDER BY ${(isChannels || tabAll) ? 'p.pinned DESC, ' : ''}p.created_at DESC
       LIMIT ${tabAll ? 100 : 60}`,
      [owner.rows[0].id]
    );
    for (const row of result.rows) {
      if (row.is_channels && row.bunny_uid) row.thumb_url = bunnySvc.thumbnailUrl(row.bunny_uid);
      delete row.bunny_uid;
    }
    res.json({ posts: result.rows });
  } catch (error) {
    console.error('Public user posts error:', error);
    res.status(500).json({ error: 'Failed to load posts' });
  }
});

module.exports = router;
// Also expose the download pre-generator so background jobs (bunny-status-sync)
// can warm the watermarked-download cache the instant a video goes ready —
// instead of leaving a never-viewed video's first ⤓ tap to a ~90s on-demand
// encode. Attached as a property so `require('./routes/posts')` still returns
// the Express router that index.js mounts.
module.exports.preGenerateDownload = preGenerateDownload;

// Shared SELECT fields for a channel-video row. Used by both the
// lineup-based per-creator queries and the discovery fallback so the
// frontend sees an identical row shape either way.
const CHANNEL_ROW_FIELDS = `
  p.id, p.caption, p.media_url, p.media_type,
  p.fingerprint, p.ownership_type, p.crawler_enabled,
  p.created_at, p.visibility, p.album_title,
  p.original_post_id, p.original_track_id, p.media_bytes,
  p.downloads_enabled,
  COALESCE(op.repost_count, p.repost_count) as repost_count,
  u.id as user_id, u.username, u.display_name, u.avatar_url,
  COUNT(DISTINCT l.user_id) as like_count,
  COUNT(DISTINCT c.id) as comment_count,
  EXISTS(SELECT 1 FROM likes WHERE user_id = $1 AND post_id = p.id) as liked_by_me,
  EXISTS(
    SELECT 1 FROM posts
    WHERE original_post_id = COALESCE(p.original_post_id, p.id)
      AND user_id = $1 AND deleted_at IS NULL AND post_to_channels = true
  ) as rebroadcast_by_me,
  EXISTS(
    SELECT 1 FROM follows
    WHERE follower_id = $1
      AND following_id = COALESCE(op.user_id, u.id)
  ) as is_following,
  op.id as orig_id,
  op.caption as orig_caption,
  op.media_url as orig_media_url,
  op.ownership_type as orig_ownership_type,
  op.crawler_enabled as orig_crawler_enabled,
  op.fingerprint as orig_fingerprint,
  op.album_title as orig_album_title,
  ou.username as orig_username,
  ou.display_name as orig_display_name
`;

// Helper: "viewer can see this author's content at all" — TRUE when
// the author is public OR the viewer is following the author OR the
// viewer IS the author. Used both for the post's direct author and
// (for rebroadcasts) for the original post's author. Private profiles
// hide ALL their content from non-followers regardless of per-post
// visibility, matching the Instagram-style private-account model.
const authorVisibleSql = (viewerExpr, authorExpr) => `(
  ${authorExpr} = ${viewerExpr}
  OR EXISTS (
    SELECT 1 FROM users _av
    WHERE _av.id = ${authorExpr}
      AND (_av.profile_public = TRUE
           OR EXISTS (SELECT 1 FROM follows
                      WHERE follower_id = ${viewerExpr}
                        AND following_id = ${authorExpr}))
  )
)`;

const CHANNEL_VISIBILITY_FILTER = `
  p.visibility != 'private'
  -- Block check: drop posts whose author has blocked the viewer or
  -- whom the viewer has blocked. Applies to the rebroadcaster AND
  -- (for rebroadcasts) the original author.
  AND ${notBlockedSql('$1', 'p.user_id')}
  AND (p.original_post_id IS NULL OR
       ${notBlockedSql('$1', '(SELECT user_id FROM posts WHERE id = p.original_post_id)')})
  -- Private-account gate: if the direct author or (for rebroadcasts)
  -- the original author has profile_public=FALSE, only followers and
  -- the author themselves see it.
  AND ${authorVisibleSql('$1', 'p.user_id')}
  AND (p.original_post_id IS NULL OR
       ${authorVisibleSql('$1', '(SELECT user_id FROM posts WHERE id = p.original_post_id)')})
  AND (
    p.visibility IN ('public', 'obi_only')
    OR p.user_id = $1
    OR (
      p.visibility = 'followers'
      AND (
        (p.original_post_id IS NULL AND EXISTS (
          SELECT 1 FROM follows WHERE follower_id = $1 AND following_id = p.user_id
        ))
        OR
        (p.original_post_id IS NOT NULL AND (
          (SELECT user_id FROM posts WHERE id = p.original_post_id) = $1
          OR EXISTS (
            SELECT 1 FROM follows WHERE follower_id = $1
            AND following_id = (SELECT user_id FROM posts WHERE id = p.original_post_id)
          )
        ))
      )
    )
  )
`;

// For a single creator and viewer, return the broadcast playlist if the
// creator has set one (positions 1..10); otherwise fall back to their
// latest 10 channel posts. Visibility is enforced per-row so a viewer
// who doesn't follow only sees public/obi_only entries.
async function loadCreatorChannelContent(creatorId, viewerId) {
  // Param convention: $1 = viewer, $2 = creator. Matches the shared
  // CHANNEL_ROW_FIELDS / CHANNEL_VISIBILITY_FILTER which both key off
  // the viewer at $1.
  //
  // A creator's channel is the union of two pools:
  //   (a) CURATED: their broadcast_playlist (own posts, max 10), or
  //       — when no playlist is set — their latest 10 ORIGINAL channel
  //       posts (rebroadcasts excluded from the fallback so we don't
  //       double-count them with pool (b)).
  //   (b) REBROADCASTS: every channel rebroadcast they've made in the
  //       last 24 hours. Unbounded count; auto-expires by SQL time
  //       window so the row drops off after a day and can be
  //       rebroadcast again if the creator runs into it later.
  const playlist = await query(
    `SELECT bp.position AS playlist_position, ${CHANNEL_ROW_FIELDS}
     FROM broadcast_playlist bp
     JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL
     JOIN users u ON u.id = p.user_id
     LEFT JOIN likes l ON l.post_id = p.id
     LEFT JOIN comments c ON c.post_id = p.id
     LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
     LEFT JOIN users ou ON ou.id = op.user_id
     WHERE bp.creator_id = $2 AND ${CHANNEL_VISIBILITY_FILTER}
     GROUP BY p.id, u.id, op.id, ou.id, bp.position
     ORDER BY bp.position ASC`,
    [viewerId, creatorId]
  );

  // Mirror the curation-time 10 GB stream cap on the fallback path,
  // so creators who haven't set an explicit playlist still get a
  // bounded channel.
  const MAX_CHANNEL_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB

  let curated;
  if (playlist.rows.length > 0) {
    curated = playlist.rows;
  } else {
    // Pull a few extra than the 10-slot cap so we can drop heavy
    // posts that wouldn't fit and still hand back up to 10 lighter
    // ones below them. 20 candidates is a generous head-room for
    // typical channels.
    const fallbackCandidates = (await query(
      `SELECT NULL::int AS playlist_position, ${CHANNEL_ROW_FIELDS}
       FROM posts p
       JOIN users u ON u.id = p.user_id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.user_id = $2
         AND p.deleted_at IS NULL
         AND p.post_to_channels = true
         AND p.original_post_id IS NULL   -- own originals only; rebroadcasts come from pool (b)
         AND p.media_type IN ('video','album')
         AND ${CHANNEL_VISIBILITY_FILTER}
       GROUP BY p.id, u.id, op.id, ou.id
       ORDER BY p.created_at DESC
       LIMIT 20`,
      [viewerId, creatorId]
    )).rows;

    let running = 0;
    curated = [];
    for (const row of fallbackCandidates) {
      if (curated.length >= 10) break;
      const sz = Number(row.media_bytes || 0);
      if (running + sz > MAX_CHANNEL_BYTES && curated.length > 0) continue;
      curated.push(row);
      running += sz;
    }
  }

  const rebroadcasts = (await query(
    `SELECT NULL::int AS playlist_position, ${CHANNEL_ROW_FIELDS}
     FROM posts p
     JOIN users u ON u.id = p.user_id
     LEFT JOIN likes l ON l.post_id = p.id
     LEFT JOIN comments c ON c.post_id = p.id
     LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
     LEFT JOIN users ou ON ou.id = op.user_id
     WHERE p.user_id = $2
       AND p.deleted_at IS NULL
       AND p.post_to_channels = true
       AND p.original_post_id IS NOT NULL
       AND p.created_at > NOW() - INTERVAL '24 hours'
       AND (op.media_type IN ('video','album'))
       AND ${CHANNEL_VISIBILITY_FILTER}
     GROUP BY p.id, u.id, op.id, ou.id
     ORDER BY p.created_at DESC`,
    [viewerId, creatorId]
  )).rows;

  return [...curated, ...rebroadcasts];
}

// Public (logged-out) variant of loadCreatorChannelContent — backs the
// browse Channels experience. Returns a creator's channel broadcasts
// with the SAME row shape the signed-in feed/VideoCard expects, so the
// real channels engine can render them unchanged. PUBLIC broadcasts come
// back playable; obi_only / followers ones are INCLUDED but flagged
// `locked` with media + caption stripped (a sign-up teaser). Private is
// excluded. There's no viewer, so the personalized EXISTS() columns in
// CHANNEL_ROW_FIELDS ($1) resolve to false (a NULL viewer never matches).
async function loadPublicCreatorChannelContent(creatorId) {
  // A creator's channel is their CURATED broadcast_playlist (their chosen
  // picks, max 10 — same source the signed-in channel uses), NOT just their
  // latest uploads. The public feed previously grabbed the latest 12 raw
  // broadcasts, so the public channel showed 12 uncurated items while the
  // signed-in channel showed the curated 10. obi_only picks come back as
  // locked teasers (media stripped); private ones are excluded. When a creator
  // has no explicit playlist, fall back to their latest 10 originals — the
  // same fallback the signed-in loader uses — so the count still matches.
  const EXTRA_COLS = `,
       op.visibility AS orig_visibility,
       ou.system_account AS orig_is_admin,
       ou.profile_public AS orig_profile_public,
       ou.discoverable AS orig_discoverable`;
  const JOINS = `
     JOIN users u ON u.id = p.user_id
     LEFT JOIN likes l ON l.post_id = p.id
     LEFT JOIN comments c ON c.post_id = p.id
     LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
     LEFT JOIN users ou ON ou.id = op.user_id`;
  const MEDIA_FILTER = `(p.media_type IN ('video','album')
         OR (p.original_post_id IS NOT NULL AND op.media_type IN ('video','album')))`;

  let rows = (await query(
    `SELECT bp.position AS playlist_position, ${CHANNEL_ROW_FIELDS}${EXTRA_COLS}
     FROM broadcast_playlist bp
     JOIN posts p ON p.id = bp.post_id AND p.deleted_at IS NULL${JOINS}
     WHERE bp.creator_id = $2
       AND p.visibility != 'private'
       AND ${MEDIA_FILTER}
     GROUP BY p.id, u.id, op.id, ou.id, bp.position
     ORDER BY bp.position ASC`,
    [null, creatorId]
  )).rows;

  if (rows.length === 0) {
    rows = (await query(
      `SELECT ${CHANNEL_ROW_FIELDS}${EXTRA_COLS}
       FROM posts p${JOINS}
       WHERE p.user_id = $2
         AND p.deleted_at IS NULL
         AND p.post_to_channels = true
         AND p.original_post_id IS NULL
         AND p.visibility != 'private'
         AND p.media_type IN ('video','album')
       GROUP BY p.id, u.id, op.id, ou.id
       ORDER BY p.created_at DESC
       LIMIT 10`,
      [null, creatorId]
    )).rows;
  }

  return rows.map(r => {
    const isRebroadcast = !!r.original_post_id;
    // A rebroadcast only plays publicly if the ORIGINAL is itself public
    // and its author is publicly visible — otherwise it's locked so we
    // never surface a non-public original's media through a public
    // rebroadcast.
    const origViewable = !isRebroadcast || (
      r.orig_visibility === 'public' &&
      r.orig_is_admin === false &&
      r.orig_profile_public === true &&
      r.orig_discoverable === true
    );
    const locked = r.visibility !== 'public' || !origViewable;
    const lockVisibility = r.visibility !== 'public'
      ? r.visibility
      : (r.orig_visibility || 'obi_only');
    // Strip the helper columns from the row we hand back.
    delete r.orig_visibility; delete r.orig_is_admin;
    delete r.orig_profile_public; delete r.orig_discoverable;
    if (locked) {
      return {
        ...r, locked: true, lock_visibility: lockVisibility,
        media_url: null, caption: null,
        orig_media_url: null, orig_caption: null,
      };
    }
    return { ...r, locked: false };
  });
}

// Public channels feed — same row shape as GET /videos, but for a
// logged-out viewer. Each public + discoverable + non-admin creator with
// at least one PUBLIC channel broadcast becomes one channel (slot), and
// the channels engine groups by slot_number exactly as the signed-in
// feed does. Everything is returned up front (no lazy slot hydration) —
// the public set is small and bounded.
router.get('/public/videos', async (req, res) => {
  try {
    // A creator appears only if they have at least one genuinely
    // PLAYABLE public channel broadcast — a public video/album original,
    // or a public rebroadcast of a public (publicly-authored) video/album
    // original. This is consistent with what loadPublicCreatorChannel
    // Content can actually play, so we never list a creator whose channel
    // would be entirely locked teasers. (Image rebroadcasts aren't
    // channel-video content and don't qualify.)
    const creators = (await query(
      `SELECT u.id, MAX(p.created_at) AS latest
       FROM users u
       JOIN posts p ON p.user_id = u.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE u.system_account = FALSE AND u.profile_public = TRUE AND u.discoverable = TRUE
         AND p.deleted_at IS NULL AND p.post_to_channels = true
         AND p.visibility = 'public'
         AND (
           (p.original_post_id IS NULL AND p.media_type IN ('video','album'))
           OR (p.original_post_id IS NOT NULL
               AND op.media_type IN ('video','album')
               AND op.visibility = 'public'
               AND ou.system_account = FALSE AND ou.profile_public = TRUE AND ou.discoverable = TRUE)
         )
       GROUP BY u.id
       ORDER BY latest DESC
       LIMIT 30`
    )).rows;

    const contents = await Promise.all(
      creators.map(c => loadPublicCreatorChannelContent(c.id))
    );
    const out = [];
    let slot = 1;
    creators.forEach((c, i) => {
      const rows = contents[i];
      if (!rows || rows.length === 0) return;
      for (const r of rows) out.push({ ...r, placeholder: false, slot_number: slot });
      slot++;
    });
    res.json({ videos: out });
  } catch (error) {
    console.error('Public videos error:', error);
    res.status(500).json({ error: 'Failed to load videos' });
  }
});

// Build a lazy-placeholder row for a slot — the UI shows the creator
// avatar/handle and the channel number, then fetches the real content
// for that slot only when the user actually lands on it.
function lazyPlaceholderRow(slot) {
  return {
    placeholder: true,
    lazy: true,                       // signal to the client: not yet loaded
    slot_number: slot.slot_number,
    id: `lazy-${slot.slot_number}-${slot.creator_id}`,
    user_id: slot.creator_id,
    username: slot.creator_username,
    display_name: slot.creator_display_name,
    avatar_url: slot.creator_avatar_url,
    is_following: slot.is_following,
  };
}

router.get('/videos', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;

    // Merged lineup = manual channel_lineup rows + deterministic
    // daily-rotating auto-fill for every empty slot up to MAX_SLOT.
    // Auto-fill keys off the viewer + America/Chicago date so it
    // rotates at midnight Central.
    const lineupSlots = await loadMergedLineup(userId);

    // Lazy-load strategy: only eagerly fetch content for slot 0 (the
    // viewer's own channel) and a small window around the active slot
    // — the rest come back as lazy placeholders so the initial
    // response stays fast no matter how many channels are in the
    // lineup. Clients call GET /videos/slot/:n to hydrate a slot when
    // the user navigates to it.
    const activeSlot = Math.max(0, parseInt(req.query.activeSlot, 10) || 1);
    const PRELOAD_RADIUS = 1; // active ± 1, plus slot 0
    const eagerSlots = new Set([0, activeSlot, activeSlot - 1, activeSlot + 1]);

    if (lineupSlots.length > 0) {
      const out = [];

      // Channel 0 = the viewer's own broadcast. Always loaded eagerly
      // so opening Channels lands on viewable content even when the
      // user's lineup is otherwise sparse.
      const me = await query(
        'SELECT id, username, display_name, avatar_url FROM users WHERE id = $1',
        [userId]
      );
      const meRow = me.rows[0];
      if (meRow) {
        const ownContent = await loadCreatorChannelContent(userId, userId);
        if (ownContent.length === 0) {
          out.push({
            placeholder: true,
            slot_number: 0,
            id: `placeholder-0-${userId}`,
            user_id: userId,
            username: meRow.username,
            display_name: meRow.display_name,
            avatar_url: meRow.avatar_url,
            is_following: false,
          });
        } else {
          for (const r of ownContent) {
            out.push({ ...r, placeholder: false, slot_number: 0 });
          }
        }
      }

      // Decide which slots get full content vs lazy placeholders.
      const eagerIndexes = [];
      for (let i = 0; i < lineupSlots.length; i++) {
        if (eagerSlots.has(lineupSlots[i].slot_number)) eagerIndexes.push(i);
      }
      const eagerContent = await Promise.all(
        eagerIndexes.map(i => loadCreatorChannelContent(lineupSlots[i].creator_id, userId))
      );
      const eagerByIndex = new Map();
      eagerIndexes.forEach((i, k) => eagerByIndex.set(i, eagerContent[k]));

      for (let i = 0; i < lineupSlots.length; i++) {
        const slot = lineupSlots[i];
        if (!eagerByIndex.has(i)) {
          // Lazy: just the placeholder + flag. UI shows the channel
          // number + avatar; tapping/scrolling triggers a slot fetch.
          out.push(lazyPlaceholderRow(slot));
          continue;
        }
        const rows = eagerByIndex.get(i);
        if (rows.length === 0) {
          out.push({
            placeholder: true,
            slot_number: slot.slot_number,
            id: `placeholder-${slot.slot_number}-${slot.creator_id}`,
            user_id: slot.creator_id,
            username: slot.creator_username,
            display_name: slot.creator_display_name,
            avatar_url: slot.creator_avatar_url,
            is_following: slot.is_following,
          });
        } else {
          for (const r of rows) {
            out.push({ ...r, placeholder: false, slot_number: slot.slot_number });
          }
        }
      }
      return res.json({ videos: out });
    }

    // No lineup yet (brand-new viewer with zero follows and no other
    // eligible auto-fill creators — happens on a fresh DB with one
    // user). Anchor the viewer's own broadcast at slot 0 so the
    // channel number matches the Guide, then surface the public
    // discovery feed with slot_number=null after it (UI falls back
    // to position-based numbering for those rows).
    const out = [];
    const me = await query(
      'SELECT id, username, display_name, avatar_url FROM users WHERE id = $1',
      [userId]
    );
    const meRow = me.rows[0];
    if (meRow) {
      const ownContent = await loadCreatorChannelContent(userId, userId);
      if (ownContent.length === 0) {
        out.push({
          placeholder: true,
          slot_number: 0,
          id: `placeholder-0-${userId}`,
          user_id: userId,
          username: meRow.username,
          display_name: meRow.display_name,
          avatar_url: meRow.avatar_url,
          is_following: false,
        });
      } else {
        for (const r of ownContent) {
          out.push({ ...r, placeholder: false, slot_number: 0 });
        }
      }
    }

    const discovery = await query(
      `SELECT ${CHANNEL_ROW_FIELDS}
       FROM posts p
       JOIN users u ON p.user_id = u.id
       LEFT JOIN likes l ON l.post_id = p.id
       LEFT JOIN comments c ON c.post_id = p.id
       LEFT JOIN posts op ON op.id = p.original_post_id AND op.deleted_at IS NULL
       LEFT JOIN users ou ON ou.id = op.user_id
       WHERE p.deleted_at IS NULL
         AND p.post_to_channels = true
         AND p.user_id <> $1
         AND u.system_account = FALSE
         AND (
           p.media_type IN ('video','album')
           OR (p.original_post_id IS NOT NULL AND op.media_type IN ('video','album'))
         )
         AND ${CHANNEL_VISIBILITY_FILTER}
       GROUP BY p.id, u.id, op.id, ou.id
       ORDER BY p.created_at DESC
       LIMIT 50`,
      [userId]
    );
    for (const r of discovery.rows) {
      out.push({ ...r, placeholder: false, slot_number: null });
    }
    res.json({ videos: out });
  } catch (error) {
    console.error('Video feed error:', error);
    res.status(500).json({ error: 'Failed to load videos' });
  }
});

// Lazy slot loader. Called by the channels feed when the user lands on
// a slot whose content wasn't eagerly bundled in /videos. Returns the
// rows for one slot (creator_id resolved from the viewer's merged
// lineup) plus a placeholder if the creator has nothing to broadcast.
router.get('/videos/slot/:slot', authMiddleware, async (req, res) => {
  try {
    const userId = req.user.userId;
    const slot = parseInt(req.params.slot, 10);
    if (!Number.isFinite(slot) || slot < 0) {
      return res.status(400).json({ error: 'Invalid slot' });
    }
    // Slot 0 is the viewer's own channel.
    if (slot === 0) {
      const me = await query(
        'SELECT id, username, display_name, avatar_url FROM users WHERE id = $1',
        [userId]
      );
      const meRow = me.rows[0];
      if (!meRow) return res.json({ videos: [] });
      const rows = await loadCreatorChannelContent(userId, userId);
      if (rows.length === 0) {
        return res.json({
          videos: [{
            placeholder: true, slot_number: 0,
            id: `placeholder-0-${userId}`,
            user_id: userId,
            username: meRow.username,
            display_name: meRow.display_name,
            avatar_url: meRow.avatar_url,
            is_following: false,
          }],
        });
      }
      return res.json({
        videos: rows.map(r => ({ ...r, placeholder: false, slot_number: 0 })),
      });
    }
    // Other slots: resolve via the merged lineup so manual + auto-fill
    // both work. This is the same source of truth /videos uses.
    const lineup = await loadMergedLineup(userId);
    const entry = lineup.find(s => s.slot_number === slot);
    if (!entry) return res.json({ videos: [] });
    const rows = await loadCreatorChannelContent(entry.creator_id, userId);
    if (rows.length === 0) {
      return res.json({
        videos: [{
          placeholder: true, slot_number: entry.slot_number,
          id: `placeholder-${entry.slot_number}-${entry.creator_id}`,
          user_id: entry.creator_id,
          username: entry.creator_username,
          display_name: entry.creator_display_name,
          avatar_url: entry.creator_avatar_url,
          is_following: entry.is_following,
        }],
      });
    }
    return res.json({
      videos: rows.map(r => ({ ...r, placeholder: false, slot_number: entry.slot_number })),
    });
  } catch (e) {
    console.error('Slot load error:', e);
    res.status(500).json({ error: 'Failed to load slot' });
  }
});

router.get('/:id/media', authMiddleware, async (req, res) => {
  try {
    const result = await query(
      `SELECT id, media_url, media_type, position FROM post_media WHERE post_id = $1 ORDER BY position ASC`,
      [req.params.id]
    );
    res.json({ media: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load media' });
  }
});

// Anonymous-safe tracks endpoint. Returns only public tracks of an
// album. Used by the signed-out channels feed so album playback works
// without auth — without leaking any obi_only / followers content.
router.get('/:id/public-tracks', async (req, res) => {
  try {
    const result = await query(
      `SELECT t.id, t.post_id, t.track_number, t.title, t.audio_url,
              t.fingerprint, t.visibility, t.ownership_type,
              t.crawler_enabled
       FROM album_tracks t
       JOIN posts p ON p.id = t.post_id
       WHERE t.post_id = $1
         AND p.deleted_at IS NULL
         AND p.visibility = 'public'
         AND t.visibility = 'public'
       ORDER BY t.track_number ASC`,
      [req.params.id]
    );
    res.json({ tracks: result.rows });
  } catch (e) {
    console.error('public tracks error:', e);
    res.status(500).json({ error: 'Failed to load tracks' });
  }
});

// Files attached to a street post. Visibility of the parent post is
// already enforced wherever this is rendered, so we just return the
// raw rows here.
router.get('/:id/files', async (req, res) => {
  try {
    const { id } = req.params;
    // Optional auth: a PUBLIC post on a public account exposes its files to
    // anyone (logged-out included) so the public can download attachments; all
    // other visibilities stay gated (mirrors /view). The actual bytes are
    // independently gated by the media ACL, so this listing can't leak.
    let viewerId = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try { viewerId = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET).userId; } catch {}
    }
    const pr = await query(
      `SELECT p.visibility, p.user_id, u.profile_public, u.discoverable, u.system_account
         FROM posts p JOIN users u ON u.id = p.user_id
        WHERE p.id = $1 AND p.deleted_at IS NULL`,
      [id]
    );
    if (!pr.rows.length) return res.json({ files: [] });
    const post = pr.rows[0];
    const isOwner = !!viewerId && String(viewerId) === String(post.user_id);
    let allowed = isOwner;
    if (!allowed) {
      const pubAccount = post.profile_public && post.discoverable && !post.system_account;
      if (post.visibility === 'public' && pubAccount) {
        allowed = true;
      } else if (viewerId && post.visibility !== 'private') {
        if (post.visibility === 'followers') {
          const f = await query('SELECT 1 FROM follows WHERE follower_id=$1 AND following_id=$2 LIMIT 1', [viewerId, post.user_id]);
          allowed = f.rows.length > 0;
        } else {
          allowed = true; // public or obi_only for a logged-in member
        }
      }
    }
    if (!allowed) return res.json({ files: [] });
    const result = await query(
      `SELECT id, file_name, file_url, mime_type, size_bytes, created_at
       FROM post_files WHERE post_id = $1
       ORDER BY created_at ASC`,
      [id]
    );
    res.json({ files: result.rows });
  } catch (error) {
    res.status(500).json({ error: 'Failed to load files' });
  }
});

router.post('/:id/retract', authMiddleware, async (req, res) => {
  try {
    const { id } = req.params;
    const { reason } = req.body;
    const userId = req.user.userId;
    const post = await query('SELECT * FROM posts WHERE id = $1 AND user_id = $2', [id, userId]);
    if (post.rows.length === 0) return res.status(404).json({ error: 'Post not found' });
    if (post.rows[0].ownership_type !== 'original') {
      return res.status(400).json({ error: 'Only protected posts have ownership claims to retract' });
    }
    await query(
      `UPDATE ownership_certificates SET retracted = true, retracted_at = NOW(), retraction_reason = $1 WHERE post_id = $2`,
      [reason || 'Retracted by owner', id]
    );
    await query('UPDATE posts SET deleted_at = NOW() WHERE id = $1', [id]);
    res.json({ message: 'Ownership claim retracted successfully' });
  } catch (error) {
    console.error('Retraction error:', error);
    res.status(500).json({ error: 'Failed to retract claim' });
  }
});