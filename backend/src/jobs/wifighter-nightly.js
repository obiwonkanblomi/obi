// Nightly WiFighter background scan.
//
// Loop: posts uploaded in the past 7 days × all originals on the site.
// For each pHash match (Hamming ≤ 20) not already notified or acted
// on, fires type='wifighter_hit' to the original creator. The
// notification itself is the "detected" record — dedup runs against
// notifications.data->>'matchedPostId'. No new tables.
//
// Trigger: setInterval polls every 5 minutes. When the current hour
// is ≥ RUN_HOUR (server-local) AND we haven't run yet today, runs
// the scan and marks today done. Simple, no cron dep. The 5-minute
// granularity means a server restart that crosses midnight still
// catches up within a few minutes.
//
// State: lastRunDate is in-memory AND mirrored to wifighter_meta in
// the DB (key='last_scan_date'). A server restart re-reads from the
// DB on first tick, so restarts within the same day correctly skip
// the scan rather than firing on every boot. This matters because
// the per-pair dedup only catches duplicate notifications when at
// least ONE was already fired — a same-day restart without the DB
// sentinel would still re-run the scan and fire notifications for
// any NEW pair that emerged since the last fire.

const { query } = require('../db');
const { hammingHex, verdictFor, MATCH_THRESHOLD } = require('../utils/hamming');
const { createNotification } = require('../services/notifications');

const SCAN_WINDOW_DAYS  = 7;
const RUN_HOUR          = 0;  // run anytime on/after midnight server-local
const POLL_INTERVAL_MS  = 5 * 60 * 1000;

let lastRunDate = null;

async function getPersistedLastScanDate() {
  try {
    const r = await query(`SELECT v FROM wifighter_meta WHERE k = 'last_scan_date'`);
    return r.rows[0]?.v || null;
  } catch { return null; }
}

async function setPersistedLastScanDate(d) {
  try {
    await query(
      `INSERT INTO wifighter_meta (k, v) VALUES ('last_scan_date', $1)
       ON CONFLICT (k) DO UPDATE SET v = EXCLUDED.v, updated_at = NOW()`,
      [d]
    );
  } catch (e) {
    console.error('[wifighter-nightly] failed to persist last_scan_date:', e);
  }
}

async function runNightlyScan(app) {
  console.log('[wifighter-nightly] scan starting');
  const t0 = Date.now();

  const originals = await query(
    `SELECT p.id, p.user_id, p.media_type, p.phash_image, p.phash_video, p.caption
     FROM posts p
     JOIN users u ON u.id = p.user_id
     WHERE p.ownership_type = 'original'
       AND (p.phash_image IS NOT NULL OR p.phash_video IS NOT NULL)
       AND u.is_admin = FALSE
       AND p.admin_restricted_at IS NULL`
  );

  const recent = await query(
    `SELECT p.id, p.user_id, p.media_type, p.phash_image, p.phash_video,
            p.caption, p.original_post_id, p.created_at,
            u.username
     FROM posts p
     JOIN users u ON u.id = p.user_id
     WHERE (p.phash_image IS NOT NULL OR p.phash_video IS NOT NULL)
       AND u.is_admin = FALSE
       AND p.admin_restricted_at IS NULL
       AND p.created_at >= NOW() - INTERVAL '${SCAN_WINDOW_DAYS} days'`
  );

  let pairsScanned = 0;
  let hitsFound = 0;
  let notificationsFired = 0;

  for (const cand of recent.rows) {
    for (const orig of originals.rows) {
      if (orig.id === cand.id) continue;
      if (orig.user_id === cand.user_id) continue;
      if (cand.original_post_id === orig.id) continue;

      let dist = null;
      if (orig.media_type === 'video' && cand.media_type === 'video') {
        dist = hammingHex(orig.phash_video, cand.phash_video);
      } else if (orig.media_type === 'image' && cand.media_type === 'image') {
        dist = hammingHex(orig.phash_image, cand.phash_image);
      }
      pairsScanned++;

      if (dist == null || dist > MATCH_THRESHOLD) continue;
      hitsFound++;

      // Dedup against existing notifications for the same pair.
      const existing = await query(
        `SELECT 1 FROM notifications
         WHERE user_id = $1
           AND type = 'wifighter_hit'
           AND data->>'originalPostId' = $2
           AND data->>'matchedPostId' = $3
         LIMIT 1`,
        [orig.user_id, orig.id, cand.id]
      );
      if (existing.rows.length > 0) continue;

      // Skip if the creator already filed a decision for this pair —
      // we notified them before, they acted, don't re-bug them.
      const decided = await query(
        `SELECT 1 FROM wifighter_actions
         WHERE original_post_id = $1 AND matched_post_id = $2 LIMIT 1`,
        [orig.id, cand.id]
      );
      if (decided.rows.length > 0) continue;

      const verdict = verdictFor(dist);
      const captionPreview = (orig.caption || `your ${orig.media_type}`).slice(0, 60);

      await createNotification(app, {
        userId: orig.user_id,
        type: 'wifighter_hit',
        title: 'HIT FOUND ON OBI',
        body: `@${cand.username} reuploaded "${captionPreview}" — ${verdict}, distance ${dist}`,
        data: {
          originalPostId: orig.id,
          matchedPostId: cand.id,
          thiefUsername: cand.username,
          distance: dist,
          verdict,
        },
      });
      notificationsFired++;
    }
  }

  const ms = Date.now() - t0;
  console.log(`[wifighter-nightly] done — ${pairsScanned} pairs scanned (${recent.rows.length} recent × ${originals.rows.length} originals), ${hitsFound} hits, ${notificationsFired} notifications fired, ${ms}ms`);
  const todayISO = new Date().toISOString().slice(0, 10);
  await setPersistedLastScanDate(todayISO);
  return { pairsScanned, hitsFound, notificationsFired, ms };
}

function startDailyScheduler(app) {
  const tick = async () => {
    const now = new Date();
    const today = now.toISOString().slice(0, 10);
    if (now.getHours() < RUN_HOUR) return;
    if (lastRunDate === today) return;
    // DB sentinel: if today's scan already ran (e.g. before a restart
    // cleared our in-memory lastRunDate), don't re-fire.
    const persisted = await getPersistedLastScanDate();
    if (persisted === today) {
      lastRunDate = today;
      return;
    }
    lastRunDate = today;
    runNightlyScan(app).catch(err => {
      console.error('[wifighter-nightly] scan failed:', err);
    });
  };
  // Fire-on-start so a freshly-booted server can pick up the day's
  // work if it hasn't run yet. The DB sentinel inside tick() makes
  // this safe across restarts — won't re-fire the same day.
  setTimeout(tick, 5000);
  setInterval(tick, POLL_INTERVAL_MS);
  console.log('[wifighter-nightly] scheduler started');
}

module.exports = { runNightlyScan, startDailyScheduler };
