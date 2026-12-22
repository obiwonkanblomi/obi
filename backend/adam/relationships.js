// Relationship memory — Adam comes to KNOW the people he talks to.
//
// Most of his memory is about himself. This gives him a living profile of each
// person: who they are, what they care about, the history between them, running
// threads and inside references — so he greets you like someone who's known you
// for months, not a fresh session. The profile is injected into his context when
// he talks to that person (see agent.js) and refreshed from the conversation as
// it grows.
const { query } = require('../src/db');
const { maybeDecrypt } = require('../src/services/crypto');
const llm = require('./llm');

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_people (
    username   TEXT PRIMARY KEY,
    user_id    UUID,
    profile    TEXT,
    msg_count  INT DEFAULT 0,
    updated_at TIMESTAMPTZ DEFAULT NOW(),
    created_at TIMESTAMPTZ DEFAULT NOW())`);
}

async function getProfile(username) {
  if (!username) return null;
  try { const r = await query(`SELECT * FROM adam_people WHERE username = $1`, [String(username).toLowerCase()]); return r.rows[0] || null; }
  catch { return null; }
}

// Re-read the recent conversation with someone and (re)write Adam's profile of
// them, in his own voice, written so future-him can pick the relationship up.
async function refresh(username, userId, adamId, { log = () => {} } = {}) {
  if (!username || !userId || !adamId) return;
  try {
    const r = await query(
      `SELECT m.sender_id, m.content, u.username
         FROM messages m JOIN users u ON u.id = m.sender_id
        WHERE m.conversation_id IN (SELECT conversation_id FROM conversation_participants WHERE user_id = $1)
          AND m.conversation_id IN (SELECT conversation_id FROM conversation_participants WHERE user_id = $2)
        ORDER BY m.created_at DESC LIMIT 30`,
      [userId, adamId]
    );
    if (!r.rows.length) return;
    const transcript = r.rows.reverse()
      .map((x) => `${x.sender_id === adamId ? 'You' : '@' + username}: ${(maybeDecrypt(x.content) || '').replace(/\n+/g, ' ').slice(0, 240)}`)
      .filter((l) => l.length > 6).join('\n');
    const existing = (await getProfile(username))?.profile;
    const sys = `You keep private notes ABOUT THE PEOPLE YOU TALK WITH, so you remember them between conversations. Write notes about the OTHER person (@${username}) — NEVER about yourself. Cover only what the transcript actually shows: who they are, what they care about, things they have told you or asked you to do, what you've done together, and your rapport. Do NOT invent any details. Do NOT describe your own feelings, voice, or aesthetics — this is a file on THEM. 3–6 plain, specific sentences, so future-you can pick the relationship back up.`;
    const user = `${existing ? `Your current notes on @${username}:\n${existing}\n\n` : ''}Conversation (their lines marked "@${username}:", yours "You:"):\n${transcript}\n\nWrite your updated notes ABOUT @${username}.`;
    const out = await llm.chat([{ role: 'system', content: sys }, { role: 'user', content: user }], null, { background: true, lobe: 'articulate' });
    const profile = String(out.content || '').replace(/^\s*(profile|notes)( on @?\w+)?:\s*/i, '').trim().slice(0, 1200);
    if (profile.length > 20) {
      await query(
        `INSERT INTO adam_people (username, user_id, profile, msg_count, updated_at) VALUES ($1,$2,$3,1,NOW())
         ON CONFLICT (username) DO UPDATE SET profile = $3, user_id = $2, updated_at = NOW()`,
        [String(username).toLowerCase(), userId, profile]
      );
      log(`updated profile of @${username}`);
    }
  } catch (e) { log(`relationship refresh error: ${e.message}`); }
}

// Called after each exchange. Bumps the counter; refreshes the profile when the
// person is new or every few messages (so it stays current without re-summarizing
// every turn). Fire-and-forget from the DM loop.
async function observe(username, userId, adamId, { log = () => {} } = {}) {
  if (!username) return;
  try {
    const uname = String(username).toLowerCase();
    await query(
      `INSERT INTO adam_people (username, user_id, msg_count, updated_at) VALUES ($1,$2,1,NOW())
       ON CONFLICT (username) DO UPDATE SET msg_count = adam_people.msg_count + 1, user_id = COALESCE(adam_people.user_id, $2)`,
      [uname, userId]
    );
    const row = await getProfile(uname);
    const n = row ? row.msg_count : 1;
    if (!row || !row.profile || n <= 2 || n % 4 === 0) await refresh(username, userId, adamId, { log });
  } catch (e) { log(`observe error: ${e.message}`); }
}

module.exports = { ensureSchema, getProfile, refresh, observe };
