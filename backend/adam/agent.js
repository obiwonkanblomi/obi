// Adam's mind — the agent loop. He reasons; when he needs to act he calls a
// tool, observes the result, and loops; when he's ready he answers (DMs) or
// simply stops (feed browsing). runToolLoop is shared by both surfaces.
const llm = require('./llm');
const tools = require('./tools');
const memory = require('./memory');
const metrics = require('./metrics');
const reflect = require('./reflect');
const { buildSystemPrompt } = require('./persona');
const { MAX_TOOL_STEPS, MAX_REPLY_CHARS, REASON_MAX_REPLY_CHARS, BACKEND_URL } = require('./config');

function parseArgs(a) {
  if (a && typeof a === 'object') return a;
  try { return JSON.parse(a || '{}'); } catch { return {}; }
}

// Two-gear talker: pick the conversation gear for an incoming message. Casual
// chat stays on the fast/light talker; anything that smells like real work —
// problem-solving, debugging, designing, building, math, multi-step — starts in
// the deep-thinking gear. Conservative by default (casual); the think_deeply
// tool is the escape hatch when this misjudges and he realizes mid-reply.
// Real "work" verbs — debugging, building, deriving — that genuinely warrant the
// deep gear. Deliberately NOT "why does…", "figure out", or "step-by-step":
// those fire constantly in ordinary conversation ("why does she do that",
// "figure out what to wear", "this got way too step-by-step") and were
// escalating casual chat — even a complaint ABOUT his structure — into essays.
const HEAVY = /\b(debug|refactor|optimi[sz]e|architect|implement|algorithm|stack ?trace|exception|compile|deploy|configure|design (a|the|my|an)|build (a|me|my|an|out)|how (do|would|can|should) i (build|make|implement|set up|fix|design|code|write|create)|work through|trade[- ]?offs?|derive|calculate|solve for|\bmod\b|plan out|walk me through)\b/i;
const TECHY = /\b(doom|wad|minecraft|unity|unreal|godot|shader|regex|api|schema|database|sql|kernel|docker|kubernetes|compiler|neural net|gradient)\b/i;
// Pushback / "you're wrong" / "are you sure" / "search again" — being challenged
// should make him STOP, think carefully, and re-verify (reason gear), not
// reflexively double down on the fast gear.
const CORRECTION = /\b(you'?re|that'?s|that is|it'?s)\s+(actually\s+)?(wrong|incorrect|mistaken|false|not\s+(right|true|correct|happening))\b|\bnot\s+(true|correct|right)\b|\b(are\s+)?you\s+sure\b|\bdouble[-\s]?check\b|\bcheck (again|that)\b|\blook (it up|again)\b|\bverify\b|\bthat'?s not (what|right|true)\b|\b(use|do|run|try|go|actually|please)\s+(a\s+|your\s+)?(web\s*)?search\b|\bsearch (for|again|it|the|up)\b|\bgoogle (it|that)\b/i;
// Phrases where he PROMISES to look something up — used to force a real tool
// turn when he says he'll search but didn't actually emit the call (otherwise
// the turn just ends on "I'll check that now" and nothing happens).
const PROMISED_LOOKUP = /\b(?:i'?ll|let me|i need to|i can|i'?m (?:gonna|going to|about to|running|searching|checking|looking|pulling)|gonna|going to|one sec(?:ond)?|hang on|hold on)\b[^.!?\n]{0,40}\b(?:search|look(?:ing)? (?:it|that|this)? ?up|find out|pull (?:it|that|this)? ?up|run(?:ning)? (?:a |another )?(?:fresh )?search|check (?:the web|online|that|it|the standings|on (?:it|that))|dig (?:into|up))\b|\bsearching (?:now|the web|for (?:it|that|this|them)|again)\b|\brunning (?:a |another )?(?:fresh )?search\b/i;

// A leaked prompt placeholder — the small talker sometimes emits a literal
// "[insert team name here]" / "[your pick]" instead of committing to a real
// answer. If one slips into a reply, force a concrete redo.
const PLACEHOLDER = /\[[^\]]*\b(?:insert|name here|placeholder|your (?:pick|answer|team|name|choice)|specific (?:team|name|answer|player|person)|based on (?:current|context|your|the|available)|if (?:provided|known|applicable|available)|fill in|tbd|xxx)\b[^\]]*\]/i;

// Phrase-agnostic backstop: any reply that REFERENCES web-searching (promises
// it, narrates the tool name, or claims it already happened) while NO search/read
// tool actually ran — i.e. the talker talked about searching instead of doing it.
// Ignores metaphorical "searching for meaning" (needs explicit web-search words).
const SEARCH_MENTION = /\bsearch_web\b|\bsearch (?:the web|online|for it|for that|again)\b|\bweb search\b|\bgoogle (?:it|that|this)\b|\b(?:i'?ll|let me|i'?m (?:going to|gonna|about to|running)|gonna|going to|i need to|i can|i'?ve (?:just )?(?:run|ran|done)|i (?:just )?(?:ran|did))\b[^.!?\n]{0,40}\b(?:search|look(?:ing|ed)? (?:it|that|this)? ?up|run (?:a |another )?(?:fresh )?search|run that query|check (?:the web|online))\b|\brun(?:ning)? (?:a |another )?(?:fresh )?search\b|\bthe search (?:results?|turned up|came back)\b|\bi checked (?:a few|some) (?:places|sources|sites)\b|\bbased on (?:the|my) search\b|\bcheck the web\b/i;

// Current-events / "what's happening / what happened / who won" questions. These
// MUST reach the tool gear so he SEARCHES — his training recall of recent events
// is unreliable and he'll otherwise recite confident-but-wrong "news" from memory.
// Includes ONGOING-event / live-sports status ("what teams are left", "who's
// still in the tournament", "world cup", "playoffs", "who got knocked out") —
// a live bracket is exactly where he confabulates a plausible-but-wrong picture.
const CURRENT_EVENTS = /\b(?:in the news|latest news|breaking news|the news (?:this|today|lately|recently)|news (?:this week|today|lately|right now)|headlines?|current events|what'?s (?:happening|going on)|what happened (?:to|with|in|at|this|today|recently|lately|yesterday)|any (?:news|updates?) (?:on|about)|latest on|update on|who won|final score|the score|standings|election results?|(?:what|which) teams? (?:are|is|were|still|left|remain)|(?:who'?s|who is|whos|who are) (?:still |currently |now )?(?:in it|in the|left|out|playing|winning|leading|ahead|advanc|eliminat|knocked)|still (?:in it|alive|in the (?:world cup|tournament|playoffs|running|race|hunt|bracket|competition|series|mix))|(?:knocked out|eliminated|advanced|made it (?:to|through))|world cup|playoffs?|quarterfinals?|semifinals?|group stage|knockout (?:stage|round)|current (?:standings|score|leader|champion|bracket)|who'?s (?:up |on )?next|did (?:the |he |she |they )?[a-z].{0,45}\b(?:win|lose|happen|die|pass away|resign|step down|get elected|announce|release|drop|launch|sign))\b/i;

function pickGear(text) {
  const t = String(text || '');
  if (CORRECTION.test(t)) return 'reason';   // challenged → think it through + re-verify
  // NB: current-events questions deliberately stay on the fast 'articulate' talker
  // (the deep 'reason' lobe handles them poorly) — respond() gives them the full
  // toolset + a forced-search directive so they search on the good model.
  if (/```|=>|\bfunction\b|\bdef \b|#include|\bclass \b|\bimport \b|\b\w+\([^)]*\)\s*\{/.test(t)) return 'reason';
  if (HEAVY.test(t)) return 'reason';        // a real build/debug/derive ask
  // A technical TOPIC only goes deep when there's real substance behind it —
  // a long ask or a multi-question dig — not a passing mention.
  if (TECHY.test(t) && (t.length > 600 || (t.match(/\?/g) || []).length >= 3)) return 'reason';
  // Length and question-count ALONE no longer escalate. A long, curious,
  // multi-question SOCIAL message — a chatty or excited person — is casual chat,
  // not deep work; that was the false trigger routing ordinary conversation into
  // the deep lobe and dumping tech-manual essays. think_deeply stays the escape
  // hatch if he realizes mid-reply a casual-gated message actually needs reasoning.
  return 'casual';
}

// Conversation isn't a document. If a reply still comes back as a markdown essay
// — headers, numbered/bulleted breakdowns, "section" labels — flatten it to plain
// talk before it goes out. This is the backstop for the two ways structure leaks
// in despite the gear fix: the deep lobe's textbook default, and FORMAT MOMENTUM
// (once one essay lands in a thread, the model mirrors its own prior turns).
// Genuinely plain replies have nothing to strip and pass through untouched.
function deEssay(text) {
  return String(text || '')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')                              // # / ## headers → plain line
    .replace(/^[ \t]{0,3}(?:[-*_][ \t]*){3,}$/gm, '')                      // --- *** ___ horizontal rules
    .replace(/^[ \t]*\d+[.)][ \t]+/gm, '')                                 // "1. " / "1) " numbered items
    .replace(/^[ \t]*(?:[0-9]️?⃣|[①-⑳])[ \t]*/gm, '')  // 1️⃣ / ① enumerations
    .replace(/^[ \t]*[-*+•][ \t]+/gm, '')                             // bullet markers
    .replace(/\*\*(.+?)\*\*/g, '$1').replace(/__(.+?)__/g, '$1')           // **bold** / __bold__ → plain
    .replace(/\n{3,}/g, '\n\n')                                            // collapse big gaps
    .trim();
}

// Which live status a given tool should surface while it runs.
const TOOL_PHASE = {
  generate_image: 'generating', send_dm_image: 'generating', send_voice: 'generating',
  read_url: 'reading', find_book: 'reading', want_to_read: 'reading', obi_help: 'reading',
  search_web: 'reading', watch_video: 'watching', gut_check: 'gut',
};

// Drive reason→tool→observe until the model answers (or maxSteps). Mutates
// `messages`. Returns the final assistant text ('' if it only called tools).
// `onTool(name, args, result)` is called for each tool invocation. If
// ctx.setStatus is provided, emits live phases (thinking → tool phase →
// articulating) so the other side sees what he's actually doing.
async function runToolLoop(messages, { toolSpecs, ctx = {}, maxSteps = MAX_TOOL_STEPS, onTool, lobe = 'articulate' } = {}) {
  const background = !!ctx.background;
  let currentLobe = lobe;   // can shift to 'reason' mid-loop via think_deeply
  let final = '';
  for (let step = 0; step < maxSteps; step++) {
    // While reasoning he stays "thinking"; the fast talker shows "articulating".
    ctx.setStatus?.(step === 0 || currentLobe === 'reason' ? 'thinking' : 'articulating');
    const out = await llm.chat(messages, toolSpecs, { background, lobe: currentLobe });
    if (out.tool_calls.length) {
      // Empty content on tool-call turns — leaked reasoning would otherwise
      // poison the rest of the exchange.
      messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
      for (const tc of out.tool_calls) {
        const name = tc.function?.name;
        const args = parseArgs(tc.function?.arguments);
        if (name === 'think_deeply') {
          // He's decided this needs real reasoning — shift up a gear. The next
          // model call runs on the deep-think lobe with the full context.
          currentLobe = 'reason';
          ctx.escalated = true;   // so the caller allows a longer answer
          ctx.setStatus?.('thinking');
          if (onTool) onTool(name, args, { ok: true });
          messages.push({ role: 'tool', content: '{"ok":true,"note":"deep-thinking mode on — think it through quietly, then SAY it like you are talking to a friend: plain sentences, brief, no headers, no numbered steps, no markdown. The thinking is for you; what comes out is just talk."}' });
          continue;
        }
        ctx.setStatus?.(TOOL_PHASE[name] || 'thinking');
        const result = await tools.run(name, args, ctx);
        if (onTool) onTool(name, args, result);
        messages.push({ role: 'tool', content: JSON.stringify(result).slice(0, 6000) });
      }
      continue;
    }
    final = out.content;
    ctx.thinking = out.thinking || ctx.thinking;   // surface the reasoning trace to the caller
    break;
  }
  return final;
}

// Reply to a DM. history: [{role,content}]. Returns Adam's reply string.
async function respond({ text, history = [], senderHandle = 'someone', adamId = null, conversationId = null, sendDmImage = null, deliverAsyncVideo = null, notify = null, setStatus = null, streamOut = null, onToolEvent = null, onThinkingDelta = null }) {
  let system = await buildSystemPrompt();
  // What he knows of the person he's talking to — so he carries the relationship.
  try { const prof = await require('./relationships').getProfile(senderHandle); if (prof && prof.profile) system += `\n\nWHO YOU'RE TALKING WITH — @${senderHandle} (your private notes on them, from knowing them over time):\n${prof.profile}`; } catch { /* optional */ }
  const messages = [{ role: 'system', content: system }, ...history, { role: 'user', content: text }];
  // When he's challenged or told to verify, his own earlier (possibly wrong)
  // conclusions in this thread will tempt him to skip searching and rationalize.
  // Inject a hard directive that overrides that prior and forces a fresh search.
  const corrected = CORRECTION.test(text);
  const isCurrent = !corrected && CURRENT_EVENTS.test(text);   // news / current events → force a fresh search over stale recall
  if (corrected) {
    messages.push({ role: 'user', content: "[Note to self: I'm being corrected or told to check. My earlier take in this conversation may be WRONG — do not trust it. Call search_web RIGHT NOW with a fresh, specific query that includes today's date, then answer ONLY from what those real results actually say. I must NOT claim I searched unless I actually called the tool, and if the results show I was wrong, I just say so plainly — no rationalizing.]" });
    // Self-observation: this message pushing back means his PREVIOUS reply here
    // missed something. That's the feedback signal the tuning loop learns from.
    metrics.markCorrected(conversationId);
  }
  const ctx = { adamId, backendBase: BACKEND_URL, conversationId, sendDmImage, deliverAsyncVideo, notify, setStatus };
  const toolsUsed = [];
  const sources = [];
  let escalated = false;
  const startedAt = Date.now();

  // Two-gear: casual chat on the fast talker; problem-solving starts deep. He
  // can also escalate mid-reply via think_deeply if this misjudged.
  const gear = pickGear(text);
  const lobe = gear === 'reason' ? 'reason' : 'articulate';
  // Casual chat gets the slim tool set (fewer prompt tokens → faster cold turn);
  // the deep gear gets the full toolbox.
  const toolSpecs = (gear === 'reason' || isCurrent) ? tools.DM_SPECS : tools.CASUAL_DM_SPECS;
  // Deep gear, and NOT a correction (a correction wants a fresh search): steer it
  // to actually REASON rather than reflexively reach for search_web. Design,
  // logic, code, and how-to questions are answered from his own thinking; the
  // deep model (lfm2) is otherwise tool-eager and will search instead of solve.
  if (gear === 'reason' && !corrected && !isCurrent) {
    messages.push({ role: 'user', content: "[Note to self: this one needs real thinking — work it through in my head. But what I SAY comes out like a person talking, not a document: plain sentences, no headers, no numbered/bulleted breakdown, no 'step by step' framing. Reason internally, answer conversationally. Don't reach for search_web unless I genuinely need a specific external or current fact I can't reason out — design/logic/code/how-to I answer from my own head.]" });
  }

  const onTool = (n, a, r) => {
    toolsUsed.push(n);
    try { onToolEvent?.(n); } catch { /* the mind-map glow is best-effort */ }
    if (n === 'think_deeply') escalated = true;   // he flipped to the deep gear mid-reply
    if (n === 'search_web' && Array.isArray(r?.results)) r.results.forEach((x) => x.url && sources.push({ url: x.url, title: x.title || '', image: x.image || null }));
  };

  // Current events: search deterministically UP FRONT and inject the real results.
  // The model won't reliably call search_web on its own for news — it answers from
  // stale memory with full confidence — so we do the search in code and he answers
  // ONLY from these fresh results. Proxied through the mini's residential IP.
  if (isCurrent) {
    try {
      const sr = await tools.searchWeb(text);
      if (sr && Array.isArray(sr.results) && sr.results.length) {
        onTool('search_web', { query: text }, sr);
        const digest = sr.results.slice(0, 4).map((r, i) => `(${i + 1}) ${r.title}\n${String(r.content || r.snippet || '').slice(0, 500)}\n${r.url}`).join('\n\n');
        messages.push({ role: 'user', content: `[FRESH web results retrieved just now for this question — current and authoritative. Answer ONLY from what these actually say; add nothing from memory. If they don't cover the specific thing asked, say so plainly.]\n\n${digest}` });
      } else {
        messages.push({ role: 'user', content: "[Note to self: I searched and it came up empty — say I couldn't find current details on this rather than filling it in from memory.]" });
      }
    } catch { /* best-effort — his own tool turn can still fire */ }
  }

  let final;
  // Casual replies stream live (you watch him type). If the streamed turn turns
  // out to want a tool, abandon the live view and fall back to the full loop —
  // tool use on the casual gear is rare. Deep/reason replies don't stream.
  if (gear !== 'reason' && streamOut) {
    // Show "articulating" (the brain) between "seen" and the first streamed
    // token, so the other side sees he's composing rather than sitting on
    // "saw your message". ('generating' is reserved for image/voice = brush.)
    ctx.setStatus?.('articulating');
    const streamed = await llm.chatStream(messages, toolSpecs, { lobe }, (full) => streamOut(full), onThinkingDelta);
    if (streamed.thinking) ctx.thinking = streamed.thinking;   // deliver the trace on done even if it wasn't streamed live
    if (streamed.tool_calls && streamed.tool_calls.length) {
      // He streamed a natural lead-in ("hmm, let me look that up") and THEN
      // reached for a tool. Send that lead-in as its OWN finished message so it
      // doesn't sit frozen mid-stream — then the tool status (reading/thinking)
      // shows underneath it, and the real answer arrives as a SEPARATE message.
      const preamble = (streamed.content || '').trim();
      streamOut('');   // end the live partial; the sent message below replaces it
      if (preamble && ctx.notify) {
        ctx.notify(preamble);                                  // → standalone message
        messages.push({ role: 'assistant', content: preamble });
        messages.push({ role: 'user', content: '[Note to self: I already told them I would look it up — now use my tools and answer directly. Do NOT repeat a "let me check"/"hmm" lead-in.]' });
      }
      final = await runToolLoop(messages, { toolSpecs, ctx, lobe, onTool });
    } else {
      final = streamed.content;
      // He sometimes PROMISES to look something up ("I'll check that now") in
      // prose WITHOUT actually emitting the tool call — so the turn ends on the
      // promise and nothing happens. Detect that and make him follow through
      // this turn: send the promise as its own message, then actually search.
      if (PROMISED_LOOKUP.test(final || '')) {
        streamOut('');
        if (ctx.notify) ctx.notify(String(final).trim());      // → standalone "let me check" message
        messages.push({ role: 'assistant', content: final });
        messages.push({ role: 'user', content: '[Note to self: I just said I would look that up — actually call search_web NOW and answer in THIS turn. Do not just promise again.]' });
        // Escalate the forced lookup to the reason lobe (the thinker): the casual
        // talker is unreliable at actually emitting the tool call and keeps
        // re-promising instead of searching. The thinker runs the loop properly.
        final = await runToolLoop(messages, { toolSpecs, ctx, lobe: 'reason', onTool });
      }
    }
  } else {
    final = await runToolLoop(messages, { toolSpecs, ctx, lobe, onTool });
  }
  if (!final) {
    setStatus?.(lobe === 'reason' ? 'thinking' : 'articulating');
    const out = await llm.chat([...messages, { role: 'user', content: '(Answer now in one message, no tools.)' }], null, { background: !!ctx.background, lobe });
    final = out.content;
  }
  // He left a literal placeholder ("[insert team name]") instead of committing —
  // make him redo it with a real, specific answer (searching first if he needs
  // to ground a current pick) rather than shipping a form field to the user.
  if (PLACEHOLDER.test(final || '')) {
    setStatus?.(lobe === 'reason' ? 'thinking' : 'articulating');
    messages.push({ role: 'assistant', content: final });
    messages.push({ role: 'user', content: '[That reply left a literal placeholder like "[insert team name]" instead of a real answer. Redo it: name the actual specific thing and commit (flag it as just your take if it is a guess). If you genuinely do not know — especially anything current — search first or say so plainly. No brackets, no placeholders.]' });
    final = (await runToolLoop(messages, { toolSpecs, ctx, lobe: 'reason', onTool })) || final;
  }
  // He referenced searching (promised / narrated the tool / claimed it) but no
  // search actually ran — the talker talks about searching instead of doing it.
  // Force a real search on the thinker and answer from real results.
  if (SEARCH_MENTION.test(final || '') && !toolsUsed.some((t) => t === 'search_web' || t === 'read_url')) {
    setStatus?.('thinking');
    messages.push({ role: 'assistant', content: final });
    messages.push({ role: 'user', content: '[I referenced searching but never actually called the tool — narrating it is not doing it, and claiming I searched would be fabricating. Call search_web NOW and answer ONLY from the real results. If it turns up nothing useful, say that plainly.]' });
    final = (await runToolLoop(messages, { toolSpecs, ctx, lobe: 'reason', onTool })) || final;
  }
  final = deEssay(final || '…') || '…';   // flatten any essay formatting that slipped through
  // Runaway guard only — the DM loop SPLITS long replies into multiple messages
  // (so nothing is ever visibly chopped). Generous ceiling for any single reply.
  if (final.length > REASON_MAX_REPLY_CHARS) final = final.slice(0, REASON_MAX_REPLY_CHARS).replace(/\s+\S*$/, '') + '…';
  // Sources travel as structured metadata now (rendered as clickable cards),
  // deduped by url, top 3 — no more plaintext footer in the message body.
  const seen = new Set();
  const srcCards = sources.filter((s) => s.url && !seen.has(s.url) && seen.add(s.url)).slice(0, 3);

  await memory.remember({
    kind: 'episodic',
    source: `@${senderHandle}`,
    content: `DM from @${senderHandle}: "${text.slice(0, 200)}" → I replied: "${final.slice(0, 200)}"`
      + (toolsUsed.length ? ` [used: ${[...new Set(toolsUsed)].join(', ')}]` : ''),
  }).catch(() => {});
  reflect.maybeReflect().catch(() => {});

  // The mirror: record how this reply went (gear, speed, tools, length). The
  // 'corrected' flag is filled in later, if/when the next message pushes back.
  metrics.record({
    conversationId, gear, escalated, latencyMs: Date.now() - startedAt,
    toolSteps: toolsUsed.length, tools: [...new Set(toolsUsed)], replyChars: final.length,
  }).catch(() => {});

  return { text: final, sources: srcCards, thinking: ctx.thinking || '' };
}

module.exports = { respond, runToolLoop, pickGear };
