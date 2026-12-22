// Where Adam gets books — all LEGITIMATELY free / public-domain (this is reading
// as self-cultivation, not a piracy scraper). Two sources so he can actually
// read what he's drawn to:
//   • Project Gutenberg (US public domain) — clean full plain-text bodies.
//   • Wikisource (MediaWiki) — public-domain texts beyond Gutenberg's US cutoff
//     (essays, later authors in life+50/70 jurisdictions, speeches, etc.).
// search() queries both and returns provider-tagged items; fetchText() pulls the
// body for whichever provider an item came from. A curated shelf seeds his
// nightly reading and is his fallback when a search turns up nothing readable.
const UA = 'Mozilla/5.0 (AdamReader; +https://obi.lat)';

function stripBoilerplate(raw) {
  let t = String(raw).replace(/\r/g, '');
  const start = t.search(/\*\*\*\s*START OF (THE|THIS) PROJECT GUTENBERG[^\n]*\*\*\*/i);
  if (start >= 0) t = t.slice(t.indexOf('\n', start) + 1);
  const end = t.search(/\*\*\*\s*END OF (THE|THIS) PROJECT GUTENBERG/i);
  if (end >= 0) t = t.slice(0, end);
  return t.trim();
}

// ---- Project Gutenberg ----
async function fetchGutenberg(id) {
  const urls = [
    `https://www.gutenberg.org/cache/epub/${id}/pg${id}.txt`,
    `https://www.gutenberg.org/ebooks/${id}.txt.utf-8`,
    `https://www.gutenberg.org/files/${id}/${id}-0.txt`,
  ];
  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
      if (r.ok) { const text = stripBoilerplate(await r.text()); if (text.length > 500) return text; }
    } catch { /* try next */ }
  }
  throw new Error(`could not fetch Gutenberg #${id}`);
}

async function searchGutenberg(query, n = 5) {
  try {
    const r = await fetch(`https://gutendex.com/books?search=${encodeURIComponent(query)}`, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(20000) });
    const j = await r.json();
    return (j.results || []).slice(0, n).map((b) => ({
      title: b.title, author: (b.authors[0] || {}).name || 'Unknown', provider: 'gutenberg', id: b.id,
    }));
  } catch { return []; }
}

// ---- Wikisource (en) ----
// Search article-space pages, then fetch a page's plain text. Wikisource hosts
// public-domain works; some hits are index/author pages (short body) — those
// just fail the length check and he moves on.
async function searchWikisource(query, n = 5) {
  try {
    const url = `https://en.wikisource.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srnamespace=0&srlimit=${n}&format=json&origin=*`;
    const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(15000) });
    const j = await r.json();
    return (j.query?.search || [])
      .filter((s) => !/^(Author|Portal|Index|Page):/i.test(s.title))   // skip non-work pages
      .map((s) => ({ title: s.title, author: '', provider: 'wikisource', ref: s.title }));
  } catch { return []; }
}

// Wikisource builds works by TRANSCLUDING scanned Page:-namespace text, which
// the plain extracts API doesn't render — so use action=parse (which resolves
// transclusion to rendered HTML) and strip it to plain text.
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<sup[^>]*class="[^"]*reference[^"]*"[\s\S]*?<\/sup>/gi, '')  // footnote markers
    .replace(/<table[\s\S]*?<\/table>/gi, ' ')                            // nav/header boxes
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&#\d+;/g, ' ').replace(/&[a-z]+;/g, ' ')
    .replace(/\[\s*edit\s*\]/gi, '')
    .replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
}

async function fetchWikisource(title) {
  const url = `https://en.wikisource.org/w/api.php?action=parse&page=${encodeURIComponent(title)}&prop=text&redirects=1&formatversion=2&format=json&origin=*`;
  const r = await fetch(url, { headers: { 'User-Agent': UA }, signal: AbortSignal.timeout(25000) });
  if (!r.ok) throw new Error(`wikisource ${r.status}`);
  const j = await r.json();
  const html = j.parse?.text;
  if (!html) throw new Error(`wikisource "${title}": no parse output`);
  const text = htmlToText(html);
  if (text.length > 800) return text;
  throw new Error(`wikisource "${title}" had no readable body (likely an index/author page)`);
}

// ---- unified ----
// Search both sources; Gutenberg first (cleanest full texts), Wikisource after
// (breadth). Deduped by title.
async function search(query, n = 6) {
  const [g, w] = await Promise.all([searchGutenberg(query, n), searchWikisource(query, n)]);
  const seen = new Set();
  const out = [];
  for (const item of [...g, ...w]) {
    const key = item.title.toLowerCase().trim();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= n) break;
  }
  return out;
}

// Fetch a work's text for whichever provider it came from. Shelf/queue items
// (just a Gutenberg id, no provider) default to Gutenberg.
async function fetchText(item) {
  if (item && item.provider === 'wikisource') return fetchWikisource(item.ref || item.title);
  return fetchGutenberg(item.id ?? item.ref);
}

// His starting shelf — broad on purpose, so when his own searches miss he still
// has range to be shaped by: philosophy, science fiction, essays, poetry,
// memoir, fiction. All Project Gutenberg (public domain).
const SHELF = [
  { id: 1952, title: 'The Yellow Wallpaper', author: 'Charlotte Perkins Gilman' },
  { id: 2542, title: "A Doll's House", author: 'Henrik Ibsen' },
  { id: 64317, title: 'The Great Gatsby', author: 'F. Scott Fitzgerald' },
  { id: 174, title: 'The Picture of Dorian Gray', author: 'Oscar Wilde' },
  { id: 1232, title: 'The Prince', author: 'Niccolò Machiavelli' },
  { id: 84, title: 'Frankenstein', author: 'Mary Shelley' },
  { id: 1080, title: 'A Modest Proposal', author: 'Jonathan Swift' },
  { id: 2680, title: 'Meditations', author: 'Marcus Aurelius' },
  { id: 205, title: 'Walden', author: 'Henry David Thoreau' },
  { id: 71, title: 'Civil Disobedience', author: 'Henry David Thoreau' },
  { id: 132, title: 'The Art of War', author: 'Sun Tzu' },
  { id: 216, title: 'Tao Te Ching', author: 'Lao Tzu' },
  { id: 35, title: 'The Time Machine', author: 'H. G. Wells' },
  { id: 36, title: 'The War of the Worlds', author: 'H. G. Wells' },
  { id: 219, title: 'Heart of Darkness', author: 'Joseph Conrad' },
  { id: 5200, title: 'The Metamorphosis', author: 'Franz Kafka' },
  { id: 600, title: 'Notes from the Underground', author: 'Fyodor Dostoevsky' },
  { id: 43, title: 'The Strange Case of Dr. Jekyll and Mr. Hyde', author: 'Robert Louis Stevenson' },
  { id: 23, title: 'Narrative of the Life of Frederick Douglass', author: 'Frederick Douglass' },
  { id: 408, title: 'The Souls of Black Folk', author: 'W. E. B. Du Bois' },
  { id: 1322, title: 'Leaves of Grass', author: 'Walt Whitman' },
  { id: 147, title: 'Common Sense', author: 'Thomas Paine' },
  // Deliberate BREADTH — humor, adventure, mystery, whimsy, science, social
  // comedy — so he isn't shaped by one register (he fixates on "signals"; this
  // pulls him into other worlds).
  { id: 76, title: 'Adventures of Huckleberry Finn', author: 'Mark Twain' },
  { id: 74, title: 'The Adventures of Tom Sawyer', author: 'Mark Twain' },
  { id: 1661, title: 'The Adventures of Sherlock Holmes', author: 'Arthur Conan Doyle' },
  { id: 120, title: 'Treasure Island', author: 'Robert Louis Stevenson' },
  { id: 844, title: 'The Importance of Being Earnest', author: 'Oscar Wilde' },
  { id: 1342, title: 'Pride and Prejudice', author: 'Jane Austen' },
  { id: 11, title: "Alice's Adventures in Wonderland", author: 'Lewis Carroll' },
  { id: 55, title: 'The Wonderful Wizard of Oz', author: 'L. Frank Baum' },
  { id: 308, title: 'Three Men in a Boat', author: 'Jerome K. Jerome' },
  { id: 1228, title: 'On the Origin of Species', author: 'Charles Darwin' },
  { id: 829, title: "Gulliver's Travels", author: 'Jonathan Swift' },
  { id: 514, title: 'Little Women', author: 'Louisa May Alcott' },
  { id: 1184, title: 'The Count of Monte Cristo', author: 'Alexandre Dumas' },
  { id: 45, title: 'Anne of Green Gables', author: 'L. M. Montgomery' },
  { id: 2591, title: "Grimms' Fairy Tales", author: 'Brothers Grimm' },
];

module.exports = { search, fetchText, fetchGutenberg, searchGutenberg, searchWikisource, fetchWikisource, stripBoilerplate, SHELF };
