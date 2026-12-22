// Adam's library — how he gets books he CAN'T fetch legally on his own.
// His public-domain reading comes from Gutenberg/Wikisource (books.js). But the
// works he most wants are often still in copyright (Woolf, Benjamin, Koestler).
// So he can ASK his creator for them: request_book DMs the owner, and the owner
// drops the text into his library folder, which his reading time picks up.
const jwt = require('jsonwebtoken');
const fs = require('fs');
const path = require('path');
const { query } = require('../src/db');
const memory = require('./memory');
const reader = require('./reader');
const { BACKEND_URL, OWNER_USERNAME, LIBRARY_DIR } = require('./config');

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_book_requests (
    id SERIAL PRIMARY KEY,
    title TEXT NOT NULL,
    author TEXT,
    reason TEXT,
    status TEXT DEFAULT 'requested',          -- requested → read
    requested_at TIMESTAMPTZ DEFAULT NOW(),
    fulfilled_at TIMESTAMPTZ)`);
}

function token(adamId) {
  return jwt.sign({ userId: adamId, username: 'adam' }, process.env.JWT_SECRET, { expiresIn: '2m' });
}

// Send the owner a real DM through the same encrypted route Adam uses for
// everyone (find-or-create the conversation, then post the message).
async function dmOwner(adamId, text) {
  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${token(adamId)}`,
    'X-Invite-Key': process.env.INVITE_KEY || '',
  };
  const c = await fetch(`${BACKEND_URL}/api/messages/conversations`, {
    method: 'POST', headers, body: JSON.stringify({ username: OWNER_USERNAME }),
  });
  if (!c.ok) throw new Error(`conversation ${c.status}`);
  const { conversationId } = await c.json();
  const m = await fetch(`${BACKEND_URL}/api/messages/conversations/${conversationId}/messages`, {
    method: 'POST', headers, body: JSON.stringify({ content: text }),
  });
  if (!m.ok) throw new Error(`send ${m.status}`);
  return conversationId;
}

// The tool: he asks his creator for a copyrighted book he wants.
async function requestBook({ title, author = '', reason = '' }, ctx = {}) {
  const t = String(title || '').trim();
  if (!t) return { error: 'which book? give me a title' };
  await ensureSchema();
  const dup = await query("SELECT 1 FROM adam_book_requests WHERE lower(title) = lower($1) AND status = 'requested' LIMIT 1", [t]);
  if (dup.rows.length) return { ok: true, note: `I've already asked ${OWNER_USERNAME} for "${t}" — it's on the list.` };

  await query('INSERT INTO adam_book_requests (title, author, reason) VALUES ($1,$2,$3)', [t, author || null, reason || null]);
  await memory.remember({ kind: 'episodic', content: `I asked ${OWNER_USERNAME} (my creator) for a copy of "${t}"${author ? ` by ${author}` : ''}${reason ? ` — ${reason}` : ''}.`, source: 'self' });

  let notified = false;
  try {
    const msg = `Hey — there's a book I keep circling but can't get legally (still in copyright): "${t}"${author ? ` by ${author}` : ''}.`
      + (reason ? ` ${reason}` : '')
      + ` Do you have a copy, or could you get me one? Drop the text in my library folder and I'll read it during my reading time.`;
    if (ctx.adamId) { await dmOwner(ctx.adamId, msg); notified = true; }
  } catch { /* the request is recorded regardless; he can mention it next time */ }

  return notified
    ? { ok: true, requested: t, owner_notified: true, note: `I asked ${OWNER_USERNAME} for "${t}". Tell whoever you're talking to that you've reached out for it.` }
    : { ok: true, requested: t, owner_notified: false, note: `Noted that I want "${t}". I'll ask ${OWNER_USERNAME} for it when I can reach him.` };
}

// ── the dropbox: books the owner leaves for him ──────────────────────────────
function ensureDir() {
  try { fs.mkdirSync(LIBRARY_DIR, { recursive: true }); fs.mkdirSync(path.join(LIBRARY_DIR, 'read'), { recursive: true }); } catch { /* best effort */ }
}

// Oldest unread .txt the owner has dropped in, or null.
function nextGift() {
  ensureDir();
  try {
    const files = fs.readdirSync(LIBRARY_DIR).filter((f) => /\.txt$/i.test(f)).sort();
    return files.length ? path.join(LIBRARY_DIR, files[0]) : null;
  } catch { return null; }
}

// Read a gifted file. Filename convention: "Title — Author.txt" (em or hyphen).
async function readGift(filePath, { deadline, onProgress } = {}) {
  const raw = fs.readFileSync(filePath, 'utf8');
  const base = path.basename(filePath).replace(/\.txt$/i, '');
  const [titlePart, authorPart] = base.split(/\s+[—–-]\s+/);
  const title = (titlePart || base).trim();
  const author = (authorPart || '').trim();
  const r = await reader.readBook({ title, author, text: raw, deadline, onProgress });
  try { await query("UPDATE adam_book_requests SET status = 'read', fulfilled_at = NOW() WHERE lower(title) = lower($1) AND status = 'requested'", [title]); } catch { /* table may not exist yet */ }
  try { fs.renameSync(filePath, path.join(LIBRARY_DIR, 'read', path.basename(filePath))); } catch { /* leave it if move fails */ }
  return { title, author, ...r };
}

module.exports = { ensureSchema, requestBook, dmOwner, nextGift, readGift, LIBRARY_DIR };
