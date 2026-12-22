'use strict';
// ============================================================================
// Adam's information providers — real structured/live data via FREE, no-key (or
// free-tier) APIs, so he answers from clean data instead of scraping prose pages.
//
// Each provider is { param, fetch }: `param` describes what to extract from the
// message (the temporal lobe extracts it); `fetch(param)` returns a plain-text
// `summary` (authoritative facts) + `sources`, or null → the caller falls back
// to search_web. Everything is best-effort: any failure returns null.
//
// Free tiers have real limits (esp. LIVE sports/finance freshness). When a
// provider can't answer the SPECIFIC thing (e.g. a live tournament bracket), it
// returns null and the honest web-search fallback + anti-confabulation rule take
// over — get close, admit the gap, don't fabricate.
// ============================================================================

async function getJson(url, opts = {}) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', Accept: 'application/json', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeout || 8000) });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}
async function getText(url, opts = {}) {
  try {
    const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0', ...(opts.headers || {}) }, signal: AbortSignal.timeout(opts.timeout || 8000) });
    if (!r.ok) return null;
    return await r.text();
  } catch { return null; }
}
const num = (n) => (typeof n === 'number' ? n : Number(n));
const round = (n) => (Number.isFinite(num(n)) ? Math.round(num(n)) : '?');

// ── Weather · open-meteo (free, no key) ─────────────────────────────────────
const WMO = { 0: 'clear', 1: 'mainly clear', 2: 'partly cloudy', 3: 'overcast', 45: 'foggy', 48: 'rime fog', 51: 'light drizzle', 53: 'drizzle', 55: 'heavy drizzle', 61: 'light rain', 63: 'rain', 65: 'heavy rain', 66: 'freezing rain', 67: 'freezing rain', 71: 'light snow', 73: 'snow', 75: 'heavy snow', 77: 'snow grains', 80: 'rain showers', 81: 'rain showers', 82: 'violent rain showers', 85: 'snow showers', 86: 'snow showers', 95: 'thunderstorms', 96: 'thunderstorms w/ hail', 99: 'thunderstorms w/ hail' };
async function weather(loc) {
  if (!loc) return null;
  const g = await getJson(`https://geocoding-api.open-meteo.com/v1/search?name=${encodeURIComponent(loc)}&count=1&language=en`);
  const place = g && g.results && g.results[0];
  if (!place) return null;
  const w = await getJson(`https://api.open-meteo.com/v1/forecast?latitude=${place.latitude}&longitude=${place.longitude}&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m&daily=temperature_2m_max,temperature_2m_min,weather_code,precipitation_probability_max&forecast_days=3&temperature_unit=fahrenheit&wind_speed_unit=mph&timezone=auto`);
  if (!w || !w.current) return null;
  const c = w.current, d = w.daily || {};
  const where = [place.name, place.admin1, place.country].filter(Boolean).join(', ');
  let s = `Weather for ${where} — right now: ${round(c.temperature_2m)}°F (feels ${round(c.apparent_temperature)}°F), ${WMO[c.weather_code] || 'unclear'}, wind ${round(c.wind_speed_10m)} mph, humidity ${round(c.relative_humidity_2m)}%.`;
  if (d.time) s += ` Next days — ` + d.time.slice(0, 3).map((day, i) => `${day}: ${round(d.temperature_2m_min[i])}–${round(d.temperature_2m_max[i])}°F, ${WMO[d.weather_code[i]] || ''}, ${d.precipitation_probability_max[i]}% precip`).join('; ') + '.';
  return { summary: s, sources: [{ url: 'https://open-meteo.com', title: 'Open-Meteo' }] };
}

// ── Crypto · CoinGecko (free, no key) ───────────────────────────────────────
async function crypto(coin) {
  if (!coin) return null;
  const q = await getJson(`https://api.coingecko.com/api/v3/search?query=${encodeURIComponent(coin)}`);
  const hit = q && q.coins && q.coins[0];
  if (!hit) return null;
  const p = await getJson(`https://api.coingecko.com/api/v3/simple/price?ids=${hit.id}&vs_currencies=usd&include_24hr_change=true&include_market_cap=true`);
  const d = p && p[hit.id];
  if (!d || d.usd == null) return null;
  const chg = num(d.usd_24h_change);
  return { summary: `${hit.name} (${(hit.symbol || '').toUpperCase()}) is $${num(d.usd).toLocaleString()} right now — ${chg >= 0 ? 'up' : 'down'} ${Math.abs(chg).toFixed(1)}% in the last 24h${d.usd_market_cap ? `, market cap $${(num(d.usd_market_cap) / 1e9).toFixed(1)}B` : ''}.`, sources: [{ url: `https://www.coingecko.com/en/coins/${hit.id}`, title: 'CoinGecko' }] };
}

// ── Stocks · Yahoo Finance chart (free, no key; unofficial) ─────────────────
async function stock(ticker) {
  const t = String(ticker || '').toUpperCase().replace(/[^A-Z0-9.\-^=]/g, '');
  if (!t) return null;
  const r = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(t)}?interval=1d&range=1d`);
  const meta = r && r.chart && r.chart.result && r.chart.result[0] && r.chart.result[0].meta;
  if (!meta || meta.regularMarketPrice == null) return null;
  const price = num(meta.regularMarketPrice), prev = num(meta.chartPreviousClose || meta.previousClose);
  const chg = prev ? ((price - prev) / prev) * 100 : 0;
  return { summary: `${meta.symbol} is ${meta.currency === 'USD' || !meta.currency ? '$' : ''}${price.toFixed(2)}${meta.currency && meta.currency !== 'USD' ? ' ' + meta.currency : ''} — ${chg >= 0 ? '+' : ''}${chg.toFixed(2)}% today (prev close ${prev.toFixed(2)}).`, sources: [{ url: `https://finance.yahoo.com/quote/${t}`, title: 'Yahoo Finance' }] };
}

// ── Currency · frankfurter.app (free, no key) ───────────────────────────────
async function currency(text) {
  const codes = (String(text || '').toUpperCase().match(/\b[A-Z]{3}\b/g) || []).filter((c, i, a) => a.indexOf(c) === i);
  if (!codes.length) return null;
  const from = codes[0], to = codes[1] || 'USD';
  if (from === to) return null;
  const r = await getJson(`https://api.frankfurter.app/latest?from=${from}&to=${to}`);
  const rate = r && r.rates && r.rates[to];
  if (rate == null) return null;
  return { summary: `1 ${from} = ${num(rate).toFixed(4)} ${to} (as of ${r.date}).`, sources: [{ url: 'https://www.frankfurter.app', title: 'Frankfurter' }] };
}

// ── News · Google News RSS search (free, no key) ────────────────────────────
// Parse a news RSS feed into { title, link, date, source }.
function parseRss(xml, limit = 10) {
  return [...xml.matchAll(/<item>([\s\S]*?)<\/item>/g)].slice(0, limit).map((m) => {
    const g = (tag) => ((m[1].match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`)) || [])[1] || '').replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').trim();
    const src = (m[1].match(/<source[^>]*>([\s\S]*?)<\/source>/) || [])[1] || '';
    return { title: g('title'), link: g('link'), date: g('pubDate'), source: src.replace(/<!\[CDATA\[|\]\]>/g, '').trim() };
  }).filter((x) => x.title);
}

// Google News RSS — free, no key, no rate limit. `query` null → TOP STORIES (the
// general "what's happening" case); a query → that topic.
async function googleNews(query, limit = 10) {
  const url = query
    ? `https://news.google.com/rss/search?q=${encodeURIComponent(query)}&hl=en-US&gl=US&ceid=US:en`
    : 'https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en';
  const xml = await getText(url, { timeout: 10000 });
  return xml ? parseRss(xml, limit) : [];
}

// AP + Reuters. Their own APIs are enterprise-licensed and AP's public RSS feed is
// dead (verified 2026-08-17: feeds.apnews.com returns 0 items), but Google News
// indexes both, so a site: filter gets the wire originals for free.
const WIRES = 'site:apnews.com OR site:reuters.com';

// ── GDELT · free global news index, no key ──────────────────────────────────
// Adds DATED, domain-filterable wire coverage across 65 languages. It hard-throttles
// to ~1 request/5s per IP and escalates to a multi-minute 429 lockout if pushed
// (learned live 2026-08-17), so: skip rather than queue when inside the window, cache
// 10 min, and treat every failure as "no enrichment". It must never block an answer.
let gdeltLast = 0;
const gdeltCache = {};
const GDELT_MIN_GAP = 6000, GDELT_TTL = 600000;
async function gdelt(query, timespan = '3d', n = 12) {
  const key = `${query}|${timespan}|${n}`;
  const c = gdeltCache[key];
  if (c && Date.now() - c.at < GDELT_TTL) return c.arts;
  if (Date.now() - gdeltLast < GDELT_MIN_GAP) return (c && c.arts) || [];   // inside the window → skip
  gdeltLast = Date.now();
  const j = await getJson(`https://api.gdeltproject.org/api/v2/doc/doc?query=${encodeURIComponent(query)}&mode=ArtList&maxrecords=${n}&sort=DateDesc&format=json&timespan=${timespan}`, { timeout: 12000 });
  const arts = (j && Array.isArray(j.articles)) ? j.articles : [];
  if (arts.length) gdeltCache[key] = { at: Date.now(), arts };
  return arts;
}
const gdeltDate = (s) => (/^\d{8}T/.test(s || '') ? `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}` : '');

// Reputable outlets, applied CLIENT-SIDE to GDELT results. GDELT indexes everything,
// so a bare keyword search returns the same wire story echoed by a dozen regional
// aggregators (bicesteradvertiser.net et al, seen live). Filtering here rather than with
// a `domainis:` query is deliberate: the keyword query shape is verified working, the
// server-side domain filter is not (it returned empty, then the IP hit a long 429
// lockout before it could be confirmed — 2026-08-17).
const REPUTABLE = /(^|\.)(apnews|reuters|bbc|npr|aljazeera|theguardian|washingtonpost|nytimes|ft|economist|bloomberg|cnbc|abcnews|cbsnews|nbcnews|pbs|dw|france24|apnews)\.(com|org|co\.uk|net)$/i;

// A "topic" that's really just a time word or the word "news" means the user wants a
// GENERAL rundown, not a literal search for that phrase. This is the case that used to
// fall through to a raw web search and come back with five news HOMEPAGES and no
// article text at all — the model then correctly refused to guess (live 2026-08-17).
const isVague = (t) => !t || /^(none|null|n\/?a)$/i.test(String(t).trim()) ||
  /^(the\s+)?(news|headlines|current events|world( news)?|top stories|latest|recent(ly)?|today|tonight|this (week|morning)|lately|everything|anything)$/i.test(String(t).trim());

async function news(topic) {
  const general = isVague(topic);
  const label = general ? 'Top stories right now' : `Recent coverage of "${topic}"`;
  // Wire desk first (AP/Reuters = the originals), then the broader feed. For a general
  // rundown that's top stories; for a topic it's that topic on the wires.
  const [wire, broad] = await Promise.all([
    googleNews(general ? WIRES : `(${WIRES}) ${topic}`, 8),
    googleNews(general ? null : topic, 10),
  ]);
  // GDELT enrichment — dated coverage, incl. outlets Google News under-weights. Only on
  // the TOPICAL path: a keyword query is the shape that's verified working, and the
  // general rundown is already well served by Google News top stories. Best-effort —
  // silently empty when throttled, so it can never hold up or break an answer.
  const g = general ? [] : await gdelt(`${topic} sourcelang:english`, '7d', 20).catch(() => []);

  const seen = new Set();
  const dedupe = (list) => list.filter((x) => {
    const k = String(x.title).toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60);
    if (!k || seen.has(k)) return false; seen.add(k); return true;
  });
  const wires = dedupe(wire), rest = dedupe(broad);
  const gd = g.filter((a) => REPUTABLE.test(String(a.domain || '')))
    .filter((a) => { const k = String(a.title || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().slice(0, 60); if (!k || seen.has(k)) return false; seen.add(k); return true; });
  if (!wires.length && !rest.length && !gd.length) return null;

  const line = (x) => `• ${x.title}${x.source ? ` — ${x.source}` : ''}${x.date ? ` (${x.date.replace(/ \+0000| GMT/i, '')})` : ''}`;
  let s = `${label} — newest first.`;
  if (wires.length) s += `\n\nFrom the wires (AP/Reuters):\n` + wires.slice(0, 6).map(line).join('\n');
  if (gd.length) s += `\n\nMore wire coverage (GDELT):\n` + gd.slice(0, 5).map((a) => `• ${a.title} — ${a.domain}${gdeltDate(a.seendate) ? ` (${gdeltDate(a.seendate)})` : ''}`).join('\n');
  if (rest.length) s += `\n\nBroader coverage:\n` + rest.slice(0, 7).map(line).join('\n');
  s += `\n\nThese are headlines only — read_url any of the source links for the full story before stating details.`;

  const sources = [...wires.slice(0, 3).map((x) => ({ url: x.link, title: x.title })),
    ...gd.slice(0, 2).map((a) => ({ url: a.url, title: a.title })),
    ...rest.slice(0, 2).map((x) => ({ url: x.link, title: x.title }))].filter((x) => x.url);
  return { summary: s, sources };
}

// ── Sports · TheSportsDB (free test key '3') ────────────────────────────────
// Team-centric on the free tier: recent results + upcoming fixtures. Tournament
// bracket / "who's still in" questions aren't cleanly answerable here → null →
// honest web fallback. Real improvement for "did X win / when do they play".
async function sports(query) {
  if (!query) return null;
  const t = await getJson(`https://www.thesportsdb.com/api/v1/json/3/searchteams.php?t=${encodeURIComponent(query)}`);
  const team = t && t.teams && t.teams[0];
  if (!team) return null;
  const [last, next] = await Promise.all([
    getJson(`https://www.thesportsdb.com/api/v1/json/3/eventslast.php?id=${team.idTeam}`),
    getJson(`https://www.thesportsdb.com/api/v1/json/3/eventsnext.php?id=${team.idTeam}`),
  ]);
  const le = ((last && last.results) || []).slice(0, 5).map((e) => `${e.strEvent} ${e.intHomeScore != null ? `${e.intHomeScore}-${e.intAwayScore}` : ''} (${e.dateEvent})`.trim());
  const ne = ((next && next.events) || []).slice(0, 3).map((e) => `${e.strEvent} on ${e.dateEvent}${e.strTime ? ' ' + e.strTime.slice(0, 5) : ''}`);
  if (!le.length && !ne.length) return null;
  let s = `${team.strTeam}${team.strLeague ? ` (${team.strLeague})` : ''}:`;
  if (le.length) s += `\nRecent results — ${le.join('; ')}.`;
  if (ne.length) s += `\nUpcoming — ${ne.join('; ')}.`;
  return { summary: s, sources: [{ url: 'https://www.thesportsdb.com', title: 'TheSportsDB' }] };
}

// domain → { param: what to extract, fetch }
const PROVIDERS = {
  weather:  { param: 'the location or city being asked about (just the place name)', fetch: weather },
  // NONE is a valid answer here — "what happened in the news this week?" has no topic,
  // and news() treats a vague/absent param as "give me the top stories".
  news:     { param: 'the topic/subject to get news about (a short search phrase), or NONE if they just want general news', fetch: news, optionalParam: true },
  sports:   { param: 'the team or club being asked about (just the name)', fetch: sports },
  crypto:   { param: 'the cryptocurrency name or symbol (e.g. bitcoin, ETH)', fetch: crypto },
  stock:    { param: 'the stock ticker or company (e.g. AAPL, Tesla)', fetch: stock },
  currency: { param: 'the currency codes involved (e.g. "USD to EUR")', fetch: currency },
};

// Fetch a provider's data — directly, or (on the VPS Lab) proxied through the
// mini's residential-IP relay so datacenter-blocked APIs still work. Mirrors how
// tools.searchWeb proxies via ADAM_SEARCH_PROXY. The mini has no proxy set → direct.
async function lookup(domain, param) {
  const prov = PROVIDERS[domain];
  // Most providers are useless without their param (weather WHERE, stock WHICH). News is
  // the exception — no topic means "top stories", so it must not be short-circuited here.
  if (!prov || (!param && !prov.optionalParam)) return null;
  const proxy = process.env.ADAM_PROVIDER_PROXY;
  if (proxy) {
    try {
      const r = await fetch(`${proxy}?domain=${encodeURIComponent(domain)}&param=${encodeURIComponent(param)}`, { signal: AbortSignal.timeout(15000) });
      if (r.ok) { const j = await r.json(); if (j && j.summary) return j; }
    } catch { /* relay unreachable → fall through to a direct attempt */ }
  }
  return prov.fetch(param);
}

module.exports = { PROVIDERS, lookup, weather, news, sports, crypto, stock, currency, gdelt };
