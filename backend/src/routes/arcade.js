// Arcade — playable browser games (Doom/UZDoom .pk3s) on Obi.
//
// A creator uploads a .pk3; the backend normalizes its audio for the browser
// engine (services/pk3-normalize — order-preserving), stores it in R2, and
// records an `arcade_games` row. The Games gallery lists them; the player
// (the cross-origin-isolated live-origin.obi.lat/play/?g=<id> surface) fetches
// the pk3 same-origin via a Caddy proxy to GET /:id/pk3.
//
// Publishing is admin-gated for now (only the platform owner ships games), but
// playing/listing public games is open (like the public feed / cert pages), so
// the isolated player origin can fetch without carrying an auth token.

const express = require('express');
const multer = require('multer');
const jwt = require('jsonwebtoken');
const { query } = require('../db');
const authMiddleware = require('../middleware/auth');
const adminMiddleware = require('../middleware/admin');
const { objectStore, R2_KEY_PREFIX, presignUpload, getObjectBuffer, isConfigured } = require('../services/r2');
const { normalizePk3 } = require('../services/pk3-normalize');

const router = express.Router();
const BUCKET = process.env.R2_BUCKET || 'obi-media';
const PLAY_ORIGIN = process.env.ARCADE_PLAY_ORIGIN || 'https://live-origin.obi.lat';

let sharp = null; try { sharp = require('sharp'); } catch (_) {}

// Process a cover / title-card image → webp, preserving the WHOLE graphic
// (fit: inside, no crop) so it reads well both as a small gallery thumb and as
// the player's loading-screen title card. Returns the webp buffer, or null.
async function coverToWebp(buf) {
  if (!sharp) return null;
  try {
    return await sharp(buf).rotate().resize(1280, 720, { fit: 'inside', withoutEnlargement: true }).webp({ quality: 86 }).toBuffer();
  } catch (e) { console.warn('[arcade] cover process:', e.message); return null; }
}

// .pk3s are large; hold in memory for normalize (admin-only, occasional).
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 400 * 1024 * 1024 } });

// --- schema bootstrap (matches the codebase's create-if-not-exists pattern) --
(async () => {
  try {
    await query(`CREATE TABLE IF NOT EXISTS arcade_games (
      id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      creator_id   UUID REFERENCES users(id) ON DELETE CASCADE,
      title        TEXT NOT NULL,
      description  TEXT,
      iwad         TEXT NOT NULL DEFAULT 'freedoom2',   -- freedoom1 | freedoom2
      pk3_key      TEXT NOT NULL,
      pk3_bytes    BIGINT,
      cover_key    TEXT,
      visibility   TEXT NOT NULL DEFAULT 'public',      -- public | obi_only | followers | private
      published    BOOLEAN NOT NULL DEFAULT TRUE,
      play_count   INTEGER NOT NULL DEFAULT 0,
      created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await query(`CREATE INDEX IF NOT EXISTS idx_arcade_created ON arcade_games(created_at DESC)`);
    await query(`CREATE TABLE IF NOT EXISTS arcade_scores (
      id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      game_id           UUID REFERENCES arcade_games(id) ON DELETE CASCADE,
      user_id           UUID REFERENCES users(id) ON DELETE SET NULL,   -- signed-in player
      name              TEXT,                                            -- 3-char arcade name for anon
      score             INTEGER NOT NULL DEFAULT 0,
      survival_seconds  INTEGER NOT NULL DEFAULT 0,
      completion        INTEGER NOT NULL DEFAULT 0,                      -- 0-100
      outcome           TEXT,                                            -- won | died
      created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
    )`);
    await query(`CREATE INDEX IF NOT EXISTS idx_arcade_scores_game ON arcade_scores(game_id, score DESC)`);
  } catch (e) { console.warn('[arcade] table bootstrap:', e.message); }
})();

// Score submission is CLIENT-REPORTED (the game runs sandboxed in the player and
// prints its result to the console) → inherently spoofable; this is a fun
// leaderboard, not a competitive-integrity one. We clamp to sane ranges and
// throttle per-IP to stop flooding, and sign the "who" (member identity) so at
// least attribution can't be forged.
function clampInt(v, lo, hi) { v = parseInt(v, 10); if (!Number.isFinite(v)) return lo; return Math.max(lo, Math.min(hi, v)); }
const scoreHits = new Map();
function scoreThrottled(ip) {
  const now = Date.now(), win = 60000;
  const arr = (scoreHits.get(ip) || []).filter((t) => now - t < win);
  arr.push(now); scoreHits.set(ip, arr);
  if (scoreHits.size > 5000) scoreHits.clear();
  return arr.length > 30;   // > 30 submissions / minute / IP
}

function toPublic(g) {
  return {
    id: g.id,
    title: g.title,
    description: g.description || '',
    iwad: g.iwad,
    coverUrl: g.cover_key ? `/api/media/${g.cover_key}` : null,
    creator: g.username ? { username: g.username, displayName: g.display_name || g.username } : null,
    playCount: g.play_count || 0,
    bytes: g.pk3_bytes != null ? Number(g.pk3_bytes) : null,
    // Changes only when the .pk3 is swapped (keys are unique per file); the
    // player appends it as ?v= so a replaced game busts the browser/CDN cache.
    pk3Version: g.pk3_key ? String(g.pk3_key).split('/').pop().replace(/\.pk3$/i, '') : null,
    createdAt: g.created_at,
    playUrl: `${PLAY_ORIGIN}/play/?g=${g.id}`,
  };
}

// LIST — published public games (gallery). Open (no auth).
router.get('/', async (req, res) => {
  try {
    const r = await query(
      `SELECT g.*, u.username, u.display_name
         FROM arcade_games g JOIN users u ON u.id = g.creator_id
        WHERE g.published = TRUE AND g.visibility = 'public'
        ORDER BY g.created_at DESC LIMIT 200`);
    res.json({ games: r.rows.map(toPublic) });
  } catch (e) { console.warn('[arcade] list:', e.message); res.status(500).json({ error: 'list failed' }); }
});

// Cover → data URI, cached by cover_key. The player (a cross-origin-isolated
// origin) can't easily load the cover cross-origin under COEP, so the meta
// response inlines it as a same-origin data URI for the loading-screen title
// card. Keyed by cover_key, so a PATCH (which mints a new key) auto-refreshes.
const COVER_URI_CACHE = new Map();
async function coverDataUri(key) {
  const hit = COVER_URI_CACHE.get(key);
  if (hit) return hit;
  const buf = await getObjectBuffer(key);
  const uri = `data:image/webp;base64,${buf.toString('base64')}`;
  if (COVER_URI_CACHE.size > 100) COVER_URI_CACHE.delete(COVER_URI_CACHE.keys().next().value);
  COVER_URI_CACHE.set(key, uri);
  return uri;
}

// META — one game (used by the player to learn its IWAD + title card, and by
// the detail page).
router.get('/:id', async (req, res) => {
  try {
    const r = await query(
      `SELECT g.*, u.username, u.display_name FROM arcade_games g JOIN users u ON u.id = g.creator_id WHERE g.id = $1`,
      [req.params.id]);
    if (!r.rows.length) return res.status(404).json({ error: 'not found' });
    const g = r.rows[0];
    if (!(g.published && g.visibility === 'public')) return res.status(403).json({ error: 'not available' });
    const game = toPublic(g);
    if (g.cover_key) { try { game.coverDataUri = await coverDataUri(g.cover_key); } catch (_) {} }
    res.json({ game });
  } catch (e) { res.status(500).json({ error: 'get failed' }); }
});

// STREAM the pk3 — what the isolated player fetches (via the live-origin proxy).
router.get('/:id/pk3', async (req, res) => {
  try {
    const r = await query(`SELECT id, pk3_key, pk3_bytes, published, visibility FROM arcade_games WHERE id = $1`, [req.params.id]);
    if (!r.rows.length) return res.status(404).end();
    const g = r.rows[0];
    if (!(g.published && g.visibility === 'public')) return res.status(403).end();
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    if (g.pk3_bytes) res.setHeader('Content-Length', String(g.pk3_bytes));
    query(`UPDATE arcade_games SET play_count = play_count + 1 WHERE id = $1`, [g.id]).catch(() => {});
    const stream = await objectStore.getObject(BUCKET, g.pk3_key);
    stream.on('error', () => { try { res.destroy(); } catch (_) {} });
    stream.pipe(res);
  } catch (e) { console.warn('[arcade] pk3:', e.message); res.status(500).end(); }
});

// SCORE TOKEN — a signed-in player asks the app for a short-lived token that
// identifies them to the (cross-origin) player, so a submitted score can be
// attributed to their username without exposing their real session token.
router.post('/:id/score-token', authMiddleware, async (req, res) => {
  try {
    const u = await query(`SELECT username FROM users WHERE id = $1`, [req.user.userId]);
    if (!u.rows.length) return res.status(404).json({ error: 'no user' });
    const token = jwt.sign(
      { p: 'arcade_score', g: req.params.id, uid: req.user.userId, un: u.rows[0].username },
      process.env.JWT_SECRET, { expiresIn: '3h' });
    res.json({ token });
  } catch (e) { res.status(500).json({ error: 'token failed' }); }
});

// SUBMIT a score. Public — the player POSTs the parsed game result. A signed-in
// run carries the score-token (→ username); an anonymous run carries a 3-char name.
router.post('/:id/score', express.json(), async (req, res) => {
  try {
    if (scoreThrottled(req.ip)) return res.status(429).json({ error: 'slow down' });
    const gid = req.params.id;
    const g = await query(`SELECT id FROM arcade_games WHERE id = $1 AND published = TRUE AND visibility = 'public'`, [gid]);
    if (!g.rows.length) return res.status(404).json({ error: 'not found' });

    const score = clampInt(req.body.score, 0, 100000000);
    const time = clampInt(req.body.time, 0, 86400);
    const completion = clampInt(req.body.completion, 0, 100);
    const outcome = req.body.outcome === 'won' ? 'won' : 'died';

    let userId = null, name = null;
    if (req.body.token) {
      try { const d = jwt.verify(req.body.token, process.env.JWT_SECRET); if (d.p === 'arcade_score' && d.g === gid) userId = d.uid; } catch (_) {}
    }
    if (!userId) name = (String(req.body.name || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3)) || 'AAA';

    const ins = await query(
      `INSERT INTO arcade_scores (game_id, user_id, name, score, survival_seconds, completion, outcome)
       VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
      [gid, userId, name, score, time, completion, outcome]);
    const rank = await query(`SELECT COUNT(*) + 1 AS r FROM arcade_scores WHERE game_id = $1 AND score > $2`, [gid, score]);
    res.json({ ok: true, id: ins.rows[0].id, rank: Number(rank.rows[0].r) });
  } catch (e) { console.error('[arcade] score:', e); res.status(500).json({ error: 'submit failed' }); }
});

// TOP scores for a game (public leaderboard).
router.get('/:id/scores', async (req, res) => {
  try {
    const r = await query(
      `SELECT s.score, s.survival_seconds, s.completion, s.outcome,
              COALESCE(u.username, s.name) AS name, (u.id IS NOT NULL) AS is_member
         FROM arcade_scores s LEFT JOIN users u ON u.id = s.user_id
        WHERE s.game_id = $1
        ORDER BY s.score DESC, s.survival_seconds DESC
        LIMIT 25`, [req.params.id]);
    res.json({ scores: r.rows.map((x, i) => ({ rank: i + 1, name: x.name, score: x.score, time: x.survival_seconds, completion: x.completion, outcome: x.outcome, isMember: x.is_member })) });
  } catch (e) { res.status(500).json({ error: 'scores failed' }); }
});

// PUBLISH — admin-only upload. Normalizes the pk3 (audio → web-safe, order
// preserved), stores it + optional cover in R2, inserts the row.
router.post('/', authMiddleware, adminMiddleware, upload.fields([{ name: 'pk3', maxCount: 1 }, { name: 'cover', maxCount: 1 }]), async (req, res) => {
  try {
    const pk3File = req.files?.pk3?.[0];
    if (!pk3File) return res.status(400).json({ error: 'pk3 file required' });
    const title = (req.body.title || '').trim();
    if (!title) return res.status(400).json({ error: 'title required' });
    const iwad = req.body.iwad === 'freedoom1' ? 'freedoom1' : 'freedoom2';
    const visibility = ['public', 'obi_only', 'followers', 'private'].includes(req.body.visibility) ? req.body.visibility : 'public';

    const { buffer, report } = await normalizePk3(pk3File.buffer, { verify: true });
    const base = `arcade/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pk3Key = `${R2_KEY_PREFIX}${base}.pk3`;
    await objectStore.putObject(BUCKET, pk3Key, buffer, buffer.length, { 'Content-Type': 'application/octet-stream' });

    let coverKey = null;
    const coverFile = req.files?.cover?.[0];
    if (coverFile && sharp) {
      try {
        const webp = await sharp(coverFile.buffer).resize(640, 360, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
        coverKey = `${R2_KEY_PREFIX}${base}-cover.webp`;
        await objectStore.putObject(BUCKET, coverKey, webp, webp.length, { 'Content-Type': 'image/webp' });
      } catch (e) { console.warn('[arcade] cover:', e.message); }
    }

    const ins = await query(
      `INSERT INTO arcade_games (creator_id, title, description, iwad, pk3_key, pk3_bytes, cover_key, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.user.userId, title, (req.body.description || '').trim() || null, iwad, pk3Key, buffer.length, coverKey, visibility]);
    res.json({ id: ins.rows[0].id, normalized: report.converted.length, playUrl: `${PLAY_ORIGIN}/play/?g=${ins.rows[0].id}` });
  } catch (e) { console.error('[arcade] upload:', e); res.status(500).json({ error: 'upload failed: ' + e.message }); }
});

// PRESIGN — admin. Mint a direct-to-R2 PUT URL for the raw pk3 so a big game
// uploads straight to R2 (bypassing the Cloudflare tunnel's size cap), the way
// channel video does. Returns { uploadUrl, key }.
router.post('/presign', authMiddleware, adminMiddleware, express.json(), async (req, res) => {
  try {
    if (!isConfigured) return res.status(503).json({ error: 'direct upload not configured' });
    const ext = req.body?.kind === 'cover' ? 'png' : 'pk3';
    const contentType = req.body?.kind === 'cover' ? (req.body.contentType || 'image/png') : 'application/octet-stream';
    const { uploadUrl, key } = await presignUpload({ contentType, ext });
    res.json({ uploadUrl, key });
  } catch (e) { console.error('[arcade] presign:', e); res.status(500).json({ error: 'presign failed' }); }
});

// FINALIZE — admin. The raw pk3 was PUT to R2 at rawKey; fetch it, normalize
// (audio → web-safe, order preserved), store the web-safe copy, insert the row.
router.post('/finalize', authMiddleware, adminMiddleware, express.json(), async (req, res) => {
  try {
    const { rawKey, title, iwad, description, visibility, coverKey } = req.body || {};
    if (!rawKey || !String(title || '').trim()) return res.status(400).json({ error: 'rawKey + title required' });
    const raw = await getObjectBuffer(rawKey);
    const { buffer, report } = await normalizePk3(raw, { verify: true });
    const b = `arcade/${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const pk3Key = `${R2_KEY_PREFIX}${b}.pk3`;
    await objectStore.putObject(BUCKET, pk3Key, buffer, buffer.length, { 'Content-Type': 'application/octet-stream' });

    let cover = null;
    if (coverKey && sharp) {
      try {
        const cbuf = await getObjectBuffer(coverKey);
        const webp = await sharp(cbuf).resize(640, 360, { fit: 'cover' }).webp({ quality: 82 }).toBuffer();
        cover = `${R2_KEY_PREFIX}${b}-cover.webp`;
        await objectStore.putObject(BUCKET, cover, webp, webp.length, { 'Content-Type': 'image/webp' });
      } catch (e) { console.warn('[arcade] cover:', e.message); }
    }
    const iw = iwad === 'freedoom1' ? 'freedoom1' : 'freedoom2';
    const vis = ['public', 'obi_only', 'followers', 'private'].includes(visibility) ? visibility : 'public';
    const ins = await query(
      `INSERT INTO arcade_games (creator_id, title, description, iwad, pk3_key, pk3_bytes, cover_key, visibility)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
      [req.user.userId, String(title).trim(), (description || '').trim() || null, iw, pk3Key, buffer.length, cover, vis]);
    res.json({ id: ins.rows[0].id, normalized: report.converted.length, playUrl: `${PLAY_ORIGIN}/play/?g=${ins.rows[0].id}` });
  } catch (e) { console.error('[arcade] finalize:', e); res.status(500).json({ error: 'finalize failed: ' + e.message }); }
});

// EDIT — admin. Update a game's info and/or replace its title card. Text
// fields are optional (only provided ones change). `coverKey` is a raw R2 key
// from a presigned 'cover' upload; it's fetched, processed to webp, and set as
// the new cover_key (a fresh key each time → cache-busts the title card).
router.patch('/:id', authMiddleware, adminMiddleware, express.json(), async (req, res) => {
  try {
    const { title, description, iwad, visibility, coverKey, pk3RawKey } = req.body || {};
    const existing = await query(`SELECT id FROM arcade_games WHERE id = $1`, [req.params.id]);
    if (!existing.rows.length) return res.status(404).json({ error: 'not found' });

    const sets = [];
    const vals = [];
    let i = 1;
    if (title != null && String(title).trim()) { sets.push(`title = $${i++}`); vals.push(String(title).trim()); }
    if (description !== undefined) { sets.push(`description = $${i++}`); vals.push(String(description || '').trim() || null); }
    if (iwad != null) { sets.push(`iwad = $${i++}`); vals.push(iwad === 'freedoom1' ? 'freedoom1' : 'freedoom2'); }
    if (visibility != null && ['public', 'obi_only', 'followers', 'private'].includes(visibility)) { sets.push(`visibility = $${i++}`); vals.push(visibility); }
    if (coverKey) {
      const raw = await getObjectBuffer(coverKey);
      const webp = await coverToWebp(raw);
      if (!webp) return res.status(400).json({ error: 'could not process cover image' });
      const newKey = `${R2_KEY_PREFIX}arcade/${Date.now()}-${Math.random().toString(36).slice(2, 8)}-cover.webp`;
      await objectStore.putObject(BUCKET, newKey, webp, webp.length, { 'Content-Type': 'image/webp' });
      sets.push(`cover_key = $${i++}`); vals.push(newKey);
    }
    if (pk3RawKey) {
      // Swap the game file: fetch the freshly-uploaded raw .pk3, normalize its
      // audio (order-preserving), store a new web-safe copy, and point the game
      // at it. The new key changes pk3Version → players cache-bust to the update.
      const raw = await getObjectBuffer(pk3RawKey);
      const { buffer } = await normalizePk3(raw, { verify: true });
      const newPk3Key = `${R2_KEY_PREFIX}arcade/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.pk3`;
      await objectStore.putObject(BUCKET, newPk3Key, buffer, buffer.length, { 'Content-Type': 'application/octet-stream' });
      sets.push(`pk3_key = $${i++}`); vals.push(newPk3Key);
      sets.push(`pk3_bytes = $${i++}`); vals.push(buffer.length);
    }
    if (!sets.length) return res.status(400).json({ error: 'nothing to update' });
    sets.push(`updated_at = now()`);
    vals.push(req.params.id);
    await query(`UPDATE arcade_games SET ${sets.join(', ')} WHERE id = $${i}`, vals);

    const updated = await query(
      `SELECT g.*, u.username, u.display_name FROM arcade_games g JOIN users u ON u.id = g.creator_id WHERE g.id = $1`,
      [req.params.id]);
    res.json({ game: toPublic(updated.rows[0]) });
  } catch (e) { console.error('[arcade] patch:', e); res.status(500).json({ error: 'update failed: ' + e.message }); }
});

// DELETE — admin
router.delete('/:id', authMiddleware, adminMiddleware, async (req, res) => {
  try { await query(`DELETE FROM arcade_games WHERE id = $1`, [req.params.id]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: 'delete failed' }); }
});

module.exports = router;
