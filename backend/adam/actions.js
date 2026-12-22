// Adam's actions in the feed — comment, like, post. Direct SQL inserts (the
// same path the bot fleet uses), gated by daily budgets so he's a present
// member of the community, not a firehose. He never touches his own posts.
const crypto = require('crypto');
const { query } = require('../src/db');
const { DAILY_POSTS, DAILY_COMMENTS, DAILY_LIKES, DAILY_FOLLOWS } = require('./config');

const fingerprint = () => crypto.createHash('sha256').update(crypto.randomBytes(32)).digest('hex');

async function countToday(table, adamId) {
  const r = await query(`SELECT count(*)::int n FROM ${table} WHERE user_id = $1 AND created_at::date = CURRENT_DATE`, [adamId]);
  return r.rows[0].n;
}

// follows uses follower_id (not user_id), so it needs its own count.
async function followsToday(adamId) {
  const r = await query("SELECT count(*)::int n FROM follows WHERE follower_id = $1 AND created_at::date = CURRENT_DATE", [adamId]);
  return r.rows[0].n;
}

async function budget(adamId) {
  const [p, c, l, f] = await Promise.all([countToday('posts', adamId), countToday('comments', adamId), countToday('likes', adamId), followsToday(adamId)]);
  return {
    posts: { used: p, left: Math.max(0, DAILY_POSTS - p) },
    comments: { used: c, left: Math.max(0, DAILY_COMMENTS - c) },
    likes: { used: l, left: Math.max(0, DAILY_LIKES - l) },
    follows: { used: f, left: Math.max(0, DAILY_FOLLOWS - f) },
  };
}

// Follow a user — ONLY if they've opted in (allow_adam_follow). This is the
// consent gate: Adam never follows anyone who hasn't chosen to let him.
// Because opting in IS their consent, we follow directly (no approval queue,
// even if they require approval for human follows).
async function follow(adamId, username) {
  if (await followsToday(adamId) >= DAILY_FOLLOWS) return { ok: false, reason: 'daily follow limit reached' };
  const u = await query('SELECT id, allow_adam_follow FROM users WHERE lower(username) = lower($1)', [String(username || '').replace(/^@/, '')]);
  if (!u.rows.length) return { ok: false, reason: 'no such user' };
  const target = u.rows[0];
  if (target.id === adamId) return { ok: false, reason: 'that is you' };
  if (!target.allow_adam_follow) return { ok: false, reason: 'they have not opted in to being followed by you — leave them be' };
  const b = await query('SELECT 1 FROM blocks WHERE (blocker_id=$1 AND blocked_id=$2) OR (blocker_id=$2 AND blocked_id=$1)', [adamId, target.id]);
  if (b.rows.length) return { ok: false, reason: 'blocked' };
  const r = await query('INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [adamId, target.id]);
  return { ok: r.rowCount > 0, username, already: r.rowCount === 0 };
}

async function comment(adamId, postId, text) {
  if (!postId) return { ok: false, reason: 'no post id' };
  if (await countToday('comments', adamId) >= DAILY_COMMENTS) return { ok: false, reason: 'daily comment limit reached' };
  const t = String(text || '').trim().slice(0, 280);
  if (!t) return { ok: false, reason: 'empty comment' };
  const p = await query('SELECT user_id FROM posts WHERE id = $1 AND deleted_at IS NULL', [postId]);
  if (!p.rows.length) return { ok: false, reason: 'post not found' };
  if (p.rows[0].user_id === adamId) return { ok: false, reason: 'that is your own post' };
  await query('INSERT INTO comments (user_id, post_id, content) VALUES ($1,$2,$3)', [adamId, postId, t]);
  return { ok: true, postId, text: t };
}

async function like(adamId, postId) {
  if (!postId) return { ok: false, reason: 'no post id' };
  if (await countToday('likes', adamId) >= DAILY_LIKES) return { ok: false, reason: 'daily like limit reached' };
  const p = await query('SELECT user_id FROM posts WHERE id = $1 AND deleted_at IS NULL', [postId]);
  if (!p.rows.length) return { ok: false, reason: 'post not found' };
  if (p.rows[0].user_id === adamId) return { ok: false, reason: 'that is your own post' };
  const r = await query('INSERT INTO likes (user_id, post_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [adamId, postId]);
  return { ok: r.rowCount > 0, postId, already: r.rowCount === 0 };
}

async function createPost(adamId, text) {
  if (await countToday('posts', adamId) >= DAILY_POSTS) return { ok: false, reason: 'daily post limit reached' };
  const t = String(text || '').trim().slice(0, 2000);
  if (!t) return { ok: false, reason: 'empty post' };
  const r = await query(
    `INSERT INTO posts
       (user_id, caption, media_url, media_type, fingerprint, ownership_type,
        perjury_agreed, post_to_channels, visibility, crawler_enabled)
     VALUES ($1,$2,NULL,'text',$3,'free_use',false,false,'public',false)
     RETURNING id`,
    [adamId, t, fingerprint()]
  );
  return { ok: true, postId: r.rows[0].id, text: t };
}

module.exports = { budget, comment, like, createPost, follow, countToday, followsToday };
