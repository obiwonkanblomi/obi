// Per-bot social actions: post / like / comment / repost / follow / reply-DM.
//
// All actions are direct DB inserts (no auth/JWT roundtrip). LLM-generated
// content goes through bots/lm.js, which enforces the concurrency cap.
//
// runOne(bot) is the single entry point used by the scheduler. It looks
// at the bot's persona + state and decides what one action to perform.

const crypto = require('crypto');
const { query } = require('../src/db');
const { chat } = require('./lm');
const { basePrompt, pick, randInt } = require('./personas');

function fingerprint() {
  return 'sha256:' + crypto.createHash('sha256')
    .update(crypto.randomBytes(32))
    .digest('hex');
}

// Picsum image URL — deterministic given a seed integer, but we use
// a random one each time. Image attachment is optional and rare.
function picsumUrl() {
  const id = randInt(10, 1080);
  return `https://picsum.photos/seed/obi${id}/720/720`;
}

// ─── Pick a target post (for like/comment/repost) ──────────────────────────
// Picks a recent public post that is NOT the bot's own, weighted toward
// people the bot follows. Returns null if no target exists.
//
// To make the system feel alive to real users during testing, ~25% of
// picks bias toward posts authored by non-bot accounts (no row in
// bot_personas). Without that bias, a real user's posts are picked with
// probability 1/total, which is invisible at 572 bots.
async function pickTargetPost(bot, { excludeUserId = bot.user_id } = {}) {
  // Real-user bias: roughly 1 in 4 picks targets a non-bot author if
  // any such posts exist.
  if (Math.random() < 0.25) {
    const r = await query(
      `SELECT p.id, p.user_id, p.caption, p.media_type
       FROM posts p
       LEFT JOIN bot_personas bp ON bp.user_id = p.user_id
       WHERE bp.user_id IS NULL
         AND p.user_id <> $1
         AND p.deleted_at IS NULL
         AND p.visibility IN ('public','obi_only')
       ORDER BY p.created_at DESC
       LIMIT 100`,
      [excludeUserId]
    );
    if (r.rows.length) return r.rows[Math.floor(Math.random() * r.rows.length)];
  }
  // 70% of the remaining time, prefer something from followed users;
  // otherwise any recent public post.
  if (Math.random() < 0.7) {
    const r = await query(
      `SELECT p.id, p.user_id, p.caption, p.media_type
       FROM posts p
       JOIN follows f ON f.following_id = p.user_id AND f.follower_id = $1
       WHERE p.user_id <> $2
         AND p.deleted_at IS NULL
         AND p.visibility IN ('public','obi_only','followers')
       ORDER BY p.created_at DESC
       LIMIT 100`,
      [bot.user_id, excludeUserId]
    );
    if (r.rows.length) return r.rows[Math.floor(Math.random() * r.rows.length)];
  }
  const r = await query(
    `SELECT id, user_id, caption, media_type
     FROM posts
     WHERE user_id <> $1
       AND deleted_at IS NULL
       AND visibility IN ('public','obi_only')
     ORDER BY created_at DESC
     LIMIT 200`,
    [excludeUserId]
  );
  if (!r.rows.length) return null;
  return r.rows[Math.floor(Math.random() * r.rows.length)];
}

// ─── POST ─────────────────────────────────────────────────────────────────
async function doPost(bot) {
  const persona = bot;
  const { sys } = basePrompt(persona);
  const topic = pick(persona.topics);
  const long = Math.random() < 0.12; // 12% of posts are long-form

  // Visibility chosen first so the prompt can be tier-aware. Adult-
  // creator bots split their feed roughly:
  //   ~45% followers-only — fan-zone, candid/explicit
  //   ~35% obi_only       — suggestive tease, gated to signed-in adults
  //   ~20% public         — softest tease, discoverable
  // Everyone else keeps the existing public-skewed mix.
  const visibility = persona.category === 'adt'
    ? pick(['followers','followers','followers','followers','followers',
            'obi_only','obi_only','obi_only','obi_only',
            'public','public'])
    : pick(['public','public','obi_only','followers']);

  // Tier-aware tone hint for adult creators. Public/obi_only stays in
  // tease territory; followers-only is where the persona is explicit.
  let toneNote = '';
  if (persona.category === 'adt') {
    toneNote = visibility === 'followers'
      ? ' This post is gated to paying followers (adults who opted in), so write candidly and explicitly in this persona\'s voice — sexual, intimate, no euphemisms.'
      : ' This post is publicly discoverable, so stay suggestive and flirty without explicit sexual content — tease only.';
  }

  const targetLen = long
    ? '180-320 words. A reflective short essay-style post in this persona\'s voice.'
    : 'maximum 220 characters. A single short post (1-2 sentences max). No hashtags unless this persona uses them.';
  const userMsg =
    `Write one ${long ? 'long-form' : 'short'} social-media post in this persona's voice. ` +
    `Topic seed: ${topic}.${toneNote} ` +
    `${targetLen} ` +
    `Output ONLY the post text, nothing else. No "Post:", no quotes, no markdown.`;
  let caption;
  try {
    caption = await chat({
      sys,
      user: userMsg,
      contentTokens: long ? 450 : 80,
      temperature: 0.95,
    });
  } catch (e) {
    return { type: 'post', ok: false, reason: 'llm_failed', error: e.message };
  }
  if (!caption || caption.length < 4) {
    return { type: 'post', ok: false, reason: 'empty' };
  }
  const mediaUrl = !long && Math.random() < 0.15 ? picsumUrl() : null;
  const mediaType = mediaUrl ? 'image' : 'text';
  const ins = await query(
    `INSERT INTO posts
       (user_id, caption, media_url, media_type, fingerprint,
        ownership_type, perjury_agreed, post_to_channels, visibility, crawler_enabled)
     VALUES ($1,$2,$3,$4,$5,'free_use',false,false,$6,false)
     RETURNING id`,
    [bot.user_id, caption, mediaUrl, mediaType, fingerprint(), visibility]
  );
  if (mediaUrl) {
    await query(
      `INSERT INTO post_media (post_id, media_url, media_type, position)
       VALUES ($1,$2,'image',0)`,
      [ins.rows[0].id, mediaUrl]
    );
  }
  return { type: 'post', ok: true, postId: ins.rows[0].id, len: caption.length };
}

// ─── LIKE ─────────────────────────────────────────────────────────────────
async function doLike(bot) {
  const target = await pickTargetPost(bot);
  if (!target) return { type: 'like', ok: false, reason: 'no_target' };
  const r = await query(
    `INSERT INTO likes (user_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [bot.user_id, target.id]
  );
  return { type: 'like', ok: r.rowCount > 0, postId: target.id };
}

// ─── COMMENT ──────────────────────────────────────────────────────────────
async function doComment(bot) {
  const target = await pickTargetPost(bot);
  if (!target) return { type: 'comment', ok: false, reason: 'no_target' };
  const persona = bot;
  const { sys } = basePrompt(persona);
  const captionSnippet = (target.caption || '').slice(0, 280);
  const userMsg =
    `You are about to leave a short comment on this post you saw on the feed:\n` +
    `--- post ---\n${captionSnippet || '(no caption)'}\n--- end ---\n` +
    `Write ONE short comment in your persona's voice. ` +
    `Maximum 90 characters. Single line. No quotes, no preamble. ` +
    `If this persona wouldn't normally comment on this kind of content, ` +
    `still leave a brief, in-character supportive or curious reply.`;
  let content;
  try {
    content = await chat({ sys, user: userMsg, contentTokens: 40, temperature: 0.9 });
  } catch (e) {
    return { type: 'comment', ok: false, reason: 'llm_failed', error: e.message };
  }
  if (!content || content.length < 1) return { type: 'comment', ok: false, reason: 'empty' };
  await query(
    `INSERT INTO comments (user_id, post_id, content) VALUES ($1,$2,$3)`,
    [bot.user_id, target.id, content.slice(0, 280)]
  );
  return { type: 'comment', ok: true, postId: target.id, len: content.length };
}

// ─── REPOST ───────────────────────────────────────────────────────────────
async function doRepost(bot) {
  // 25% of the time, bias toward reposting a non-bot user's broadcast
  // so real accounts actually see rebroadcasts during testing.
  let rows = null;
  if (Math.random() < 0.25) {
    const realPick = await query(
      `SELECT p.id, p.user_id, p.visibility, p.media_type
       FROM posts p
       LEFT JOIN bot_personas bp ON bp.user_id = p.user_id
       WHERE bp.user_id IS NULL
         AND p.user_id <> $1
         AND p.deleted_at IS NULL
         AND p.visibility IN ('public','obi_only')
         AND p.ownership_type <> 'repost'
       ORDER BY p.created_at DESC
       LIMIT 50`,
      [bot.user_id]
    );
    if (realPick.rows.length) rows = realPick.rows;
  }
  if (!rows) {
    const r = await query(
      `SELECT p.id, p.user_id, p.visibility, p.media_type
       FROM posts p
       WHERE p.user_id <> $1
         AND p.deleted_at IS NULL
         AND p.visibility IN ('public','obi_only')
         AND p.ownership_type <> 'repost'
       ORDER BY p.created_at DESC
       LIMIT 200`,
      [bot.user_id]
    );
    rows = r.rows;
  }
  if (!rows.length) return { type: 'repost', ok: false, reason: 'no_target' };
  const orig = rows[Math.floor(Math.random() * rows.length)];
  // Don't double-repost
  const dup = await query(
    `SELECT 1 FROM posts WHERE user_id = $1 AND original_post_id = $2 LIMIT 1`,
    [bot.user_id, orig.id]
  );
  if (dup.rows.length) return { type: 'repost', ok: false, reason: 'already_reposted' };
  const ins = await query(
    `INSERT INTO posts
       (user_id, original_post_id, visibility, ownership_type, media_type,
        fingerprint, perjury_agreed, post_to_channels)
     VALUES ($1,$2,$3,'repost',$4,$5,false,true)
     RETURNING id`,
    [bot.user_id, orig.id, orig.visibility, orig.media_type, fingerprint()]
  );
  await query(
    `UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1`,
    [orig.id]
  );
  return { type: 'repost', ok: true, postId: ins.rows[0].id, originalId: orig.id };
}

// ─── FOLLOW ───────────────────────────────────────────────────────────────
async function doFollow(bot) {
  // 35% of the time, prefer a real (non-bot) user the bot doesn't
  // already follow, so the user's follower count grows visibly during
  // testing. Falls through to the normal category-skewed pick if the
  // bot already follows every available real account.
  if (Math.random() < 0.35) {
    const real = await query(
      `SELECT u.id FROM users u
       LEFT JOIN bot_personas bp ON bp.user_id = u.id
       LEFT JOIN follows f ON f.follower_id = $1 AND f.following_id = u.id
       WHERE u.id <> $1
         AND u.is_admin = FALSE          -- admins are invisible system accts
         AND bp.user_id IS NULL          -- non-bot
         AND f.follower_id IS NULL       -- not already followed
       ORDER BY RANDOM() LIMIT 1`,
      [bot.user_id]
    );
    if (real.rows.length) {
      const target = real.rows[0].id;
      const ins = await query(
        `INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
        [bot.user_id, target]
      );
      return { type: 'follow', ok: ins.rowCount > 0, targetId: target };
    }
  }
  // Bot picks someone they don't already follow. Skews toward
  // high-profile categories.
  const r = await query(
    `SELECT u.id FROM users u
     LEFT JOIN bot_personas bp ON bp.user_id = u.id
     LEFT JOIN follows f ON f.follower_id = $1 AND f.following_id = u.id
     WHERE u.id <> $1
       AND u.is_admin = FALSE
       AND f.follower_id IS NULL
       AND (bp.category IS NULL OR bp.category IN ('cel','ath','mus','str','pol','inf','std'))
     ORDER BY RANDOM() LIMIT 1`,
    [bot.user_id]
  );
  if (!r.rows.length) return { type: 'follow', ok: false, reason: 'no_target' };
  const target = r.rows[0].id;
  const ins = await query(
    `INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
    [bot.user_id, target]
  );
  return { type: 'follow', ok: ins.rowCount > 0, targetId: target };
}

// Send a bot's reply through the real /api/messages route so the
// route handler can emit the `new_message` socket event to the other
// participants. Direct DB inserts skip that emit and force the user to
// refresh to see the reply.
const JWT = require('jsonwebtoken');
const BACKEND_URL = process.env.BACKEND_URL || 'http://localhost:3000';

async function postMessageAsBot(bot, conversationId, content) {
  const token = JWT.sign(
    { userId: bot.user_id, username: bot.username },
    process.env.JWT_SECRET,
    { expiresIn: '5m' }
  );
  const r = await fetch(`${BACKEND_URL}/api/messages/conversations/${conversationId}/messages`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ content }),
  });
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    throw new Error(`POST message ${r.status}: ${body.slice(0, 200)}`);
  }
  return r.json();
}

// Persona-dependent probability the bot just "leaves a message on read"
// instead of replying. Higher for personas a real user would expect to
// be busy / aloof (celebs, govs, brands), lower for chatty types. The
// chosen-to-skip message gets marked as read so the bot doesn't keep
// reconsidering it tick after tick — same outcome as a person ghosting.
const SKIP_RATES = {
  cel: 0.40, inf: 0.30, gov: 0.50, std: 0.35, pol: 0.30,
  ath: 0.25, mus: 0.25, str: 0.20, adt: 0.25, usr: 0.10,
};

// ─── REPLY TO UNREAD DM ───────────────────────────────────────────────────
// At most one conversation per call. The bot:
//   1. Pulls up to 5 unread candidates.
//   2. 60% prefers a conversation it's already engaged in (continuity)
//      over starting a new thread; 40% just takes the oldest.
//   3. Rolls a persona-weighted skip dice. If it skips, the message is
//      marked read but no reply is sent — so the user sees "no reply",
//      same as a real person ignoring them.
//   4. Otherwise, generates and sends the reply.
async function doReplyDM(bot) {
  const r = await query(
    `SELECT m.id AS message_id, m.conversation_id, m.sender_id, m.content,
            u.username AS sender_username,
            (SELECT count(*)::int FROM messages m2
             WHERE m2.conversation_id = m.conversation_id
               AND m2.sender_id = $1) AS prior_replies
     FROM messages m
     JOIN conversation_participants cp ON cp.conversation_id = m.conversation_id AND cp.user_id = $1
     JOIN users u ON u.id = m.sender_id
     WHERE m.sender_id <> $1
       AND m.read = false
     ORDER BY m.created_at ASC
     LIMIT 5`,
    [bot.user_id]
  );
  if (!r.rows.length) return { type: 'reply', ok: false, reason: 'no_unread' };

  // Continuity-biased pick.
  let msg;
  if (Math.random() < 0.6) {
    const engaged = r.rows.filter(row => Number(row.prior_replies) > 0);
    msg = engaged.length ? engaged[0] : r.rows[0];
  } else {
    msg = r.rows[0];
  }

  // Skip decision — marks as read and exits so the bot moves on.
  const skipRate = SKIP_RATES[bot.category] ?? 0.20;
  if (Math.random() < skipRate) {
    await query('UPDATE messages SET read = true WHERE id = $1', [msg.message_id]);
    return { type: 'reply', ok: false, reason: 'skipped', conversationId: msg.conversation_id };
  }
  const persona = bot;
  const { sys } = basePrompt(persona);
  const userMsg =
    `You just got a direct message on the app from @${msg.sender_username}. ` +
    `Their message:\n---\n${(msg.content || '').slice(0, 400)}\n---\n` +
    `Write ONE in-character reply. Maximum 220 characters. Single message. ` +
    `Do not greet by name unless they greeted you. Do not say "as an AI". ` +
    `If the message seems hostile or weird, reply politely and briefly.`;
  let reply;
  try {
    reply = await chat({ sys, user: userMsg, contentTokens: 80, temperature: 0.9 });
  } catch (e) {
    return { type: 'reply', ok: false, reason: 'llm_failed', error: e.message };
  }
  if (!reply || reply.length < 1) return { type: 'reply', ok: false, reason: 'empty' };
  // POST via the real route so the backend can emit `new_message` to
  // the other participants over Socket.IO — that's what makes the chat
  // update in real time without a manual refresh.
  try {
    await postMessageAsBot(bot, msg.conversation_id, reply.slice(0, 1000));
  } catch (e) {
    return { type: 'reply', ok: false, reason: 'post_failed', error: e.message };
  }
  // Mark the user's incoming message as read on the bot's side so we
  // don't keep replying to the same one.
  await query(
    `UPDATE messages SET read = true WHERE id = $1`,
    [msg.message_id]
  );
  await query(
    `UPDATE conversation_participants
     SET last_read_at = NOW()
     WHERE conversation_id = $1 AND user_id = $2`,
    [msg.conversation_id, bot.user_id]
  );
  return { type: 'reply', ok: true, conversationId: msg.conversation_id, len: reply.length };
}

// ─── runOne: pick + perform one action ────────────────────────────────────
// Returns { type, ok, ... }. Picks the action by weighted choice based on
// remaining-daily-target ratios. Replies to DMs always take priority.
async function runOne(bot) {
  // 1) Always check for unread DMs first.
  const unread = await query(
    `SELECT COUNT(*)::int AS n FROM messages m
     JOIN conversation_participants cp ON cp.conversation_id = m.conversation_id AND cp.user_id = $1
     WHERE m.sender_id <> $1 AND m.read = false`,
    [bot.user_id]
  );
  if (unread.rows[0].n > 0 && Math.random() < 0.85) {
    return await doReplyDM(bot);
  }

  // 2) Weighted pick across remaining daily budgets.
  const weights = [
    { type: 'post',    remaining: Math.max(0, bot.daily_posts_target    - bot.posts_today),    fn: doPost,    base: 1.0 },
    { type: 'like',    remaining: Math.max(0, bot.daily_likes_target    - bot.likes_today),    fn: doLike,    base: 0.6 },
    { type: 'comment', remaining: Math.max(0, bot.daily_comments_target - bot.comments_today), fn: doComment, base: 0.5 },
    { type: 'repost',  remaining: Math.max(0, bot.daily_reposts_target  - bot.reposts_today),  fn: doRepost,  base: 0.3 },
  ];
  // 5% chance to follow someone new even if nothing else weighted it.
  if (Math.random() < 0.05) weights.push({ type: 'follow', remaining: 1, fn: doFollow, base: 1.0 });

  const totalWeight = weights.reduce((s, w) => s + (w.remaining > 0 ? w.base * w.remaining : 0), 0);
  if (totalWeight === 0) return { type: 'noop', ok: false, reason: 'budget_exhausted' };

  let r = Math.random() * totalWeight;
  for (const w of weights) {
    const ww = w.remaining > 0 ? w.base * w.remaining : 0;
    r -= ww;
    if (r <= 0) return await w.fn(bot);
  }
  return { type: 'noop', ok: false, reason: 'fallthrough' };
}

module.exports = {
  runOne,
  doPost, doLike, doComment, doRepost, doFollow, doReplyDM,
};
