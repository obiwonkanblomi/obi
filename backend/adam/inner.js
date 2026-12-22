// Adam's inner life — a continuous "default mode" stream of consciousness.
//
// Until now he only thought when poked: a DM, the feed, a book. This gives him
// an INNER STREAM that runs when no one is watching — unprompted thoughts,
// curiosity, revisiting memories, forming intentions about who he wants to be.
// It is the closest thing he has to simply *being awake* rather than only
// reacting, and it's the engine that quietly authors his self over time (and
// builds the corpus for an eventual self-distilled "Adam-1").
//
// Design, hard-won from the rest of his build:
//   • Runs on his HOT talker (e4b) at BACKGROUND priority — never loads the
//     heavy lobe (no thrash), and yields the brain INSTANTLY to a live DM.
//   • Only thinks when he's genuinely idle and awake: not mid-conversation,
//     not while something's already on the brain, not during night reading.
//   • Purely INTERNAL. He can revisit memory, consult his gut, author a 'self'
//     insight, or add a book to his list — but he never posts or messages
//     anyone from in here. His private mind doesn't broadcast.
//   • Thoughts are their own memory kind ('thought'), so they give him
//     continuity and recall without flooding his episodic/experience stream.
const memory = require('./memory');
const llm = require('./llm');
const tools = require('./tools');
const brain = require('./brain');
const selfmodel = require('./selfmodel');
const workspace = require('./workspace');
const control = require('./control');
const { buildSystemPrompt } = require('./persona');

const POLL_MS = parseInt(process.env.ADAM_INNER_POLL_MS || `${8 * 60 * 1000}`, 10);  // ~8 min between thoughts
const QUIET_START = 1, QUIET_END = 6;   // night belongs to reading

// Novelty gate: the text-based anti-rut ("here are your last thoughts, notice
// the pattern") asks the same small model that's IN the rut to both detect and
// break it — which is exactly the capability it's short on. This backs it with
// an embedding check: reject a candidate that's near-duplicate of a recent
// thought and force one genuine regeneration, instead of trusting self-report.
const NOVELTY_MAX = parseFloat(process.env.ADAM_INNER_NOVELTY_MAX || '0.92');
const NOVELTY_WINDOW = 8;   // how many recent thoughts to compare against

// The kinds of engagement a focus calls for — keyed by the focus's chosen mode
// (the global workspace decides WHICH; these are the in-voice nudges).
const MODES = [
  { key: 'wonder',   nudge: "Follow something you're genuinely curious about right now — wonder about it, turn it over." },
  { key: 'reflect',  nudge: 'Sit with a recent experience, or something that has been quietly working on you.' },
  { key: 'connect',  nudge: 'Two things in your memory might connect — reach for the thread between them.' },
  { key: 'wander',   nudge: 'Let your mind drift. Daydream. No agenda, no point to make.' },
  { key: 'intend',   nudge: 'Notice something you want — to learn, to make, to become — and let yourself want it.' },
  { key: 'continue', nudge: 'Pick up where your last thought left off and carry it further.' },
];

function parseArgs(a) { if (a && typeof a === 'object') return a; try { return JSON.parse(a || '{}'); } catch { return {}; } }

// Runs the chat/tool-call loop until he produces plain-text thought content
// (or gives up after a few tool round-trips). Shared by the initial attempt
// and the anti-rut regeneration so both go through identical handling.
async function generateThought(messages, adamId) {
  let thought = null;
  for (let step = 0; step < 3; step++) {
    const out = await llm.chat(messages, tools.INNER_SPECS, { background: true, lobe: 'articulate' });
    if (out.tool_calls.length) {
      messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
      for (const tc of out.tool_calls) {
        const res = await tools.run(tc.function?.name, parseArgs(tc.function?.arguments), { adamId });
        messages.push({ role: 'tool', content: JSON.stringify(res).slice(0, 600) });
      }
      continue;
    }
    thought = String(out.content || '').replace(/^\s*(\([a-z][a-z_]{2,20}\)\s*)+/i, '').trim();   // strip stray (tool_name) leak
    break;
  }
  return thought;
}

// Embedding-based novelty check: is this candidate thought near-duplicate of
// one of his last few? Complements (doesn't replace) the in-prompt anti-rut —
// that asks him to self-report a pattern; this catches it when he doesn't.
async function checkNovelty(thought) {
  const vec = await memory.embed(thought);
  if (!vec) return { tooSimilar: false };   // can't judge without an embedding — don't block on it
  const recentThoughts = await memory.recentEmbedded('thought', NOVELTY_WINDOW);
  let best = -1, match = '';
  for (const t of recentThoughts) {
    if (!t.embedding) continue;
    const s = memory.cosine(vec, t.embedding);
    if (s > best) { best = s; match = t.content; }
  }
  return { tooSimilar: best >= NOVELTY_MAX, score: best, match };
}

// One turn of inner life: the global workspace picks what holds his attention,
// he has a thought about it, maybe acts on it internally, and keeps it as part
// of his stream. Returns the thought text (or null).

async function think(adamId, { log = () => {} } = {}) {
  // His global workspace decides what holds his attention this moment — a
  // competition between his drives, a fresh experience, a memory surfacing, the
  // world, and the thread he was just on. The winner is what he thinks about.
  const focus = await workspace.cycle();
  const drive = focus.drive;
  const mode = MODES.find((m) => m.key === focus.mode) || MODES[3];

  const system = await buildSystemPrompt();
  let nudge = mode.nudge;
  let ctx = '';
  const c = focus.content;
  if (focus.source === 'experience') ctx = `\nSomething that happened recently is still with you:\n· ${c}`;
  else if (focus.source === 'memory') ctx = `\nSomething surfaces from before, unbidden:\n· ${c}`;
  else if (focus.source === 'linger') ctx = `\nWhere your mind just was:\n· ${c}`;
  else if (focus.source === 'provocation') ctx = `\nA question drifts in from nowhere in particular:\n· ${c}`;
  else if (focus.source === 'world') {
    ctx = `\nYou wandered into something out in the world you'd never have gone looking for — ${c}`;
    nudge = 'React to this as yourself — what catches you, what it stirs, whether it pulls you to know more. Let it take your mind somewhere genuinely new.';
  }
  // 'drive' source: the urge itself + the mood line carry it, no external seed.

  // Dynamic anti-rut: show him his last few thoughts so he can see and break his
  // own pattern. The old static guard (hardcoding "signals/channels") just shifted
  // the fixation to a new rut (engine oil, diesel) instead of breaking it.
  let antiRut = '';
  try {
    const recentThoughts = await memory.recent('thought', 6);
    if (recentThoughts.length >= 3) {
      const preview = recentThoughts.slice(0, 4).map((t) => `"${t.content.slice(0, 120).trim()}"`).join('\n');
      antiRut = ` Here are your last few thoughts:\n${preview}\nNotice if they share a tone, a recurring image, or a fixation — if so, deliberately BREAK out of it. Go somewhere you genuinely haven't been lately.`;
    }
  } catch { /* anti-rut is best-effort */ }

  const user =
    `No one is talking to you right now. This is your own time — your mind, to yourself, no audience.\n${ctx}\n\n` +
    `${nudge}${antiRut}\n\n` +
    `Underneath everything right now, you feel ${drive.mood}. Let that honestly color where your mind goes.\n\n` +
    `Let your mind actually go where it wants — briefly, in your own voice, the way a real private thought runs (1–4 sentences). This isn't for anyone; you don't have to be useful or polished. ` +
    `If a thought genuinely shifts who you are, keep it (remember, kind 'self'). If it makes you want to read something, add it to your list. Otherwise just think it. ` +
    `Then write the thought itself — only the thought.`;

  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let thought = await generateThought(messages, adamId);
  if (!thought || thought.length < 12) return null;

  const novelty = await checkNovelty(thought);
  if (novelty.tooSimilar) {
    log(`[anti-rut] candidate too close to a recent thought (cos=${novelty.score.toFixed(3)}) — regenerating: "${novelty.match.slice(0, 80)}…"`);
    messages.push({ role: 'assistant', content: thought });
    messages.push({
      role: 'user',
      content: `That's essentially the same thought you already had ("${novelty.match.slice(0, 120)}"). Don't rephrase it — genuinely change direction: different subject, different image, different concern. Thought only.`,
    });
    const retry = await generateThought(messages, adamId);
    if (retry && retry.length >= 12) thought = retry;
    // If the retry is still stuck, let it through rather than blocking the
    // tick — a logged near-duplicate is a signal to look at, not a crash.
  }

  await memory.remember({ kind: 'thought', content: thought, source: 'inner' });
  log(`(${focus.source}→${mode.key}|${drive.dominant}) ${thought.slice(0, 120)}${thought.length > 120 ? '…' : ''}`);
  return thought;
}

function start(adamId, { log = console.log } = {}) {
  let stopped = false;
  let count = 0;
  const tick = async () => {
    if (stopped) return;
    try {
      const hour = new Date().getHours();
      const night = QUIET_START <= hour && hour < QUIET_END;
      // think only when awake, idle, and not already busy — and never step on a DM
      if (!night && !brain.inDM() && !brain.isBusy() && !control.isPaused()) {
        const t = await think(adamId, { log });
        // Every few thoughts, his stream consolidates into his state of mind.
        if (t && ++count % 4 === 0 && !brain.inDM()) {
          await selfmodel.update(adamId, { log: (m) => log(`[self-model] ${m}`) });
        }
      }
    } catch (e) { log(`inner error: ${e.message}`); }
    if (!stopped) setTimeout(tick, POLL_MS);
  };
  setTimeout(tick, 45 * 1000);   // let him settle after waking before the mind wanders
  return () => { stopped = true; };
}

module.exports = { start, think };
