// Bunny transcode-status reconciler.
//
// Why this exists: bunny_status has exactly one writer in the request path —
// the lazy, on-read update inside GET /:id/stream-url (routes/posts.js). That
// only advances queued→ready if someone VIEWS the video after Bunny finishes
// transcoding. There is no Bunny webhook. So a video that goes ready while
// nobody is looking (or is only opened mid-transcode) freezes at 'queued' in
// our DB forever, even though Bunny has it ready — phantom "processing"
// spinners and anything gated on bunny_status misbehaves.
//
// This job closes that gap: every POLL_INTERVAL_MS it asks Bunny the true
// state of each video still in a NON-terminal status and corrects the row.
// 'ready' and 'failed' are terminal (mapState: 4=ready, 5/6=failed "won't
// recover"), so they're excluded — the working set is only genuinely-pending
// uploads, which keeps steady-state cost near zero. The fire-on-start tick
// also clears any existing backlog on the first run after a deploy, so this
// is both the one-shot reconcile and the permanent backstop.
//
// Scope: Bunny only. Cloudflare Stream (stream_status) has the same lazy-sync
// shape, but it's the frozen legacy provider we're migrating off — no new CF
// uploads — so it isn't worth polling.

const { query } = require('../db');
const bunny = require('../services/bunny');
// Router module also exports preGenerateDownload (attached as a property). No
// import cycle: posts.js never requires this job. Used to warm the watermarked
// download cache the moment a video flips to ready.
const { preGenerateDownload } = require('../routes/posts');

const POLL_INTERVAL_MS = 5 * 60 * 1000; // 5 min — matches wifighter-nightly cadence
const BATCH_LIMIT = 100;                // cap work per tick (far above real pending counts)
const FIRST_RUN_DELAY_MS = 8000;        // let the server finish booting before the first sweep

// Reconcile every Bunny video stuck in a non-terminal status against Bunny's
// own truth. Each row is independent: one video's transient API error must not
// abort the sweep, so failures are logged and retried on the next tick.
async function reconcileOnce() {
  if (!bunny.isConfigured) return 0;

  let rows;
  try {
    const r = await query(
      `SELECT id, bunny_uid, bunny_status, duration_seconds
         FROM posts
        WHERE bunny_uid IS NOT NULL
          AND deleted_at IS NULL
          AND (bunny_status IS NULL OR bunny_status NOT IN ('ready', 'failed'))
        ORDER BY created_at ASC
        LIMIT $1`,
      [BATCH_LIMIT],
    );
    rows = r.rows;
  } catch (e) {
    console.warn('[bunny-sync] pending-query failed:', e.message);
    return 0;
  }
  if (!rows.length) return 0;

  let changed = 0;
  for (const p of rows) {
    try {
      const v = await bunny.getVideo(p.bunny_uid);
      const state = v?.status?.state;
      if (!state) continue;

      if (state !== p.bunny_status) {
        await query('UPDATE posts SET bunny_status = $1 WHERE id = $2', [state, p.id]);
        changed++;
        // Newly ready (the row was non-ready coming in) → warm the default-accent
        // watermarked download in the background, mirroring the /stream-url
        // ready branch, so this video's first ⤓ tap is an instant cache hit even
        // though no one viewed it post-transcode. Fire-and-forget, best-effort.
        if (state === 'ready' && v.readyToStream) {
          preGenerateDownload(p.id).catch(() => {});
        }
      }
      // Backfill duration the moment a video goes ready (null at upload for
      // stream videos) — mirrors the /stream-url ready branch so the client
      // can gate the CRT frame without waiting for a view.
      if (v.readyToStream && state === 'ready' && v.duration && v.duration !== p.duration_seconds) {
        await query('UPDATE posts SET duration_seconds = $1 WHERE id = $2', [v.duration, p.id]);
      }
    } catch (e) {
      // Transient Bunny/API/DB error — leave the row as-is and retry next tick.
      console.warn(`[bunny-sync] reconcile failed for ${p.id}: ${e.message}`);
    }
  }
  if (changed) console.log(`[bunny-sync] reconciled ${changed}/${rows.length} pending video(s)`);
  return changed;
}

function startBunnyStatusSync() {
  if (!bunny.isConfigured) {
    console.log('[bunny-sync] Bunny not configured — status sync disabled');
    return;
  }
  const tick = () => reconcileOnce().catch((e) => console.error('[bunny-sync] tick error:', e));
  // Fire-on-start clears any backlog left by the lazy-only sync; the interval
  // keeps future uploads honest. Both are safe to overlap-skip: a tick that
  // finds nothing pending is a single cheap query.
  setTimeout(tick, FIRST_RUN_DELAY_MS);
  setInterval(tick, POLL_INTERVAL_MS);
  console.log('[bunny-sync] status sync started');
}

module.exports = { reconcileOnce, startBunnyStatusSync };
