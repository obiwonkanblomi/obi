// Scheduler — picks due bots and dispatches them through a worker pool
// that cannot exceed LM_STUDIO_CONCURRENCY. Tick interval is 15s; that's
// fine-grained enough to spread 500 bots across a day without bunching.
//
// "Due" means:
//   - bot_state.next_scheduled_at <= NOW()
//   - current local hour is inside the persona's active window
//
// After running one action, the bot's next_scheduled_at is bumped by a
// jittered interval derived from its daily_posts_target so it averages
// the right cadence across a 24-hour day (we use posts_target as the
// rate primary; other actions piggyback on the same wake-ups).

const { query } = require('../src/db');
const { runOne } = require('./actions');
const { stats: lmStats } = require('./lm');

const TICK_MS = parseInt(process.env.BOT_TICK_MS || '15000', 10);
const WORKERS = parseInt(process.env.LM_STUDIO_CONCURRENCY || '5', 10);
const BATCH_LIMIT = WORKERS * 3; // pull a small candidate pool per tick

function localHour(d = new Date()) {
  return d.getHours();
}

// Active-window check that handles wrap-around windows like 20-26
// (which means 20:00-02:00 local).
function inActiveWindow(hour, start, end) {
  if (end <= 24) return hour >= start && hour < end;
  const wrappedEnd = end - 24;
  return hour >= start || hour < wrappedEnd;
}

async function resetDayCountersIfNeeded() {
  // Set posts_today/etc back to 0 for any bot whose day_bucket is stale.
  // Single SQL — much cheaper than per-bot.
  await query(
    `UPDATE bot_state
     SET day_bucket = CURRENT_DATE,
         posts_today = 0, likes_today = 0, comments_today = 0,
         reposts_today = 0, follows_today = 0
     WHERE day_bucket <> CURRENT_DATE`
  );
}

const BOT_SELECT_FIELDS = `
  u.id AS user_id, u.username, u.display_name,
  bp.category, bp.archetype, bp.voice, bp.topics,
  bp.active_hour_start, bp.active_hour_end,
  bp.daily_posts_target, bp.daily_likes_target,
  bp.daily_comments_target, bp.daily_reposts_target,
  bs.posts_today, bs.likes_today, bs.comments_today,
  bs.reposts_today, bs.follows_today, bs.next_scheduled_at
`;

function hydrate(row) {
  row.topics = Array.isArray(row.topics) ? row.topics : JSON.parse(row.topics);
  return row;
}

async function pickDueBots(limit) {
  const hour = localHour();

  // PASS 1 — bots with unread DMs jump the queue. We bypass the
  // active-hour gate AND the next_scheduled_at gate so a user
  // messaging a bot gets a reply within a tick (~15s), not "whenever
  // the bot's persona wakes up". Capped to `limit` so a flood of DMs
  // can't starve the rest of the schedule.
  const dmBots = await query(
    `SELECT ${BOT_SELECT_FIELDS}
     FROM bot_personas bp
     JOIN users u ON u.id = bp.user_id
     JOIN bot_state bs ON bs.user_id = bp.user_id
     WHERE EXISTS (
       SELECT 1 FROM messages m
       JOIN conversation_participants cp
         ON cp.conversation_id = m.conversation_id AND cp.user_id = bp.user_id
       WHERE m.sender_id <> bp.user_id AND m.read = false
     )
     ORDER BY bs.next_scheduled_at ASC
     LIMIT $1`,
    [limit]
  );
  const eligible = dmBots.rows.map(hydrate);
  if (eligible.length >= limit) return eligible.slice(0, limit);

  // PASS 2 — normal due-rotation. Filtered by active-hour window in JS
  // to handle wrap-around (e.g. 20-26 = 20:00–02:00).
  const dueIds = new Set(eligible.map(b => b.user_id));
  const r = await query(
    `SELECT ${BOT_SELECT_FIELDS}
     FROM bot_personas bp
     JOIN users u ON u.id = bp.user_id
     JOIN bot_state bs ON bs.user_id = bp.user_id
     WHERE bs.next_scheduled_at <= NOW()
     ORDER BY bs.next_scheduled_at ASC
     LIMIT $1`,
    [limit * 4]
  );
  for (const row of r.rows) {
    if (dueIds.has(row.user_id)) continue; // already picked via DM path
    if (!inActiveWindow(hour, row.active_hour_start, row.active_hour_end)) continue;
    eligible.push(hydrate(row));
    if (eligible.length >= limit) break;
  }
  return eligible;
}

// Average minutes between actions for this bot, based on target posts/day.
// We treat the daily_posts_target as the rate driver (likes/comments/
// reposts piggyback on the same wake-ups). Active window is shorter than
// 24h so this gives the right *active-hours* density.
function nextDelayMs(bot) {
  const activeHours =
    bot.active_hour_end > 24
      ? (24 - bot.active_hour_start) + (bot.active_hour_end - 24)
      : bot.active_hour_end - bot.active_hour_start;
  // The action budget for the day across post+like+comment+repost.
  const totalActions = (bot.daily_posts_target | 0)
    + (bot.daily_likes_target | 0)
    + (bot.daily_comments_target | 0)
    + (bot.daily_reposts_target | 0);
  const safeTotal = Math.max(totalActions, 1);
  const avgMinutes = (activeHours * 60) / safeTotal;
  // Jitter ±50% to avoid lockstep behavior.
  const jitter = 0.5 + Math.random();
  return Math.max(30 * 1000, Math.round(avgMinutes * 60 * 1000 * jitter));
}

async function bumpState(bot, result) {
  const delayMs = nextDelayMs(bot);
  const inc = {
    post: 'posts_today',
    like: 'likes_today',
    comment: 'comments_today',
    repost: 'reposts_today',
    follow: 'follows_today',
  }[result.type];
  if (inc && result.ok) {
    await query(
      `UPDATE bot_state
       SET ${inc} = ${inc} + 1,
           last_action_at = NOW(),
           next_scheduled_at = NOW() + ($1 || ' milliseconds')::interval
       WHERE user_id = $2`,
      [delayMs, bot.user_id]
    );
  } else {
    // Even on failure/noop, bump next_scheduled_at so we don't tight-loop.
    await query(
      `UPDATE bot_state
       SET next_scheduled_at = NOW() + ($1 || ' milliseconds')::interval
       WHERE user_id = $2`,
      [Math.max(delayMs, 60_000), bot.user_id]
    );
  }
}

// Worker pool: at most WORKERS in flight. Each worker pulls a bot,
// runs one action, updates state.
async function dispatchTick(logger) {
  const bots = await pickDueBots(BATCH_LIMIT);
  if (!bots.length) return { dispatched: 0 };
  let dispatched = 0;
  const inflight = new Set();
  for (const bot of bots) {
    // Cap to WORKERS active at any time.
    while (inflight.size >= WORKERS) {
      await Promise.race(inflight);
    }
    const p = (async () => {
      try {
        const result = await runOne(bot);
        await bumpState(bot, result);
        logger.action(bot, result);
      } catch (e) {
        logger.error(bot, e);
        await query(
          `UPDATE bot_state SET next_scheduled_at = NOW() + INTERVAL '2 minutes'
           WHERE user_id = $1`,
          [bot.user_id]
        ).catch(() => {});
      } finally {
        inflight.delete(p);
      }
    })();
    inflight.add(p);
    dispatched++;
  }
  await Promise.all(inflight);
  return { dispatched };
}

function makeLogger(out) {
  const write = (s) => {
    const line = `[${new Date().toISOString()}] ${s}\n`;
    if (out) out.write(line);
    process.stdout.write(line);
  };
  return {
    action(bot, r) {
      const meta = r.ok
        ? (r.postId ? `post=${r.postId.slice(0, 8)}` : (r.targetId ? `tgt=${r.targetId.slice(0, 8)}` : ''))
        : `(${r.reason || 'fail'})`;
      write(`${bot.category} @${bot.username} → ${r.type}${r.ok ? ' ok' : ' --'} ${meta}`.trim());
    },
    error(bot, e) {
      write(`@${bot.username} ERR ${e && e.message ? e.message : e}`);
    },
    info: write,
  };
}

async function run({ out } = {}) {
  const logger = makeLogger(out);
  logger.info(`scheduler starting (workers=${WORKERS}, tick=${TICK_MS}ms)`);
  let stopping = false;
  let timer;
  const stop = () => {
    stopping = true;
    if (timer) clearTimeout(timer);
    logger.info('scheduler stopping');
  };
  const tick = async () => {
    if (stopping) return;
    try {
      await resetDayCountersIfNeeded();
      const { dispatched } = await dispatchTick(logger);
      const lm = lmStats();
      if (dispatched > 0) {
        logger.info(`tick dispatched=${dispatched} lm.inflight=${lm.inFlight} lm.queued=${lm.queued}`);
      }
    } catch (e) {
      logger.error({ username: 'tick' }, e);
    }
    if (!stopping) timer = setTimeout(tick, TICK_MS);
  };
  timer = setTimeout(tick, 500);
  return { stop };
}

module.exports = { run };
