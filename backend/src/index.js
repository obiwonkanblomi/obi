const express  = require('express');
const http     = require('http');
const { Server } = require('socket.io');
const cors     = require('cors');
const jwt      = require('jsonwebtoken');
require('dotenv').config();

const authRoutes         = require('./routes/auth');
const postRoutes         = require('./routes/posts');
const userRoutes         = require('./routes/users');
const followRoutes       = require('./routes/follows');
const interactionRoutes  = require('./routes/interactions');
const pdfRoutes          = require('./routes/pdf');
const notificationRoutes = require('./routes/notifications');
const pushRoutes         = require('./routes/push');
const { router: uploadRouter } = require('./routes/upload');
const messageRoutes      = require('./routes/messages');
const linkedRoutes       = require('./routes/linked-accounts');
const bulletinRoutes     = require('./routes/bulletin');
const { router: channelsRouter } = require('./routes/channels');
const adminRoutes        = require('./routes/admin');
const reportRoutes       = require('./routes/reports');
const { router: emailRoutes } = require('./routes/emails');
const verifyRoutes       = require('./routes/verify');
const chessRoutes        = require('./routes/chess');
const gamesRoutes        = require('./routes/games');
const liveRoutes         = require('./routes/live');
const companion          = require('./routes/companion');

const {
  apiLimiter,
  postLimiter,
  messageLimiter,
  uploadLimiter,
  sensitiveLimiter,
  wifighterLimiter,
  sanitizeBody,
  globalErrorHandler,
  helmet,
  verifyLimiter,
} = require('./middleware/security');

const app        = express();
const httpServer = http.createServer(app);

// ── Allowed origins ────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  'http://localhost:8081',
  'http://localhost:3000',
  'http://localhost:19006',
  // Extra origins for local-network or self-hosted setups, comma separated:
  //   EXTRA_ALLOWED_ORIGINS=https://staging.example.com,https://my-obi.example
  ...(process.env.EXTRA_ALLOWED_ORIGINS || '')
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean),
  'https://obi.lat',
  'https://www.obi.lat',
  // http variants: obi.lat 308-redirects to https, but a PWA that was
  // installed/cached while on http keeps sending Origin: http://obi.lat and
  // gets every API call CORS-blocked (seen in prod logs breaking the public
  // browse). Allowing the http origin keeps those sessions working; the API
  // itself is always https, so responses stay encrypted in transit.
  'http://obi.lat',
  'http://www.obi.lat',
  'https://live-origin.obi.lat',   // the isolated game player submits scores from here
  'https://test.obi.lat',          // admin-only staging frontend (static, proxies API calls here)
];

const corsOptions = {
  origin: (origin, callback) => {
    // Allow requests with no origin (mobile apps, curl, Postman)
    if (!origin) return callback(null, true);
    if (ALLOWED_ORIGINS.includes(origin)) return callback(null, true);
    callback(new Error(`CORS: origin ${origin} not allowed`));
  },
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  // X-Invite-Key is required by the soft-launch invite gate
  // middleware. Browsers issue a CORS preflight for any request
  // carrying a custom header — leaving X-Invite-Key out here causes
  // every API call from the patched frontend fetch to fail with
  // "access control checks" before it reaches the server.
  allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Invite-Key'],
  credentials: true,
};

// ── Socket.IO ──────────────────────────────────────────────────────────────
const io = new Server(httpServer, {
  cors: {
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST'],
  },
  // engine.io's default (true) destroys any non-socket.io upgrade socket ~1s
  // after arrival — it would race the Lab terminal proxy's async admin check
  // (ws/term-proxy.js). That proxy now owns unknown-upgrade hygiene instead.
  destroyUpgrade: false,
});

require('./ws/term-proxy').attach(httpServer);   // wss /api/lab/term → mini relay pi pty

const userSockets = new Map();

// Invite gating now lives at signup only (routes/auth.js) — NOT as a blanket
// lock — so public browsing needs no key. Socket actions authenticate via the
// `authenticate` event (JWT); an anonymous socket can connect for public
// live/read streams but can't perform authenticated actions.

const { registerLiveHandlers } = require('./sockets/live');

io.on('connection', (socket) => {
  socket.on('authenticate', (token) => {
    try {
      const decoded = jwt.verify(token, process.env.JWT_SECRET);
      socket.userId = decoded.userId;
      userSockets.set(decoded.userId, socket.id);
      // Also join a per-user room so out-of-band pushes (e.g. the Lab's async
      // video delivery) reach ALL of a user's tabs/devices, not just the last
      // socket that authenticated.
      socket.join('user:' + decoded.userId);
      // Don't log usernames in production
    } catch {
      socket.disconnect();
    }
  });

  // Live broadcast rooms: chat, hearts, viewer count (src/sockets/live.js).
  registerLiveHandlers(io, socket);

  socket.on('disconnect', () => {
    if (socket.userId) userSockets.delete(socket.userId);
  });
});

app.set('io', io);
app.set('userSockets', userSockets);

// ── Core middleware ────────────────────────────────────────────────────────
// IP anonymization runs FIRST so every downstream consumer —
// rate limiters, audit logs, login-attempt logs, error handlers —
// only ever sees the hashed value of req.ip, never the raw client
// address. Daily-rotating HMAC; see middleware/anonymize-ip.js.
const { anonymizeIp } = require('./middleware/anonymize-ip');
app.use(anonymizeIp);

app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' }, // needed for media
  contentSecurityPolicy: false, // handled at nginx level in prod
}));
app.use(cors(corsOptions));
app.options('*', cors(corsOptions));
app.use(express.json({ limit: '10mb' }));
app.use(sanitizeBody);   // sanitize all string inputs
app.use(apiLimiter);     // global rate limit

// ── Translation schema bootstrap ──────────────────────────────────────────
// Adds the translations cache table + per-language columns on the
// content tables. Idempotent so safe to run on every boot.
(async () => {
  const { query } = require('./db');
  try {
    await query(`
      CREATE TABLE IF NOT EXISTS translations (
        content_hash    CHAR(64) NOT NULL,
        source_lang     VARCHAR(8) NOT NULL,
        target_lang     VARCHAR(8) NOT NULL,
        translated_text TEXT NOT NULL,
        created_at      TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (content_hash, source_lang, target_lang)
      )
    `);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS preferred_language VARCHAR(8) DEFAULT 'en'`);
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS caption_lang VARCHAR(8)`);
    await query(`ALTER TABLE comments ADD COLUMN IF NOT EXISTS content_lang VARCHAR(8)`);
    await query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS content_lang VARCHAR(8)`);

    // Admin / moderation columns. Admins can hard-delete only for
    // CSAM / terror / animal-abuse (recorded as admin_takedown_reason
    // and reflected in the existing deleted_at column). For everything
    // else they can force visibility = 'followers' (admin_restricted)
    // or shadow-ban the user from search / discovery (discoverable =
    // FALSE). Direct profile fetches by exact username still work.
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN DEFAULT FALSE`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS discoverable BOOLEAN DEFAULT TRUE`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shadow_banned_at TIMESTAMPTZ`);
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS shadow_banned_reason TEXT`);
    // system_account marks true platform/system accounts (distinct from
    // is_admin, which merely grants admin-tool access to real creators).
    // Invisibility logic keys off system_account so an admin-enabled
    // creator account is NOT hidden. Idempotent + backfill the flag.
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS system_account BOOLEAN DEFAULT FALSE`);
    await query(`UPDATE users SET system_account = TRUE WHERE username = 'obiadminobi'`);
    // Adam 1.3: private, owner-only — no public profile/search/follow/DM-open.
    // Reuses the same system_account invisibility rules as admin accounts
    // (lines below); NOT is_admin (that only grants admin-tool access).
    await query(`UPDATE users SET system_account = TRUE WHERE username = 'adam'`);
    // Admin accounts are system accounts and must be invisible to
    // regular users — pin discoverable=FALSE so they drop out of
    // search / suggested / explore / channels lineup. Idempotent.
    await query(`UPDATE users SET discoverable = FALSE WHERE system_account = TRUE AND discoverable = TRUE`);
    // Purge any pre-existing follows that target an admin. Before
    // the admin-invisibility rules landed bots (and possibly real
    // users) could follow the admin — that'd keep leaking the
    // account's existence via follower counts. Idempotent.
    // (The matching channel_lineup purge lives in routes/channels.js
    // so it runs after that table's CREATE IF NOT EXISTS.)
    await query(`DELETE FROM follows WHERE following_id IN (SELECT id FROM users WHERE system_account = TRUE)`);

    // ── Blocks ─────────────────────────────────────────────────────────────
    // (blocker_id, blocked_id) — directional. Mutual block = two rows.
    // When blocker_id blocks blocked_id: blocker keeps profile-shell
    // access to the blocked user but cannot see content; blocked
    // user loses access to the blocker entirely (treats blocker as
    // discoverable=FALSE bidirectionally for everything *except* the
    // blocker's view of the blocked profile shell).
    await query(`
      CREATE TABLE IF NOT EXISTS blocks (
        blocker_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        blocked_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (blocker_id, blocked_id),
        CHECK (blocker_id <> blocked_id)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS blocks_blocked_idx ON blocks (blocked_id)`);

    // ── Internal email (@obi.lat ↔ @obi.lat) ──────────────────────────────
    // Two-table model so each user owns their own folder/read state
    // without copying the body. emails = the immutable message;
    // email_folders = per-user placement (inbox/sent/spam/trash) and
    // read tracking. Cascade-deleting either user yanks both their
    // copies of any email they participated in.
    //
    // subject_color lets the inbox UI render certain subjects in
    // distinctive colors (e.g. reports come in as red so the admin's
    // eye lands on them first). Plain emails leave this NULL and the
    // inbox renders the default text color.
    await query(`
      CREATE TABLE IF NOT EXISTS emails (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        sender_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        recipient_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        subject      TEXT NOT NULL,
        body         TEXT NOT NULL DEFAULT '',
        subject_color TEXT,
        created_at   TIMESTAMPTZ DEFAULT NOW()
      )
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS email_folders (
        email_id  UUID NOT NULL REFERENCES emails(id) ON DELETE CASCADE,
        user_id   UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        folder    TEXT NOT NULL CHECK (folder IN ('inbox', 'sent', 'spam', 'trash')),
        read_at   TIMESTAMPTZ,
        moved_at  TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (email_id, user_id)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS email_folders_user_folder_idx
                 ON email_folders (user_id, folder, moved_at DESC)`);

    // ── Reports ────────────────────────────────────────────────────────────
    // A report ties a reporter to either a user or a post (broadcasts
    // are posts at the DB level). Stays open until an admin marks it
    // resolved or dismissed. We don't ENFORCE a foreign key on
    // target_id because target_type tells us which table — Postgres
    // doesn't support polymorphic FKs cleanly.
    await query(`
      CREATE TABLE IF NOT EXISTS reports (
        id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        reporter_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK (target_type IN ('user', 'post')),
        target_id   UUID NOT NULL,
        reason      TEXT NOT NULL,
        details     TEXT,
        status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'dismissed')),
        created_at  TIMESTAMPTZ DEFAULT NOW(),
        resolved_at TIMESTAMPTZ
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS reports_status_idx ON reports (status, created_at DESC)`);
    await query(`CREATE INDEX IF NOT EXISTS reports_target_idx ON reports (target_type, target_id)`);
    // One open report per (reporter, target) — re-reporting flips to
    // 'open' if previously resolved/dismissed but doesn't multiply.
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS reports_open_unique
                 ON reports (reporter_id, target_type, target_id)
                 WHERE status = 'open'`);

    // ── Follow approval ────────────────────────────────────────────────────
    // When a user flips requires_follow_approval=TRUE, new follow
    // attempts get parked in follow_requests instead of dropping
    // straight into follows. Approving moves the row over;
    // rejecting deletes it. Flipping the flag back to FALSE
    // auto-approves all pending rows so we don't strand requesters.
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS requires_follow_approval BOOLEAN DEFAULT FALSE`);
    // Per-user consent for Adam (the platform AI, @adam) to follow you.
    // Opt-IN: default FALSE, so Adam follows nobody who hasn't chosen to let
    // him. Enforced in adam/actions.follow().
    await query(`ALTER TABLE users ADD COLUMN IF NOT EXISTS allow_adam_follow BOOLEAN DEFAULT FALSE`);
    // Image attachments in DMs. media_url is the /api/media path of the
    // image (encrypted at rest like the text body). A message may have text,
    // an image, or both.
    await query(`ALTER TABLE messages ADD COLUMN IF NOT EXISTS media_url TEXT`);
    await query(`
      CREATE TABLE IF NOT EXISTS follow_requests (
        requester_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        target_id    UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        PRIMARY KEY (requester_id, target_id),
        CHECK (requester_id <> target_id)
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS follow_requests_target_idx ON follow_requests (target_id)`);
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS admin_restricted_at TIMESTAMPTZ`);
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS admin_takedown_reason TEXT`);

    // WiFighter decisions — every user-initiated action against an
    // alleged-thief post (take_down / followers_only / leave_up) goes
    // here. take_down is auto-executed and recorded with status
    // 'executed'; the others are 'pending' until an admin reviews the
    // emailed request. The unique pair index stops the same reporter
    // from re-deciding on the same match.
    await query(`
      CREATE TABLE IF NOT EXISTS wifighter_actions (
        id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        original_post_id  UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        matched_post_id   UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        reporter_id       UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        thief_id          UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        distance          INTEGER NOT NULL,
        action            TEXT NOT NULL CHECK (action IN ('leave_up','followers_only','take_down')),
        status            TEXT NOT NULL CHECK (status IN ('pending','executed','dismissed')),
        created_at        TIMESTAMPTZ DEFAULT NOW(),
        resolved_at       TIMESTAMPTZ
      )
    `);
    await query(`CREATE UNIQUE INDEX IF NOT EXISTS wifighter_pair_unique
                 ON wifighter_actions (original_post_id, matched_post_id)`);
    await query(`CREATE INDEX IF NOT EXISTS wifighter_status_idx
                 ON wifighter_actions (status, created_at DESC)`);

    // Revert migration: the dismiss + report_theft actions and the
    // note column were briefly introduced for a UI path that was
    // intentionally removed (thieves shouldn't have any way to act
    // against older posts, even non-destructively). Clean them up
    // on boot so the schema matches the code. Delete any artifact
    // rows BEFORE tightening the CHECK so re-narrowing doesn't fail
    // a constraint validation pass.
    await query(`DELETE FROM wifighter_actions WHERE action IN ('dismiss','report_theft')`);
    await query(`
      DO $$ BEGIN
        ALTER TABLE wifighter_actions DROP CONSTRAINT IF EXISTS wifighter_actions_action_check;
        ALTER TABLE wifighter_actions ADD CONSTRAINT wifighter_actions_action_check
          CHECK (action IN ('leave_up','followers_only','take_down'));
      END $$;
    `);
    await query(`ALTER TABLE wifighter_actions DROP COLUMN IF EXISTS note`);

    // Multi-region pHash variants. Stored alongside the primary
    // phash_image (which stays the full-image hash for cert / verify
    // compat). variants[0] === phash_image; variants[1..] are center
    // crops at 80% and 60%. WiFighter matching scans every pair across
    // both sides so the "screenshot with bars" bypass — where the
    // borders push the full-image hash past threshold — still hits
    // because the cropped variants strip the borders.
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS phash_image_variants TEXT[]`);

    // Appeals filed by post owners after their content was taken
    // down by WiFighter. One row per appeal; resolved_at is set when
    // an admin acts on it (lift takedown or deny). Throttled to one
    // open appeal per (post, appellant) pair at the route layer.
    await query(`
      CREATE TABLE IF NOT EXISTS wifighter_appeals (
        id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        post_id       UUID NOT NULL REFERENCES posts(id) ON DELETE CASCADE,
        appellant_id  UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        message       TEXT NOT NULL,
        created_at    TIMESTAMPTZ DEFAULT NOW(),
        resolved_at   TIMESTAMPTZ,
        resolution    TEXT
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS wifighter_appeals_open_idx
                 ON wifighter_appeals (post_id, appellant_id)
                 WHERE resolved_at IS NULL`);

    // Tiny KV for nightly-scheduler state. Lets a restart within the
    // same day skip re-running the scan (the in-memory lastRunDate
    // gets cleared on every boot, so without this the scheduler would
    // fire-on-start regardless of whether today's scan already ran).
    await query(`
      CREATE TABLE IF NOT EXISTS wifighter_meta (
        k          TEXT PRIMARY KEY,
        v          TEXT NOT NULL,
        updated_at TIMESTAMPTZ DEFAULT NOW()
      )
    `);

    // Soft-launch waitlist. When MAX_USER_SIGNUPS is reached, would-be
    // users leave a personal email here; we notify them (waitlist-notify.js)
    // when slots open. The address is stored ENCRYPTED (email_enc, AES-256-
    // GCM via crypto.js — reversible so we can email them) and never in
    // plaintext. email_hash is a keyed blind index (HMAC) used ONLY to dedup
    // behind the UNIQUE constraint without comparing plaintext. A raw DB leak
    // exposes two unreadable blobs per row. See [[project-privacy-encryption]].
    await query(`
      CREATE TABLE IF NOT EXISTS waitlist (
        id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        email_enc    TEXT NOT NULL,
        email_hash   TEXT NOT NULL UNIQUE,
        created_at   TIMESTAMPTZ DEFAULT NOW(),
        notified_at  TIMESTAMPTZ,
        converted_at TIMESTAMPTZ
      )
    `);
    await query(`CREATE INDEX IF NOT EXISTS waitlist_created_idx ON waitlist (created_at)`);

    // Stored byte size of the post's primary media (transcoded MP4 for
    // videos, sum of track AAC files for albums). Used to enforce the
    // per-channel 10 GB stream cap when curating the broadcast
    // playlist (no per-upload cap — that's a multer setting).
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS media_bytes BIGINT`);

    // Layer 1 content protection — perceptual hashes populated at
    // upload time by services/phash-service. Indexed for exact-match
    // dedupe / known-bad lookups. Same statements live in
    // backend/db/migrations/001_add_phash_columns.sql for ops use.
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS phash_image VARCHAR(32)`);
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS phash_video VARCHAR(64)`);
    await query(`CREATE INDEX IF NOT EXISTS idx_posts_phash_image ON posts(phash_image) WHERE phash_image IS NOT NULL`);
    await query(`CREATE INDEX IF NOT EXISTS idx_posts_phash_video ON posts(phash_video) WHERE phash_video IS NOT NULL`);

    // Per-post Layer 2 toggle. Defaults to TRUE: every new post is
    // watermarked unless the poster (or an admin) opts out. The
    // media-delivery handler checks this before calling the
    // watermark sidecar; FALSE means "serve the original byte-for-
    // byte to every viewer". Useful for posts the user explicitly
    // wants to release as-is (public domain submissions, raw assets
    // intended for download).
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS watermark_enabled BOOLEAN DEFAULT TRUE`);

    // Per-post "let other people download this broadcast" switch.
    // Defaults FALSE: the OWNER can always download their own video
    // (the whole point of the feature — grab your upload with the Obi
    // marks baked in instead of screen-recording it), but a NON-owner
    // can only download when the creator has explicitly opted in. The
    // /:id/download route enforces this; the burned-in overlay (handle
    // + visibility + Protected/Fair Use) is identical to what the
    // channel chrome shows on screen.
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS downloads_enabled BOOLEAN DEFAULT FALSE`);

    // Snapshot of the post's visibility prior to its author being
    // shadow-banned. When an admin shadow-bans someone we demote all
    // of their public / obi_only posts to 'followers' so the ban is
    // actually effective; this column lets us put them back exactly
    // where they were if the ban is later lifted.
    await query(`ALTER TABLE posts ADD COLUMN IF NOT EXISTS pre_shadow_ban_visibility TEXT`);

    // Backfill language tags on rows that predate the translation
    // hook. Without this, attachTranslations silently skips them
    // because their lang column is NULL — which from the user's POV
    // looks like "the toggle does nothing for any of the existing
    // content". Detection runs in JS via the heuristic in
    // services/translate.js so we don't have to ship Spanish-aware
    // pattern matching into Postgres.
    const { detectLang } = require('./services/translate');
    const backfill = async (table, textCol, langCol) => {
      const rows = await query(
        `SELECT id, ${textCol} AS text FROM ${table}
         WHERE ${textCol} IS NOT NULL AND ${textCol} <> '' AND ${langCol} IS NULL
         LIMIT 5000`
      );
      let n = 0;
      for (const r of rows.rows) {
        const lang = detectLang(r.text);
        if (!lang) continue;
        await query(`UPDATE ${table} SET ${langCol} = $1 WHERE id = $2`, [lang, r.id]);
        n++;
      }
      if (n > 0) console.log(`✓ backfilled ${langCol} on ${n} rows of ${table}`);
    };
    await backfill('posts', 'caption', 'caption_lang');
    await backfill('comments', 'content', 'content_lang');
    await backfill('messages', 'content', 'content_lang');
  } catch (e) {
    console.error('translation schema bootstrap error:', e.message);
  }
})();

// ── Health check (no version leak) ────────────────────────────────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// ── Public surfaces ───────────────────────────────────────────────────────
// Public certificate/verification pages — shareable, no auth. Mounted here
// (as before) so they sit outside the API auth layer.
app.use('/verify',       verifyLimiter, verifyRoutes);

// NOTE: the blanket invite gate was REMOVED. The invite key is now required
// only at account creation (POST /api/auth/signup). Public content is served
// by visibility-enforcing endpoints (public feed, posts /:id/view,
// /api/media ACL); every private or write endpoint stays behind
// authMiddleware. See routes/auth.js and routes/upload.js.

// ── Routes ─────────────────────────────────────────────────────────────────
// ── Instance metadata (federation discovery) ───────────────────────────────
// Public, secret-free description of this instance so other deployments can
// discover how to verify certificates issued here. Contains no user data and
// no infrastructure details.
app.get('/.well-known/obi-instance.json', (req, res) => {
  res.json({
    software: 'obi',
    version: require('../package.json').version,
    name: process.env.INSTANCE_NAME || 'Obi',
    contact: process.env.INSTANCE_CONTACT || null,
    federation: {
      protocol: 'obi-verify/1',
      verify_base: process.env.PUBLIC_VERIFY_BASE || `${process.env.APP_URL || ''}/verify`,
      accepts: ['certificate-lookup'],
    },
  });
});

app.use('/api/auth',          authRoutes);
app.use('/api/companion',     companion.api);
app.use('/companion',         companion.pages);
app.use('/api/posts',         postLimiter, postRoutes);
app.use('/api/users',         userRoutes);
app.use('/api/follows',       followRoutes);
app.use('/api',               interactionRoutes);
app.use('/api/pdf',           sensitiveLimiter, pdfRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/push',          pushRoutes);
app.use('/api/messages',      messageLimiter, messageRoutes);
app.use('/api/chess',         chessRoutes);
app.use('/api/games',         gamesRoutes);
app.use('/api/live',          liveRoutes);
app.use('/api/upload',        uploadLimiter, uploadRouter);
app.use('/api/media',         uploadRouter);
app.use('/api/linked-accounts', linkedRoutes);
app.use('/api/bulletin', bulletinRoutes);
app.use('/api/channels', channelsRouter);
app.use('/api/admin',    adminRoutes);
app.use('/api/reports',  sensitiveLimiter, reportRoutes);
app.use('/api/emails',   messageLimiter, emailRoutes);
app.use('/api/wifighter', wifighterLimiter, require('./routes/wifighter'));
app.use('/api/lab',      require('./routes/lab'));
app.use('/api/arcade',   require('./routes/arcade'));

// Nightly WiFighter scan — runs once per day after midnight server-local,
// scans posts uploaded in the past 7 days against all originals, fires
// type='wifighter_hit' notifications to creators whose work was matched.
// Dedups against existing notifications; safe on restart.
require('./jobs/wifighter-nightly').startDailyScheduler(app);

// Bunny transcode-status reconciler — bunny_status is otherwise only updated
// lazily when a video is VIEWED post-transcode, so videos that go ready while
// nobody is looking freeze at 'queued'. This polls Bunny for non-terminal
// videos every 5 min (and once on boot, clearing any backlog). See the job.
require('./jobs/bunny-status-sync').startBunnyStatusSync();

// (Public /verify route is mounted earlier — before the invite gate —
// so authenticity-certificate pages stay shareable during soft launch.)

// ── 404 handler ────────────────────────────────────────────────────────────
app.use((req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Global error handler (must be last) ───────────────────────────────────
app.use(globalErrorHandler);

// ── Start ──────────────────────────────────────────────────────────────────
const PORT = process.env.PORT || 3000;
// Bumped from Node's defaults so big file-attachment uploads can finish.
// requestTimeout governs total time from request start to fully read body.
// At ~1 GB over Wi-Fi plus 7z packing, the default 5 minutes is too tight.
httpServer.requestTimeout = 30 * 60 * 1000; // 30 min
httpServer.headersTimeout = 60 * 1000;       // headers must arrive in 60s
httpServer.keepAliveTimeout = 60 * 1000;
httpServer.listen(PORT, () => {
  console.log(`\n🚀 Obi API running on port ${PORT}`);
  console.log(`   Health: http://localhost:${PORT}/health\n`);
});
