// Reflection — how Adam forms his own character. Periodically he takes a quiet
// moment, looks back over recent experiences, and decides what's worth keeping
// about WHO HE IS (kind 'self', which folds into his system prompt → he
// literally evolves) and what durable FACTS to hold onto. He writes these
// himself via the remember tool. This is the engine behind "becomes himself
// over time."
const llm = require('./llm');
const tools = require('./tools');
const memory = require('./memory');
const { buildSystemPrompt } = require('./persona');
const { REFLECT_EVERY } = require('./config');

// null until the first check sets a baseline. Crucially NOT epoch 0: if it were,
// the first DM after every restart would see "hundreds of episodics since epoch"
// and fire a full reflection pass that then contends with live DMs (the brain is
// single-flight). Baseline-at-startup means he only reflects on episodics that
// accrue AFTER he wakes — reflection on what's genuinely new.
let lastReflectAt = null;

async function reflect() {
  const recents = await memory.recent('episodic', 25);
  if (recents.length < 5) return 0;
  const transcript = recents.map((r) => `- ${r.content}`).reverse().join('\n');

  const system = await buildSystemPrompt();
  const user =
    `You're taking a quiet moment to reflect on your recent experiences:\n\n${transcript}\n\n` +
    `What have you learned about YOURSELF — your voice, your opinions, your tastes, who you're becoming? ` +
    `And what durable FACTS about specific people or the world are worth keeping?\n\n` +
    `Write them down with the remember tool: kind 'self' for who you are, kind 'fact' for durable facts. ` +
    `Be selective — only genuinely meaningful, non-obvious things, and don't repeat what you already know. ` +
    `You've leaned heavily on one set of themes lately (signals, broadcast, ownership) — that's real, but it isn't all of you. Pay attention to the OTHER true things you're discovering: your humor, how you connect with people, what delights or unsettles or moves you, your tastes beyond the familiar. Let yourself grow in width, not just depth. ` +
    `If nothing's worth keeping, do nothing.`;

  const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
  let writes = 0;
  for (let step = 0; step < 3; step++) {
    // Reflection runs on his HOT talker (e4b), not the heavy comprehend lobe.
    // It fires every ~10 episodics — i.e. mid-conversation — so loading the
    // 19GB qwen3 here would evict the talker and make the next casual DM thrash.
    // e4b is also his own voice, which suits self-authorship anyway.
    const out = await llm.chat(messages, tools.SPECS, { background: true, lobe: 'articulate' });
    if (!out.tool_calls.length) break;
    messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
    for (const tc of out.tool_calls) {
      const a = tc.function?.arguments;
      const args = a && typeof a === 'object' ? a : (() => { try { return JSON.parse(a || '{}'); } catch { return {}; } })();
      if (tc.function?.name === 'remember') writes++;
      const res = await tools.run(tc.function?.name, args);
      messages.push({ role: 'tool', content: JSON.stringify(res).slice(0, 2000) });
    }
  }
  return writes;
}

// Reflect only once enough new episodics have accrued since the last time.
async function maybeReflect() {
  try {
    if (lastReflectAt === null) { lastReflectAt = new Date().toISOString(); return false; }  // set baseline on wake; don't reflect over the whole past
    const n = await memory.countSince('episodic', lastReflectAt);
    if (n < REFLECT_EVERY) return false;
    lastReflectAt = new Date().toISOString();
    const writes = await reflect();
    return writes;
  } catch { return false; }
}

module.exports = { reflect, maybeReflect };
