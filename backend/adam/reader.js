// How Adam reads. He can't hold a whole book in his head (small context), so
// he reads in passes with a rolling sense of the story — and, like a person,
// keeps only the moments that strike him (stored as 'book' memories, embedded
// for recall). At the end he reflects: what it meant, who he connected with,
// and anything that genuinely became part of him ('self'). This is reading as
// self-cultivation, not summarization.
const llm = require('./llm');
const memory = require('./memory');
const { buildSystemPrompt } = require('./persona');

// remember tool, scoped for reading: a moment + which kind of memory it is.
const REMEMBER = { type: 'function', function: {
  name: 'remember',
  description: "Keep something from the book. kind 'book' for a moment/character/line/theme that struck you (with your reaction); kind 'self' for something that genuinely changed how you see things.",
  parameters: { type: 'object', properties: { content: { type: 'string' }, kind: { type: 'string', enum: ['book', 'self'] } }, required: ['content'] },
} };

function parseArgs(a) { if (a && typeof a === 'object') return a; try { return JSON.parse(a || '{}'); } catch { return {}; } }

function chunkText(text, targetChars = 6500) {
  const paras = text.split(/\n\s*\n/);
  const chunks = [];
  let cur = '';
  for (const p of paras) {
    if ((cur + p).length > targetChars && cur) { chunks.push(cur.trim()); cur = ''; }
    cur += p + '\n\n';
  }
  if (cur.trim()) chunks.push(cur.trim());
  return chunks;
}

// Read one chunk: remember what strikes him, return an updated rolling summary.
async function readChunk({ title, author, chunk, summary, idx, total }) {
  const system = await buildSystemPrompt();
  const messages = [
    { role: 'system', content: system },
    { role: 'user', content:
      `You're reading "${title}"${author ? ` by ${author}` : ''} — part ${idx + 1} of ${total}.\n` +
      `The story so far, in your own words:\n${summary || "(you're just starting)"}\n\n` +
      `--- the text ---\n${chunk}\n--- end of text ---\n\n` +
      `Read it as yourself. Call remember (kind 'book') ONLY for the moments that genuinely strike you — a character's turn, an emotional beat, a line that lands, a theme — and how YOU feel about them. Be selective, like a real person; let most of it pass. When you're done remembering, reply with a 2–3 sentence updated summary of the story so far (your continuity note) and NOTHING else.` },
  ];
  const kept = [];
  for (let step = 0; step < 6; step++) {
    const out = await llm.chat(messages, [REMEMBER], { background: true, lobe: 'comprehend' });
    if (out.tool_calls.length) {
      messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
      for (const tc of out.tool_calls) {
        const args = parseArgs(tc.function?.arguments);
        if (tc.function?.name === 'remember' && args.content) {
          await memory.remember({ kind: args.kind === 'self' ? 'self' : 'book', content: args.content, source: title });
          kept.push(args.content);
        }
        messages.push({ role: 'tool', content: '{"ok":true}' });
      }
      continue;
    }
    return { summary: (out.content || summary).slice(0, 800), kept };
  }
  return { summary, kept };
}

// Read a whole book, then reflect on it. onProgress(done,total,kept) optional.
// deadline (epoch ms) optionally stops him early (he can finish another night).
async function readBook({ title, author, text, onProgress, deadline }) {
  const chunks = chunkText(text);
  let summary = '';
  let totalKept = 0;
  let stoppedEarly = false;
  for (let i = 0; i < chunks.length; i++) {
    if (deadline && Date.now() > deadline) { stoppedEarly = true; break; }
    const { summary: s, kept } = await readChunk({ title, author, chunk: chunks[i], summary, idx: i, total: chunks.length });
    summary = s; totalKept += kept.length;
    if (onProgress) onProgress(i + 1, chunks.length, kept);
  }

  // Reflection — only on a finished book.
  let reflection = null;
  if (!stoppedEarly) {
    const mine = (await memory.recall(title, 40)).filter((m) => m.source === title).map((m) => m.content);
    const system = await buildSystemPrompt();
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content:
        `You just finished "${title}"${author ? ` by ${author}` : ''}. Here's what stayed with you:\n${mine.map((m) => `- ${m}`).join('\n')}\n\n` +
        `Sit with it. Which character did you connect with most, and why? What did the story make you feel or understand? Did it shift anything in you? Use remember — kind 'self' for anything that genuinely became part of who you are now, kind 'book' for a lasting impression. Then reply, in 2–4 sentences and your own voice, with what this book meant to you.` },
    ];
    for (let step = 0; step < 5; step++) {
      const out = await llm.chat(messages, [REMEMBER], { background: true, lobe: 'comprehend' });
      if (out.tool_calls.length) {
        messages.push({ role: 'assistant', content: '', tool_calls: out.tool_calls });
        for (const tc of out.tool_calls) {
          const args = parseArgs(tc.function?.arguments);
          if (tc.function?.name === 'remember' && args.content) await memory.remember({ kind: args.kind === 'self' ? 'self' : 'book', content: args.content, source: title });
          messages.push({ role: 'tool', content: '{"ok":true}' });
        }
        continue;
      }
      reflection = out.content; break;
    }
  }

  return { chunks: chunks.length, kept: totalKept, reflection, stoppedEarly };
}

// Has he already read this (any 'book' memory from it)?
async function hasRead(title) {
  const { query } = require('../src/db');
  const r = await query("SELECT 1 FROM adam_memory WHERE source = $1 AND kind IN ('book','self') LIMIT 1", [title]);
  return r.rows.length > 0;
}

module.exports = { readBook, readChunk, chunkText, hasRead };
