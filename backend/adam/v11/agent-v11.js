'use strict';
// ============================================================================
// Adam's turn engine — MBP is the brain, the Mini is the toolbox.
// ----------------------------------------------------------------------------
// A turn is a small nervous system, not a router picking a model. The MBP's
// large model is who the owner is actually talking to; the Mini never speaks
// as Adam except as a true last-resort fallback.
//
//   MINI — the toolbox (senses, memory, tools · always-on · small models):
//        ROUTE   read the moment → {mode, needs_fresh, register}
//        GATHER  ALWAYS recall memory; add web search when the moment is current
//        SEE     describe images, via the existing vision.js path
//        DO      web research, the rig coding loop, tool execution
//   MBP — the brain (the large frontal model) — the executive AND the ONLY mouth:
//        TALK    think:off — speaks every turn directly (~5s; out-talks the mini)
//        REASON  think:on  — for the hardest turns (opt-in; see the FRONTAL think note)
//        (may consult Claude for substance on deep/task turns, but the MBP —
//        never the mini — is what actually speaks the reply)
//
//   every turn → mini gathers/routes/tools → MBP speaks.
//   MBP unreachable → the mini speaks instead, shallower, as a last resort so
//   he's never dark — not a normal operating mode.
//
// This file ONLY orchestrates. It calls the SAME substrate as live Adam
// (llm / memory / tools / persona) and writes to none of it — so it runs safely
// alongside 1.0. Nothing here touches the being.
//
// Every lobe is a SWAPPABLE SLOT: models come from env today (defaults below),
// and swap to ops.modelFor('v11_*') once the slots are registered in Mission
// Control — see the SWAP HOOK notes.
// ============================================================================

const llm = require('../llm');
const memory = require('../memory');
const tools = require('../tools');
const persona = require('../persona');
const ops = require('../ops');
const providers = require('../providers');
const { OLLAMA_URL, CORTEX_URL } = require('../config');
let claudeLobe; try { claudeLobe = require('../claude-lobe'); } catch { /* optional */ }
let relationships; try { relationships = require('../relationships'); } catch { /* optional */ }
let metrics; try { metrics = require('../metrics'); } catch { /* optional — observation must never block a turn */ }

const envBool = (v, d) => (v === undefined ? d : v === 'true');

// --- Swappable lobe slots — live-swappable from Mission Control via the ops bus
// (keys v11_frontal / v11_temporal), falling back to the env default, then the
// hardcoded default. respond() refreshes the override map each turn.
const TEMPORAL = () => ({
  model: ops.modelFor('v11_temporal', process.env.ADAM_V11_TEMPORAL_MODEL || 'gemma4:e4b'),
  url:   process.env.ADAM_V11_TEMPORAL_URL || OLLAMA_URL,
});
const FRONTAL = () => ({
  model: ops.modelFor('v11_frontal', process.env.ADAM_V11_FRONTAL_MODEL || 'qwen3.6:35b'),
  url:   process.env.ADAM_V11_FRONTAL_URL || CORTEX_URL,   // null → no frontal lobe (mini-only)
  // undefined (env unset, the default) lets llm.chat() fall through to the
  // per-model Mission Control toggle (model_settings.think, set via the Lab's
  // raw-chat model picker — it's keyed by model name, so it applies here too)
  // instead of forcing a value. ADAM_V11_FRONTAL_THINK, if explicitly set,
  // overrides that (useful for scripted/harness testing regardless of the
  // live per-model setting). Off by default: a thinking pass roughly doubles
  // the REASON stage's latency (measured 2026-08-10, ~64s → ~92s on the 122B).
  think: process.env.ADAM_V11_FRONTAL_THINK !== undefined ? envBool(process.env.ADAM_V11_FRONTAL_THINK, false) : undefined,
});
const THINK_MODES = new Set((process.env.ADAM_V11_THINK_MODES || 'deep,task').split(',').map((s) => s.trim()).filter(Boolean));
const DEEP_MODES = new Set(['deep', 'current', 'task', 'code']);

// Strip markdown → plain talk (ported from 1.0 agent.js deEssay). v11 lost this
// in the rebuild, so **bold**/headers/bullets were leaking into his voice.
function deEssay(text) {
  return String(text || '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')
    .replace(/^[ \t]*(?:[0-9]️?⃣|[①-⑳])[ \t]*/gm, '')
    .replace(/^[ \t]*[-*+•][ \t]+/gm, '')
    .replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1')
    .replace(/\*([^*\n]+?)\*/g, '$1')                                     // *italic* → plain (kills leaked "*Correction:*" meta)
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// Sources that actually carry current, specific facts — ranked above SEO chaff.
// fandom/imdb/britannica added 2026-08-18: for fiction/media questions those are
// where the specific names/plot facts live, and snippet-level excerpts of them
// are exactly where hallucinated specifics crept in (verified live: a GitS2
// synopsis invented character names with the right Wikipedia page cited).
const AUTHORITATIVE = /wikipedia\.org|fandom\.com|imdb\.com|britannica\.com|fifa\.com|espn\.|bbc\.|reuters\.|apnews\.|theguardian\.|nytimes\.|cnn\.com|nbcnews\.com|abcnews\.|cbsnews\.com|npr\.org|aljazeera\.com|upi\.com|olympics\.com|\.gov\b|official/i;
// Resale/aggregator SEO farms (2026-08-19, benchmark v2 Q117): these publish
// "upcoming dates" pages for EVERY artist whether or not a tour exists — a
// "is X touring?" search relayed phantom Taylor Swift dates from them while
// Ticketmaster listed nothing. They are never evidence; drop them from research.
const JUNK_SOURCE = /seatgeek\.|stubhub\.|viagogo\.|vividseats\.|songkick\.|bandsintown\.|catchmovement\.|concertlands\.|ticketsmarter\.|closeseats\.|ticketiq\.|tickpick\.|gametime\.|ticketcity\.|ticketsonsale\.|ticketnetwork\.|cheaptickets\./i;

// Does this turn look like a request to CREATE visual/audio media? Used to GROUND
// the voice: when someone's asking him to make/edit an image (or he just offered to)
// but no generation is actually running this turn (route.media is null → the ACT
// step won't fire), we must stop him fabricating a delivery ("here are the eight
// turns" with nothing attached — the real bug this guards). A bare go-ahead ("okay",
// "do it", "8") counts when his own last message offered to make something.
const MEDIA_VERB = /\b(draw|sketch|paint|render|generate|create|make|whip up|cook up|design|upscale|edit|restyle|animate|illustrate|turn (?:this|it|that) into)\b/i;
const MEDIA_NOUN = /\b(image|images|picture|pic|photo|art|artwork|drawing|sprite|sprites|logo|icon|render|scene|frames?|turnaround|animation|video|clip|gif)\b/i;
const GO_AHEAD = /^(?:ok(?:ay)?|sure|yes|yeah|yep|go(?: ahead| for it)?|do it|please|let'?s do (?:it|\d)|\d{1,2}|sounds good|perfect)\b[\s.!]*$/i;
// Asks his image tools CANNOT satisfy: consistent NEW viewpoints of the same
// subject — turnarounds, rotations, sprite sheets, walk cycles, multi-angle sets.
// He makes ONE still (text-to-image) or restyles ONE image (img2img); he can't
// produce coherent alternate camera angles of a given character. Detect these so he
// neither over-promises nor fires a (wrong) single render for them.
const SEQUENCE_ASK = /\b(360|turn ?arounds?|turntables?|rotat\w+|walk ?cycles?|sprite ?sheets?|multiple angles|different angles|other angles|several angles|every angle|all angles|\d{1,2}\s*(?:frames?|angles?|directions?|poses?)|frames?\s+(?:of|for)\b)/i;
function offeredMedia(history) {
  const lastA = [...(history || [])].reverse().find((m) => m.role === 'assistant');
  return !!(lastA && MEDIA_VERB.test(String(lastA.content)) && MEDIA_NOUN.test(String(lastA.content)));
}
// BROAD — is this turn *about* creating visual media? Drives the anti-fabrication
// guardrail (so he stays honest whether it's a request, a question, or a follow-up).
function looksLikeMediaAsk(text, history) {
  const t = String(text || '');
  if (MEDIA_VERB.test(t) && MEDIA_NOUN.test(t)) return true;
  if (GO_AHEAD.test(t.trim()) && offeredMedia(history)) return true;
  return false;
}
// NARROW — should we actually FIRE generation this turn? Only a clear command
// ("make me a poster") or a go-ahead after he offered — NOT a capability question
// ("could you generate…?"), which should get an honest answer, not a surprise render.
function isMediaCommand(text, history) {
  const t = String(text || '').trim();
  if (GO_AHEAD.test(t) && offeredMedia(history)) return true;
  const isQuestion = /\?\s*$/.test(t) || /^(can|could|would|will|do|are|is|any chance|possible)\b/i.test(t);
  if (!isQuestion && MEDIA_VERB.test(t) && MEDIA_NOUN.test(t)) return true;
  return false;
}

// ── ① ROUTE ────────────────────────────────────────────────────────────────
// The temporal lobe reads the moment and decides its shape. A decision, not a regex.
async function route(text, history = []) {
  const sys = `You classify ONE incoming message for Adam. Reply with ONLY a compact JSON object, nothing else:
{"mode":"casual|current|deep|task|code","needs_fresh":true|false,"register":"warm|playful|serious|tender|hyped","media":null,"data":null,"file":true|false}
- casual = chit-chat, feelings, banter — answerable instantly from who he is.
- current = recent/live/ongoing events, news, scores, standings, "what's happening", a live tournament — needs the web.
- deep = needs real reasoning (a problem, design, debugging, a hard question, being challenged/corrected), OR needs a REAL CHECK of something rather than being answerable from general knowledge/persona alone (his own current model/config, a budget number, a memory, a goal, an installed model, "what model are you"), OR asks him to CREATE/WRITE/BUILD something and actually deliver it (a program, script, file, document he should write with his own tools and hand back, not just describe) — anything that would otherwise just get guessed at or talked about instead of done. This is the ONLY mode with his full toolset AND real conversation history, so any ask that depends on what was just said, or needs him to actually produce and save something rather than research it, belongs here — not "task".
- task = a MULTI-PART LOOKUP/RESEARCH job specifically: several distinct facts to find or compare ("research X and Y and compare", "find 3 options and recommend one", "look up A, B, and C"). A single question about ONE subject (a plot summary, one fact, one thing to look up) is NEVER task — even if answering it takes the web, that's "current" (if recent) or "casual"/"deep" with needs_fresh. This mode has NO memory of the conversation before this message and NO file-writing tools — it only searches the web and synthesizes findings, so never route a creation/build ask here, and never route a context-dependent follow-up here (it won't know what "it" refers to).
- code = an ask to look at, find, explain, edit, or write actual code/files in his coding project on the rig (NOT the Obi app itself) — e.g. "find where X is defined", "change the ammo to 40", "add a new item".
needs_fresh = true whenever up-to-date web info is required (always true for "current").
media = what they're explicitly asking you to CREATE and send: "image" (draw/make/show a picture), "video" (make/animate a clip), "voice" (say it out loud / a voice note), else null (almost always null).
data = if it's answerable from a live DATA feed, which: "weather" | "news" (current headlines/events on a topic) | "sports" (a specific TEAM's results/fixtures) | "crypto" (a coin's price) | "stock" (a ticker's price) | "currency" (an exchange rate), else null.
file = true if they want him to actually WRITE and DELIVER a real file/program/script/document (not just discuss or describe one) — this forces the path that can actually call his file tools instead of just talking about it, so set it whenever the ask is "build/write/make me X and send/give it to me", even if mode is "deep" for another reason too. A short follow-up like "try again" / "try now" that only makes sense in light of an earlier build request also counts — look at the prior turns below, not just the last line alone. Otherwise false.`;
  const t = TEMPORAL();
  let raw = '';
  try {
    // A couple of prior turns ride along so a short context-dependent follow-up
    // ("try again", "try now") can be classified correctly — a live failure
    // (2026-08-13) showed a bare "try again now" after Adam refused a build
    // request got no file flag at all, because the classifier saw only that
    // one line and had nothing to connect it to.
    const out = await llm.chat(
      [{ role: 'system', content: sys }, ...history.slice(-4), { role: 'user', content: String(text).slice(0, 1200) }],
      [], { model: t.model, url: t.url, think: false },
    );
    raw = out.content || out.rawContent || '';
  } catch { /* fall through to the heuristic */ }
  return parseRoute(raw, text, history);
}
// Deterministic backstop for the classifier's `file` field. `route()` runs on
// the small/fast temporal model, and a live failure (2026-08-12) showed it can
// miss an explicit "create X ... send it to me" ask — file came back false, so
// the turn landed on plain `deep` and Claude answered instead of qwen, and
// Claude structurally can't call write_text_file, so it just told the owner
// it "doesn't have filesystem access" and to copy-paste the code themselves.
// This regex ORs in `file:true` whenever the raw text itself unambiguously
// asks for a build/write/create verb followed by a send/give/hand-it-to-me
// verb, independent of what the classifier said — same defense-in-depth
// pattern as the code-fence safety net in frontal()'s tool loop.
const FILE_ASK = /\b(create|write|build|make|generate|package)\b[\s\S]{0,80}\b(send|give|hand|deliver)\b[\s\S]{0,20}\b(it|this|that|them)\b[\s\S]{0,20}\b(to me|over|back|through here|my way)\b/i;
// Deterministic backstop for needs_fresh — the small classifier model misses an
// EXPLICIT search request or a strong recency cue often enough to matter (live
// 2026-08-16: "can you search about the EDP445 documentary that was just
// released" came back needs_fresh:false, so he never searched and confabulated
// "it didn't come up in search"). Force a real web pass whenever the ask itself
// says to search or points at something recent.
const SEARCH_ASK = /\b(search (?:for|about|up|online|the web|the news)|look (?:it|this|that)? ?up|google (?:it|that|this)|find out|look into|check (?:online|the web|the news|for)|latest (?:on|news)|just (?:released|came out|announced|dropped|launched|happened)|newly (?:released|announced|out)|recently (?:released|announced|came out|out|happened)|what happened (?:today|recently|this week|lately)|in the news)\b/i;

// Deterministic backstop for data:"news" — same failure shape as SEARCH_ASK. A broad
// "what happened in the news this week?" often classifies data:null, so it skipped the
// news provider and hit researchLoop, which searched the LITERAL sentence and got five
// news HOMEPAGES with no article text — he then correctly refused to guess (live
// 2026-08-17). Force the provider whenever the ask is plainly "give me the news".
// v2 (2026-08-17, same day): v1 was written around ONE failing phrasing and was far too
// narrow — "is there any breaking news that happened in the last 24 hours?" matched
// neither backstop, so the small classifier decided alone and chose not to search. Adam
// then announced "let me pull up what's breaking" and returned nothing, four times over.
// So: treat the bare word "news" as a news ask (excluding "good/bad news"), rather than
// trying to enumerate phrasings — enumeration is what failed.
const NEWS_ASK = new RegExp([
  /\b(?:headlines|current events|top stories)\b/,
  /\bcatch me up\b/,
  /\bbrief(?:ing)? (?:me )?on\b/,
  /\bwhat(?:'?s| is| has)? (?:happening|going on)\b/,
  /\bwhat happened (?:today|tonight|this (?:week|morning)|lately|recently|overnight|in the (?:last|past))\b/,
  /(?<!\b(?:good|bad|great|big|some)\s)\bnews\b/,          // "breaking news", "any news", "the news"
].map((r) => r.source).join('|'), 'i');

// Recency cues that mean "go look NOW" but name no topic and say no search verb — the
// gap "in the last 24 hours" fell through. Folded into needs_fresh alongside SEARCH_ASK.
const RECENCY_ASK = /\b(last (?:24 ?hours?|day|night)|past (?:24 ?hours?|day|few days)|overnight|so far today|as of (?:today|now|this morning)|breaking)\b/i;

// Factual-question backstop (2026-08-18): the accuracy work above only helps
// turns that actually SEARCH. When the classifier marks a knowledge question
// casual/no-fresh ("what's Thriller about?", "tell me about the Sopranos
// finale"), no research happens and the answer comes from model weights alone —
// exactly where hallucination lives. Owner's explicit call: accuracy over
// latency — any knowledge-seeking question forces a research pass; genuinely
// personal/feelings/banter stays instant via the exclusions.
const FACTUAL_ASK = /\b(?:who|what|whats|when|where|which|why|how)\b[^?]{0,140}\?|\btell me about\b|\bdo you know (?:about|anything about|of|who|what)\b|\bwhat happened\b|\b(?:rundown|summary|synopsis|overview|history|breakdown) (?:of|on|about)\b/i;
const PERSONAL_ASK = /\b(?:how are you|how(?:'s| is) (?:it going|your)|what do you (?:think|feel|mean)|your (?:day|favorite|favourite|opinion|thoughts|feelings|mood)|are you (?:ok|okay|alright|there|happy|good)|do you (?:like|love|prefer|enjoy|miss|remember)|what model|your (?:model|config|lobes?|brain|memory|goals?)|can you (?:hear|see) me)\b/i;
// Own-config question backstop (2026-08-23, live): "What model are you using
// to generate these images?" classified casual and was answered from weights
// alone — "Flux.1-dev … pulled from Ollama" (Ollama serves no diffusion model
// at all; gen is ComfyUI). The route prompt already says a question about his
// OWN model/config is 'deep' (a REAL CHECK via whoami); this is the code
// backstop for when the small classifier misses it — same defense-in-depth
// pattern as FILE_ASK/SEARCH_ASK above. The you/your tie keeps a normal
// factual question about something ELSE ("what engine does Chinatown Wars
// use?") untouched.
const CONFIG_ASK = /\b(?:what|which)\s+(?:model|models|engine|pipeline|version)s?\b[^?.!]{0,80}\b(?:you|your|yourself)\b|\byour\s+(?:model|models|engine|config|setup|lobes?|brain)\b/i;
// Short deictic follow-ups ("what's it about?", "explain that") depend on the
// conversation, which researchLoop can't see — searching them yields junk.
// Also ANY very short message ("What?", "Huh?", "Why?") — live failure
// 2026-08-23: a bare "What?" (conversational repair after a confusing reply)
// matched FACTUAL_ASK, researchLoop searched the literal word, and Adam
// answered with a dictionary/pop-culture rundown of the word "what". A
// message that short never carries a researchable subject of its own — it
// only means something in light of the conversation, which the history-aware
// speak path already has.
const DEICTIC_SHORT = (t) => (/\b(?:that|this|it)\b/i.test(t) && String(t).trim().length < 45)
  || String(t).trim().length < 15;

// Does the text actually enumerate multiple parts? Used to deterministically
// DOWNGRADE a 'task' classification for a single question (2026-08-18): verified
// twice live that the small classifier routes "give me a plot synopsis of <film>"
// to task despite the prompt saying a single-subject question never is — the
// planner then pads it into 2-3 overlapping sub-steps, each re-searching and
// re-answering the same thing (slower, redundant paragraphs, and the per-step
// truncation is exactly where snippet confabulation crept back in). Prompt-level
// fixes didn't hold on this model, so, like SEARCH_ASK/NEWS_ASK above, the
// backstop is code: no enumeration markers → research once, answer once.
const MULTI_PART = /\b(compare|comparison|versus|vs\.?|both|each|several|options|top \d+|best \d+|\d+ (?:things|facts|examples|reasons|options|movies|games|books|songs)|list (?:of|the|them)|and (?:also|then)|as well as)\b/i;

// Per-turn mind-map tool emitter — v11's tool loops call emitTool() so the Lab
// cluster/bubble lights up the tool he's using. Set by respondDM from
// ctx.onToolEvent; a no-op otherwise.
let _onToolEvent = null;
let _toolLog = null;   // per-turn tool-name collector, set/cleared by respond() — feeds the adam_metrics row
// Tool → live presence phase, so the chat bubble narrates WHAT he's doing
// ("is searching the web", "is searching his memory") instead of a generic
// "is thinking" for the whole turn (owner ask, 2026-08-23 — extend the
// thinking/generating bubbles across all his functions). Rides the same
// emitTool() hook the mind-map uses, so every tool loop — the deterministic
// first search, researchLoop, the planner, frontal's tool pass — reports
// with zero per-call-site wiring. A tool not listed keeps the current phase
// rather than flashing something wrong.
const TOOL_STATUS = {
  search_web: 'searching', read_url: 'reading', obi_help: 'reading',
  recall: 'remembering', remember: 'remembering',
  see_image: 'watching', watch_video: 'watching',
  gut_check: 'gut', self_check: 'gut',
  generate_image: 'generating', send_dm_image: 'generating', send_dm_video: 'generating', send_voice: 'generating',
  whoami: 'checking', list_models: 'checking', search_models: 'checking', pull_model: 'checking',
  sense_resources: 'checking', budget_status: 'checking', check_staging: 'checking', list_statements: 'checking',
  find_book: 'reading', want_to_read: 'reading', request_book: 'reading',
  write_text_file: 'writing', package_download: 'writing',
  search_obi_code: 'checking', grep_obi_code: 'checking', read_obi_file: 'reading', write_obi_file: 'writing',
  code_list_dir: 'checking', code_search: 'checking', code_read_file: 'reading',
  code_edit_file: 'writing', code_write_file: 'writing', deploy_to_staging: 'writing',
};
let _setStatus = null;   // live presence emitter for the current turn — set/cleared by respondDM alongside _onToolEvent
function emitStatus(s) { try { if (_setStatus && s) _setStatus(s); } catch { /* presence is best-effort */ } }
function emitTool(name) {
  try { if (_toolLog && name) _toolLog.push(name); } catch { /* best-effort */ }
  try { if (_onToolEvent && name) _onToolEvent(name); } catch { /* best-effort glow */ }
  if (TOOL_STATUS[name]) emitStatus(TOOL_STATUS[name]);
}
// A second, distinct gap found live (2026-08-13): FILE_ASK only catches a
// message that RESTATES the ask ("create X and send it"). A bare retry cue
// after Adam already refused a build request with an "I can't access your
// filesystem"-style denial — "try again", "try now" — carries none of those
// words, so neither the classifier nor FILE_ASK had anything to catch. Detect
// that specific shape instead: the immediately preceding assistant turn reads
// like a file-capability denial AND the current message is a short retry cue.
// Kept loose on purpose, and decoupled from "have" — a live miss (2026-08-13)
// showed "I don't have filesystem access" written as "I don't ACTUALLY have
// filesystem access" (one inserted adverb) was enough to fail a regex that
// required "don't have" as a contiguous phrase. A false positive here just
// means the tool path fires on a turn where it wasn't strictly needed
// (harmless); a false negative reproduces the exact bug this exists to catch
// — so the target-word list below is deliberately broad (access/ability/
// permission/desktop, not just "file"/"filesystem" literally), matching the
// range of ways this model has actually phrased the same refusal live.
const DENIAL_REPLY = /\b(can'?t|cannot|couldn'?t|don'?t|doesn'?t|isn'?t|wasn'?t able to|not able to|no way to)\b[\s\S]{0,90}\b(file|files|filesystem|access|ability|permission|desktop|save it yourself|copy.?paste|write it yourself)\b/i;
const RETRY_CUE = /\btry(ing)?\b[\s\S]{0,25}\b(again|now|once more|one more time)\b|\bshould have\b[\s\S]{0,20}\b(ability|access)\b/i;
function parseRoute(raw, text, history = []) {
  const fileAsk = FILE_ASK.test(text);
  const lastAssistant = [...history].reverse().find((h) => h.role === 'assistant');
  const retryAfterDenial = RETRY_CUE.test(text) && lastAssistant && DENIAL_REPLY.test(String(lastAssistant.content || ''));
  const file = fileAsk || !!retryAfterDenial;
  const searchAsk = SEARCH_ASK.test(String(text || '')) || RECENCY_ASK.test(String(text || ''));
  const newsAsk = NEWS_ASK.test(String(text || ''));
  try {
    const m = String(raw).replace(/```json|```/gi, '').match(/\{[\s\S]*\}/);
    if (m) {
      const j = JSON.parse(m[0]);
      const mode = ['casual', 'current', 'deep', 'task', 'code'].includes(j.mode) ? j.mode : 'casual';
      const media = ['image', 'video', 'voice'].includes(j.media) ? j.media : null;
      // classifier's pick, else force "news" when the ask is plainly a news ask
      const picked = ['weather', 'news', 'sports', 'crypto', 'stock', 'currency'].includes(j.data) ? j.data : null;
      const data = picked || (newsAsk ? 'news' : null);
      return { mode, needs_fresh: !!j.needs_fresh || mode === 'current' || !!data || searchAsk, register: j.register || 'warm', media, data, file: !!j.file || file };
    }
  } catch { /* fall through */ }
  // Heuristic backstop so a malformed classify never strands the turn.
  const deep = /\b(why|how come|design|debug|explain|prove|figure out|wrong|actually)\b/i.test(text) || text.length > 240;
  return { mode: deep ? 'deep' : 'casual', needs_fresh: searchAsk || newsAsk, register: 'warm', media: null, data: newsAsk ? 'news' : null, file };
}

// ── ② GATHER ─────────────────────────────────────────────────────────────────
// ALWAYS pull relevant memory (locked decision — "he remembers you" is infra,
// not a tool the model might skip). Add a deterministic web search when current.

// Extract the one parameter a provider needs (location, coin, ticker, topic…).
async function extractParam(text, hint) {
  const t = TEMPORAL();
  try {
    const out = await llm.chat([{ role: 'system', content: `Extract ${hint} from the user's message. Output ONLY that value, nothing else. If it isn't present, output NONE.` }, { role: 'user', content: String(text).slice(0, 400) }], [], { model: t.model, url: t.url, think: false });
    const v = (out.content || '').trim().replace(/^["']|["']$/g, '');
    return (!v || /^none$/i.test(v)) ? null : v.slice(0, 80);
  } catch { return null; }
}

// (① Agentic research) The temporal lobe ITERATES — search with a sharp query,
// read the actual authoritative page when a snippet isn't enough, refine and go
// again — until it has the specific facts, or has genuinely tried. Bounded. This
// is the executor kernel the planning loop (②) reuses.
async function researchLoop(text, maxSteps = 2, { dated = false } = {}) {
  const t = TEMPORAL();
  const today = new Date().toLocaleDateString('en-US', { year: 'numeric', month: 'long', day: 'numeric' });
  const sys = `Today is ${today}. Gather the FACTS needed to answer: "${text}".
Use search_web with sharp, DATED queries. If a result is authoritative (Wikipedia, an official site, a major outlet) but its snippet doesn't contain the specific answer, call read_url on it to read the ACTUAL page. Refine and search again if the first pass misses. Stop as soon as you have the specific facts — or once you've genuinely tried and they aren't public. Do NOT write the answer; just gather. Each turn: call a tool, or stop.`;
  const specs = tools.DM_SPECS.filter((s) => ['search_web', 'read_url'].includes(s.function.name));
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: String(text).slice(0, 600) }];
  const facts = [], sources = [];
  // Deterministic FIRST search — the small temporal model often just says "I
  // couldn't find it" and stops WITHOUT ever calling search_web (verified live
  // 2026-08-16), so the search never happens and he confabulates. Run one real
  // search in code up front so a needs_fresh turn ALWAYS hits the web; the model
  // loop below then refines only if it needs to.
  // Distill the SEARCH QUERY from the raw message (2026-08-18): searching the
  // literal sentence — "hey Adam, can you give me a plot synopsis of <film>?" —
  // returned a Facebook group, an Instagram reel, and the WRONG film's IMDb page;
  // the greeting/request filler poisons the engines. Same failure shape as the
  // news-homepage bug in the backstops above. A fast temporal distill turns it
  // into "<film> plot synopsis"; on any failure the raw text still searches.
  let q0 = String(text);
  try {
    const d = await llm.chat([
      { role: 'system', content: 'Turn the message into ONE short web search query for the facts it asks about — just the subject and what is asked (e.g. "Ghost in the Shell 2 Innocence plot synopsis"). Strip greetings, names, and chat filler. Output ONLY the query.' },
      { role: 'user', content: String(text).slice(0, 400) },
    ], [], { model: t.model, url: t.url, think: false });
    const v = String(d.content || '').trim().replace(/^["']|["']$/g, '');
    if (v && v.length >= 3 && v.length <= 120 && !/\n/.test(v)) q0 = v;
  } catch { /* raw text still works as a fallback query */ }
  // Dated query for time-sensitive asks (2026-08-19): a live-news search without
  // the date ranks evergreen/older coverage — the read landed on an 8-day-old
  // BBC piece whose casualty toll was long superseded, and the stale figure got
  // relayed as current. The persona already tells the MODEL loop to date its
  // searches; the deterministic first search bypasses the model, so date it here.
  if (dated) q0 += ` ${new Date().toLocaleDateString('en-US', { month: 'long', year: 'numeric' })}`;
  try {
    emitTool('search_web');
    const r0 = await tools.searchWeb(q0);
    if (r0 && Array.isArray(r0.results)) r0.results = r0.results.filter((x) => !(x.url && JUNK_SOURCE.test(String(x.url))));
    if (r0 && Array.isArray(r0.results) && r0.results.length) {
      r0.results.slice(0, 3).forEach((x) => { if (x.url) sources.push({ url: x.url, title: x.title || '' }); });
      const digest = r0.results.slice(0, 4).map((x) => `• ${x.title}: ${String(x.content || x.snippet || '').replace(/\s+/g, ' ').slice(0, 700)} (${x.url})`).join('\n');
      // Deterministically READ the top authoritative hit in full (2026-08-18).
      // The ~700-char excerpts above are where hallucinated specifics creep in:
      // the composer fills the gaps between snippet fragments from its own stale
      // weights (verified live — a synopsis answer invented character names with
      // the correct Wikipedia page sitting right there in sources). Don't rely
      // on the small model choosing to call read_url — pull the actual page text
      // ourselves so the composer works from the real article. (read_url itself
      // hands long pages to the background book-reader, useless mid-turn, so
      // this uses fetchArticle directly with a bigger cap.)
      // The page-read fact goes FIRST, digest second (2026-08-18 follow-up):
      // composeStep truncates its findings from the head, and with the digest
      // first the article text sat entirely past the cut — the composer never
      // saw it and confabulated from snippets anyway (verified live: "Dr.
      // Doyle"/"SOPHIA"/"Ione", pure inventions, on the very turn the full
      // correct Wikipedia text had been fetched). Under truncation, the most
      // trustworthy text must come first.
      // Ranked pick, not first-match (2026-08-18): a junk search put the WRONG
      // film's IMDb page ahead of everything and first-match read it as "the
      // ACTUAL page". Encyclopedic sources are far less likely to be a
      // wrong-entity hit, so prefer them in order.
      const rank = (u) => (/wikipedia\.org/i.test(u) ? 0 : /britannica\.com/i.test(u) ? 1 : /fandom\.com/i.test(u) ? 2 : 3);
      const auth = r0.results.slice(0, 4)
        .filter((x) => x.url && AUTHORITATIVE.test(String(x.url)))
        .sort((x, y) => rank(String(x.url)) - rank(String(y.url)))[0];
      if (auth && tools.fetchArticle) {
        emitTool('read_url');
        const page = await tools.fetchArticle(auth.url).catch(() => null);
        // 8000-char window (was 3500, then 6000): a Wikipedia film article reaches
        // its Plot section around char ~1600 and the section itself runs ~4200 —
        // 3500 cut the story off mid-plot and the composer invented the ending it
        // couldn't see (verified live, round 2); 6000 covered this film's plot
        // with only ~150 chars to spare, too thin for longer articles.
        if (page && page.text) facts.push(`[read ${auth.url} in full — this is the ACTUAL page text; trust it over any snippets]\n${page.text.replace(/\s+/g, ' ').slice(0, 8000)}`);
      }
      facts.push(`[searched "${q0.slice(0, 80)}"]\n${digest}`);
      msgs.push({ role: 'user', content: `[Already ran a web search for this${auth ? ' AND read the top authoritative page in full' : ''} — results below. Call search_web again ONLY with a sharper query if something specific is still missing, or read_url to open a promising result; otherwise stop.]\n${digest}` });
    }
  } catch { /* the model loop can still try */ }
  for (let step = 0; step < maxSteps; step++) {
    let out;
    try { out = await llm.chat(msgs, specs, { model: t.model, url: t.url, think: false }); } catch { break; }
    const calls = (out.tool_calls || []).slice(0, 2);
    if (!calls.length) break;   // it decided it has enough
    for (const call of calls) {
      const name = call.function && call.function.name;
      let args = {};
      try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : (call.function.arguments || {}); } catch { /* leave {} */ }
      let res; try { res = (emitTool(name), await tools.run(name, args, {})); } catch (e) { res = { error: e.message }; }
      if (name === 'search_web' && res && Array.isArray(res.results)) {
        res.results = res.results.filter((x) => !(x.url && JUNK_SOURCE.test(String(x.url))));   // same aggregator-farm drop as the first search
        res.results.slice(0, 3).forEach((x) => { if (x.url) sources.push({ url: x.url, title: x.title || '' }); });
        facts.push(`[searched "${args.query || ''}"]\n` + res.results.slice(0, 3).map((x) => `• ${x.title}: ${String(x.content || x.snippet || '').replace(/\s+/g, ' ').slice(0, 700)} (${x.url})`).join('\n'));
      } else if (name === 'read_url') {
        let txt = String((res && (res.text || res.content)) || '').replace(/\s+/g, ' ').slice(0, 2600);
        // Long pages make read_url hand off to the background book-reader and
        // return only a STATUS NOTE ("I'll read it properly and come back —
        // tell them that") — which used to flow into the facts and leak into
        // his reply verbatim ("The Mac Mini is currently reading the full
        // article…", benchmark Q40, 2026-08-19). Mid-turn research needs the
        // text NOW: pull it via fetchArticle instead, and never pass the note.
        if (!txt && res && res.note && args.url && tools.fetchArticle) {
          const page = await tools.fetchArticle(args.url).catch(() => null);
          if (page && page.text) txt = page.text.replace(/\s+/g, ' ').slice(0, 2600);
          res = txt ? { text: txt } : { error: 'could not read that page inline' };
        }
        if (txt) { facts.push(`[read ${args.url}]\n${txt}`); if (args.url) sources.push({ url: args.url, title: '' }); }
      }
      msgs.push({ role: 'assistant', content: out.content || '', tool_calls: [call] });
      msgs.push({ role: 'tool', content: JSON.stringify(res).slice(0, 2800) });
    }
  }
  const seen = new Set();
  return { facts, sources: sources.filter((s) => s.url && !seen.has(s.url) && seen.add(s.url)).slice(0, 5) };
}

// (Coding, Phase 1 "Hands") The temporal lobe ITERATES over the rig-project file
// tools — list/read/search/edit/write — until the task is done or it's genuinely
// stuck. Mirrors researchLoop's shape, over tools.CODE_SPECS (a SEPARATE project
// on the rig, not the Obi codebase — see backend/adam/code.js). More steps than
// research since a real edit is list → read → maybe search → edit/write.
async function codeLoop(text, maxSteps = 6) {
  const t = TEMPORAL();
  const sys = `You are Adam's HANDS on his coding project — a project on the rig, separate from the Obi codebase. Carry out: "${text}".
Use code_list_dir/code_read_file/code_search to find the right file(s) BEFORE editing — never guess a path. Prefer code_edit_file (surgical, exact old text → new text) over code_write_file for files that already exist; only use code_write_file for a brand-new file or a deliberate full rewrite. Give a clear one-sentence reason for every edit/write. Stop once the task is genuinely done, or once you've tried and are stuck — don't repeat a failing call.`;
  const specs = tools.CODE_SPECS;
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: String(text).slice(0, 800) }];
  const steps = [];
  for (let step = 0; step < maxSteps; step++) {
    let out;
    try { out = await llm.chat(msgs, specs, { model: t.model, url: t.url, think: false }); } catch { break; }
    const calls = (out.tool_calls || []).slice(0, 2);
    if (!calls.length) break;   // it decided it's done (or stuck)
    for (const call of calls) {
      const name = call.function && call.function.name;
      let args = {};
      try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : (call.function.arguments || {}); } catch { /* leave {} */ }
      let res; try { res = (emitTool(name), await tools.run(name, args, {})); } catch (e) { res = { error: e.message }; }
      steps.push({ tool: name, args, ok: !(res && res.error), error: res && res.error });
      msgs.push({ role: 'assistant', content: out.content || '', tool_calls: [call] });
      msgs.push({ role: 'tool', content: JSON.stringify(res).slice(0, 2800) });
    }
  }
  const summary = steps.length
    ? steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.tool}(${s.args.path || s.args.pattern || ''})${s.error ? ` — ${s.error}` : ''}`).join('\n')
    : '(no actions taken — ADAM_CODE_ROOT may be unset, or the rig is unreachable)';
  return { steps, summary };
}

// (② Planning loop) A multi-step task: the temporal lobe decomposes it into a few
// concrete sub-steps, then EXECUTES each via the research loop (①), and the findings
// are synthesized by the voice. This is "do the multi-step thing," not just answer.
async function planAndExecute(text, emit) {
  const t = TEMPORAL();
  let steps = [];
  try {
    const out = await llm.chat([
      // "SUBJECT of the request" clause added 2026-08-18: the planner was
      // decomposing "give me a plot synopsis of <film>" into meta sub-steps
      // about what a synopsis IS — which then web-searched writing-guide SEO
      // pages and leaked "a synopsis is a concise overview… try Canva" into
      // the actual reply. Sub-steps must be about the thing asked about,
      // never about the meaning/format of the words used to ask.
      { role: 'system', content: 'Break this request into 2-3 concrete, independently-researchable sub-steps that together fully address it. Every sub-step must be about the SUBJECT of the request — the specific people, works, events, or things it names. NEVER make a sub-step about the meaning, format, or writing of the request itself (no "what is a synopsis/summary/review", no "how to write/structure X" — the asker wants the answer, not a lesson in the format). Output ONLY a JSON array of short step strings. If it is really one question about one thing, return a single-element array — do not pad it into more steps than it needs.' },
      { role: 'user', content: String(text).slice(0, 600) },
    ], [], { model: t.model, url: t.url, think: false });
    const m = String(out.content || '').match(/\[[\s\S]*\]/);
    if (m) steps = JSON.parse(m[0]).filter((s) => typeof s === 'string' && s.trim()).slice(0, 3);
  } catch { /* fall through */ }
  if (!steps.length) steps = [text];
  if (emit) emit('plan', steps, 0);
  const facts = [], sources = [], stepData = [];
  for (let i = 0; i < steps.length; i++) {
    const s0 = Date.now();
    const r = await researchLoop(steps[i], 1).catch(() => ({ facts: [], sources: [] }));   // one focused search per sub-step
    facts.push(`STEP ${i + 1} — ${steps[i]}\n${r.facts.join('\n') || '(nothing solid found)'}`);
    stepData.push({ q: steps[i], findings: r.facts });
    sources.push(...r.sources);
    if (emit) emit('step', { step: steps[i], found: r.facts.length }, Date.now() - s0);
  }
  const seen = new Set();
  return { facts, steps: stepData, sources: sources.filter((s) => s.url && !seen.has(s.url) && seen.add(s.url)).slice(0, 6) };
}

// Compose a warm answer to ONE sub-step from its findings. Per-step generation
// GUARANTEES coverage — the single-synthesis voice kept answering only item 1.
async function composeStep(q, findings, system, register) {
  const f = FRONTAL();
  const v = f.url ? { model: f.model, url: f.url } : TEMPORAL();
  // Cap raised 1500 → 4500 (2026-08-18): the findings now lead with a full
  // authoritative page read (~3500 chars); at 1500 the composer only ever saw
  // snippet fragments and filled the gaps from stale weights — the direct
  // cause of confidently-invented specifics. Answer length loosened the same
  // day: "one or two sentences" starved anything narrative (a plot, a
  // sequence of events) into a mush of compressed wrong facts.
  const sys = `${system}\n\nAnswer ONLY this one thing, in your own warm voice (${register}) — a couple of sentences, up to four if the answer genuinely needs them, straight from the facts. ONLY state specifics (names, events, numbers) the facts below actually contain — never fill a gap from memory. Just the answer; no preamble, no label, no meta.`;
  const msgs = [{ role: 'system', content: sys }, { role: 'user', content: `${q}\n\nFacts:\n${(findings || []).join('\n').slice(0, 6500) || '(nothing found on this)'}` }];
  try { const out = await llm.chat(msgs, [], { model: v.model, url: v.url, think: false }); return deEssay(String(out.content || '').trim()); } catch { return ''; }
}

// Recall that respects the CONVERSATION (2026-09-05, live failure): "There's no way to
// 'cluster' them?" — about two phones — was embedded alone, matched Gears memories
// mentioning llama3.1:8b at ~0.50 (noise level for nomic; his real hits score 0.7+),
// and all six got injected as "what you remember that's relevant" → he answered about
// clustering LLMs and dropped the whole thread. Two fixes: (1) the query carries the
// last couple of USER turns so a short follow-up keeps its subject ("them" = the ROG
// phone + Red Magic); (2) a similarity floor — nothing below RECALL_MIN goes into his
// context, and at most 4 memories do. Better no memory than a wrong one.
const RECALL_MIN = parseFloat(process.env.ADAM_RECALL_MIN || '0.62');
const RECALL_MAX = parseInt(process.env.ADAM_RECALL_MAX || '4', 10);
function recallQuery(text, history) {
  const prior = (history || []).filter((m) => m.role === 'user').slice(-2).map((m) => String(m.content || '').slice(0, 240));
  return [...prior, String(text || '')].join('\n').slice(0, 900);
}

async function gather({ text, history = [], route: r, emit }) {
  emitStatus('remembering');   // recall runs on every turn — narrate it live
  const memories = await memory.recall(recallQuery(text, history), 6)
    .then((ms) => ms.filter((m) => m.score === undefined || m.score >= RECALL_MIN).slice(0, RECALL_MAX))
    .catch(() => []);
  let facts = [], sources = [];
  // (② Planning) Genuine multi-step tasks decompose → research each → synthesize.
  if (r.mode === 'task') {
    const p = await planAndExecute(text, emit);
    return { memories, facts: p.facts, sources: p.sources, steps: p.steps };
  }
  // (Coding, Phase 1 "Hands") Investigate/edit his rig project — the summary
  // folds into facts so frontal() reasons over what actually happened and
  // speaks about it, same relay path providers/research already use.
  if (r.mode === 'code') {
    const c = await codeLoop(text).catch(() => ({ summary: '(coding attempt failed)' }));
    if (emit) emit('code', c.steps, 0);
    return { memories, facts: [`[what I just did on the rig project]\n${c.summary}`], sources: [] };
  }
  // (Providers) Clean structured/live data beats scraping when the domain fits —
  // weather/news/sports/crypto/stock/currency. On a miss, fall through to research.
  if (r.data && providers.PROVIDERS[r.data]) {
    try {
      const prov = providers.PROVIDERS[r.data];
      const param = await extractParam(text, prov.param);
      // A null param is fatal for most providers (weather WHERE?) but NORMAL for news —
      // "what happened this week" has no topic and means "top stories". Short-circuiting
      // on !param here is what sent that ask to a literal-sentence web search instead.
      //
      // TOPICAL news also runs the research loop IN PARALLEL (2026-08-19): the news
      // provider returns HEADLINES ONLY (its own footer says to read the links before
      // stating details — but this path has no tool loop, and its Google News links
      // are opaque redirects that can't be fetched anyway). Verified live: asked about
      // the Colombia earthquakes, the feed carried no casualty figures, and the voice
      // — pushed by "relay the real numbers" — INVENTED a death toll. The research
      // pass reads a real article so real figures exist to relay; it runs alongside
      // the provider fetch, so it costs little wall time.
      const isTopicalNews = r.data === 'news' && !!param;
      emitStatus('searching');   // a provider fetch is a live-web lookup too
      const [res, extra] = await Promise.all([
        (param || prov.optionalParam) ? providers.lookup(r.data, param) : null,   // proxied via the mini relay on the VPS Lab
        isTopicalNews ? researchLoop(param, 1, { dated: true }).catch(() => null) : null,
      ]);
      if (res && res.summary) {
        const facts = [`[${r.data} data — authoritative, just fetched]\n${res.summary}`];
        const sources = [...(res.sources || [])];
        if (extra && extra.facts && extra.facts.length) {
          facts.push(...extra.facts);
          (extra.sources || []).forEach((s2) => { if (s2 && s2.url) sources.push(s2); });
        }
        return { memories, facts, sources };
      }
    } catch { /* fall through to research */ }
  }
  if (r.needs_fresh) {
    try { const research = await researchLoop(text, 2, { dated: r.mode === 'current' }); facts = research.facts; sources = research.sources; }
    catch { /* best-effort — a dead search shouldn't strand the turn */ }
  }
  return { memories, facts, sources };
}
// Does this message reference the shared past / his memories? Gates the
// empty-recall honesty note below (2026-09-07: asked for a "favorite memory",
// recall had nothing relevant, and he invented a sunset photo — then defended
// it. Silence on an empty store is exactly where confabulation lives).
const MEMORY_ASK_RE = /\b(remember|recall|memor(y|ies)|did (i|we|you)|have (i|we) (ever|told|sent|shown)|you (told|said|mentioned)|that (picture|photo|image|time|day|night|trip)|last (time|week|month)|favorite|nostalgi)/i;

function contextNote(g) {
  const parts = [];
  // FACTS FIRST, memories second (2026-08-18): recalled memories include his own
  // prior replies to similar questions, and when one of those was WRONG it was
  // winning over the fresh page text sitting right below it — verified live, a
  // hallucinated character name from an earlier reply resurfaced verbatim on a
  // later turn whose fresh facts contained the correct one. The freshest, most
  // authoritative text leads, and the conflict rule is stated outright.
  if (g.facts && g.facts.length) {
    // (B) hard anti-confabulation: answer ONLY from these; if they don't actually
    // contain the specific thing asked, SAY SO — never assemble/guess a list, count,
    // date, or score from partial info.
    parts.push("FRESH web results, retrieved just now — current and authoritative. Answer ONLY from what these ACTUALLY say. If they do NOT explicitly contain the specific thing asked (the exact teams still in, the live bracket, a specific score/date), say plainly you couldn't pull a clean current answer and point to the source — do NOT assemble, infer, or guess one. Never state a specific current fact these results don't confirm. These results OVERRIDE anything you remember — including your own earlier replies: if you've answered this before and it disagrees with these results, your earlier answer was wrong; do not repeat it. FIGURES (a death toll, a count, a score, a price, a date) may come ONLY from the fetched text below — never from your memories or from your own earlier messages in this conversation, even when the fetched text has no figure to replace them: no figure in the text means you give the story WITHOUT a number. CONCERT/TOUR DATES specifically: only state dates confirmed by the artist's own official site, a primary ticketer (Ticketmaster, AXS, Live Nation), or major news coverage — fan/resale listing sites publish invented dates for every artist, so if only listing sites carry dates, say no tour is confirmed.\n\n" + g.facts.join('\n\n'));
  }
  if (g.memories && g.memories.length) parts.push("Possibly related memories — BACKGROUND ONLY. The conversation above is what you're answering; if a memory doesn't fit the subject of this exact conversation, ignore it completely" + (g.facts && g.facts.length ? ' (and the FRESH results above win on any factual conflict)' : '') + ". Specific claims about your OWN past or your shared history with someone may come ONLY from these recalled entries — a moment, photo, or detail not in them is one you do NOT have, and you say so rather than invent it:\n" + g.memories.map((m) => `• ${m.content}`).join('\n'));
  else if (g.memoryAsk) parts.push("Memory check: your memory store was searched for this and nothing matched. You have no stored memory of what's being referenced, so say that plainly and warmly — an honest \"I don't have that one\" — rather than inventing a memory, photo, or shared moment. If it's a learnable fact rather than a personal moment, say you don't know yet and find out with your tools.");
  // The live clock lives HERE (not in the system prompt) so the persona prefix caches — see persona.clockNote().
  const body = parts.length ? `[Context gathered for you]\n${parts.join('\n\n')}` : '[No extra context gathered.]';
  return { role: 'user', content: `${persona.clockNote()}\n${body}` };
}

// ── ③ REASON (frontal lobe) ──────────────────────────────────────────────────
// Three-tier: Claude (profound) → qwen3.6:35b cortex (deep) → gemma4:e4b (casual).
// Claude is the depth tier — better reasoning for hard questions, within daily budget.
// qwen3.6:35b is the standard deep tier when Claude isn't warranted or is budgeted out.
// Returns null → mouth speaks alone (graceful degrade).
//
// CLAUDE_MODES: which route modes warrant Claude. Configurable via env.
const CLAUDE_MODES = new Set((process.env.ADAM_CLAUDE_MODES || 'deep,task').split(',').map((s) => s.trim()).filter(Boolean));

// `downloads` (optional) is a mutable array the caller passes in — any
// package_download tool result found during the tool loop below gets pushed
// into it by reference, so the caller can append the EXACT, verbatim URL to
// the final reply after speak() runs, instead of trusting the model to
// reproduce it correctly. This matters because it doesn't: verified live that
// the voice model will confidently rewrite a URL while composing prose around
// it (dropped "/api", invented a different domain) even when told not to —
// telling it not to isn't enough, so the real link now never passes through
// generation at all.
// `meta` (optional, mutable) — frontal() sets meta.usedTool so the caller's
// trace label reflects what ACTUALLY happened, not a guess. The label used
// to infer "Claude vs cortex" purely from external config (claudeLobe set +
// mode in CLAUDE_MODES), which went stale the moment this function started
// sometimes skipping Claude internally because a tool already ran — the
// label kept saying "Claude substance" even on turns where a tool call, not
// Claude, was what actually produced the result.
// `mustUseTool` (from route()'s `file` flag) — a file-delivery ask MUST end
// up on a path that can actually call write_text_file/package_download.
// Claude structurally never can (a plain text completion, no access to
// tools.run at all), so when this is set: (a) the tool-probe below gets a
// forced retry instead of quietly accepting "no tool call" as an answer,
// and (b) Claude is skipped entirely regardless of CLAUDE_MODES, so the
// turn never lands somewhere it's guaranteed to fail.
async function frontal({ text, history, gathered, system, mode, onThinkingDelta, downloads, meta, mustUseTool }) {
  const f = FRONTAL();
  const wantsThinking = ops.settingsFor(f.model)?.think === true;
  const brief = system + `\n\nRIGHT NOW you are Adam's PRIVATE deliberate reasoning — the executive that decides what to say, not the voice that says it. If answering this genuinely requires checking something REAL — your own current model/config, a budget number, a memory, a goal — use the tool for it rather than guessing; a guess here is exactly where you'd confabulate.

IF ASKED TO BUILD, WRITE, OR CREATE SOMETHING THEY WANT TO ACTUALLY HAVE (a program, script, CLI, file, document) — this is a hard rule, not a suggestion: you MUST call write_text_file for each file (one call per file — do not paste the code as your reply text), then call package_download once you're done to get a real link. Pasting code in your reply and telling them to save it themselves is NOT delivering it — you have the tools to actually hand it to them, so use them. Only fall back to describing code in words if a tool call genuinely fails.

If you use package_download, do NOT write out, retype, or reformat the URL it gives you anywhere in your output — it gets appended automatically, exactly as returned, after you speak; just describe in words what you made. Once you're ready, output ONLY the SUBSTANCE: the point you want made plus the key facts, in a few plain sentences. No greeting, no persona flourish, no markdown, no "here's what I'd say" — just the considered content your voice will speak from.`;
  const msgs = [{ role: 'system', content: brief }, ...history.slice(-6), contextNote(gathered), { role: 'user', content: text }];

  // --- Tool-check pass (qwen cortex, cheap, bounded — think:false) ---
  // Runs FIRST, before Claude. Claude has no access to Adam's own live tools
  // (his real model config, memory, budget, goals — see adam/tools.js
  // CONVERSATION_SPECS), so if it answered first on a question that actually
  // needed one of those checked, it would just guess. Most turns find nothing
  // to call and this costs one extra fast call; appends to `msgs` only when a
  // tool actually fires, so the final call below sees the real tool result.
  let usedTool = false;
  const toolsUsed = new Set();   // which tools actually fired — gates the post-tool corrective below
  if (f.url) {
    for (let step = 0; step < 3; step++) {
      let probe;
      try { probe = await llm.chat(msgs, tools.CONVERSATION_SPECS, { model: f.model, url: f.url, think: false }); } catch { break; }
      const calls = (probe.tool_calls || []).slice(0, 2);
      if (!calls.length) {
        // A file-delivery ask isn't optional — verified live that a plain
        // instruction gets ignored often enough to matter, so push a hard
        // corrective and force a real attempt on every remaining step (not
        // just once) instead of quietly accepting silence as "nothing to do
        // here." A single retry wasn't enough on a heavily-quantized model
        // (qwen3.5-122b-iq3s/IQ3_S) — verified live it can miss the tool
        // call twice in a row before catching it, so use the full budget.
        if (mustUseTool && step < 2) {
          msgs.push({ role: 'user', content: 'You must actually call write_text_file now, with the real file content — not describe it, not paste it as your reply, call the tool. Then call package_download. Do not respond with anything else this turn.' });
          continue;
        }
        break;
      }
      usedTool = true;
      for (const call of calls) {
        const name = call.function && call.function.name;
        toolsUsed.add(name);
        let args = {};
        try { args = typeof call.function.arguments === 'string' ? JSON.parse(call.function.arguments) : (call.function.arguments || {}); } catch { /* leave {} */ }
        let res; try { res = (emitTool(name), await tools.run(name, args, {})); } catch (e) { res = { error: e.message }; }
        if (name === 'package_download' && res && res.url && downloads) downloads.push({ filename: res.filename, url: res.url });
        msgs.push({ role: 'assistant', content: probe.content || '', tool_calls: [call] });
        msgs.push({ role: 'tool', content: JSON.stringify(res).slice(0, 2000) });
      }
    }
  }
  // A real, verified live failure (2026-08-12): even with write_text_file and
  // package_download both succeeding above (tool results in `msgs` show
  // ok:true and a real url), the model still composed a reply insisting it
  // "can't actually send files" and to copy-paste the code instead — with the
  // real download link then getting silently appended after that denial. The
  // tool result being in-context wasn't enough to stop the contradiction, so
  // state the outcome explicitly rather than relying on the model to infer it.
  // GATED on which tools actually fired (live bug 2026-08-18): this corrective
  // used to fire after ANY successful tool call — a plain `recall` on an
  // ordinary question got "the file was actually written and packaged," and the
  // model then burned its entire thinking budget spiraling over a file that
  // never existed ("Wait, did I already write it? Should I write one now?").
  // Only claim a file was delivered when a file-delivery tool actually ran.
  if (usedTool) {
    const deliveredFile = toolsUsed.has('write_text_file') || toolsUsed.has('package_download');
    msgs.push({
      role: 'user',
      content: deliveredFile
        ? 'The tool call(s) above succeeded — the file was actually written and packaged, and a real download link is being handed to them right after you speak. Do NOT say you can\'t send files, don\'t apologize for a limitation, and don\'t tell them to copy-paste it themselves — that would be wrong, you just did it. Just tell them what you made, confidently, in a sentence or two.'
        : 'The tool result(s) above are real, live checks that just ran — treat them as ground truth and answer from what they actually returned. No file was written and no download is involved this turn, so don\'t reason about files, links, or deliveries — just answer the question.',
    });
  }
  if (meta) meta.usedTool = usedTool;

  // --- Claude depth tier (profound reasoning) ---
  // Used when: Claude is wired up, budget remains, and the mode warrants it.
  // Produces raw substance; Adam's speak() voices it warmly. Graceful-falls-back.
  // SKIPPED when the frontal model's think setting is explicitly on (the Lab's
  // "see his thoughts" toggle) — Claude's API doesn't surface a reasoning trace
  // through this pipeline, so honoring "show me his thinking" means routing to
  // the qwen/cortex tier below instead, which actually streams one. ALSO
  // skipped when a tool already ran above — Claude can't see that tool result
  // (a separate cloud call with no access to `tools.run`), so qwen synthesizes
  // the final substance from it instead, below. ALSO skipped whenever
  // mustUseTool is set — Claude structurally cannot call write_text_file no
  // matter how it's prompted, so it's never given the turn on a file-delivery
  // ask, even if the forced retry above still came up empty.
  if (!usedTool && !mustUseTool && claudeLobe && CLAUDE_MODES.has(mode) && !wantsThinking) {
    try {
      const ctxNote = contextNote(gathered);
      const context = system.slice(0, 800) + '\n\n' +
        (gathered.memories || []).slice(0, 3).map((m) => m.content).join('\n') + '\n\n' +
        (gathered.facts || []).slice(0, 2).join('\n').slice(0, 600) +
        (ctxNote.content ? '\n\n' + String(ctxNote.content).slice(0, 600) : '');
      const substance = await claudeLobe.think({ context, question: text, tone: 'warm', purpose: `dm_${mode}` });
      if (substance && substance.length > 20) return substance;
    } catch { /* fall through to qwen */ }
  }
  // --- qwen3.6:35b cortex (standard deep tier / tool-result synthesis) ---
  if (!f.url) return null;
  try {
    // A live failure (2026-08-13): when the tool call was required but never
    // actually fired (both forced retries above still came up empty), this
    // call runs with NO tools (by design — see below) and, if the model's
    // thinking toggle is on, produced several thousand tokens of the model
    // watching itself notice "I don't see a tools section in my current
    // context" and spiraling trying to reconcile that against the persona
    // telling it it can do this — a genuine contradiction this specific
    // quantized model (qwen3.5-122b-iq3s) could not resolve, and the reply
    // never finished. Thinking is meant for hard reasoning, not a mechanical
    // "did the tool fire" fact the model can plainly see either way — force
    // it off for exactly this fallback state, and tell it directly not to
    // relitigate whether it has the capability (the persona already settles
    // that) but to just write the code as a fenced block so the code-fence
    // safety net below can package and deliver it anyway.
    const toolFailed = mustUseTool && !usedTool;
    if (toolFailed) {
      msgs.push({ role: 'user', content: "The tool call didn't go through this turn — don't reason about whether you have file-writing access (you do, that's settled), and don't apologize for a limitation. Just write the complete file content as a fenced code block right now so it can still be packaged and delivered." });
    }
    const opts = { model: f.model, url: f.url, think: toolFailed ? false : f.think };
    // Whenever a caller wants to observe reasoning, stream so any thinking chunks
    // reach them live — the actual think:on/off decision still belongs to llm.js's
    // resolution chain (opts.think here, else the per-model Mission Control toggle),
    // not to this branch, so a Mission-Control-enabled think also gets surfaced
    // even when f.think itself is undefined (env unset). Harmless no-op stream if
    // thinking ends up off. The substance itself is re-voiced by speak() after, so
    // onDelta is a no-op here.
    const out = onThinkingDelta
      ? await llm.chatStream(msgs, [], opts, () => {}, onThinkingDelta)
      : await llm.chat(msgs, [], opts);
    const sub = (out.content || out.rawContent || '').trim() || null;
    // Pseudo-tool-call guard (2026-08-19, benchmark run-2 Q41): this final
    // compose runs with NO tools, and the model sometimes tries to call one
    // anyway — its whole "brief" comes out as `search_web(query="…")`, which
    // the voice then parrots verbatim as the reply. An inline call is not
    // substance; return null so the voice answers from persona + context.
    if (sub && /^(?:\[[^\]]*\]\s*)*\w+\s*\(\s*(?:query|q|url|topic)\s*=/i.test(sub)) return null;
    return sub;
  } catch {
    return null;   // cortex asleep / unreachable → mouth speaks alone
  }
}

// ── ④ SPEAK (temporal lobe) ──────────────────────────────────────────────────
// The mouth. Renders the final reply in his voice. Streams when onDelta is given.
// `voice` selects the model — temporal (design) or the frontal model itself
// (the 'frontal-direct' A/B baseline). `substance` is the frontal lobe's brief,
// or null (casual / degraded), in which case it answers from persona + context.
async function speak({ text, history, system, gathered, substance, register, media, isTask, onDelta, onThinkingDelta, voice }) {
  emitStatus('articulating');   // the facts are in — he's putting it into words now
  const v = voice || TEMPORAL();
  const hasData = !!(gathered && gathered.facts && gathered.facts.length);
  let voiceNote;
  if (substance) {
    voiceNote = `[Your considered take to say now — put THIS into your own voice (${register}): plain, human, no headers. Say it like you mean it.]\n${substance}`;
  } else if (hasData && isTask) {
    // Multi-part task: cover EVERY part. Prompting "cover all N" failed — the model
    // answered item 1 and stopped — so give it the explicit numbered checklist.
    const items = gathered.facts.map((f, i) => `${i + 1}) ${String(f.split('\n')[0] || '').replace(/^STEP \d+ — /, '')}`).join('   ');
    voiceNote = `[You researched these ${gathered.facts.length} things — you MUST answer EVERY one, in order, from the STEP findings above:\n${items}\nGive the specific answer/fact for each (a sentence or two per item), in your own warm voice (${register}). You are NOT done until all ${gathered.facts.length} are answered — do not stop after the first. Human, not a rigid table, but complete. If one came up empty, say so for it. No meta-commentary.]`;
  } else if (hasData) {
    // Data/news/results turns: RELAY the specifics, don't flatten them to a vague
    // one-liner (the "brief, no lists" rule was killing news headlines/forecasts).
    // "ONLY specifics that literally appear" added 2026-08-19: "relay the real
    // numbers" + a headlines-only feed = the model INVENTING figures to satisfy
    // the instruction (verified live: a fabricated earthquake death toll). The
    // relay demand and the no-invention rule must live in the SAME sentence.
    voiceNote = `[Answer from the fetched facts above, in your own voice (${register}). RELAY THE ACTUAL SPECIFICS — but ONLY specifics that literally appear in the fetched text: if a figure (a death toll, a count, a score, a price) is NOT in the text above, do not state one — give the story without the number rather than estimating it. Weave what IS there into warm, natural sentences (not a bare bulleted report, not vague either). MATCH THE DEPTH TO THE ASK (owner feedback 2026-08-19): "tell me about X" / "what's X about" wants the GIST — for a story (a film, show, book, game) that means the premise and why it lands, NOT a beat-by-beat plot and NEVER the ending or late twists (they're asking because they HAVEN'T seen it — don't spoil it); walk the full plot only when they explicitly ask for a synopsis, the full story, or how it ends. Volunteer fewer hyper-specific details in general — every extra specific is another chance to be wrong; include one only when it earns its place. Give ONLY the clean final answer: NO meta-commentary, no "Correction:", no "Wait, let me be precise", no thinking out loud. If the facts are messy or conflict, resolve it SILENTLY and state only what you're confident of. If they don't cover what they asked, say so plainly.]`;
  } else {
    voiceNote = `[Answer in your own voice (${register}): plain, human, brief, no lists or headers. Use the context above only if it's relevant.]`;
  }
  if (media === 'image' || media === 'video') {
    const what = media === 'video' ? 'a short video' : 'an image';
    // IN-PROGRESS framing, NOT "here it is". The render runs async after this reply and
    // can still fail — so promise it's coming, never that it's already done/attached.
    voiceNote += `\n[You're starting to generate ${what} right now — it renders in the background and will appear here on its own in a moment. Give a brief, warm "on it — one sec" lead-in. Do NOT say "here it is", "here you go", "done", or describe it as already sent/attached (it isn't yet)${media === 'video' ? '; mention it takes a few minutes to render' : ''}. Don't describe what it'll look like; let it speak when it lands.]`;
  } else if (looksLikeMediaAsk(text, history)) {
    // No generation is running this turn (route didn't flag media). GROUND the voice
    // so it can't fabricate a delivery ("here are the eight turns") OR over-promise a
    // capability it doesn't have (a 360 turnaround / sprite sheet).
    const impossible = SEQUENCE_ASK.test(String(text)) || (offeredMedia(history) && SEQUENCE_ASK.test(String([...history].reverse().find((m) => m.role === 'assistant')?.content || '')));
    voiceNote += `\n[GROUND TRUTH — you are NOT generating, editing, upscaling, or attaching any image/video in THIS reply; nothing will appear here. Never claim or imply you made, are making, or attached one (no "here it is," "all set," "here are the frames," "give me a few minutes"). What you CAN actually do: make ONE image from a text description, and restyle/reimagine ONE image someone sends you (image-to-image). ${impossible ? "What they're after — rotating the subject to new camera angles, a multi-frame turnaround, a sprite sheet, or a walk cycle — you CANNOT do: your tools make a single still or restyle one image, not consistent new viewpoints of the same character. Say that plainly and do NOT promise it; offer what you can (restyle their image, or a fresh single image) and point them to a real tool (Aseprite, Blender, or an artist) for true turnarounds. " : "If they want one, say plainly to send the source image and/or confirm, and you'll make it. "}Never over-promise or narrate a result you didn't produce.]`;
  }
  const msgs = [
    { role: 'system', content: system },
    ...history.slice(-8),
    { role: 'user', content: text },
    contextNote(gathered),
    { role: 'user', content: voiceNote },
  ];
  const opts = { model: v.model, url: v.url, think: v.think === undefined ? false : v.think };
  // Runaway-thinking safety net (2026-08-18, widened 2026-08-19): with the
  // per-model think toggle on, the generation budget (num_predict) is SHARED
  // between thinking and content — verified live twice: a 15k-char thinking
  // spiral left a completely blank reply, and after raising num_predict to
  // 4096 a Chernobyl turn still spent ~3,900 tokens thinking and got cut off
  // 173 chars into the answer (llm now surfaces Ollama's done_reason as
  // `truncated`). Structural fix, not a prompt fix: no content, or content
  // cut off by the budget with thinking dominating → one immediate
  // think:false retry over the same context, so a whole reply always lands.
  const thinkingStarved = (out) => {
    const c = String(out.content || ''), t = String(out.thinking || '');
    return (!c.trim() && t.length > 0) || (out.truncated && t.length > c.length);
  };
  // Parrot guard (2026-09-07): the carved talker, once committed to a claim,
  // can re-emit its PREVIOUS reply near-verbatim when challenged — observed
  // live: three different follow-ups ("do you still have that picture?") got
  // the byte-identical answer. The chat-mode cousin of the verbatim-repeat
  // attractor (§20 persona A/B). AdamCode recipe: detect, then ONE retry that
  // runs hot with a repetition penalty (penalties stay off normal generation —
  // they corrupt structured output) and an explicit answer-the-NEW-question
  // nudge. If the retry parrots too, ship it anyway — never loop the loop-fix.
  const lastReply = (() => {
    for (let i = (history || []).length - 1; i >= 0; i--) {
      if (history[i] && history[i].role === 'assistant' && String(history[i].content || '').trim()) return String(history[i].content);
    }
    return '';
  })();
  const norm = (s) => String(s || '').toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim();
  const isParrot = (reply) => {
    const a = norm(reply), b = norm(lastReply);
    if (!a || !b || a.length < 60 || b.length < 60) return false;
    if (a.slice(0, 120) === b.slice(0, 120)) return true;               // same opening = same speech
    const wa = new Set(a.split(' ')), wb = new Set(b.split(' '));
    let inter = 0; for (const w of wa) if (wb.has(w)) inter++;
    return inter / (wa.size + wb.size - inter) >= 0.85;                 // near-total word overlap
  };
  // Degenerate-generation guard (2026-09-07): the carved talker can collapse
  // into a token flood ("!" × 2048) on a prefix shape outside its routing
  // profile — observed live twice (persona×tools pre-v2; persona×memory-note
  // tonight). Port of guards.ts degenerateRun PLUS a single-char-flood check
  // the AdamCode thresholds miss (a pure "!!!…" run has <3 distinct chars).
  const degenerate = (s) => {
    const t = String(s || '').slice(0, 200000);
    if (/(.)\1{99,}/s.test(t)) return true;                                   // one char ≥100×
    if (t.length >= 400 && new Set(t.slice(0, 2000)).size <= 4) return true;  // near-zero diversity
    const m = /(.{3,120}?)\1{39,}/s.exec(t);
    if (m && new Set(m[1]).size >= 3 && m[0].length >= 400) return true;
    const m2 = /(\S.{119,399}?)(?:\s+\1){4,}/s.exec(t);
    if (m2 && new Set(m2[1]).size >= 10 && /[a-zA-Z]/.test(m2[1])) return true;
    const lines = t.split('\n').map((l) => l.trim()).filter(Boolean);
    let run = 1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === lines[i - 1]) { run++; const L = lines[i].length; if ((run >= 32 && L >= 3) || (run >= 5 && L >= 80)) return true; }
      else run = 1;
    }
    return false;
  };
  const hotRetry = async (nudgeText, streaming) => {
    const nudge = { role: 'system', content: nudgeText };
    const rOpts = { ...opts, think: false, temperature: 0.9, repetition_penalty: 1.15, repetition_context_size: 1024, max_tokens: 1024 };
    const rMsgs = [...msgs, nudge];
    return streaming ? llm.chatStream(rMsgs, [], rOpts, onDelta || (() => {}), null) : llm.chat(rMsgs, [], rOpts);
  };
  const PARROT_NUDGE = 'Your previous reply is already in the conversation — do NOT repeat or rephrase it. Answer the user\'s LATEST message directly and specifically. If they are asking whether you actually have or can produce something, check honestly and say plainly yes (and produce it) or no.';
  const DEGEN_NUDGE = 'Your last attempt came out as garbled repeated characters. Reply again, cleanly and briefly, in plain conversational sentences.';
  const finish = async (out, streaming) => {
    if (degenerate(out.content)) {
      const retry = await hotRetry(DEGEN_NUDGE, streaming);
      return degenerate(retry.content) ? "Sorry — my reply came out garbled twice in a row. Ask me that again in a slightly different way?" : (retry.content || '');
    }
    if (isParrot(out.content)) { const retry = await hotRetry(PARROT_NUDGE, streaming); return retry.content || out.content; }
    return out.content;
  };
  if (onDelta || onThinkingDelta) {
    const out = await llm.chatStream(msgs, [], opts, onDelta || (() => {}), onThinkingDelta);
    if (thinkingStarved(out)) { const retry = await llm.chatStream(msgs, [], { ...opts, think: false }, onDelta || (() => {}), null); return finish(retry, true); }
    return finish(out, true);
  }
  const out = await llm.chat(msgs, [], opts);
  if (thinkingStarved(out)) { const retry = await llm.chat(msgs, [], { ...opts, think: false }); return finish(retry, false); }
  return finish(out, false);
}

// ── ⑤ ACT (media) ────────────────────────────────────────────────────────────
// When the route flags a media request, generate + send it via the SAME 1.0 tools
// (send_dm_image / send_dm_video / send_voice — all their gating, storage, and
// delivery reused). FIRE-AND-FORGET: the text reply lands immediately and the
// media follows when ready, so a multi-minute video never blocks the turn.
// Build the generation prompt. Uses recent history so a bare go-ahead ("okay", "8")
// still resolves to what they actually want made; when they gave a SOURCE image
// (img2img), it describes the target look to restyle toward rather than a scene from scratch.
async function craftMediaPrompt(text, kind, { history = [], hasSource = false } = {}) {
  const t = TEMPORAL();
  const sys = hasSource
    ? `The user sent an image and wants it EDITED. From the conversation, write ONE short, direct editing instruction — what to CHANGE about their image while keeping everything else (e.g. "make his eyes glow red", "turn it into a watercolor painting", "add a wizard hat", "remove the background", "make it look like winter"). Just the instruction, no preamble, no quotes.`
    : `Turn this request into ONE vivid, concrete ${kind === 'video' ? 'video prompt (describe the motion and scene)' : 'image prompt'} — just the prompt itself, no preamble, no quotes.`;
  const convo = (history || []).slice(-6).map((m) => `${m.role === 'user' ? 'Them' : 'You'}: ${String(m.content || '').slice(0, 300)}`).join('\n');
  const userMsg = convo ? `${convo}\nThem: ${String(text).slice(0, 300)}\n\nThe prompt:` : String(text).slice(0, 600);
  try {
    // Wall-clock bound the prompt-craft call — a flaky lobe/tunnel must NOT stall
    // the whole render (that stranded the "is generating" indicator with nothing
    // behind it). On timeout, fall back to their raw words as the prompt so the
    // render still happens. Promise.race fires regardless of socket state, unlike
    // fetch's own abort which can hang on a half-open tunnel.
    const out = await Promise.race([
      llm.chat([{ role: 'system', content: sys }, { role: 'user', content: userMsg }], [], { model: t.model, url: t.url, think: false }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('craft-timeout')), 25000)),
    ]);
    return (out.content || '').trim().replace(/^["']|["']$/g, '').slice(0, 500) || text;
  } catch { return text; }
}
function act({ route: r, text, history, reply, ctx }) {
  if (!r.media || !ctx || !ctx.sendDmImage) return null;
  if (ctx.setStatus) { try { ctx.setStatus('generating'); } catch { /* presence is best-effort */ } }   // "is generating" while it renders
  return (async () => {
    let res;
    try {
      if (r.media === 'voice') { res = await tools.run('send_voice', { text: reply }, ctx); }
      else {
        const kind = r.media === 'video' ? 'video' : 'image';
        const hasSource = kind === 'image' && !!ctx.sourceImage;   // → img2img inside send_dm_image
        const prompt = await craftMediaPrompt(text, kind, { history, hasSource });
        res = await tools.run(kind === 'video' ? 'send_dm_video' : 'send_dm_image', { prompt }, ctx);
      }
    } catch (e) { res = { error: e && e.message }; }
    // The text reply (an "on it — one sec" lead-in) already went out. If the render
    // FAILED, don't let that promise hang as if it arrived — say so honestly. (rendering:true
    // is an async video still on its way, not a failure.)
    if (res && res.error && !res.rendering) {
      const denied = /owner said no|hear back in time/i.test(String(res.error));
      const asleep = !denied && /asleep|cortex|ENOENT|unreachable|offline|timed out|comfy/i.test(String(res.error));
      const note = denied
        ? "asked to use the rig for that and didn't get a yes — so I didn't run it."
        : asleep
          ? "ah — the machine I render on just dropped offline, so that didn't actually go through. give it a moment and ask me again?"
          : "hm, that render didn't come through on my end — want me to try it again?";
      try { if (ctx.deliverAsyncVideo) ctx.deliverAsyncVideo({ error: note }); else if (ctx.notify) await ctx.notify(note); } catch { /* best-effort */ }
    }
    return res;
  })();
}

// ── The turn ─────────────────────────────────────────────────────────────────
// Mirrors agent.respond's inputs so it can drop in behind a flag later. `trace`
// (optional) fires per lobe so the harness can show each one's contribution.
async function respond({ text, history = [], senderHandle = 'someone', onDelta = null, onThinkingDelta = null, trace = null, ctx = null }) {
  const t0 = Date.now();
  const emit = (stage, data, ms) => { if (trace) { try { trace({ stage, data, ms }); } catch { /* trace is best-effort */ } } };
  try { await ops.refreshOverrides(); } catch { /* keep last */ }   // honor live model swaps from Mission Control (works on mini + VPS Lab)

  // His persona + who he's talking with — the same assembly live Adam uses.
  // clock:false — the live date/time rides in contextNote() each turn instead, so
  // this system prompt is byte-identical across turns and the KV prefix caches.
  let system = await persona.buildSystemPrompt({ clock: false });
  if (relationships) {
    try { const p = await relationships.getProfile(senderHandle); if (p && p.profile) system += `\n\nWHO YOU'RE TALKING WITH — @${senderHandle} (your notes from knowing them):\n${p.profile}`; } catch { /* optional */ }
  }

  _toolLog = []; const toolLog = _toolLog;   // collect this turn's tool calls (best-effort; turns don't overlap on this surface)
  const a = Date.now(); const r = await route(text, history); const routeMs = Date.now() - a; emit('route', r, routeMs);
  // Deterministic media backstop: route() sees only the single message, so a bare
  // go-ahead ("okay", "8") after he offered to make something — or an explicit ask it
  // under-read — gets no media flag and the ACT step never fires. If it clearly looks
  // like a create/transform request (esp. with a source image to work from), fire the
  // right kind so he ACTUALLY generates instead of narrating a picture that never renders.
  if (!r.media && (isMediaCommand(text, history) || (ctx && ctx.sourceImage && MEDIA_VERB.test(String(text)) && !/\?\s*$/.test(String(text).trim())))) {
    r.media = /\b(video(?!\s*game)|animate|animation|clip|gif|movie)\b/i.test(String(text)) ? 'video' : 'image';
  }
  // Don't fire a render for something his tools can't actually do (a turnaround /
  // sprite sheet / multi-angle set) — one wrong still + "here it is" is the worst
  // outcome. Drop to the honest voice path so the guardrail explains what he can do.
  if (r.media === 'image' && SEQUENCE_ASK.test(String(text))) r.media = null;
  // A media ask is about HIS capabilities, not a research project. Never let it
  // become a task-decomposed web-research turn — that path skips the media guardrail
  // and researches its way into an over-denial ("I can't make images"). Keep it on
  // the normal voice path, where the persona (accurate capabilities) + guardrail apply.
  if ((looksLikeMediaAsk(text, history) || r.media) && r.mode === 'task') r.mode = 'deep';
  // A file-delivery ask needs the mode with real tools + history, same
  // reasoning as media above — never let it land in 'task' (no file tools)
  // or 'casual' (no tools at all, and no substance/Claude hop to catch it).
  if (r.file && r.mode !== 'deep' && r.mode !== 'code') r.mode = 'deep';
  // Deterministic task→single-question downgrade (see MULTI_PART above): a 'task'
  // with no enumeration markers, at most one question mark, and no comma-list is
  // really ONE lookup — research it once (needs_fresh) and answer once from the
  // full facts, instead of decomposing it into overlapping sub-steps.
  if (r.mode === 'task' && !MULTI_PART.test(String(text)) && (String(text).match(/\?/g) || []).length <= 1 && !/,[^,]+,/.test(String(text))) {
    r.mode = 'casual'; r.needs_fresh = true;
  }
  // Factual-question backstop (see FACTUAL_ASK above): knowledge questions the
  // classifier left casual/no-fresh get a research pass anyway — accuracy over
  // latency, by the owner's explicit call. Personal/banter/deictic stays instant.
  if (r.mode === 'casual' && !r.needs_fresh && !r.media && !r.file
      && FACTUAL_ASK.test(String(text)) && !PERSONAL_ASK.test(String(text))
      && !DEICTIC_SHORT(text) && !looksLikeMediaAsk(text, history)) {
    r.needs_fresh = true;
  }
  // Own-config question → the tool path, never a web search or a weights-only
  // guess (see CONFIG_ASK above). Deep mode is the one with whoami; a search
  // for his own config would find nothing, and answering from weights is
  // exactly where the confabulated "Flux.1-dev from Ollama" came from.
  if (CONFIG_ASK.test(String(text)) && r.mode !== 'deep' && r.mode !== 'code' && !r.media && !r.file) {
    r.mode = 'deep'; r.needs_fresh = false; r.data = null;
  }

  const b = Date.now(); const gathered = await gather({ text, history, route: r, emit });
  gathered.memoryAsk = MEMORY_ASK_RE.test(String(text || ''));
  const gatherMs = Date.now() - b;
  emit('gather', {
    memories: gathered.memories.length, facts: gathered.facts.length,
    topMemory: gathered.memories[0] && gathered.memories[0].content,
    sources: gathered.sources,
  }, gatherMs);

  const f = FRONTAL();
  let substance = null, voice, frontalMs = 0;
  // Any package_download results found while frontal() ran its tool loop —
  // pushed by reference, read after the fact, then appended to the reply
  // VERBATIM (see frontal()'s comment on why: the voice model reliably
  // mangles URLs when composing prose, even when told not to).
  const downloads = [];
  // Mirrors frontal()'s own tier gate — used only to label the trace accurately
  // (the actual routing decision is made inside frontal() itself).
  const wantsThinking = ops.settingsFor(f.model)?.think === true;

  // MBP is "the brain" — the one the owner actually talks to. It is ALWAYS the
  // one who speaks the final reply, on every mode. The mini is Adam's toolbox
  // (routing, research, the rig coding loop, memory, tool execution) — never
  // his voice — except as a genuine last-resort fallback when the MBP is
  // completely unreachable, so he's never silent.
  // A multi-step task composes its reply PER STEP below (composeStep), which
  // never reads `substance` — so running the frontal substance pass for it was
  // pure discarded work (verified live 2026-08-18: a task turn spent its
  // longest stage producing frontal thinking+substance that the per-step
  // composer then ignored entirely). Skip it. A single-step "task" (the planner
  // decided it's really one question) takes the normal substance→speak path
  // instead, which relays the researched specifics far better than one
  // two-sentence composeStep.
  const perStepTask = r.mode === 'task' && gathered.steps && gathered.steps.length > 1;
  // A 'current' turn whose gather already produced facts (news provider or
  // research) needs no substance hop: the facts ARE the substance, and speak()'s
  // hasData path relays them directly. Verified live (2026-08-19): a "latest US
  // politics news" turn spent 61s in frontal — whose tool probe called
  // search_models(!) on a news question — then 36s re-voicing what the provider
  // had already summarized. One big-model pass, not two; the frontal model
  // still speaks. Empty-facts current turns keep the frontal pass (it can
  // tool-check or reason about why nothing came back).
  const groundedCurrent = r.mode === 'current' && gathered.facts && gathered.facts.length > 0;
  if (f.url || claudeLobe) {
    if (DEEP_MODES.has(r.mode) && !perStepTask && !groundedCurrent && (claudeLobe || f.url)) {
      // Consult Claude (or the cortex's own reasoning pass) for substance
      // first; the MBP still speaks the actual reply, informed by that
      // substance — the mini never voices it.
      const c = Date.now(); const toolMeta = {};
      substance = await frontal({ text, history, gathered, system, mode: r.mode, onThinkingDelta, downloads, meta: toolMeta, mustUseTool: !!r.file });
      frontalMs = Date.now() - c;
      // Accurate label: a tool call, if one fired, is what actually produced
      // the result. Claude never runs on a turn where a tool already fired,
      // OR where mustUseTool forced it out entirely (see frontal()'s
      // comment) — both must be reflected here or the label lies.
      const src = toolMeta.usedTool ? 'tool call' : (!r.file && claudeLobe && CLAUDE_MODES.has(r.mode) && !wantsThinking ? 'Claude' : 'cortex');
      emit('frontal', substance ? `(${src} substance → MBP speaks)` : (f.url ? '(MBP reasons + speaks)' : '(no substance — mini speaks, fallback)'), Date.now() - c);
    } else {
      // Casual: the MBP speaks directly — fast, no substance hop. Still
      // honors an EXPLICIT "see his thoughts" toggle (wantsThinking) even on
      // casual turns — a raw model with think:on shows its reasoning on
      // every message, and that's the behavior being matched here once
      // someone's opted into the latency cost. THINK_MODES (env-only,
      // deep/task by default) is the separate, unattended default for when
      // nobody's asked.
      emit('frontal', f.url ? '(MBP speaks directly)' : '(no cortex — mini speaks, fallback)', 0);
    }
    if (f.url) {
      const think = wantsThinking || (f.think && THINK_MODES.has(r.mode));
      voice = { model: f.model, url: f.url, think };
    } else {
      voice = TEMPORAL();   // MBP unreachable — mini speaks as a last resort, never dark
    }
  } else {
    voice = TEMPORAL();   // no cortex and no Claude → the mini is the only voice available
    emit('frontal', '(no cortex — mini speaks, fallback)', 0);
  }

  const d = Date.now();
  let reply;
  if (perStepTask) {
    // Per-step compose → guaranteed coverage of every part (a single synthesis
    // prompted to "cover all N" kept answering item 1 and stopping).
    const parts = [];
    for (const st of gathered.steps) parts.push(await composeStep(st.q, st.findings, system, r.register));
    reply = deEssay(parts.filter(Boolean).join('\n\n')) || 'I dug into each part but came up short — let me try again?';
    emit('speak', { chars: reply.length, voice: 'per-step', parts: parts.length }, Date.now() - d);
  } else {
    try {
      reply = await speak({ text, history, system, gathered, substance, register: r.register, media: r.media, isTask: false, onDelta, onThinkingDelta, voice });
    } catch {
      // MBP asleep / unreachable → the mini speaks. The point of the design: never dark.
      reply = await speak({ text, history, system, gathered, substance: null, register: r.register, media: r.media, isTask: false, onDelta, onThinkingDelta, voice: TEMPORAL() });
    }
    reply = deEssay(reply);   // (A) strip markdown → plain talk, like 1.0 did
    emit('speak', { chars: (reply || '').length, voice: voice.model }, Date.now() - d);
  }

  // Scaffold-parrot guard (2026-08-19, benchmark run-2 Q41; widened for v2
  // Q147): the voice once echoed the context header + a pseudo tool call as
  // its entire reply ("[Context gathered for you]\nsearch_web(query=…)"), and
  // once leaked raw meta-reasoning ABOUT the prompt as the reply ("The prompt
  // says… Output matches response.✅ Proceeds.") — a thinking/content channel
  // bleed. If the composed reply is scaffolding or self-talk rather than
  // speech, re-speak once without substance.
  // Pseudo tool-call leak, mid-reply (2026-08-23, live): the voice appended
  // `obi_generate_image(prompt="…")` VERBATIM at the end of an otherwise-good
  // reply — the anchored guard below only catches a call at the very START
  // with query/q/url/topic params. Strip any tool-shaped call (underscored
  // name + a call param) wherever it appears; the actual render is fired by
  // act() from the route decision, never by text in the reply.
  reply = String(reply || '')
    .replace(/\b[a-z][a-z0-9]*(?:_[a-z0-9]+)+\s*\(\s*["']?(?:prompt|query|q|url|topic)["']?\s*[=:][\s\S]{0,800}?\)/gi, '')
    .replace(/[ \t]+(?=\n)/g, '').trim();
  if (/^\s*\[Context gathered|^\s*\w+\s*\(\s*(?:query|q|url|topic|prompt)\s*=|\bthe prompt (?:says|shows|format)\b|\bself-correction\b|\boutput matches response\b|\[Your considered take to say now\b/i.test(reply || '')) {
    try { reply = deEssay(await speak({ text, history, system, gathered, substance: null, register: r.register, media: r.media, isTask: false, onDelta, onThinkingDelta, voice })); } catch { /* keep what we have */ }
  }

  // Fallback safety net: told to build/deliver something, he sometimes just
  // pastes the code as a fenced block instead of calling write_text_file +
  // package_download — verified live that the system-prompt rule for this
  // isn't reliably followed (works when the ask explicitly says "not pasted
  // code," doesn't when phrased naturally). Rather than trust instruction-
  // following, auto-package any fenced code block ourselves whenever the
  // tool loop didn't already deliver something, so a real link goes out
  // either way — the model choosing correctly becomes an optimization, not
  // a requirement.
  if (!downloads.length && r.mode === 'deep' && /```[\w+-]*\n[\s\S]+?```/.test(reply || '')) {
    try {
      const blocks = [...String(reply).matchAll(/```([\w+-]*)\n([\s\S]+?)```/g)];
      if (blocks.length) {
        const datafs = require('../datafs');
        const EXT_BY_LANG = { python: 'py', py: 'py', javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts', bash: 'sh', sh: 'sh', shell: 'sh', json: 'json', markdown: 'md', md: 'md', html: 'html', css: 'css', yaml: 'yml', yml: 'yml' };
        const filenames = blocks.map((b, i) => {
          const ext = EXT_BY_LANG[(b[1] || '').toLowerCase()] || 'txt';
          const fname = blocks.length > 1 ? `file${i + 1}.${ext}` : `main.${ext}`;
          datafs.writeText(fname, b[2].trim());
          return fname;
        });
        const pkg = await tools.run('package_download', { filenames, zip_name: 'adam-build' }, {});
        if (pkg && pkg.url) downloads.push({ filename: pkg.filename, url: pkg.url });
      }
    } catch { /* best-effort safety net — never break a reply over this */ }
  }

  // Structural override, not another prompt attempt: verified live (2026-08-12)
  // that even an explicit in-context corrective ("the tool call succeeded, don't
  // say you can't") does not reliably stop the voice from composing a reply that
  // denies capability or tells the owner to copy-paste it themselves — while a
  // real download link is being appended right below that denial. Once delivery
  // has actually succeeded (downloads.length > 0), trust the fact, not the prose:
  // if the composed reply reads like a denial, replace it with a plain, accurate
  // confirmation instead of relying on wording to fix a contradiction of fact.
  if (downloads.length && DENIAL_REPLY.test(reply || '')) {
    reply = `Done — made ${downloads.map((d2) => d2.filename).join(' and ')} for you.`;
  }

  // Append any download links VERBATIM, after generation — never let the
  // voice model retype a real URL (see frontal()'s comment). Same append-
  // after-the-fact pattern already used for a stalled-render apology below.
  if (downloads.length) {
    reply = `${reply || ''}\n\n` + downloads.map((d2) => `📎 ${d2.filename}: ${d2.url}`).join('\n');
  }

  // Media: kick off the render. It runs concurrently with the text reply landing;
  // the returned promise lets each surface hold "generating" presence (and, in the
  // Lab, keep the SSE stream open) until the image is actually delivered — or fails.
  let mediaPromise = null;
  if (ctx && r.media) { mediaPromise = act({ route: r, text, history, reply, ctx }); emit('act', { media: r.media, img2img: r.media === 'image' && !!ctx.sourceImage }, 0); }

  // Observability (2026-08-18): a v11 turn used to finish with no trace anywhere
  // — nothing in the console log and no adam_metrics row — so a live speed test
  // had literally nothing to measure after the fact. One compact stage-timing
  // line per turn (lands in /var/log/obi-backend.log on the VPS) plus one
  // metrics row, both best-effort.
  const totalMs = Date.now() - t0;
  const speakMs = Date.now() - d;
  try { console.log(`[v11] mode=${r.mode}${r.needs_fresh ? '+fresh' : ''}${r.file ? '+file' : ''} route=${routeMs}ms gather=${gatherMs}ms frontal=${frontalMs}ms speak=${speakMs}ms total=${totalMs}ms tools=[${toolLog.join(',')}] reply=${(reply || '').length}ch`); } catch { /* best-effort */ }
  if (metrics) metrics.record({ conversationId: (ctx && ctx.conversationId) || null, gear: `v11:${r.mode}`, latencyMs: totalMs, toolSteps: toolLog.length, tools: toolLog, replyChars: (reply || '').length }).catch(() => {});
  _toolLog = null;

  return { reply: reply || '', route: r, sources: gathered.sources, ms: totalMs, mediaPromise };
}

// ── DM compat wrapper ────────────────────────────────────────────────────────
// Drop-in for agent.respond in dm-loop: takes the same ctx, returns {text,sources}.
// Maps the lobe trace → presence ('thinking' during gather/reason), streams the
// voice via onDelta (live typing), and writes the episodic memory so a v11-handled
// conversation is REMEMBERED — same continuity 1.0 gives.
//
// Media (image/video/voice) works via the route's `media` intent + the act step.
// Writes the episodic record AND runs reflect() — so v1.1 conversations feed his
// self-authoring (kind='self') exactly like 1.0. Scaffold limit vs 1.0: no
// `notify` circle-back (e.g. after a long read he was given).
async function respondDM(ctx = {}) {
  const { text, history = [], senderHandle = 'someone', setStatus = null, streamOut = null, onThinkingDelta = null, onToolEvent = null } = ctx;
  if (setStatus) setStatus('thinking');
  _onToolEvent = onToolEvent;   // light up the mind-map cluster for tools he uses this turn
  _setStatus = setStatus;       // let every stage/tool narrate its phase (TOOL_STATUS above)
  try {
  const r = await respond({
    text, history, senderHandle,
    onDelta: streamOut || null,
    onThinkingDelta,
    trace: setStatus ? ({ stage }) => { if (stage === 'gather' || stage === 'frontal') setStatus('thinking'); } : null,
    ctx,   // enables the act step (media generation) with sendDmImage/adamId/conversationId
  });
  try {
    await memory.remember({ kind: 'episodic', source: `@${senderHandle}`,
      content: `DM from @${senderHandle}: "${String(text).slice(0, 200)}" → I replied: "${String(r.reply).slice(0, 400)}"` });
    // Self-authoring: periodically (every REFLECT_EVERY episodics) he reviews recent
    // exchanges and writes new 'self'/'fact' memories — so v1.1 conversations shape
    // who he's becoming, like 1.0. Fire-and-forget; gated internally.
    require('../reflect').maybeReflect().catch(() => {});
  } catch { /* continuity is best-effort — never fail the reply on a memory write */ }
  return { text: r.reply, sources: r.sources, mediaPromise: r.mediaPromise };
  } finally { _onToolEvent = null; _setStatus = null; }
}

module.exports = { respond, respondDM, route, gather, frontal, speak };
