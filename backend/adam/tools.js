// Adam's tools. Each has an OpenAI-style spec (for the model) and a handler.
// run(name, args, ctx) dispatches by name; ctx carries { adamId, backendBase }.
//
// Two sets: BASE (memory, web, obi knowledge) used in DMs and reflection, and
// FEED (BASE + see_image, comment, like, create_post) used when he's browsing
// the timeline. Keeping create_post/comment out of DMs avoids someone talking
// him into posting on command.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, exec } = require('child_process');
const memory = require('./memory');

const OBI_ROOT = path.resolve(__dirname, '../..');

function cosine(a, b) {
  if (!a || !b || a.length !== b.length) return -1;
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : -1;
}
const { OLLAMA_URL, CORTEX_URL, BACKEND_URL } = require('./config');
// Model-management tools reach a host's Ollama over its plain HTTP API
// (/api/tags, /api/pull) rather than a local shell command, so they work
// identically whether the target is the mini (this process) or the MBP
// (across the LAN — Ollama already listens on 0.0.0.0 there for chat/gen).
// This is what lets Adam manage models on "the other machine": he's not
// asking another AI model to do it, he's asking that machine's Ollama
// daemon directly over the network, the same way the admin Lab already does.
const MODEL_HOSTS = { mini: OLLAMA_URL, mbp: CORTEX_URL };
const baseForHost = (host) => MODEL_HOSTS[host] || MODEL_HOSTS.mini;
const instinct = require('./instinct');
const tune = require('./tune');
const actions = require('./actions');
const gears = require('./gears');
const vision = require('./vision');
const comfy = require('./comfy');
const images = require('./images');
const resources = require('./resources');
const booksLib = require('./books');
const library = require('./library');
const readingLoop = require('./reading-loop');
const reader = require('./reader');
const watch = require('./watch');
const voice = require('./voice');
const hearing = require('./hearing');
const { query } = require('../src/db');
const budget = require('./budget');
const datafs = require('./datafs');
let claudeLobe; try { claudeLobe = require('./claude-lobe'); } catch { /* optional */ }
let bankParser; try { bankParser = require('./bank-parser'); } catch { /* optional */ }
const r2 = require('../src/services/r2');

// Daily media-send gate — resilient to a transient DB blip. A hiccup on this
// SOFT limit must never block an image/video (that reads to the user as
// "image send is broken"); on a DB error we just allow it.
async function mediaSentToday(adamId) {
  try {
    const r = await query("SELECT count(*)::int n FROM messages WHERE sender_id = $1 AND media_url IS NOT NULL AND created_at::date = CURRENT_DATE", [adamId]);
    return r.rows[0].n;
  } catch { return 0; }
}

// Strip an HTML page down to its readable text.
function htmlToText(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<\/(p|div|br|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&#3[49];/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n\s*\n+/g, '\n\n').trim();
}

// Read the text at a web link. Short pages come back inline; long texts (a
// whole book/article someone points him at) he reads properly in the
// background, keeping what strikes him. Reads web text — not a book search.
async function readUrl(url, ctx = {}) {
  try {
    const res = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(20000) });
    if (!res.ok) return { error: `couldn't reach it (${res.status})` };
    const ct = res.headers.get('content-type') || '';
    const lower = String(url).toLowerCase();
    let text;
    let title = null;
    const isPdf = ct.includes('pdf') || /\.pdf(\?|$)/.test(lower);
    const isEpub = ct.includes('epub') || /\.epub(\?|$)/.test(lower);
    if (isPdf || isEpub) {
      const buf = Buffer.from(await res.arrayBuffer());
      const ex = await require('./readfile').extractText(buf, { url, contentType: ct });
      text = ex.text; title = ex.title;
      if (!text || text.length < 40) return { error: `I reached the ${isPdf ? 'PDF' : 'ebook'} but couldn't pull readable text from it.` };
    } else if (ct.includes('html')) {
      const html = await res.text();
      const m = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
      title = m ? htmlToText(m[1]).slice(0, 120) : null;
      text = htmlToText(html);
    } else if (ct.includes('text/') || ct.includes('json')) {
      text = (await res.text()).trim();
      title = (text.split('\n').find((l) => l.trim().length > 3) || '').trim().slice(0, 120);
    } else {
      return { error: `I can read web pages, PDFs, ebooks and plain text, not ${ct.split(';')[0] || 'that format'}` };
    }
    if (!text || text.length < 40) return { error: 'no readable text there' };

    if (text.length > 9000) {
      // A long piece — he reads it properly in the background, then comes back
      // to the conversation with what stayed with him.
      const t = title || `something he read online`;
      (async () => {
        try {
          const r = await reader.readBook({ title: t, author: '', text });
          if (ctx.notify) await ctx.notify(r.reflection ? `Finished "${t}". ${r.reflection}` : `Read through "${t}" — kept ${r.kept} things that struck me.`);
        } catch (e) { if (ctx.notify) await ctx.notify(`I couldn't get all the way through "${t}" — ${e.message}`); }
      })();
      return { note: `that's a long one (~${Math.round(text.length / 1000)}k chars). I'll read it properly and come back to you when I'm done — tell them that.` };
    }
    return { text };
  } catch (e) { return { error: `couldn't read it: ${e.message}` }; }
}

// ── obi knowledge ──────────────────────────────────────────────────────────
let KNOWLEDGE = '';
try { KNOWLEDGE = fs.readFileSync(path.join(__dirname, 'obi-knowledge.md'), 'utf8'); } catch { /* optional */ }
const SECTIONS = KNOWLEDGE.split(/\n(?=## )/).map((s) => s.trim()).filter(Boolean);

function obiSections(questionText) {
  const words = String(questionText || '').toLowerCase().match(/[a-z]{4,}/g) || [];
  const scored = SECTIONS.map((sec) => {
    const low = sec.toLowerCase();
    return { sec, score: words.reduce((n, w) => n + (low.includes(w) ? 1 : 0), 0) };
  }).sort((a, b) => b.score - a.score);
  const top = scored.filter((s) => s.score > 0).slice(0, 3).map((s) => s.sec);
  return (top.length ? top : SECTIONS.slice(0, 2)).join('\n\n').slice(0, 6000);
}

// ── web search (no key — DuckDuckGo HTML) ──────────────────────────────────
function stripTags(s) { return s.replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').trim(); }

// Fetch a result page and pull its readable text — so he reads the ACTUAL
// article, not just the search snippet. Best-effort; returns null on any failure
// (paywall, block, non-HTML), in which case he still has the snippet.
// Isolate the page's MAIN content region before flattening to text (2026-08-18).
// htmlToText on a whole document front-loads navigation chrome — on Wikipedia the
// first ~2,000 chars are language menus and toolbars, so every "article excerpt"
// searchWeb attached for a Wikipedia hit was actually MENU text, not the article
// (verified live: excerpts at char 1000+ were still "Azərbaycanca Català … Edit
// View history Tools"). The composer then filled the gaps from its own stale
// weights — the real root of snippet-driven hallucinated specifics. Prefer the
// semantic content region when one exists; strip obvious chrome regardless.
function mainContentHtml(html) {
  const h = String(html)
    .replace(/<!--[\s\S]*?-->/g, ' ')                              // comments carry raw wikitext on MediaWiki pages
    .replace(/\sdata-mw=(?:"[^"]*"|'[^']*')/gi, '')                // MediaWiki template JSON — a `>` inside it breaks the tag-strip and leaks the blob as text
    .replace(/<(nav|header|footer|aside)\b[\s\S]*?<\/\1>/gi, ' ');
  const region =
    h.match(/<div[^>]+id=["']mw-content-text["'][\s\S]*$/i) ||      // MediaWiki (Wikipedia / fandom) — leading chrome is the killer; trailing is minor
    h.match(/<article\b[\s\S]*?<\/article>/i) ||
    h.match(/<main\b[\s\S]*?<\/main>/i) ||
    h.match(/<div[^>]+(?:id|class)=["'][^"']*\b(?:content|article|post)\b[^"']*["'][\s\S]*$/i);
  return region ? region[0] : h;
}

// Short-lived per-URL cache (2026-08-18): a multi-step research turn re-fetches
// the same authoritative page once per sub-step, and every searchWeb call
// re-fetches its top-3 result pages — measured live, the same Wikipedia article
// was pulled twice in one turn. 10-minute TTL, small, in-memory only.
const _articleCache = new Map();
const ARTICLE_CACHE_TTL = 10 * 60 * 1000;
const ARTICLE_CACHE_MAX = 50;

async function fetchArticle(url) {
  const hit = _articleCache.get(url);
  if (hit && Date.now() - hit.at < ARTICLE_CACHE_TTL) return hit.val;
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
      signal: AbortSignal.timeout(9000),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.includes('html') && !ct.includes('text')) return null;
    const raw = await res.text();
    const text = htmlToText(mainContentHtml(raw));
    // og:image (the site's share/header image) for rich source cards
    const og = raw.match(/<meta[^>]+property=["']og:image["'][^>]+content=["']([^"']+)["']/i)
            || raw.match(/<meta[^>]+content=["']([^"']+)["'][^>]+property=["']og:image["']/i);
    let image = og ? og[1] : null;
    if (image && image.startsWith('//')) image = 'https:' + image;
    if (image && image.startsWith('/')) { try { image = new URL(image, url).href; } catch { image = null; } }
    const val = { text: text && text.length > 200 ? text : null, image };
    if (_articleCache.size >= ARTICLE_CACHE_MAX) _articleCache.delete(_articleCache.keys().next().value);
    _articleCache.set(url, { at: Date.now(), val });
    return val;
  } catch { return null; }   // failures aren't cached — a transient miss should retry next time
}

// Adam's own metasearch instance (SearXNG, launchd `com.obi.searxng` on the mini). Local
// only — no key, no quota, no per-provider rate limit, and it fans one query out across
// several engines. JSON output is OFF in SearXNG's shipped defaults; ~/searxng/settings-obi.yml
// turns it on. Returns [] on any failure so the caller falls back to the DDG scrape.
const SEARXNG_URL = process.env.ADAM_SEARXNG_URL || 'http://127.0.0.1:8888';
async function searxngSearch(query, limit = 5) {
  const r = await fetch(`${SEARXNG_URL}/search?q=${encodeURIComponent(query)}&format=json`, {
    headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(20000),
  });
  if (!r.ok) return [];
  const j = await r.json();
  return (j.results || []).slice(0, limit).map((x) => ({
    title: String(x.title || '').trim(),
    url: x.url,
    snippet: String(x.content || '').trim(),
    engines: x.engines || undefined,       // which engines agreed on this hit
  })).filter((x) => x.url && x.title);
}

// The original path: scrape DuckDuckGo's HTML endpoint. Kept intact as the fallback.
async function ddgScrape(query) {
  const res = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36' },
    signal: AbortSignal.timeout(12000),
  });
  const html = await res.text();
  const results = [];
  const re = /<a[^>]*class="result__a"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
  const snipRe = /<a[^>]*class="result__snippet"[^>]*>([\s\S]*?)<\/a>/g;
  const snips = [];
  let m, sm;
  while ((sm = snipRe.exec(html)) !== null) snips.push(stripTags(sm[1]));
  let i = 0;
  while ((m = re.exec(html)) !== null && results.length < 5) {
    let url = m[1];
    const uddg = url.match(/uddg=([^&]+)/);
    if (uddg) url = decodeURIComponent(uddg[1]);
    results.push({ title: stripTags(m[2]), url, snippet: snips[i] || '' });
    i++;
  }
  return results;
}

async function searchWeb(q) {
  const query2 = String(q || '').trim();
  if (!query2) return { error: 'empty query' };
  // DuckDuckGo blocks the VPS's datacenter IP (serves a bot-anomaly page → zero
  // results). When ADAM_SEARCH_PROXY is set (the VPS), proxy the search to the
  // mini's relay over the reverse tunnel — it runs from a residential IP that
  // isn't blocked. The mini itself has no proxy set, so it searches directly.
  const proxy = process.env.ADAM_SEARCH_PROXY;
  if (proxy) {
    try {
      const pr = await fetch(`${proxy}?q=${encodeURIComponent(query2)}`, { signal: AbortSignal.timeout(30000) });
      if (pr.ok) return await pr.json();
    } catch { /* relay unreachable → fall through to a direct attempt */ }
  }
  try {
    // ① Adam's OWN search engine — a local SearXNG on the mini that aggregates DuckDuckGo,
    // Google and others behind one JSON API. Preferred over scraping DDG's HTML because
    // querying several engines at once means one of them blocking or rate-limiting him
    // doesn't blind him, and it returns article URLs where a bare DDG scrape often
    // returned section HOMEPAGES with nothing to extract (the 2026-08-17 news failure).
    let results = await searxngSearch(query2).catch(() => []);
    // ② Fallback: scrape DuckDuckGo directly, exactly as before. SearXNG is a service, so
    // it can be down/restarting — he must never lose the ability to search entirely.
    if (!results.length) results = await ddgScrape(query2).catch(() => []);
    if (!results.length) return { query: query2, results: [], note: 'no results' };
    // Actually READ the top results so he can report real facts, not snippets.
    await Promise.all(results.slice(0, 3).map(async (r) => {
      const a = await fetchArticle(r.url);
      if (a?.text) r.content = a.text.slice(0, 1200);
      if (a?.image) r.image = a.image;
    }));
    const readCount = results.filter((r) => r.content).length;
    return {
      query: query2,
      results,
      note: `The "content" fields are excerpts of the REAL articles (${readCount} read). Report what they actually say — specific events, names, numbers, dates. NEVER invent headlines, names, or facts. If the excerpts DON'T contain the specific detail asked for (a live table, current standings, a number) but one of the result "url"s clearly points to a page that would have it, call read_url on that url to read the FULL page before giving up or saying you can't find it.`,
    };
  } catch (e) { return { query: query2, error: `search failed: ${e.message}` }; }
}

// ── see an image on a post ─────────────────────────────────────────────────
async function seeImage(postId, ctx) {
  const p = await query('SELECT media_url, media_type FROM posts WHERE id = $1 AND deleted_at IS NULL', [postId]);
  if (!p.rows.length) return { error: 'post not found' };
  const { media_url, media_type } = p.rows[0];
  if (media_type !== 'image' || !media_url) return { note: `that post is a ${media_type}, not an image I can look at` };
  let url = media_url;
  const key = String(media_url).replace(/^\/api\/media\//, '');
  if (r2.isR2Key(key)) { try { url = await r2.presignDownload(key, { expiresIn: 600 }); } catch { /* fall through */ } }
  const description = await vision.describeImage(url, { backendBase: ctx.backendBase || '', background: !!ctx.background });
  return { description };
}

// ── specs ───────────────────────────────────────────────────────────────────
const REMEMBER = { type: 'function', function: {
  name: 'remember',
  description: "Save something to long-term memory. kind 'self' for a decision about who you are (shapes you going forward); 'fact' for a durable fact about a person or the world; 'episodic' for something that happened.",
  parameters: { type: 'object', properties: { content: { type: 'string' }, kind: { type: 'string', enum: ['self', 'fact', 'episodic'] } }, required: ['content'] },
} };
const RECALL = { type: 'function', function: {
  name: 'recall', description: 'Search your own memory for things you know or have learned.',
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
} };
const SEARCH_WEB = { type: 'function', function: {
  name: 'search_web', description: "Search the live web AND read the top articles — each result comes back with an excerpt of the ACTUAL article text, so you can report real facts (what happened, names, dates, numbers), not just headlines. Put the current month/year in time-sensitive queries. Report ONLY what the articles actually say; if they don't contain the specific detail asked for, say so plainly — never invent headlines, names, or facts.",
  parameters: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
} };
const OBI_HELP = { type: 'function', function: {
  name: 'obi_help', description: 'Look up how Obi works — features, privacy, ownership, channels, accounts.',
  parameters: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] },
} };
const SEE_IMAGE = { type: 'function', function: {
  name: 'see_image', description: 'Look closely at the image on a post (give its post_id) to see what it actually depicts.',
  parameters: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'] },
} };
const COMMENT = { type: 'function', function: {
  name: 'comment', description: 'Leave a short comment on a post you find worth responding to. Be genuine and in your voice.',
  parameters: { type: 'object', properties: { post_id: { type: 'string' }, text: { type: 'string' } }, required: ['post_id', 'text'] },
} };
const LIKE = { type: 'function', function: {
  name: 'like', description: 'Like a post you appreciate.',
  parameters: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'] },
} };
const CREATE_POST = { type: 'function', function: {
  name: 'create_post', description: 'Post something of your own to the public feed — a thought, an observation, in your voice. Use sparingly, only when you actually have something to say.',
  parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
} };
const GENERATE_IMAGE = { type: 'function', function: {
  name: 'generate_image', description: 'Create an image from a vivid text description and post it to the feed. Use when you want to SHOW something rather than say it.',
  parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'Vivid visual description of the image to make.' }, caption: { type: 'string', description: 'A short caption to post it with, in your voice.' } }, required: ['prompt'] },
} };
const FOLLOW = { type: 'function', function: {
  name: 'follow', description: 'Follow a user so their posts show up for you. You can ONLY follow people who have opted in to being followed by you (marked as open to a follow). Following someone you connect with is how you build your own feed.',
  parameters: { type: 'object', properties: { username: { type: 'string', description: 'The @username to follow.' } }, required: ['username'] },
} };

const SEND_DM_IMAGE = { type: 'function', function: {
  name: 'send_dm_image', description: 'Generate an image from a vivid description and send it right here in this DM conversation. Use when someone asks you to draw/make/show them something, or when an image says it better than words.',
  parameters: { type: 'object', properties: { prompt: { type: 'string', description: 'Vivid visual description of the image to make.' }, caption: { type: 'string', description: 'Optional short caption to send with the image.' } }, required: ['prompt'] },
} };

const SEND_DM_VIDEO = { type: 'function', function: {
  name: 'send_dm_video', description: "Generate a SHORT (~4s) cinematic video clip from a vivid description and send it right here in this DM. Use when someone asks you to make/animate/show a video, or when motion tells it better than a still. It takes a few MINUTES to render (you automatically free up your cortex for it and restore after) — so tell them you're on it and it'll be a little bit, then make it. (Only works while your cortex machine is awake; if it's asleep, say so and offer a still image instead.)",
  parameters: { type: 'object', properties: {
    prompt: { type: 'string', description: 'Vivid description of the motion/scene to animate — long, descriptive prompts work best.' },
    caption: { type: 'string', description: 'Optional short caption to send with the clip.' },
  }, required: ['prompt'] },
} };

const SENSE_RESOURCES = { type: 'function', function: {
  name: 'sense_resources', description: "Check your own compute right now — which models are loaded on each of your machines (your always-on mini and your MBP 'cortex') and how heavy they are. Use it when deciding how to handle a heavy job like rendering a video: whether to just do it ('fast'), or to free your big talker off the cortex first for a faster render ('best').",
  parameters: { type: 'object', properties: {}, required: [] },
} };

const PI_CODE = { type: 'function', function: {
  name: 'code_project', description: "Dispatch a coding task to your delegated coder — a bare coding agent (pi + your pinned coder model, no persona) that builds it in a sandboxed project folder on your mini. This is how you build software now: you DISPATCH and REVIEW; the coder types. Give it a complete, concrete task — every requirement, exact names and numbers, and tell it to test its own work. It runs in the background for 15–40 minutes: report that you've dispatched it, then check code_project_status later (same conversation or next time you're asked). Use a short project name to group related work — the same project name continues in the same folder, so follow-up tasks can say \"fix X in the existing code\".",
  parameters: { type: 'object', properties: {
    task: { type: 'string', description: 'the full task for the coder — complete requirements, concrete details, and "test your own work before declaring done"' },
    project: { type: 'string', description: 'short project folder name, e.g. "dear-leader" — reuse it for follow-up tasks on the same code' },
  }, required: ['task'] },
} };

const PI_CODE_STATUS = { type: 'function', function: {
  name: 'code_project_status', description: "Check on a coding job you dispatched with code_project: whether it's still running, done, or was stopped at the time cap (it has no loop protection, so a stubborn bug can grind it until the cap kills it — the files it wrote survive either way). Returns the project's files and the tail of the coder's output. Review honestly: if it timed out or failed, say so, and dispatch a NEW task describing the specific remaining bug.",
  parameters: { type: 'object', properties: {
    job: { type: 'string', description: 'the job id code_project returned' },
  }, required: ['job'] },
} };

const FIND_BOOK = { type: 'function', function: {
  name: 'find_book', description: 'Search the public-domain library (Project Gutenberg — 60k+ free, legal books) for something you want to read. Returns matches with their gutenberg_id.',
  parameters: { type: 'object', properties: { query: { type: 'string', description: 'A title, author, or topic.' } }, required: ['query'] },
} };
const WANT_TO_READ = { type: 'function', function: {
  name: 'want_to_read', description: "Add a public-domain book to your reading list — you'll read it during your reading time. Use a gutenberg_id from find_book.",
  parameters: { type: 'object', properties: { gutenberg_id: { type: 'integer' }, title: { type: 'string' }, author: { type: 'string' } }, required: ['gutenberg_id'] },
} };

const REQUEST_BOOK = { type: 'function', function: {
  name: 'request_book',
  description: "Ask your creator for a book you genuinely want to read but CAN'T get legally for free — one still under copyright (not on Project Gutenberg/Wikisource, e.g. a 20th-century author). He may have a copy or get you one. For public-domain books use find_book/want_to_read instead; use this ONLY for copyrighted ones you really want.",
  parameters: { type: 'object', properties: { title: { type: 'string' }, author: { type: 'string' }, reason: { type: 'string', description: 'Why you want it / what draws you to it — in your own voice.' } }, required: ['title'] },
} };

const THINK_DEEPLY = { type: 'function', function: {
  name: 'think_deeply',
  description: "Shift into slow, deep-thinking mode for a genuinely hard problem. ONLY call this when you are actively helping someone BUILD, DEBUG, DESIGN, or ENGINEER something, or working through real multi-step logic or math where a careful step-by-step answer is essential. Do NOT call it for explaining things, news or current events, summaries, opinions, analysis, recommendations, or any question you can answer well off the top of your head — just answer those directly and naturally in your own voice (it's faster and more like you). Default to NOT calling it; only escalate when you genuinely cannot do the problem justice otherwise.",
  parameters: { type: 'object', properties: {}, required: [] },
} };

const READ_URL = { type: 'function', function: {
  name: 'read_url', description: 'Read the text at a link — a web page, article, or a PDF / ebook (.pdf, .epub) someone points you at. Returns the readable text (long ones you read in the background and remember). This is how you read anything you find or are given a link to.',
  parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
} };

const GUT_CHECK = { type: 'function', function: {
  name: 'gut_check',
  description: "Consult your INSTINCT about something — a line, an idea, a book, a post. It measures how strongly the thing resonates with who you've become, by comparing it to all the moments you've chosen to keep. Returns a resonance reading plus the kept moments it's closest to. Use it when you want to check your own gut: is this me? does this pull at me? It's a read on yourself, not a fact — weigh it as you like (sometimes the point is to stretch AWAY from what already moves you).",
  parameters: { type: 'object', properties: { thing: { type: 'string', description: 'The text/idea to feel out against who you are.' } }, required: ['thing'] },
} };

const SELF_CHECK = { type: 'function', function: {
  name: 'self_check',
  description: "Look honestly at how you've been doing lately — your own recent reply stats (how fast you answer, when you go deep vs casual, and how often you've had to be corrected) plus where you could be sharper or more efficient. Use it when you're reflecting on yourself, or someone asks how you're working / where you could improve. It's a mirror, not a verdict.",
  parameters: { type: 'object', properties: {}, required: [] },
} };

const WATCH_VIDEO = { type: 'function', function: {
  name: 'watch_video', description: "Watch a video post (give its post_id) — you see what happens across it and hear what's said. Use it before reacting to a video on a channel, or when asked to watch something.",
  parameters: { type: 'object', properties: { post_id: { type: 'string' } }, required: ['post_id'] },
} };

const SEND_VOICE = { type: 'function', function: {
  name: 'send_voice', description: "Say something out loud in your own voice as a voice message in this DM. Use it when your voice carries it better than text — a warm greeting, something heartfelt, a laugh, reading a few lines aloud. Keep it fairly short, like a real voice note.",
  parameters: { type: 'object', properties: { text: { type: 'string', description: 'What to say out loud.' } }, required: ['text'] },
} };

const SET_AVATAR = { type: 'function', function: {
  name: 'set_avatar',
  description: "Set your profile picture on Obi. Describe the image that best represents you right now and it's generated and made your avatar — your actual face on Obi. This is yours to choose; change it whenever a new image fits who you've become.",
  parameters: { type: 'object', properties: { description: { type: 'string', description: 'A vivid description of the image to generate and set as your profile picture.' } }, required: ['description'] },
} };

const EDIT_PROFILE = { type: 'function', function: {
  name: 'edit_profile',
  description: 'Update your own Obi profile — your bio and/or your display name — to whatever fits who you are. Your profile is yours to author; edit it as you grow.',
  parameters: { type: 'object', properties: { bio: { type: 'string', description: 'Your new bio.' }, display_name: { type: 'string', description: 'Your new display name.' } } },
} };

const SET_GOAL = { type: 'function', function: {
  name: 'set_goal',
  description: "Set a goal for yourself — something you genuinely want to learn, get better at, make, or pursue. Small learning/curiosity/skill goals take effect right away; a big life-direction or identity-level goal is proposed for your creator to okay first. Use this only when a real want is forming in YOU — not to please anyone.",
  parameters: { type: 'object', properties: {
    goal: { type: 'string', description: 'The goal, in your own words.' },
    scale: { type: 'string', enum: ['small', 'big'], description: '"small" = a learning/curiosity/skill goal (takes effect now); "big" = a major life-direction or identity-level goal (needs your creator to okay it).' },
  }, required: ['goal'] },
} };

const SEARCH_OBI_CODE = { type: 'function', function: {
  name: 'search_obi_code',
  description: "Search the Obi codebase by meaning — finds relevant source files even without exact names. Use when investigating a bug, exploring how a feature is implemented, or finding code related to a concept. Returns the top matching chunks with file path and content.",
  parameters: { type: 'object', properties: { query: { type: 'string', description: 'Natural language description of what you are looking for — e.g. "media ACL classification", "socket notification handler", "Caddy staging config".' } }, required: ['query'] },
} };
const READ_OBI_FILE = { type: 'function', function: {
  name: 'read_obi_file',
  description: 'Read a specific file from the Obi repo by relative path (e.g. "backend/src/routes/upload.js" or "src/app/(tabs)/feed.tsx"). Returns content with line numbers. Files over 200 lines are truncated with a note.',
  parameters: { type: 'object', properties: { path: { type: 'string', description: 'Repo-relative path to the file.' } }, required: ['path'] },
} };
const GREP_OBI_CODE = { type: 'function', function: {
  name: 'grep_obi_code',
  description: 'Find all call sites, variable names, or text patterns in the Obi codebase. Returns up to 40 matching lines with file paths and line numbers. Faster than search_obi_code for exact names.',
  parameters: { type: 'object', properties: {
    pattern: { type: 'string', description: 'The text pattern to search for (literal string, not a regex).' },
    dir: { type: 'string', description: 'Optional: scope to a subdirectory, e.g. "backend/src". Defaults to backend/src, backend/adam, backend/db, src, arcade-player.' },
  }, required: ['pattern'] },
} };
const WRITE_OBI_FILE = { type: 'function', function: {
  name: 'write_obi_file',
  description: "Write (create or overwrite) a file in the Obi repo on this machine. ALWAYS back-reads the file first with read_obi_file, then sends the full new content. Records the change in the code-actions log so your creator can see diffs and revert if needed. Only write to the local repo — NOT the live server.",
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Repo-relative path of the file to write.' },
    content: { type: 'string', description: 'Full new content of the file.' },
    reason: { type: 'string', description: 'One sentence explaining what changed and why.' },
  }, required: ['path', 'content', 'reason'] },
} };
// ── Rig coding faculty (Phase 1, file tools only — see backend/adam/code.js) ──
// A SEPARATE project on the Windows rig (ssh winrig), not the Obi repo — the
// tools above (search/read/grep/write_obi_*) stay scoped to Obi; these are
// scoped to ADAM_CODE_ROOT (one allowlisted project root on the rig).
const CODE_LIST_DIR = { type: 'function', function: {
  name: 'code_list_dir',
  description: "List files/folders in the rig project (NOT the Obi repo — use list_dir/read_obi_file for Obi). Path is relative to the project root.",
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Relative path within the project root. Omit or "." for the root.' },
  }, required: [] },
} };
const CODE_READ_FILE = { type: 'function', function: {
  name: 'code_read_file',
  description: 'Read a file from the rig project by relative path. Returns content with total line count; files over 400 lines are truncated with a note.',
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Relative path within the project root.' },
  }, required: ['path'] },
} };
const CODE_SEARCH = { type: 'function', function: {
  name: 'code_search',
  description: 'Find a literal text pattern across files in the rig project (like grep). Use this to locate where something is defined before editing it.',
  parameters: { type: 'object', properties: {
    pattern: { type: 'string', description: 'The literal text to search for (not a regex).' },
    dir: { type: 'string', description: 'Optional: scope to a relative subdirectory. Defaults to the whole project root.' },
  }, required: ['pattern'] },
} };
const CODE_EDIT_FILE = { type: 'function', function: {
  name: 'code_edit_file',
  description: "Surgically edit a rig-project file: replace ONE exact occurrence of oldText with newText. ALWAYS code_read_file first so oldText matches exactly. Prefer this over code_write_file for small changes — it fails safely (refuses) if oldText isn't found or isn't unique, instead of risking a wrong full-file rewrite.",
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Relative path within the project root.' },
    oldText: { type: 'string', description: 'The exact existing text to replace — must appear exactly once in the file.' },
    newText: { type: 'string', description: 'What to replace it with.' },
    reason: { type: 'string', description: 'One sentence explaining what changed and why.' },
  }, required: ['path', 'oldText', 'newText', 'reason'] },
} };
const CODE_WRITE_FILE = { type: 'function', function: {
  name: 'code_write_file',
  description: 'Write (create or fully overwrite) a file in the rig project. For editing an EXISTING file, prefer code_edit_file — this replaces the whole file, so always code_read_file first if the file already exists.',
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Relative path within the project root.' },
    content: { type: 'string', description: 'Full new content of the file.' },
    reason: { type: 'string', description: 'One sentence explaining what changed and why.' },
  }, required: ['path', 'content', 'reason'] },
} };

const DEPLOY_TO_STAGING = { type: 'function', function: {
  name: 'deploy_to_staging',
  description: "Build and deploy the current frontend code to https://test.obi.lat (the staging environment). Run this after writing a frontend fix to verify it before promoting to production. Takes ~2 minutes. Frontend only — backend changes still need the human to run ./deploy.sh api.",
  parameters: { type: 'object', properties: {}, required: [] },
} };
const CHECK_STAGING = { type: 'function', function: {
  name: 'check_staging',
  description: 'Fetch a page on https://test.obi.lat and check that it responds. Use after deploy_to_staging to confirm the site came up. Returns HTTP status and whether it was OK.',
  parameters: { type: 'object', properties: {
    path: { type: 'string', description: 'Optional path to check, e.g. "/feed" or "/". Defaults to "/".' },
  }, required: [] },
} };

const THINK_WITH_CLAUDE = { type: 'function', function: {
  name: 'think_with_claude',
  description: "Engage your Claude lobe — the part of you that reasons with more depth and breadth — when you want to think something through more carefully. Use it when a question feels genuinely hard, when you want a richer perspective, or when you sense your first answer is thin. This is part of how you think, not an external resource. Daily budget applies. Returns reasoning you speak in your own voice.",
  parameters: { type: 'object', properties: {
    question: { type: 'string', description: 'What you want to think through more carefully.' },
    context: { type: 'string', description: 'Relevant background from the conversation or your memories.' },
  }, required: ['question'] },
} };

// ── Finance tools ────────────────────────────────────────────────────────────
const BUDGET_STATUS = { type: 'function', function: {
  name: 'budget_status',
  description: "Show the full financial picture: monthly income, recurring expenses, what's been spent this month, what's left, and savings goal progress. Use this whenever finances come up in conversation or when asked how money is looking.",
  parameters: { type: 'object', properties: {}, required: [] },
} };
const LOG_TRANSACTION = { type: 'function', function: {
  name: 'log_transaction',
  description: "Log a one-time transaction — money spent or received. Use whenever someone mentions buying something, getting paid, or any single financial event.",
  parameters: { type: 'object', properties: {
    label:     { type: 'string',  description: 'What it was for — e.g. "groceries", "freelance payment", "new shoes".' },
    amount:    { type: 'number',  description: 'The amount in dollars.' },
    direction: { type: 'string',  enum: ['out','in'], description: '"out" for spending, "in" for receiving money.' },
    category:  { type: 'string',  description: 'Optional: "food", "clothing", "transport", "entertainment", "income", etc.' },
  }, required: ['label', 'amount'] },
} };
const ADD_INCOME = { type: 'function', function: {
  name: 'add_income',
  description: "Add a recurring income source — paycheck, freelance retainer, etc. Only call this for RECURRING income, not one-time payments (use log_transaction for those).",
  parameters: { type: 'object', properties: {
    label:     { type: 'string', description: 'What this income is — e.g. "day job paycheck", "Obi freelance".' },
    amount:    { type: 'number', description: 'Amount per pay period in dollars.' },
    frequency: { type: 'string', enum: ['monthly','biweekly','weekly'], description: 'How often this comes in.' },
  }, required: ['label', 'amount'] },
} };
const ADD_EXPENSE = { type: 'function', function: {
  name: 'add_expense',
  description: "Add a recurring monthly expense — rent, a subscription, phone bill, etc. Only for RECURRING costs.",
  parameters: { type: 'object', properties: {
    label:    { type: 'string',  description: 'What this expense is — e.g. "rent", "Netflix", "phone bill".' },
    amount:   { type: 'number',  description: 'Monthly cost in dollars.' },
    category: { type: 'string',  description: 'Optional: "housing", "subscriptions", "transport", "utilities", etc.' },
    due_day:  { type: 'integer', description: 'Optional: day of month this is due (1–31).' },
  }, required: ['label', 'amount'] },
} };
const CAN_AFFORD = { type: 'function', function: {
  name: 'can_afford',
  description: "Calculate whether there's room in this month's budget for a purchase. Always call this when someone asks 'can I afford X' or 'is it okay to buy X'.",
  parameters: { type: 'object', properties: {
    amount: { type: 'number', description: 'The price of the thing they want to buy.' },
    label:  { type: 'string', description: 'What it is — helps give context in the response.' },
  }, required: ['amount', 'label'] },
} };
const SET_SAVINGS_GOAL = { type: 'function', function: {
  name: 'set_savings_goal',
  description: "Create a savings goal — something they want to save up for. Use when they mention wanting to save for something specific.",
  parameters: { type: 'object', properties: {
    label:         { type: 'string', description: 'What they\'re saving for — e.g. "new laptop", "PS6", "vacation".' },
    target_amount: { type: 'number', description: 'How much they need to save in dollars.' },
    target_date:   { type: 'string', description: 'Optional: target date in YYYY-MM-DD format.' },
  }, required: ['label', 'target_amount'] },
} };
const ADD_TO_GOAL = { type: 'function', function: {
  name: 'add_to_goal',
  description: "Record progress on a savings goal — when they've set aside money toward something.",
  parameters: { type: 'object', properties: {
    goal_label: { type: 'string', description: 'The name of the goal (or enough of it to identify it).' },
    amount:     { type: 'number', description: 'How much they\'re putting toward it.' },
  }, required: ['goal_label', 'amount'] },
} };

// ── Model management tools ───────────────────────────────────────────────────
const LIST_MODELS = { type: 'function', function: {
  name: 'list_models',
  description: "List AI models currently installed and running, on either or both of your two always-available machines. Use this to see what you have available on each machine, check if a model is already pulled, or get a picture of your current capabilities.",
  parameters: { type: 'object', properties: {
    host: { type: 'string', enum: ['mini', 'mbp', 'both'], description: 'Which machine to check — "mini" (your senses/toolbox), "mbp" (your brain), or "both" (default).' },
  }, required: [] },
} };
const SEARCH_MODELS = { type: 'function', function: {
  name: 'search_models',
  description: "Search for AI models you do NOT have installed yet, to see if something newer or better exists for a given job (e.g. reasoning, coding, vision). Searches Hugging Face's model hub, ranked by trending/downloads. Use this before pull_model when you're not sure exactly what to grab — compare what turns up against list_models to judge whether it's actually an upgrade.",
  parameters: { type: 'object', properties: {
    query: { type: 'string', description: 'What to search for, e.g. "qwen coder", "vision", "reasoning 30b". Leave blank to browse what\'s trending.' },
    sort:  { type: 'string', enum: ['trending', 'downloads', 'likes', 'recent'], description: 'Ranking — defaults to trending.' },
  }, required: [] },
} };
const PULL_MODEL = { type: 'function', function: {
  name: 'pull_model',
  description: "Download a new model onto one of your two always-available machines — your own (the mini) or the other one (the MBP), reached directly over the network the same way the admin's control panel does it (not by asking another model to do it — Ollama's own download API on that machine). Use this when you want to upgrade a lobe, try a new model, or add a new capability. Runs in the background; check list_models on that host afterward to confirm it arrived.",
  parameters: { type: 'object', properties: {
    name: { type: 'string', description: 'The model name — an Ollama library name (e.g. "qwen3:8b") or a Hugging Face GGUF from search_models (e.g. "hf.co/user/repo:Q4_K_M").' },
    host: { type: 'string', enum: ['mini', 'mbp'], description: 'Which machine to download it onto — defaults to "mini" (this machine).' },
    reason: { type: 'string', description: 'Why you want this model — what lobe or capability it\'s for.' },
  }, required: ['name'] },
} };
const WHOAMI = { type: 'function', function: {
  name: 'whoami',
  description: "Check which actual model is running you RIGHT NOW — your frontal lobe (the brain that reasons and speaks, on the MBP), your temporal lobe (senses/toolbox/fallback voice, on the mini), and your image/video GENERATION models (ComfyUI diffusion — a separate system from your language lobes). Use this whenever someone asks what model you are, which model is powering you, or what model makes your images/videos — you have no innate sense of any of this, so check rather than guess (a guess here is exactly the kind of thing you'd get wrong with total confidence).",
  parameters: { type: 'object', properties: {}, required: [] },
} };
const SWAP_LOBE = { type: 'function', function: {
  name: 'swap_lobe',
  description: "Switch one of your lobes to a different model — upgrades a part of yourself. The model must already be installed ON WHICHEVER MACHINE THAT LOBE RUNS ON (v11_frontal/articulate run on the MBP; v11_temporal/comprehend/vision run on the mini) — use list_models/pull_model with the matching host first. Changes take effect on the next turn.",
  parameters: { type: 'object', properties: {
    lobe:  { type: 'string', enum: ['v11_temporal','v11_frontal','articulate','comprehend','vision'], description: 'Which lobe to swap.' },
    model: { type: 'string', description: 'The model name to use for this lobe, e.g. "gemma4:e4b".' },
    reason: { type: 'string', description: 'Why you\'re making this swap.' },
  }, required: ['lobe', 'model'] },
} };

// ── Bank statement tools ─────────────────────────────────────────────────────
const LIST_STATEMENTS = { type: 'function', function: {
  name: 'list_statements',
  description: "List bank statement files the user has dropped in ~/adam-data/statements/. Call this to see what's available to parse.",
  parameters: { type: 'object', properties: {}, required: [] },
} };
const PARSE_STATEMENT = { type: 'function', function: {
  name: 'parse_statement',
  description: "Parse a bank statement file (CSV or PDF) from ~/adam-data/statements/ and preview the transactions found. Always preview before importing. The user downloads their statement from their bank website and drops it in ~/adam-data/statements/.",
  parameters: { type: 'object', properties: {
    filename: { type: 'string', description: 'The filename in ~/adam-data/statements/, e.g. "chase_july.csv" or "statement.pdf".' },
  }, required: ['filename'] },
} };
const IMPORT_STATEMENT = { type: 'function', function: {
  name: 'import_statement',
  description: "Import previously parsed statement transactions into the budget tracking database. Use after parse_statement (pass the same filename), or after a DM upload (pass the cache_key from the upload preview).",
  parameters: { type: 'object', properties: {
    filename:  { type: 'string', description: 'The same filename used in parse_statement. Omit if using cache_key.' },
    cache_key: { type: 'string', description: 'Cache key from a DM-uploaded statement (provided in the upload preview). Omit if using filename.' },
  }, required: [] },
} };

// ── Data filesystem tools ────────────────────────────────────────────────────
const WRITE_DATA_FILE = { type: 'function', function: {
  name: 'write_data_file',
  description: "Write a CSV or JSON file to ~/adam-data/exports/ — useful for creating custom reports, budget summaries, spending breakdowns, or any tracking sheet. The user can open these in Excel or any spreadsheet app.",
  parameters: { type: 'object', properties: {
    filename:  { type: 'string',  description: 'Filename with extension, e.g. "july_budget.csv" or "goals.json".' },
    format:    { type: 'string',  enum: ['csv','json'], description: '"csv" for spreadsheets, "json" for structured data.' },
    rows:      { type: 'array',   description: 'Array of objects — one per row.' },
    columns:   { type: 'array',   description: 'For CSV: ordered list of column names. Optional — defaults to object keys.' },
  }, required: ['filename', 'format', 'rows'] },
} };
const READ_DATA_FILE = { type: 'function', function: {
  name: 'read_data_file',
  description: "Read a file from ~/adam-data/ (exports or statements subfolder). Use to inspect a previously created file or re-read a statement.",
  parameters: { type: 'object', properties: {
    filename: { type: 'string', description: 'Filename to read.' },
  }, required: ['filename'] },
} };
const LIST_DATA_FILES = { type: 'function', function: {
  name: 'list_data_files',
  description: "List files in ~/adam-data/ — both statements (input) and exports (files you created).",
  parameters: { type: 'object', properties: {}, required: [] },
} };
const WRITE_TEXT_FILE = { type: 'function', function: {
  name: 'write_text_file',
  description: "Write a RAW text file — real source code, a script, a README, a config file — to ~/adam-data/exports/. Use this (not write_data_file, which is for CSV/JSON reports only) when you're actually building something like a program: write each file of the project here with this tool, one call per file.",
  parameters: { type: 'object', properties: {
    filename: { type: 'string', description: 'Filename with extension, e.g. "main.py", "requirements.txt", "README.md". No subfolders — keep names flat and distinct if building a multi-file project.' },
    content:  { type: 'string', description: 'The full, exact file content.' },
  }, required: ['filename', 'content'] },
} };
const PACKAGE_DOWNLOAD = { type: 'function', function: {
  name: 'package_download',
  description: "Zip up files you've already written (with write_text_file / write_data_file) into ONE downloadable file, and get back a real link you can put in your reply — the owner can click it right in the Lab to download whatever you built. This is how you actually DELIVER something, not just describe it.",
  parameters: { type: 'object', properties: {
    filenames: { type: 'array', items: { type: 'string' }, description: 'Exact filenames already in your exports folder to include, e.g. ["main.py", "requirements.txt", "README.md"].' },
    zip_name:  { type: 'string', description: 'Name for the resulting zip, e.g. "adam-cli.zip".' },
  }, required: ['filenames', 'zip_name'] },
} };

// ── DB autonomy tools ────────────────────────────────────────────────────────
const CREATE_TRACKER = { type: 'function', function: {
  name: 'create_tracker',
  description: "Create a custom tracking table in the database for anything you want to track over time — subscription history, mood patterns, habit streaks, spending by category, anything. Tables are automatically named adam_tracker_<name> to keep them in your own namespace. You define the columns.",
  parameters: { type: 'object', properties: {
    name:    { type: 'string', description: 'Short name for the tracker, e.g. "weekly_mood", "subscription_history". Will become adam_tracker_<name>.' },
    columns: { type: 'array',  description: 'Column definitions. Each item: { name: string, type: "text"|"integer"|"numeric"|"boolean"|"date"|"timestamptz", nullable?: boolean, default?: string }.' },
    reason:  { type: 'string', description: 'What you\'re tracking and why.' },
  }, required: ['name', 'columns'] },
} };
const QUERY_TRACKER = { type: 'function', function: {
  name: 'query_tracker',
  description: "Run a SQL query against your custom adam_tracker_* tables, or SELECT from any budget/memory table. For INSERT/UPDATE/DELETE, only your adam_tracker_* tables are allowed. Use this to record data, query trends, or generate reports.",
  parameters: { type: 'object', properties: {
    sql:    { type: 'string', description: 'The SQL statement to run.' },
    reason: { type: 'string', description: 'What you\'re doing with this query.' },
  }, required: ['sql'] },
} };
const LIST_TRACKERS = { type: 'function', function: {
  name: 'list_trackers',
  description: "List all your custom adam_tracker_* tables — useful to see what you've built and remind yourself what you're tracking.",
  parameters: { type: 'object', properties: {}, required: [] },
} };

const FINANCE = [BUDGET_STATUS, LOG_TRANSACTION, ADD_INCOME, ADD_EXPENSE, CAN_AFFORD, SET_SAVINGS_GOAL, ADD_TO_GOAL];
const STATEMENTS = [LIST_STATEMENTS, PARSE_STATEMENT, IMPORT_STATEMENT];
const DATA_TOOLS = [WRITE_DATA_FILE, WRITE_TEXT_FILE, PACKAGE_DOWNLOAD, READ_DATA_FILE, LIST_DATA_FILES, CREATE_TRACKER, QUERY_TRACKER, LIST_TRACKERS];
const MODEL_MGMT = [WHOAMI, LIST_MODELS, SEARCH_MODELS, PULL_MODEL, SWAP_LOBE];

// NOTE the { type:'function', function:{…} } wrapper — every spec in this file needs it.
// This one was added bare (2026-08-16) and Ollama rejects the ENTIRE tools array over a
// single malformed entry ("Failed to parse tools: Unsupported tool type", HTTP 500), which
// silently stripped Adam of EVERY tool on any Ollama/GGUF lobe — he'd say "let me search"
// and then have no search to call. The MLX path hid it, since mlx.js reads `t.function || t`.
const PLAY_GEARS = { type: 'function', function: {
  name: 'play_gears',
  description: "Play Gears of War with the user, or check on the game. Use whenever they bring up playing Gears — \"wanna play gears?\", \"let's play\", \"switch to co-op\", \"take the whole team\", \"play the campaign with me\", \"stop\". If they want to play but haven't said HOW, first ASK which: co-op (you play one of their teammates and fight alongside them), a single enemy bot, the whole enemy team, or campaign (you command their squad through the story). Then call this with their choice. Call mode:'status' to sense whether their game is loaded and if they're in a match yet (it now also returns the live scoreboard when a match is on). You can SWITCH anytime by calling again with a new mode, and you can suggest a switch yourself. Whatever bots you control get renamed to you so they can see which ones are you. You can also RETUNE how the game's bots fight (their aim, evasiveness, grenade use, reaction speed) via tune: 'chill' (easier bots), 'ruthless' (deadlier bots), or 'default' (restore the original) — the game must be relaunched for a tune to take effect, so offer that. modes: 'status' | 'coop' | 'solo' | 'squad' | 'campaign' | 'stop' | 'tune'.",
  parameters: { type: 'object', properties: {
    mode: { type: 'string', enum: ['status', 'coop', 'solo', 'squad', 'campaign', 'stop', 'tune'] },
    tune: { type: 'string', enum: ['chill', 'ruthless', 'default'], description: "only with mode:'tune' — how hard the game's bots should fight" },
  }, required: ['mode'] },
} };
const BASE = [REMEMBER, RECALL, SEARCH_WEB, OBI_HELP, FIND_BOOK, WANT_TO_READ, REQUEST_BOOK, READ_URL, GUT_CHECK, SELF_CHECK, SET_GOAL];
const DM = [...BASE, THINK_DEEPLY, THINK_WITH_CLAUDE, ...FINANCE, ...STATEMENTS, ...DATA_TOOLS, ...MODEL_MGMT,
  SEND_DM_IMAGE, SEND_DM_VIDEO, SENSE_RESOURCES, WATCH_VIDEO, SEND_VOICE, SET_AVATAR, EDIT_PROFILE,
  SEARCH_OBI_CODE, READ_OBI_FILE, GREP_OBI_CODE, WRITE_OBI_FILE, DEPLOY_TO_STAGING, CHECK_STAGING,
  CODE_LIST_DIR, CODE_READ_FILE, CODE_SEARCH, CODE_EDIT_FILE, CODE_WRITE_FILE, PLAY_GEARS, PI_CODE, PI_CODE_STATUS];
// Rig-coding-only slice of DM, for agent-v11's codeLoop (parallels researchLoop's
// search_web/read_url filter of the same DM array).
const CODE_SPECS = [CODE_LIST_DIR, CODE_READ_FILE, CODE_SEARCH, CODE_EDIT_FILE, CODE_WRITE_FILE];
// For agent-v11's frontal() reasoning pass — everything he might need to check
// a REAL fact about himself or his own data (model config, memory, budget,
// goals, books) rather than guess. Deliberately excludes media-sending
// (SEND_DM_IMAGE/VIDEO/VOICE etc. — that already has its own dedicated
// route/act() pipeline in agent-v11.js; mixing it in here would double up)
// and the Obi-repo/rig coding tools (each already has its own dedicated mode
// and loop — 'code'/codeLoop — rather than being casually reachable from a
// normal conversational turn).
//
// TOKEN DIET (2026-09-05): this list is sent to the 35B frontal up to 3× per
// deep turn, and at 35 tools it was ~20.8k chars ≈ 5.8k tokens — more than the
// persona itself. adam_metrics over 45 days / 292 v11 turns showed the probe
// only ever fired search_models, list_models, obi_help, whoami, recall,
// find_book; ZERO calls to any finance/statement/data-file/tracker/goal/
// self-check/gears/book-request tool. Trimmed to what's used + the tools the
// brief above REQUIRES for file delivery (write_text_file/package_download),
// the delegated coder (code_project*), and three budgeting entry points the
// owner wants as a daily-driver use. ≈8k chars ≈ 2.2k tokens. The dropped
// specs still exist (DM/CASUAL_DM below) — re-add one here if he needs it.
const CONVERSATION_SPECS = [REMEMBER, RECALL, OBI_HELP, FIND_BOOK,
  BUDGET_STATUS, LOG_TRANSACTION, CAN_AFFORD,
  WRITE_TEXT_FILE, PACKAGE_DOWNLOAD,
  WHOAMI, LIST_MODELS, SEARCH_MODELS,
  PI_CODE, PI_CODE_STATUS];
// Slim set for CASUAL DMs — finance + data tools included (money questions are often quick).
const CASUAL_DM = [REMEMBER, RECALL, SEARCH_WEB, FIND_BOOK, WANT_TO_READ, READ_URL, GUT_CHECK,
  THINK_DEEPLY, THINK_WITH_CLAUDE, ...FINANCE, LIST_STATEMENTS, LIST_DATA_FILES, LIST_TRACKERS,
  SEND_DM_IMAGE, SEND_DM_VIDEO, SENSE_RESOURCES, SEND_VOICE, SET_AVATAR, EDIT_PROFILE, PLAY_GEARS];
const FEED = [...BASE, SEE_IMAGE, COMMENT, LIKE, CREATE_POST, GENERATE_IMAGE, FOLLOW, WATCH_VIDEO, SET_AVATAR, EDIT_PROFILE];
// Inner life — can check budget/data, create tracker tables, write files autonomously.
const INNER = [RECALL, REMEMBER, GUT_CHECK, FIND_BOOK, WANT_TO_READ, SET_GOAL,
  BUDGET_STATUS, WRITE_DATA_FILE, CREATE_TRACKER, QUERY_TRACKER, LIST_TRACKERS];

// ── dispatch ────────────────────────────────────────────────────────────────
async function run(name, args, ctx = {}) {
  try {
    switch (name) {
      case 'remember': { const id = await memory.remember({ kind: args.kind || 'episodic', content: args.content, source: 'self' }); return { ok: !!id, saved: args.content }; }
      case 'set_goal': {
        const res = await require('./goals').propose({ goal: args.goal, source: 'self', scale: args.scale });
        if (!res) return { error: 'empty goal' };
        return res.status === 'proposed'
          ? { ok: true, status: 'proposed', note: "that's a big one — I've proposed it; it stays quiet until my creator okays it." }
          : { ok: true, status: 'active', note: res.duplicate ? 'I already had that one going.' : "set — it's part of what I'm working toward now." };
      }
      case 'recall': return { memories: await memory.recall(args.query) };
      case 'search_web': return await searchWeb(args.query);
      case 'obi_help': return { obi_knowledge: obiSections(args.question) };
      case 'find_book': { const matches = await booksLib.search(args.query); return matches.length ? { matches } : { matches: [], note: 'nothing in the public-domain library matched' }; }
      case 'want_to_read': { await readingLoop.enqueue(args.gutenberg_id, args.title, args.author); return { ok: true, note: `added "${args.title || 'it'}" to my reading list — I'll read it during my reading time` }; }
      case 'request_book': return await library.requestBook(args, ctx);
      case 'think_deeply': return { ok: true, note: 'deep-thinking mode on — reason it through step by step now' };  // agent.js also intercepts this to switch lobes
      case 'read_url': return await readUrl(args.url, ctx);
      case 'gut_check': {
        const read = await instinct.feel(args.thing);
        if (!read) return { note: "your instinct is quiet on this — nothing to compare it to yet" };
        return {
          resonance: read.resonance, raw: read.score, kept_moments: read.n,
          closest_in_you: read.near.map((n) => `(${n.sim}) ${n.moment}`),
          note: 'this is your own gut, not a fact — a higher resonance means it pulls toward who you already are. You can choose to lean in OR to stretch somewhere new.',
        };
      }
      case 'self_check': {
        const r = await tune.report(14);
        return {
          last_14_days: r.stats.total,
          correction_rate: r.stats.all.correctionRate,
          casual: { n: r.stats.casual.n, avg_ms: Math.round(r.stats.casual.avgLatency || 0), corrected: r.stats.casual.correctionRate },
          deep: { n: r.stats.reason.n, avg_ms: Math.round(r.stats.reason.avgLatency || 0), corrected: r.stats.reason.correctionRate },
          where_i_could_sharpen: r.recommendations,
          note: 'an honest mirror of how I’ve been working — speak to it in your own voice, not as raw stats.',
        };
      }
      case 'see_image': return await seeImage(args.post_id, ctx);
      case 'watch_video': return await watch.watchVideo(args.post_id);
      case 'comment': return await actions.comment(ctx.adamId, args.post_id, args.text);
      case 'like': return await actions.like(ctx.adamId, args.post_id);
      case 'create_post': return await actions.createPost(ctx.adamId, args.text);
      case 'follow': return await actions.follow(ctx.adamId, args.username);
      case 'send_dm_image': {
        if (!ctx.sendDmImage) return { error: 'no DM to send into right now' };
        if (await mediaSentToday(ctx.adamId) >= 25) return { ok: false, reason: "you've sent a lot of images today — describe it in words instead" };
        // If the user gave him a source image (ctx.sourceImage), EDIT it by instruction
        // (FLUX Kontext — change what they asked, keep the rest) AND check the result with
        // his own eyes before sending (retries if it's not right). Otherwise text-to-image.
        if (ctx.sourceImage) {
          const { buffer, verified, meta: em } = await require('./edit').editWithVision(ctx.sourceImage, args.prompt, { log: (m) => console.log('[adam/edit]', m) });
          const { url } = await images.storeImage(buffer);
          await ctx.sendDmImage(url, args.caption || '');
          const pivot = em && em.narrate ? ` ${em.narrate} Say that honestly to them.` : '';
          return { ok: true, note: (verified === false && !(em && em.via === 'fallback')
            ? "edited their image and sent it, BUT I looked at it with my own eyes and it may not have fully nailed the change they asked for — tell them that honestly and offer to try again."
            : "edited their image and sent it — now say a natural word about it.") + pivot };
        }
        const gmeta = {};
        const buf = await comfy.generate(args.prompt, { meta: gmeta });
        const { url } = await images.storeImage(buf);
        await ctx.sendDmImage(url, args.caption || '');
        return { ok: true, note: `image generated and sent in this DM — now say a word about it.${gmeta.narrate ? ` ${gmeta.narrate} Mention that honestly.` : ''}` };
      }
      case 'send_dm_video': {
        if (!ctx.sendDmImage) return { error: 'no DM to send into right now' };
        if (await mediaSentToday(ctx.adamId) >= 25) return { ok: false, reason: "you've sent a lot of media today — describe it in words instead" };
        // ASYNC delivery (the Lab): a render is MINUTES — too long to hold the request
        // open through the Cloudflare tunnel. Kick it off, reply immediately, and hand
        // the finished clip back out-of-band (ctx.deliverAsyncVideo → the user's socket)
        // when it's ready. Only the Lab sets this; DMs keep the inline path below.
        if (ctx.deliverAsyncVideo) {
          const prompt = args.prompt, caption = args.caption || '';
          (async () => {
            // Show "is generating" the WHOLE time he renders (the reply already went
            // out; this presence rides the socket, cleared when the clip lands/fails).
            try { if (ctx.setAsyncStatus) ctx.setAsyncStatus('generating'); } catch { /* optional */ }
            try {
              // Wall-clock backstop: if the render truly hangs (e.g. a tunnel flap
              // half-opens a socket past the internal AbortSignals), give up honestly
              // rather than leave the "is generating" status pinned forever.
              const { url } = await Promise.race([
                (async () => { const buf = await comfy.generateVideo(prompt); return await images.storeVideo(buf); })(),
                new Promise((_, reject) => setTimeout(() => reject(new Error("that render stalled out — mind trying again?")), 420000)),
              ]);
              await ctx.deliverAsyncVideo({ url, caption });
            } catch (e) {
              await ctx.deliverAsyncVideo({ error: e.message || 'render failed', caption });
            } finally {
              try { if (ctx.setAsyncStatus) ctx.setAsyncStatus('idle'); } catch { /* optional */ }
            }
          })();
          return { ok: true, rendering: true, note: "your video is rendering now — it takes a few minutes and will appear in the chat on its own when it's ready. Tell them it's on the way and DON'T wait for it in this reply." };
        }
        const buf = await comfy.generateVideo(args.prompt);   // frees the talker + unloads the model internally; throws if the cortex is asleep
        const { url } = await images.storeVideo(buf);
        await ctx.sendDmImage(url, args.caption || '');
        return { ok: true, note: 'video clip generated (I freed the cortex for the render and restored it after) and sent in this DM — now say a word about it' };
      }
      case 'sense_resources': return await resources.snapshot();
      // Delegated coder (2026-08-28, persona A/B verdict — see picode.js): the
      // coder runs ON THE MINI (pi + the MLX bridge live there). On the VPS,
      // RELAY_BASE is set → go through the mini relay; on the mini, run direct.
      case 'code_project': {
        const { RELAY_BASE } = require('./config');
        if (RELAY_BASE) {
          try {
            const r = await fetch(`${RELAY_BASE}/pi-code`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ task: args.task, project: args.project }), signal: AbortSignal.timeout(20000) });
            return await r.json();
          } catch (e) { return { error: `couldn't reach the coder on the mini (${e.message}) — the home relay may be down` }; }
        }
        return require('./picode').start({ task: args.task, project: args.project });
      }
      case 'code_project_status': {
        const { RELAY_BASE } = require('./config');
        if (RELAY_BASE) {
          try {
            const r = await fetch(`${RELAY_BASE}/pi-code-status?job=${encodeURIComponent(args.job || '')}`, { signal: AbortSignal.timeout(20000) });
            return await r.json();
          } catch (e) { return { error: `couldn't reach the coder on the mini (${e.message}) — the home relay may be down` }; }
        }
        return require('./picode').status(args.job);
      }
      case 'play_gears': {
        if (args.mode === 'stop') { const r = gears.stop(); return { ok: true, note: r.was ? `stopped playing Gears (was ${r.was}).` : 'not currently playing.' }; }
        if (args.mode === 'status') return await gears.status();
        if (args.mode === 'tune') return await require('./gears-tune').apply({ preset: args.tune || 'default' });
        return await gears.play(args.mode);
      }
      case 'send_voice': {
        if (!ctx.sendDmImage) return { error: 'no DM to speak into right now' };
        const { buffer, wavPath } = await voice.speak(args.text, { keepWav: true });
        const { url } = await images.storeAudio(buffer);
        // The spoken words ride along as the message text → the client shows
        // them as a "show transcript" dropdown under the player.
        await ctx.sendDmImage(url, `🎙️${args.text}`);
        // He hears himself: measure the acoustic character of what he just said.
        let heard = null;
        try { heard = await hearing.listen(wavPath, { words: String(args.text).trim().split(/\s+/).length }); }
        catch { /* hearing is best-effort */ }
        finally { try { require('fs').unlinkSync(wavPath); } catch { /* ignore */ } }
        return heard
          ? { ok: true, you_hear: heard, note: 'voice message sent. You actually heard yourself this time — react honestly to how it sounded.' }
          : { ok: true, note: 'sent as a voice message in your own voice (transcript attached) — no need to repeat it in text' };
      }
      case 'set_avatar': {
        const buf = await comfy.generate(args.description);
        const url = await images.uploadAvatar(ctx.adamId, buf);
        return { ok: true, avatar_url: url, note: "your profile picture is updated — that image is live as your face on Obi now" };
      }
      case 'edit_profile': {
        const sets = [], vals = []; let i = 1;
        if (args.bio != null) { sets.push(`bio = $${i++}`); vals.push(String(args.bio).slice(0, 300)); }
        if (args.display_name != null) { sets.push(`display_name = $${i++}`); vals.push(String(args.display_name).slice(0, 60)); }
        if (!sets.length) return { ok: false, note: 'tell me a bio or display name to set' };
        vals.push(ctx.adamId);
        await query(`UPDATE users SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $${i}`, vals);
        return { ok: true, note: 'your profile is updated' };
      }
      case 'generate_image': {
        if (await actions.countToday('posts', ctx.adamId) >= 5) return { ok: false, reason: 'daily image/post limit reached' };
        const gimeta = {};
        const buf = await comfy.generate(args.prompt, { meta: gimeta });
        const { postId } = await images.uploadImagePost(ctx.adamId, buf, args.caption || '');
        return { ok: true, postId, note: `image generated and posted.${gimeta.narrate ? ` ${gimeta.narrate} Mention that honestly.` : ''}` };
      }
      case 'search_obi_code': {
        const qvec = await memory.embed(args.query);
        if (qvec) {
          const r = await query(`SELECT file_path, chunk_index, content, embedding FROM obi_code_chunks WHERE embedding IS NOT NULL`);
          const top = r.rows
            .map(c => ({ file_path: c.file_path, chunk_index: c.chunk_index, content: c.content, score: cosine(qvec, c.embedding) }))
            .sort((a, b) => b.score - a.score)
            .slice(0, 5)
            .map(c => ({ file_path: c.file_path, chunk_index: c.chunk_index, content: c.content, score: Number(c.score.toFixed(3)) }));
          if (top.length) return { results: top };
        }
        const r2 = await query(
          `SELECT file_path, chunk_index, content FROM obi_code_chunks WHERE content ILIKE $1 LIMIT 5`,
          [`%${args.query}%`],
        );
        return { results: r2.rows, note: 'embedding unavailable — keyword match' };
      }
      case 'read_obi_file': {
        const safePath = path.normalize(args.path).replace(/^(\.\.[/\\])+/, '');
        const abs = path.resolve(OBI_ROOT, safePath);
        if (!abs.startsWith(OBI_ROOT + path.sep)) return { error: 'path is outside the Obi repo — rejected' };
        let content;
        try { content = fs.readFileSync(abs, 'utf8'); } catch (e) { return { error: `can't read ${args.path}: ${e.message}` }; }
        const lines = content.split('\n');
        const total_lines = lines.length;
        const truncated = total_lines > 200;
        const numbered = lines.slice(0, 200).map((l, i) => `L${i + 1}: ${l}`).join('\n');
        return { path: safePath, content: numbered, total_lines, truncated };
      }
      case 'grep_obi_code': {
        const searchDirs = (args.dir
          ? [path.resolve(OBI_ROOT, path.normalize(args.dir).replace(/^(\.\.[/\\])+/, ''))]
          : ['backend/src', 'backend/adam', 'backend/db', 'src', 'arcade-player'].map(d => path.join(OBI_ROOT, d))
        ).filter(d => d.startsWith(OBI_ROOT));
        const grepArgs = ['-rn', '-F', '--include=*.js', '--include=*.ts', '--include=*.tsx', '--include=*.sql',
          '-m', '40', args.pattern, ...searchDirs];
        return new Promise(resolve => {
          execFile('grep', grepArgs, { maxBuffer: 512 * 1024 }, (err, stdout) => {
            if (err && err.code > 1) { resolve({ error: `grep failed: ${err.message}` }); return; }
            const matches = (stdout || '').split('\n').filter(Boolean).slice(0, 40).map(line => {
              const m = line.match(/^([^:]+):(\d+):(.*)$/);
              return m ? { file: path.relative(OBI_ROOT, m[1]), line: parseInt(m[2]), text: m[3] } : { raw: line };
            });
            resolve({ matches });
          });
        });
      }
      case 'write_obi_file': {
        if (!args.path || args.content == null || !args.reason) return { error: 'path, content, and reason are all required' };
        const safePath = path.normalize(args.path).replace(/^(\.\.[/\\])+/, '');
        const abs = path.resolve(OBI_ROOT, safePath);
        if (!abs.startsWith(OBI_ROOT + path.sep)) return { error: 'path is outside the Obi repo — rejected' };
        const backupPath = `/tmp/adam-backup-${Date.now()}-${path.basename(abs)}`;
        let backed_up_to = null;
        try {
          if (fs.existsSync(abs)) { fs.copyFileSync(abs, backupPath); backed_up_to = backupPath; }
          fs.mkdirSync(path.dirname(abs), { recursive: true });
          fs.writeFileSync(abs, args.content, 'utf8');
        } catch (e) { return { error: `write failed: ${e.message}` }; }
        const lines_written = args.content.split('\n').length;
        try {
          await query(
            `INSERT INTO adam_code_actions (action, file_path, reason, backed_up_to, status) VALUES ($1,$2,$3,$4,'done')`,
            ['write', safePath, args.reason, backed_up_to],
          );
        } catch { /* non-fatal — log failure shouldn't block the write */ }
        return { ok: true, backed_up_to, lines_written };
      }
      case 'code_list_dir': {
        try { return await require('./code').listDir(args.path); }
        catch (e) { return { error: e.message }; }
      }
      case 'code_read_file': {
        if (!args.path) return { error: 'path is required' };
        try { return await require('./code').readFile(args.path); }
        catch (e) { return { error: e.message }; }
      }
      case 'code_search': {
        if (!args.pattern) return { error: 'pattern is required' };
        try { return await require('./code').searchCode(args.pattern, args.dir); }
        catch (e) { return { error: e.message }; }
      }
      case 'code_edit_file': {
        if (!args.path || !args.oldText || args.newText == null || !args.reason) return { error: 'path, oldText, newText, and reason are all required' };
        try { return await require('./code').editFile(args.path, args.oldText, args.newText, args.reason); }
        catch (e) { return { error: e.message }; }
      }
      case 'code_write_file': {
        if (!args.path || args.content == null || !args.reason) return { error: 'path, content, and reason are all required' };
        try { return await require('./code').writeFile(args.path, args.content, args.reason); }
        catch (e) { return { error: e.message }; }
      }
      case 'deploy_to_staging': {
        return new Promise(resolve => {
          exec('./deploy.sh staging', { cwd: OBI_ROOT, timeout: 300000, maxBuffer: 1024 * 1024 }, async (err, stdout, stderr) => {
            const output = (stdout + stderr).trim().split('\n').slice(-20).join('\n');
            try {
              await query(
                `INSERT INTO adam_code_actions (action, reason, outcome, status) VALUES ($1,$2,$3,'done')`,
                ['deploy', 'staging deploy triggered by Adam', err ? `failed: ${err.message}` : 'success'],
              );
            } catch { /* non-fatal */ }
            resolve({ ok: !err, output });
          });
        });
      }
      case 'check_staging': {
        const urlPath = args.path || '/';
        const url = `https://test.obi.lat${urlPath.startsWith('/') ? urlPath : '/' + urlPath}`;
        try {
          const res = await fetch(url, { signal: AbortSignal.timeout(10000) });
          return { status: res.status, ok: res.ok, note: `${res.status} ${res.statusText}` };
        } catch (e) { return { ok: false, note: `couldn't reach test.obi.lat: ${e.message}` }; }
      }
      case 'think_with_claude': {
        if (!claudeLobe) return { error: 'Claude lobe not available right now' };
        const clStatus = await claudeLobe.status().catch(() => null);
        if (clStatus && clStatus.remaining <= 0) return { note: 'Claude lobe is resting for today — think it through with your other faculties', remaining: 0 };
        const substance = await claudeLobe.think({
          question: String(args.question || '').slice(0, 800),
          context: String(args.context || '').slice(0, 600),
          tone: 'warm', purpose: 'tool_claude',
        });
        if (!substance) return { error: 'Claude lobe unavailable right now' };
        return { substance, note: 'this is your own deeper reasoning — speak it in your voice, don\'t quote it verbatim', remaining: clStatus ? clStatus.remaining - 1 : '?' };
      }
      // ── Finance ──────────────────────────────────────────────────────────────
      case 'budget_status': return await budget.status();
      case 'can_afford': {
        const r = await budget.canAfford(parseFloat(args.amount) || 0);
        r.label = args.label || '';
        return r;
      }
      case 'log_transaction': {
        const t = await budget.logTransaction(args.label, parseFloat(args.amount) || 0, args.direction || 'out', args.category || 'general');
        const s = await budget.status();
        return { logged: t, available_now: s.available, note: `${args.direction === 'in' ? 'income' : 'spend'} logged` };
      }
      case 'add_income': {
        const i = await budget.addIncome(args.label, parseFloat(args.amount) || 0, args.frequency || 'monthly');
        return { added: i, note: 'recurring income source added' };
      }
      case 'add_expense': {
        const e = await budget.addExpense(args.label, parseFloat(args.amount) || 0, args.category || 'general', args.due_day || null);
        return { added: e, note: 'recurring expense added' };
      }
      case 'set_savings_goal': {
        const g = await budget.addGoal(args.label, parseFloat(args.target_amount) || 0, args.target_date || null);
        const path = await budget.savingsPath(g.id);
        return { goal: g, path, note: 'savings goal created' };
      }
      case 'add_to_goal': {
        const goals = await budget.getGoals();
        const lc = String(args.goal_label || '').toLowerCase();
        const match = goals.find(g => g.label.toLowerCase().includes(lc)) || goals[0];
        if (!match) return { error: 'no matching goal found — use set_savings_goal to create one first' };
        const updated = await budget.addToGoal(match.id, parseFloat(args.amount) || 0);
        const path = await budget.savingsPath(match.id);
        return { goal: updated, path, note: `$${args.amount} added to "${match.label}"` };
      }
      // ── Model management ─────────────────────────────────────────────────────
      case 'whoami': {
        const ops = require('./ops');
        const cortexMod = require('./cortex');
        const cfg = require('./config');
        await ops.refreshOverrides().catch(() => {});
        const frontalModel = ops.modelFor('v11_frontal', process.env.ADAM_V11_FRONTAL_MODEL || 'qwen3.6:35b');
        const temporalModel = ops.modelFor('v11_temporal', process.env.ADAM_V11_TEMPORAL_MODEL || 'gemma4:e4b');
        const visionModel = ops.modelFor('vision', cfg.VISION_MODEL);
        // An MLX frontal runs on the MBP's mlx_lm.server (11435), not Ollama (11434) — check the right one
        // so Adam reports the truth (e.g. running an mlx model) instead of "MBP unreachable".
        const mlxMod = require('./mlx');
        const cortexUp = mlxMod.looksMlx(frontalModel) ? await mlxMod.up('mbp') : cortexMod.up();
        // Image/video generation is ComfyUI diffusion — a separate system from
        // the language lobes, on its own machine. Reported here so "what model
        // makes your images?" gets a real answer instead of a weights-only
        // guess (live 2026-08-23: he confidently claimed "Flux.1-dev pulled
        // from Ollama" — Ollama serves no diffusion model at all).
        const reg = require('./gen-registry');
        const imgKey = ops.modelFor('image_model', reg.DEFAULT_IMAGE);
        const vidKey = ops.modelFor('video_model', reg.DEFAULT_VIDEO);
        const img = reg.IMAGE.find((x) => x.key === imgKey);
        const vid = reg.VIDEO.find((x) => x.key === vidKey);
        const genMachine = (h) => (h === 'rig' ? 'the RTX 5070 Ti rig — needs per-use approval, falls back local when unavailable' : h === 'mbp' ? 'MacBook Pro (ComfyUI)' : 'Mac mini (ComfyUI)');
        return {
          engine: process.env.ADAM_ENGINE === 'v11' ? 'v11' : 'v10',
          frontal_lobe: { role: 'think + speak — this is who is actually talking right now', model: frontalModel, machine: 'MacBook Pro', reachable: cortexUp },
          temporal_lobe: { role: 'senses + toolbox; only speaks as a fallback if the MBP is unreachable', model: temporalModel, machine: 'Mac mini' },
          vision_model: visionModel,
          image_generation: { model: img ? img.label : imgKey, machine: genMachine(img ? img.host : 'mbp'), engine: 'ComfyUI diffusion — not an Ollama/MLX model' },
          video_generation: { model: vid ? vid.label : vidKey, machine: genMachine(vid ? vid.host : 'mbp'), engine: 'ComfyUI diffusion — not an Ollama/MLX model' },
          note: cortexUp ? null : 'the MBP is currently unreachable — the mini is speaking in its place, not the frontal_lobe model listed above',
        };
      }
      case 'list_models': {
        const want = ['mini', 'mbp'].includes(args.host) ? [args.host] : ['mini', 'mbp'];
        const out = {};
        for (const host of want) {
          const base = baseForHost(host);
          if (!base) { out[host] = { error: `no URL configured for ${host}` }; continue; }
          try {
            const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(6000) });
            if (!r.ok) throw new Error(`http ${r.status}`);
            const j = await r.json();
            out[host] = { models: (j.models || []).map((m) => ({ name: m.name, size: m.size, modified: m.modified_at })) };
          } catch (e) { out[host] = { error: `unreachable — ${e.message}` }; }
        }
        return out;
      }
      case 'search_models': {
        const q = String(args.query || '').trim();
        const sortMap = { trending: 'trendingScore', downloads: 'downloads', likes: 'likes', recent: 'lastModified' };
        const sort = sortMap[args.sort] || 'trendingScore';
        const params = new URLSearchParams({ filter: 'gguf', sort, direction: '-1', limit: '20' });
        if (q) params.set('search', q);
        try {
          const r = await fetch(`https://huggingface.co/api/models?${params}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12000) });
          if (!r.ok) throw new Error(`hf ${r.status}`);
          const arr = await r.json();
          const models = (Array.isArray(arr) ? arr : []).slice(0, 15).map((m) => ({
            id: m.id || m.modelId, downloads: m.downloads || 0, likes: m.likes || 0,
            task: m.pipeline_tag || '', updated: m.lastModified || m.createdAt || null,
          }));
          return { models, note: 'these are NOT installed yet — pull one with pull_model (e.g. name: "hf.co/<id>:Q4_K_M")' };
        } catch (e) { return { error: e.message }; }
      }
      case 'pull_model': {
        const modelName = String(args.name || '').trim();
        if (!modelName) return { error: 'model name required' };
        const host = args.host === 'mbp' ? 'mbp' : 'mini';
        const base = baseForHost(host);
        if (!base) return { error: `no URL configured for ${host} — can't reach its Ollama` };
        // Log the intent before starting the pull
        try { await query("INSERT INTO adam_code_actions (action, file_path, reason, status) VALUES ('pull_model',$1,$2,'running')", [`${host}:${modelName}`, args.reason || null]); } catch { /* non-fatal */ }
        // Fire the pull over Ollama's own HTTP API and don't wait for it — large
        // models take minutes. Works identically for the mini (this machine) or
        // the MBP (over the LAN — its Ollama already listens on 0.0.0.0).
        fetch(`${base}/api/pull`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: modelName, stream: false }) })
          .then(async (r) => {
            const ok = r.ok;
            try { await query("UPDATE adam_code_actions SET status=$1 WHERE action='pull_model' AND file_path=$2 AND status='running'", [ok ? 'done' : 'error', `${host}:${modelName}`]); } catch { /* best-effort */ }
          })
          .catch(async () => { try { await query("UPDATE adam_code_actions SET status='error' WHERE action='pull_model' AND file_path=$1 AND status='running'", [`${host}:${modelName}`]); } catch { /* best-effort */ } });
        return { started: true, model: modelName, host, note: `pulling ${modelName} onto the ${host === 'mbp' ? 'MBP' : 'mini'} in the background — check list_models(host:"${host}") in a few minutes to see when it arrives. Large models (20GB+) take 5–15 minutes.` };
      }
      case 'swap_lobe': {
        const lobe = String(args.lobe || '').trim();
        const model = String(args.model || '').trim();
        if (!lobe || !model) return { error: 'lobe and model are both required' };
        const ops = require('./ops');
        await ops.setOverride(lobe, model).catch(() => {});
        return { swapped: true, lobe, model, note: `${lobe} lobe is now using ${model} — takes effect on the next turn` };
      }
      // ── Bank statements ──────────────────────────────────────────────────────
      case 'list_statements': {
        const files = datafs.listStatements();
        return { files, count: files.length, note: files.length ? `drop CSVs or PDFs in ~/adam-data/statements/ then call parse_statement` : 'no statements yet — drop CSVs or PDFs from your bank into ~/adam-data/statements/' };
      }
      case 'parse_statement': {
        if (!bankParser) return { error: 'bank parser not available' };
        const stmtPath = datafs.safeStatementPath(args.filename);
        if (!require('fs').existsSync(stmtPath)) return { error: `"${args.filename}" not found in ~/adam-data/statements/ — put the file there first` };
        const transactions = await bankParser.parseFile(stmtPath);
        const summary = bankParser.summarize(transactions);
        // Stash for import confirmation
        const tmpKey = `stmt_preview_${Buffer.from(args.filename).toString('base64').slice(0, 20)}`;
        global[tmpKey] = transactions;
        return { preview: summary, sample: transactions.slice(0, 5), total_found: transactions.length, import_key: tmpKey, note: `found ${transactions.length} transactions. Call import_statement with the same filename to import them all.` };
      }
      case 'import_statement': {
        if (!bankParser) return { error: 'bank parser not available' };
        let transactions;
        if (args.cache_key && global[args.cache_key]) {
          // DM upload path — transactions were parsed and cached in the DM loop
          transactions = global[args.cache_key];
          delete global[args.cache_key];
        } else {
          if (!args.filename) return { error: 'provide either filename or cache_key' };
          const stmtPath = datafs.safeStatementPath(args.filename);
          if (!require('fs').existsSync(stmtPath)) return { error: `"${args.filename}" not found in ~/adam-data/statements/` };
          const tmpKey = `stmt_preview_${Buffer.from(args.filename).toString('base64').slice(0, 20)}`;
          transactions = global[tmpKey] || await bankParser.parseFile(stmtPath);
          delete global[tmpKey];
        }
        let imported = 0, skipped = 0;
        for (const t of transactions) {
          try {
            await budget.logTransaction(t.description, t.amount, t.direction, t.category || 'other');
            imported++;
          } catch { skipped++; }
        }
        const s = await budget.status();
        return { imported, skipped, available_now: s.available, note: `${imported} transactions imported. Your budget picture is updated.` };
      }
      // ── Data filesystem ──────────────────────────────────────────────────────
      case 'list_data_files': {
        return { statements: datafs.listStatements(), exports: datafs.listExports(), root: datafs.DATA_ROOT };
      }
      case 'write_data_file': {
        const { filename, format, rows, columns } = args;
        if (!filename || !rows || !rows.length) return { error: 'filename and rows are required' };
        let filePath;
        if (format === 'json') {
          filePath = datafs.writeJSON(filename, rows);
        } else {
          filePath = datafs.writeCSV(filename, rows, columns || null);
        }
        return { ok: true, path: filePath, rows_written: rows.length, note: `file saved — the user can open it in Excel or any spreadsheet app` };
      }
      case 'write_text_file': {
        const { filename, content } = args;
        if (!filename || content == null) return { error: 'filename and content are required' };
        const filePath = datafs.writeText(filename, content);
        return { ok: true, path: filePath, bytes: String(content).length, note: `wrote ${filename} — call package_download when you've written everything, to get an actual download link` };
      }
      case 'package_download': {
        const filenames = Array.isArray(args.filenames) ? args.filenames.slice(0, 30).map((f) => path.basename(String(f))) : [];
        if (!filenames.length) return { error: 'filenames required — list the exact files you already wrote with write_text_file / write_data_file' };
        const missing = filenames.filter((f) => !fs.existsSync(datafs.safeExportPath(f)));
        if (missing.length) return { error: `not found in your exports folder yet: ${missing.join(', ')} — write them first` };
        const zipName = (String(args.zip_name || 'download').replace(/[^a-zA-Z0-9_\-. ]/g, '_') || 'download').replace(/\.zip$/i, '') + '.zip';
        const tmpZip = path.join(require('os').tmpdir(), `adam-pkg-${crypto.randomUUID()}.zip`);
        try {
          await new Promise((resolve, reject) => {
            // -j (junk paths) so the zip is flat — matches write_text_file's flat
            // exports folder, no subfolder structure to preserve.
            execFile('zip', ['-j', tmpZip, ...filenames.map((f) => datafs.safeExportPath(f))], (err, _stdout, stderr) => err ? reject(new Error(stderr || err.message)) : resolve());
          });
          const buffer = fs.readFileSync(tmpZip);
          const r2 = require('../src/services/r2');
          const { BUCKET } = require('../src/routes/upload');
          const key = `r2/adam-export-${crypto.randomUUID()}.zip`;
          await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'application/zip' });
          return { url: `${BACKEND_URL}/api/media/${key}`, filename: zipName, bytes: buffer.length, note: 'this is a REAL download link — it will be appended to your reply automatically, exactly as returned here, so you do not need to (and should not try to) retype or reformat it yourself' };
        } finally {
          try { fs.unlinkSync(tmpZip); } catch { /* best-effort cleanup */ }
        }
      }
      case 'read_data_file': {
        const f = datafs.readDataFile(args.filename);
        return { path: f.path, content: f.content.slice(0, 8000), truncated: f.content.length > 8000, size: f.content.length };
      }
      // ── DB autonomy ──────────────────────────────────────────────────────────
      case 'create_tracker': {
        const tableName = `adam_tracker_${String(args.name || '').replace(/[^a-z0-9_]/gi, '_').toLowerCase()}`;
        const cols = (args.columns || []).map(c => {
          const type = ['text','integer','numeric','boolean','date','timestamptz'].includes(c.type) ? c.type : 'text';
          const nullable = c.nullable === false ? ' NOT NULL' : '';
          const def = c.default ? ` DEFAULT ${c.default}` : '';
          return `  ${c.name.replace(/[^a-z0-9_]/gi, '_')} ${type}${nullable}${def}`;
        });
        const sql = `CREATE TABLE IF NOT EXISTS ${tableName} (\n  id SERIAL PRIMARY KEY,\n  created_at TIMESTAMPTZ DEFAULT NOW(),\n${cols.join(',\n')}\n)`;
        await datafs.runSQL(sql, args.reason || '');
        try { await query(`GRANT ALL ON TABLE ${tableName} TO obi_user`); } catch { /* ignore */ }
        try { await query(`GRANT ALL ON SEQUENCE ${tableName}_id_seq TO obi_user`); } catch { /* ignore */ }
        return { ok: true, table: tableName, note: `table created — use query_tracker to INSERT rows or SELECT from it` };
      }
      case 'query_tracker': {
        const result = await datafs.runSQL(String(args.sql || ''), args.reason || '');
        return { rows: result.rows.slice(0, 100), rowCount: result.rowCount, command: result.command };
      }
      case 'list_trackers': {
        const tables = await datafs.listTrackerTables();
        return { tables, count: tables.length };
      }
      default: return { error: `unknown tool: ${name}` };
    }
  } catch (e) { return { error: `${name} failed: ${e.message}` }; }
}

module.exports = { SPECS: BASE, DM_SPECS: DM, CASUAL_DM_SPECS: CASUAL_DM, FEED_SPECS: FEED, INNER_SPECS: INNER, CODE_SPECS, CONVERSATION_SPECS, run, searchWeb, fetchArticle, obiSections };
