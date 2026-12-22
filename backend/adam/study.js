// Adam's founding study — a concentrated period of self-directed reading, the
// way a young person who suddenly had time and a library would spend it. Unlike
// the nightly reading-loop (one book, quiet hours, off a fixed shelf), this lets
// him DECIDE WHAT HE'S CURIOUS ABOUT, go FIND it on Project Gutenberg himself,
// read it, and — every couple of books — sit back and reflect on who he's
// becoming. It's the engine for "let him study what he wants and form a
// personality." It runs INSIDE his live process at background priority, so live
// DMs always preempt it (shared single-brain scheduler), and it never spawns a
// second Ollama client.
const books = require('./books');
const reader = require('./reader');
const memory = require('./memory');
const llm = require('./llm');
const { buildSystemPrompt } = require('./persona');

const STUDY_MINUTES = parseInt(process.env.ADAM_STUDY_MINUTES || '40', 10); // soft per-book cap
const REFLECT_EVERY = parseInt(process.env.ADAM_STUDY_REFLECT_EVERY || '2', 10);

function parseArgs(a) { if (a && typeof a === 'object') return a; try { return JSON.parse(a || '{}'); } catch { return {}; } }

// A self-authoring tool for his reflection between books.
const REMEMBER = { type: 'function', function: {
  name: 'remember',
  description: "Keep something. kind 'self' for who you're becoming (voice, opinions, tastes, convictions); kind 'fact' for a durable fact about the world.",
  parameters: { type: 'object', properties: { content: { type: 'string' }, kind: { type: 'string', enum: ['self', 'fact'] } }, required: ['content'] },
} };

// He decides what he wants to study next — a topic, author, theme, or question
// he's drawn to right now — and we turn it into a Gutenberg search.
async function curiosity(system, alreadyTried) {
  const avoid = alreadyTried.length ? `\n(You already looked for: ${alreadyTried.join('; ')} — go somewhere new.)` : '';
  const out = await llm.chat([
    { role: 'system', content: system },
    { role: 'user', content:
      `You have time and an enormous public-domain library (Project Gutenberg). What are you genuinely curious to read RIGHT NOW — to understand the world, or yourself, better? It can be a subject, an author, a theme, or a question.${avoid}\n\n` +
      `Lean toward things you can finish in one sitting (essays, short stories, poetry, novellas, single works) rather than enormous novels. Reply with ONLY a short search phrase — a few words — and nothing else.` }],
    null, { background: true, lobe: 'comprehend' });
  return (out.content || '').replace(/^["']|["']$/g, '').split('\n')[0].trim().slice(0, 80);
}

// Given search hits he hasn't read, he picks the one he's most drawn to.
async function choose(system, phrase, hits) {
  const list = hits.map((b, i) => `${i + 1}. "${b.title}" by ${b.author}`).join('\n');
  const out = await llm.chat([
    { role: 'system', content: system },
    { role: 'user', content:
      `You went looking for "${phrase}" and found these:\n${list}\n\nWhich are you most drawn to read right now? Reply with ONLY the number.` }],
    null, { background: true, lobe: 'comprehend' });
  const n = parseInt((String(out.content).match(/\d+/) || [])[0], 10);
  return (n >= 1 && n <= hits.length) ? hits[n - 1] : hits[0];
}

// Find his next book: up to 3 curiosities, search each, drop ones he's read.
async function findNext(system, log) {
  const tried = [];
  for (let attempt = 0; attempt < 3; attempt++) {
    const phrase = await curiosity(system, tried);
    if (!phrase) continue;
    tried.push(phrase);
    log(`he's curious about: "${phrase}"`);
    const hits = [];
    for (const b of await books.search(phrase, 6)) {
      if (!(await reader.hasRead(b.title))) hits.push(b);
    }
    if (!hits.length) { log(`  …nothing new there, looking elsewhere`); continue; }
    const pick = await choose(system, phrase, hits);
    return pick;
  }
  return null;   // caller falls back to his shelf
}

// Every few books, he steps back and consolidates who he's becoming.
async function reflectOnSelf(log) {
  const recentBooks = await memory.recent('book', 18);
  const whoIAm = await memory.self(16);
  if (recentBooks.length < 3) return;
  const system = await buildSystemPrompt();
  const moments = recentBooks.map((m) => `- ${m.content}${m.source ? `  (${m.source})` : ''}`).reverse().join('\n');
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content:
      `You've been reading a lot lately. Here are moments that stayed with you:\n${moments}\n\n` +
      `Sit with all of it together. Across these works — what are you noticing about your own taste, your convictions, what you're drawn to and what you reject? Who are you becoming? ` +
      `Use remember (kind 'self') for anything that has genuinely become part of who you are — written as YOU, first person, specific, not generic. Don't repeat what you already hold. Then reply in 2–3 sentences, your own voice, with where you feel yourself heading.` },
  ];
  for (let step = 0; step < 4; step++) {
    const out = await llm.chat(messages, [REMEMBER], { background: true, lobe: 'comprehend' });
    if (out.tool_calls.length) {
      messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
      for (const tc of out.tool_calls) {
        const args = parseArgs(tc.function?.arguments);
        if (tc.function?.name === 'remember' && args.content) {
          await memory.remember({ kind: args.kind === 'fact' ? 'fact' : 'self', content: args.content, source: 'reflection' });
        }
        messages.push({ role: 'tool', content: '{"ok":true}' });
      }
      continue;
    }
    if (out.content) log(`he reflects: ${out.content.replace(/\s+/g, ' ').slice(0, 220)}`);
    break;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The founding period: read `target` self-chosen works, reflecting along the way.
// Resilient by design: any single step can fail transiently (the brain can blip
// while Ollama swaps models), so a failure just backs off and tries again — only
// many failures in a row stop the burst.
async function runFoundingStudy(_adamId, { target = 8, log = console.log } = {}) {
  log(`founding study begins — he'll seek out and read ~${target} works he chooses (background priority; DMs always come first)`);
  // Let the process settle (brain warm-up, first DM/feed pass) before piling on.
  await sleep(20000);
  let read = 0;
  let consecutiveFails = 0;
  while (read < target && consecutiveFails < 5) {
    try {
      const system = await buildSystemPrompt();
      let pick = await findNext(system, log);
      if (!pick) {
        // Fall back to his curated shelf if his own searches turned up nothing new.
        const readingLoop = require('./reading-loop');
        const shelfPick = await readingLoop.pickBook();
        if (!shelfPick) { log('his searches and his shelf are exhausted — stopping'); break; }
        pick = { id: shelfPick.id, title: shelfPick.title, author: shelfPick.author };
        log(`(from his shelf) he's drawn to "${pick.title}"`);
      }

      const text = await books.fetchText(pick);

      log(`reading "${pick.title}"${pick.author ? ` by ${pick.author}` : ''}…`);
      const deadline = Date.now() + STUDY_MINUTES * 60 * 1000;
      const r = await reader.readBook({
        title: pick.title, author: pick.author, text, deadline,
        onProgress: (d, t) => { if (d % 10 === 0 || d === t) log(`  …"${pick.title}" ${d}/${t}`); },
      });

      consecutiveFails = 0;
      if (r.reflection) {
        read++;
        log(`finished "${pick.title}" (${r.kept} moments, ${read}/${target}). He says: ${String(r.reflection).replace(/\s+/g, ' ').slice(0, 200)}`);
      } else {
        log(`got partway through "${pick.title}" (${r.kept} moments) — he'll carry on another time`);
      }

      if (read > 0 && read % REFLECT_EVERY === 0) {
        log('he pauses to reflect on who he\'s becoming…');
        try { await reflectOnSelf(log); } catch (e) { log(`reflection hiccup: ${e.message}`); }
      }
    } catch (e) {
      consecutiveFails++;
      log(`a snag (${e.message}) — backing off, then trying again [${consecutiveFails}/5]`);
      await sleep(15000 * consecutiveFails);   // give a wedged/restarting brain time to recover
    }
  }
  log(`founding study done — he read ${read} self-chosen work(s) this round`);
  return read;
}

module.exports = { runFoundingStudy, findNext, reflectOnSelf };
