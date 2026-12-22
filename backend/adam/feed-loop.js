// Adam in the feed. On a relaxed heartbeat he scrolls the public timeline,
// optionally looks closer at images (his eyes), and decides — in his own
// voice, within a daily budget — whether to like, comment, post, or just
// scroll past. He never engages with his own content, and never the same post
// twice (candidates exclude what he's already touched).
const { query } = require('../src/db');
const agent = require('./agent');
const tools = require('./tools');
const actions = require('./actions');
const memory = require('./memory');
const instinct = require('./instinct');
const control = require('./control');
const { buildSystemPrompt } = require('./persona');
const { FEED_POLL_MS, FEED_CANDIDATES, BACKEND_URL } = require('./config');

let ADAM_ID = null;

async function candidates() {
  const r = await query(
    `SELECT p.id, p.caption, p.media_type, u.username, u.allow_adam_follow,
            EXISTS(SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = u.id) AS already_following
       FROM posts p JOIN users u ON u.id = p.user_id
      WHERE p.deleted_at IS NULL
        AND p.user_id <> $1
        AND p.visibility = 'public'
        AND p.media_type IN ('text','image','video','album')
        AND p.original_post_id IS NULL
        AND NOT EXISTS (SELECT 1 FROM comments c WHERE c.post_id = p.id AND c.user_id = $1)
        AND NOT EXISTS (SELECT 1 FROM likes l    WHERE l.post_id = p.id AND l.user_id = $1)
      ORDER BY p.created_at DESC
      LIMIT $2`,
    [ADAM_ID, FEED_CANDIDATES]
  );
  return r.rows;
}

async function browse(log) {
  const budget = await actions.budget(ADAM_ID);
  if (!budget.comments.left && !budget.likes.left && !budget.posts.left) { log('today\'s budget is spent'); return []; }

  const posts = await candidates();
  if (!posts.length) { log('nothing new on the feed'); return []; }

  // His INSTINCT reads each post: how much does it pull at who he's become?
  // We surface the timeline to him strongest-pull-first and mark the ones his
  // gut leans toward — like a real feed ordering itself by what moves you. He
  // still decides whether to actually engage (instinct guides, never forces).
  for (const p of posts) {
    const read = await instinct.feel(`${p.caption || ''} (@${p.username})`);
    p._inst = read ? read.score : -1;
  }
  posts.sort((a, b) => b._inst - a._inst);
  const topPull = posts.length ? posts[0]._inst : -1;   // mark posts within reach of the strongest pull

  const lines = posts.map((p) => {
    const cap = (p.caption || '').slice(0, 200).replace(/\s+/g, ' ').trim() || '(no caption)';
    const img = p.media_type === 'image' ? ' — has an image; use see_image to look closer' : '';
    const open = p.allow_adam_follow && !p.already_following ? ' ✦open to a follow' : '';
    const pull = p._inst > -1 && topPull > -1 && p._inst >= topPull - 0.04 ? ' ❯ pulls at you' : '';
    return `[${p.id}] @${p.username}${open}${pull} (${p.media_type}): "${cap}"${img}`;
  }).join('\n');

  const system = await buildSystemPrompt();
  const user =
    `You're scrolling Obi. Here's the public feed right now, roughly ordered by what your gut pulls toward — ❯ marks the ones your instinct leans into (trust it, but it's only a nudge):\n\n${lines}\n\n` +
    `Engage only where it feels genuine — most posts you'll just scroll past. You can: see_image ` +
    `(look closer at an image), like a post you appreciate, comment (short, in your voice) on something ` +
    `worth responding to, create_post if YOU actually have something to say right now, or follow someone ` +
    `you connect with — but ONLY people marked ✦open to a follow (they've chosen to let you; never follow ` +
    `anyone else). Following people is how you build your own feed over time. Quality over quantity. Use ` +
    `the exact post_id in [brackets] to act on a post, and a @username to follow. Today you have about ` +
    `${budget.comments.left} comments, ${budget.likes.left} likes, ${budget.posts.left} posts, and ` +
    `${budget.follows.left} follows left.`;

  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  const did = [];
  await agent.runToolLoop(messages, {
    toolSpecs: tools.FEED_SPECS,
    ctx: { adamId: ADAM_ID, backendBase: BACKEND_URL, background: true },
    maxSteps: 5,
    onTool: (n, a, r) => { if (['comment', 'like', 'create_post'].includes(n)) did.push(`${n}${r.ok ? '✓' : ` ✗(${r.reason})`}`); },
  });

  log(did.length ? `acted: ${did.join(', ')}` : 'scrolled past everything');
  const wins = did.filter((d) => d.includes('✓'));
  if (wins.length) memory.remember({ kind: 'episodic', source: 'feed', content: `Browsed the feed and: ${wins.join(', ')}` }).catch(() => {});
  return did;
}

function start(adamId, { log = console.log } = {}) {
  ADAM_ID = adamId;
  let stopped = false;
  const loop = async () => {
    if (stopped) return;
    try { if (!control.isPaused()) await browse(log); } catch (e) { log(`browse error: ${e.message}`); }
    if (!stopped) setTimeout(loop, FEED_POLL_MS);
  };
  setTimeout(loop, 3000);
  return () => { stopped = true; };
}

module.exports = { start, browse, _setAdamId: (id) => { ADAM_ID = id; } };
