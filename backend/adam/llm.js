// Adam's interface to his brain (Ollama, native /api/chat).
//
// Why native /api/chat and not the OpenAI-compat shim: Ollama's native
// endpoint gives clean structured tool_calls and a simple tool-result
// protocol (assistant msg with tool_calls → {role:'tool', content} back →
// final answer), which is exactly the agent loop. Verified working on
// gemma-4-12B: it emits and consumes tool calls correctly.
const {
  OLLAMA_URL, CORTEX_URL, TEMPERATURE, NUM_CTX, CORTEX_NUM_CTX, NUM_PREDICT,
  ARTICULATE_MODEL, COMPREHEND_MODEL, REASON_MODEL,
  ARTICULATE_CORTEX_MODEL, COMPREHEND_CORTEX_MODEL, REASON_CORTEX_MODEL,
  ARTICULATE_CORTEX_THINK, COMPREHEND_CORTEX_THINK, REASON_CORTEX_THINK,
  ARTICULATE_KEEPALIVE, COMPREHEND_KEEPALIVE, REASON_KEEPALIVE,
  ARTICULATE_THINK, REASON_EFFORT,
} = require('./config');
const brain = require('./brain');
const cortex = require('./cortex');
const ops = require('./ops');

// His brain's lobes. A call names a lobe; the router picks the model + how long
// to keep it resident. Adding a lobe = one entry here. Unknown/omitted → the
// default (articulate), so every existing call keeps working unchanged.
// cortexModel = the BIG model this lobe runs on the MBP when it's docked; when
// the MBP is away, cortex.resolve() falls back to `model` on the local mini.
// cortexThink = think override applied ONLY while this lobe runs on the cortex
// (its thinking must follow the resolved MODEL, not the lobe — a Qwen3.x cortex
// model that needs tools must run think:false even if the local model wants it
// unset). undefined = no override; fall back to the lobe's normal think.
const LOBES = {
  articulate: { model: ARTICULATE_MODEL, cortexModel: ARTICULATE_CORTEX_MODEL, cortexThink: ARTICULATE_CORTEX_THINK, keep_alive: ARTICULATE_KEEPALIVE, think: ARTICULATE_THINK },
  comprehend: { model: COMPREHEND_MODEL, cortexModel: COMPREHEND_CORTEX_MODEL, cortexThink: COMPREHEND_CORTEX_THINK, keep_alive: COMPREHEND_KEEPALIVE },
  reason: { model: REASON_MODEL, cortexModel: REASON_CORTEX_MODEL, cortexThink: REASON_CORTEX_THINK, keep_alive: REASON_KEEPALIVE, think: REASON_EFFORT },
};
const DEFAULT_LOBE = 'articulate';
function lobeOf(name) { return LOBES[name] || LOBES[DEFAULT_LOBE]; }

// Context window for an Ollama call: the cortex (MBP, 64 GB) gets CORTEX_NUM_CTX,
// the mini keeps NUM_CTX. Decided by where the call LANDS (cortex.resolve's
// onCortex, or an explicit url equal to the cortex — v11's frontal passes
// {model,url} directly), so every caller sharing a model sends the same value
// and Ollama never reloads it over a num_ctx mismatch. opts.num_ctx overrides.
function isCortexTarget(target) {
  return !!(target.onCortex || (CORTEX_URL && target.url === CORTEX_URL) || /macbook|mbp/i.test(target.url || ''));
}
function numCtxFor(target, opts) {
  if (opts.num_ctx) return opts.num_ctx;
  return isCortexTarget(target) ? CORTEX_NUM_CTX : NUM_CTX;
}

// Explicit-model calls ({model,url} — every v11 frontal/temporal call) used to
// bypass cortex.resolve() entirely, so a sleeping/unreachable MBP meant 3 × 180 s
// of retries INSIDE the single-flight scheduler (~9 min brain stall) before the
// caller's own fallback ran (audit 2026-09-05). Now: an explicit target that is
// the cortex fails fast when the health poller says it's down (the caller's
// fallback — the mini voice — runs immediately), and connection-level failures
// are never retried (only HTTP 5xx / transient stream errors are).
function guardCortex(target) {
  if (isCortexTarget(target) && CORTEX_URL && cortex.polling() && !cortex.up()) throw new Error('cortex down (health poll) — not attempting');
}
// keep_alive for a call: the hot articulate lobe pins (-1) on purpose; anything
// else — explicit-model calls included — gets a bounded default instead of
// inheriting the articulate lobe's -1 (which used to pin the MBP frontal forever).
function keepAliveFor(lobeKey, lobe, opts) {
  if (opts.keep_alive !== undefined) return opts.keep_alive;
  return opts.model ? (process.env.ADAM_EXPLICIT_KEEPALIVE || '30m') : lobe.keep_alive;
}
const isConnError = (e) => /ECONNREFUSED|ENOTFOUND|EHOSTUNREACH|ETIMEDOUT|ECONNRESET|fetch failed|TimeoutError|aborted/i.test(String(e && (e.code || e.name || e.message)));

// gemma-4 sometimes leaks a reasoning channel ("thought\n<channel|>…",
// "<|channel|>analysis…") before its real answer. The final answer after the
// last channel marker is clean; strip everything up to and including it, plus
// any stray channel/thought tokens. Defensive — a no-op on clean output.
function cleanVoice(text) {
  if (!text) return '';
  let t = String(text);
  // Qwen3 (and other reasoning models) can emit a <think>…</think> block —
  // strip it so his internal reasoning never leaks into a reply.
  t = t.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<\/?think>/gi, '');
  // Some GGUFs whose Ollama template lacks tool support emit tool calls as
  // inline TEXT (<function=name>{…}</function> or <tool_call>{…}</tool_call>).
  // salvageInline() has already executed them; strip any that leak into view.
  t = t.replace(/<function\s*=?\s*[a-z0-9_]+\s*>[\s\S]*?(?:<\/function>|<\/tool_call>)/gi, '');
  t = t.replace(/<tool_call>[\s\S]*?<\/tool_call>/gi, '');
  t = t.replace(/<\/?(?:tool_call|function)[^>]*>/gi, '');
  const markers = [/<\|?channel\|?>/gi, /<\|?message\|?>/gi];
  for (const m of markers) {
    const parts = t.split(m);
    if (parts.length > 1) t = parts[parts.length - 1];
  }
  t = t.replace(/^\s*(thought|analysis|final|assistant)\s*[:\n]/i, '');
  t = t.replace(/<\|?[a-z_]+\|?>/gi, '');   // any remaining <|tag|>
  // e4b opens with a stagey parenthetical aside ("(A slight pause…)", a bare
  // "(send_voice)") even when uncalled — a tic, not content. Strip a leading
  // parenthetical so it doesn't show in replies/thoughts/state.
  t = t.replace(/^\s*\([^)]{0,160}\)\s*/, '');
  t = t.replace(/\n{3,}/g, '\n\n');   // collapse gaps left by stripped blocks
  return t.trim();
}

// Recover tool calls + reasoning that a model emitted as inline TEXT rather than
// in Ollama's structured fields (happens with community GGUFs lacking a proper
// tools/thinking template — e.g. some Qwen3.x uncensored builds). Without this,
// the tool never runs and its `<function=…>` block just leaks into the reply.
function salvageInline(raw) {
  const content = String(raw || '');
  let thinking = '';
  const tm = content.match(/<think>([\s\S]*?)<\/think>/i);
  if (tm) thinking = tm[1].trim();
  const toolCalls = [];
  let m;
  const fnRe = /<function\s*=?\s*([a-z0-9_]+)\s*>\s*(\{[\s\S]*?\})/gi;   // <function=name>{json}
  while ((m = fnRe.exec(content))) { try { toolCalls.push({ function: { name: m[1], arguments: JSON.parse(m[2]) } }); } catch { /* skip malformed */ } }
  const tcRe = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/gi;          // <tool_call>{name,arguments}</tool_call>
  while ((m = tcRe.exec(content))) { try { const o = JSON.parse(m[1]); if (o && o.name) toolCalls.push({ function: { name: o.name, arguments: o.arguments || o.parameters || {} } }); } catch { /* skip */ } }
  return { toolCalls, thinking };
}

// One chat turn. messages = full conversation array (system/user/assistant/
// tool). Optional tools = OpenAI-style function specs. Returns
// { content, tool_calls } — tool_calls is [] when the model just answered.
// opts.lobe = which brain lobe ('articulate' default | 'comprehend') → picks the
//   model + keep_alive. opts.model overrides the model outright (e.g. a bake-off).
// opts.background=true marks feed/reading/reflection work, which yields the brain
//   to live DMs (see brain.js). All brain calls run one-at-a-time.
async function chat(messages, tools, opts = {}) {
  const lobe = lobeOf(opts.lobe);
  const lobeKey = LOBES[opts.lobe] ? opts.lobe : DEFAULT_LOBE;
  // Route this lobe to the cortex (its big model on the MBP) when the MBP is up,
  // else the local fallback on the mini. An explicit opts.model (a bake-off /
  // the lab harness) runs as-is at opts.url or the local host. ops.modelFor()
  // lets an operator hot-swap a lobe's model live from the mission-control UI.
  const target = opts.model
    ? { url: opts.url || OLLAMA_URL, model: opts.model }
    : cortex.resolve(ops.modelFor(lobeKey, lobe.model), ops.modelFor(lobeKey + '_cortex', lobe.cortexModel));
  const ms = ops.settingsFor(target.model) || {};   // per-model toggles (Mission Control / Lab): think, tools
  // MLX models (mlx-community/* etc.) run on the Macs' mlx_lm.server (port 11435), NOT Ollama. mlx_lm's
  // structured tools are broken, so mlx.chat injects tools into the prompt + parses the call, and extracts
  // <think> reasoning — returning the same shape as the Ollama path (tools honor the per-model toggle).
  const mlx = require('./mlx');
  if (mlx.looksMlx(target.model)) {
    // Which Mac runs this MLX model. onCortex is only set on the cortex.resolve() path; Adam's lobes pass an
    // explicit {model,url} (onCortex undefined), and on the VPS the cortex URL is a tunnel (localhost:11436)
    // that hides the "macbook" hostname — so ALSO treat a url equal to the configured CORTEX_URL as the MBP,
    // otherwise a cortex-bound MLX lobe (e.g. a 27B frontal) silently ran on the weak mini instead of the M1 Max.
    const mlxHost = (target.onCortex || (CORTEX_URL && target.url === CORTEX_URL) || /macbook|mbp/i.test(target.url || '')) ? 'mbp' : 'mini';
    const mlxTools = (tools && tools.length && ms.tools !== false) ? tools : undefined;
    return brain.schedule(async () => {
      const out = await mlx.chat(mlxHost, target.model, messages, { temperature: opts.temperature ?? TEMPERATURE, timeout: 300000, repetition_penalty: opts.repetition_penalty, repetition_context_size: opts.repetition_context_size, tools: mlxTools, think: opts.think !== undefined ? opts.think : ms.think });
      return { content: cleanVoice(out.content), rawContent: out.content || '', tool_calls: out.tool_calls || [], thinking: out.thinking || '' };
    }, { background: !!opts.background });
  }
  const body = {
    model: target.model,
    stream: false,
    messages,
    options: { temperature: TEMPERATURE, num_ctx: numCtxFor(target, opts), num_predict: NUM_PREDICT },
    keep_alive: keepAliveFor(lobeKey, lobe, opts),   // hot lobe stays resident; swap lobes unload when idle
  };
  if (tools && tools.length && ms.tools !== false) body.tools = tools;   // per-model tools:off → withhold tools
  // Reasoning control: gpt-oss takes 'low'|'medium'|'high'; gemma/qwen take
  // true|false. Set only when the lobe (or caller) asks — non-thinking models
  // (llama) get no think field.
  const think = opts.think !== undefined ? opts.think
    : (ms.think !== null && ms.think !== undefined) ? ms.think
    : (target.onCortex && lobe.cortexThink !== undefined) ? lobe.cortexThink
    : lobe.think;
  if (think !== undefined) body.think = think;

  return brain.schedule(async () => {
    // Retry transient failures — when Ollama is mid-swap between his brain, his
    // eyes, and the embedder, a request can briefly fail or stall.
    guardCortex(target);
    let res, lastErr;
    const attempts = opts.retries !== undefined ? opts.retries + 1 : 3;
    for (let attempt = 0; attempt < attempts; attempt++) {
      try {
        res = await fetch(`${target.url}/api/chat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: opts.signal ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeout || 180000)]) : AbortSignal.timeout(opts.timeout || 180000),
        });
        if (res.ok) break;
        lastErr = new Error(`ollama ${res.status}: ${(await res.text()).slice(0, 200)}`);
        if (res.status < 500) { res = null; break; }   // 4xx won't get better on retry
      } catch (e) {
        lastErr = e;
        if (isConnError(e) || (opts.signal && opts.signal.aborted)) { res = null; break; }   // unreachable / aborted: fail fast, let the caller fall back
      }
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
      res = null;
    }
    if (!res) throw lastErr || new Error('ollama unreachable');
    const j = await res.json();
    if (j.error) throw new Error(`ollama: ${j.error}`);
    const m = j.message || {};
    let tool_calls = Array.isArray(m.tool_calls) ? m.tool_calls : [];
    let thinking = m.thinking || '';
    if (!tool_calls.length || !thinking) {   // recover inline-text tool calls / reasoning
      const s = salvageInline(m.content);
      if (!tool_calls.length) tool_calls = s.toolCalls;
      if (!thinking) thinking = s.thinking;
    }
    // truncated: Ollama hit num_predict (done_reason 'length'). The generation
    // budget is shared between thinking and content, so a thinking-heavy turn
    // can burn nearly all of it and leave a mid-sentence stub as the reply —
    // callers use this flag to retry with think off (see speak()'s safety net).
    return { content: cleanVoice(m.content), rawContent: m.content || '', tool_calls, thinking, truncated: j.done_reason === 'length' };
  }, { background: !!opts.background });
}

// Streaming variant — same as chat() but reads Ollama's token-by-token stream
// and calls onDelta(fullTextSoFar) as it generates, so the other side can watch
// him type in real time. Returns the final { content, tool_calls } like chat().
// onThinkingDelta(rawPiece), if given, is called with each INCREMENTAL reasoning
// chunk (unlike onDelta, which gets the accumulated text) — callers that just
// want to forward it as an SSE delta don't need to de-duplicate.
// Still single-flighted through the scheduler (holds the slot for the whole
// stream — one generation at a time, as always).
async function chatStream(messages, tools, opts = {}, onDelta, onThinkingDelta) {
  const lobe = lobeOf(opts.lobe);
  const lobeKey = LOBES[opts.lobe] ? opts.lobe : DEFAULT_LOBE;
  const target = opts.model
    ? { url: opts.url || OLLAMA_URL, model: opts.model }
    : cortex.resolve(ops.modelFor(lobeKey, lobe.model), ops.modelFor(lobeKey + '_cortex', lobe.cortexModel));
  const ms = ops.settingsFor(target.model) || {};   // per-model toggles (Mission Control / Lab): think, tools
  // MLX models run on the Macs' mlx_lm.server — read its OpenAI SSE token stream so his reasoning + reply
  // type live (parity with Ollama), with tools injected + parsed and <think> reasoning split into thinking.
  // mlx.chatStream hands us INCREMENTAL content pieces; onDelta here wants the accumulated text, so tally it.
  const mlxS = require('./mlx');
  if (mlxS.looksMlx(target.model)) {
    // Which Mac runs this MLX model. onCortex is only set on the cortex.resolve() path; Adam's lobes pass an
    // explicit {model,url} (onCortex undefined), and on the VPS the cortex URL is a tunnel (localhost:11436)
    // that hides the "macbook" hostname — so ALSO treat a url equal to the configured CORTEX_URL as the MBP,
    // otherwise a cortex-bound MLX lobe (e.g. a 27B frontal) silently ran on the weak mini instead of the M1 Max.
    const mlxHost = (target.onCortex || (CORTEX_URL && target.url === CORTEX_URL) || /macbook|mbp/i.test(target.url || '')) ? 'mbp' : 'mini';
    const mlxTools = (tools && tools.length && ms.tools !== false) ? tools : undefined;
    return brain.schedule(async () => {
      let acc = '';
      // cleanVoice over the WHOLE accumulated text on EVERY token was O(n²)
      // (~10 regexes × thousands of tokens per stream — audit 2026-09-05). The
      // MLX stream already splits <think> out of the content channel and holds
      // back tool-call JSON, so partials are near-clean: run the full clean at
      // most every 250 ms and pass the raw accumulation between; the final
      // return value below is always fully cleaned.
      let lastClean = 0;
      const out = await mlxS.chatStream(
        mlxHost, target.model, messages,
        // opts.timeout / opts.signal / opts.max_tokens (2026-08-24): AdamCode's
        // 'adam' brain rides this path — its agentic generations legitimately run
        // past the 5-min chat default, need Stop-button aborts, and truncate
        // mid-tool-call at the MLX 2048 default. Defaults unchanged for chat.
        { temperature: opts.temperature ?? TEMPERATURE, timeout: opts.timeout || 300000, signal: opts.signal, max_tokens: opts.max_tokens, repetition_penalty: opts.repetition_penalty, repetition_context_size: opts.repetition_context_size, tools: mlxTools, think: opts.think !== undefined ? opts.think : ms.think },
        (piece) => { acc += piece; if (onDelta) { const now = Date.now(); const text = now - lastClean > 250 ? (lastClean = now, cleanVoice(acc)) : acc; try { onDelta(text); } catch { /* best-effort */ } } },
        (piece) => { if (onThinkingDelta) { try { onThinkingDelta(piece); } catch { /* best-effort */ } } },
      );
      return { content: cleanVoice(out.content), rawContent: out.content || '', tool_calls: out.tool_calls || [], thinking: out.thinking || '' };
    }, { background: !!opts.background });
  }
  const body = {
    model: target.model,
    stream: true,
    messages,
    options: { temperature: TEMPERATURE, num_ctx: numCtxFor(target, opts), num_predict: NUM_PREDICT },
    keep_alive: keepAliveFor(lobeKey, lobe, opts),
  };
  if (tools && tools.length && ms.tools !== false) body.tools = tools;   // per-model tools:off → withhold tools
  const think = opts.think !== undefined ? opts.think
    : (ms.think !== null && ms.think !== undefined) ? ms.think
    : (target.onCortex && lobe.cortexThink !== undefined) ? lobe.cortexThink
    : lobe.think;
  if (think !== undefined) body.think = think;

  return brain.schedule(async () => {
    const streamTimeout = AbortSignal.timeout(opts.timeout || 180000);
    guardCortex(target);
    const res = await fetch(`${target.url}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: opts.signal ? AbortSignal.any([opts.signal, streamTimeout]) : streamTimeout,
    });
    if (!res.ok || !res.body) throw new Error(`ollama stream ${res.status}`);
    let content = '', thinking = '', toolCalls = [], buf = '', truncated = false;
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        let j; try { j = JSON.parse(line); } catch { continue; }
        if (j.error) throw new Error(`ollama: ${j.error}`);
        if (j.done && j.done_reason === 'length') truncated = true;
        const piece = j.message?.content;
        if (piece) { content += piece; if (onDelta) { try { onDelta(content); } catch { /* best-effort */ } } }
        const thinkPiece = j.message?.thinking;
        if (thinkPiece) { thinking += thinkPiece; if (onThinkingDelta) { try { onThinkingDelta(thinkPiece); } catch { /* best-effort */ } } }
        if (Array.isArray(j.message?.tool_calls) && j.message.tool_calls.length) toolCalls = j.message.tool_calls;
      }
    }
    let tc = toolCalls, th = thinking;
    if (!tc.length || !th) { const s = salvageInline(content); if (!tc.length) tc = s.toolCalls; if (!th) th = s.thinking; }
    return { content: cleanVoice(content), rawContent: content, tool_calls: tc, thinking: th, truncated };
  }, { background: !!opts.background });
}

module.exports = { chat, chatStream, cleanVoice, LOBES };
