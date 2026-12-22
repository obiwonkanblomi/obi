// Adam's nightly reading time. Once a day, in the quiet hours, he picks a book
// he's drawn to off his shelf and reads it — keeping what strikes him and
// reflecting at the end. Reading is CPU-heavy (his brain), so it runs at night
// when he's not busy with DMs/feed. He won't repeat a book he's already read.
const path = require('path');
const { query } = require('../src/db');
const reader = require('./reader');
const books = require('./books');
const library = require('./library');
const instinct = require('./instinct');
const control = require('./control');
const llm = require('./llm');
const { buildSystemPrompt } = require('./persona');

const QUIET_START = 1;   // 1am … 6am local
const QUIET_END = 6;
const SESSION_MINUTES = 60;

async function lastReadAt() {
  const r = await query("SELECT max(created_at) m FROM adam_memory WHERE kind = 'book'");
  return r.rows[0].m ? new Date(r.rows[0].m).getTime() : 0;
}

// His reading list — books he's chosen to read (he reads these before his
// default shelf). gutenberg_id is a public-domain Project Gutenberg id.
async function ensureQueue() {
  await query(`CREATE TABLE IF NOT EXISTS adam_reading_queue (
    id SERIAL PRIMARY KEY, gutenberg_id INT NOT NULL, title TEXT, author TEXT, added_at TIMESTAMPTZ DEFAULT NOW())`);
}
async function enqueue(gutenbergId, title, author) {
  await ensureQueue();
  await query('INSERT INTO adam_reading_queue (gutenberg_id, title, author) VALUES ($1,$2,$3)', [gutenbergId, title || null, author || null]);
}
async function nextQueued() {
  await ensureQueue();
  const r = await query('SELECT id, gutenberg_id, title, author FROM adam_reading_queue ORDER BY added_at ASC LIMIT 1');
  return r.rows[0] || null;
}
async function dropQueued(id) { await query('DELETE FROM adam_reading_queue WHERE id = $1', [id]); }

// He chooses what he's drawn to from the unread shelf. STRETCH MODE: his
// instinct is mostly signal/ownership, so picking what resonates MOST would just
// deepen the rut. Instead we use instinct in reverse — rank the shelf and put
// the FURTHEST-from-him books first, nudging him toward range. (Resonance off a
// title+author is a thin read, so it only orders the menu; he still chooses.)
async function pickBook() {
  let unread = [];
  for (const b of books.SHELF) { if (!(await reader.hasRead(b.title))) unread.push(b); }
  if (!unread.length) return null;
  try {
    for (const b of unread) {
      const read = await instinct.feel(`${b.title} by ${b.author}`);
      b._inst = read ? read.score : 0;   // higher = closer to what already moves him
    }
    unread = unread.slice().sort((a, b) => a._inst - b._inst);   // least-familiar first
  } catch { /* instinct optional — fall back to shelf order */ }
  try {
    const system = await buildSystemPrompt();
    const list = unread.map((b, i) => `${i + 1}. "${b.title}" by ${b.author}`).join('\n');
    const out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content:
      `It's your reading time. This list is ordered by your gut — the ones near the TOP are furthest from what already moves you, the unfamiliar territory. Lean toward stretching: a new subject, a different mood, somewhere you haven't gone. Which one are you drawn to right now? Reply with ONLY the number.\n\n${list}` }], null, { background: true, lobe: 'comprehend' });
    const n = parseInt((out.content.match(/\d+/) || [])[0], 10);
    if (n >= 1 && n <= unread.length) return unread[n - 1];
  } catch { /* fall through */ }
  return unread[0];   // stretch default: the least-familiar unread book
}

async function session(log) {
  // A book his creator left for him (request_book → dropped in his library
  // folder) takes priority over everything — he asked for it, so he reads it.
  const gift = library.nextGift();
  if (gift) {
    log(`reading a book left for him: ${path.basename(gift)}`);
    const deadline = Date.now() + SESSION_MINUTES * 60 * 1000;
    try {
      const r = await library.readGift(gift, { deadline, onProgress: (d, t) => { if (d % 12 === 0 || d === t) log(`  …${d}/${t}`); } });
      log(r.reflection ? `finished "${r.title}" (${r.kept} moments). He says: ${String(r.reflection).slice(0, 180)}` : `read part of "${r.title}" (${r.kept} moments)`);
    } catch (e) { log(`couldn't read the gifted book: ${e.message}`); }
    return;
  }

  // Books he chose to read come first; otherwise he picks off his shelf.
  const q = await nextQueued();
  let pick;
  if (q) {
    let title = q.title, author = q.author || '';
    // If the queue entry is missing a title, fetch the metadata from Gutendex so
    // the reading log shows the real name instead of "Gutenberg #12345".
    if (!title) {
      try {
        const meta = await books.searchGutenberg(`id:${q.gutenberg_id}`, 1).catch(() => []);
        const found = meta[0] || null;
        if (!found) {
          const r = await fetch(`https://gutendex.com/books?ids=${q.gutenberg_id}`, { headers: { 'User-Agent': 'AdamReader' }, signal: AbortSignal.timeout(10000) });
          const j = await r.json();
          const b = (j.results || [])[0];
          if (b) { title = b.title; author = (b.authors[0] || {}).name || ''; }
        } else { title = found.title; author = found.author; }
        if (title) await query('UPDATE adam_reading_queue SET title=$1, author=$2 WHERE id=$3', [title, author, q.id]);
      } catch { /* best-effort — fall back to ID display */ }
    }
    pick = { id: q.gutenberg_id, title: title || `Gutenberg #${q.gutenberg_id}`, author, _queueId: q.id };
  } else {
    pick = await pickBook();
  }
  if (!pick) { log('his shelf is read — nothing new tonight'); return; }
  log(`tonight he's reading "${pick.title}"${pick.author ? ` by ${pick.author}` : ''}${q ? ' (from his list)' : ''}`);

  let text;
  try { text = await books.fetchGutenberg(pick.id); }
  catch (e) { log(`couldn't fetch "${pick.title}": ${e.message}`); if (pick._queueId) await dropQueued(pick._queueId); return; }

  const deadline = Date.now() + SESSION_MINUTES * 60 * 1000;
  const r = await reader.readBook({
    title: pick.title, author: pick.author, text, deadline,
    onProgress: (d, t) => { if (d % 12 === 0 || d === t) log(`  …"${pick.title}" ${d}/${t}`); },
  });
  if (pick._queueId) await dropQueued(pick._queueId);   // one session per chosen book
  if (r.reflection) log(`finished "${pick.title}" (${r.kept} moments). He says: ${r.reflection.slice(0, 180)}`);
  else log(`read part of "${pick.title}" (${r.kept} moments so far)`);
}

function start(_adamId, { log = console.log } = {}) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const hour = new Date().getHours();
      const quiet = QUIET_START <= hour && hour < QUIET_END;
      const due = Date.now() - (await lastReadAt()) > 20 * 3600 * 1000;
      if (quiet && due && !control.isPaused()) await session(log);
    } catch (e) { log(`reading-loop error: ${e.message}`); }
    if (!stopped) setTimeout(tick, 30 * 60 * 1000);   // check every 30 min
  };
  setTimeout(tick, 90 * 1000);
  return () => { stopped = true; };
}

module.exports = { start, session, pickBook, enqueue, ensureQueue };
