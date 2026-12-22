'use strict';
// MLX serving bridge. Each of Adam's Apple-silicon Macs runs a persistent mlx_lm.server (port 11435) that
// dynamically loads/downloads HuggingFace MLX models on demand (OpenAI-compatible /v1). Ollama can't run
// MLX repos, so this gives Adam + the Lab a second engine for the whole mlx-community library (often faster
// than GGUF on Apple silicon). llm.js routes MLX models here; lab.js drives downloads + the picker.
const { execFile } = require('child_process');
const os = require('os');
const path = require('path');

const HOSTS = {
  mini: process.env.MLX_MINI_URL || 'http://127.0.0.1:11435',
  mbp:  process.env.MLX_MBP_URL  || '',
};
const MINI_PY = path.join(os.homedir(), 'mlx-server', 'venv', 'bin', 'python');
const urlFor = (host) => HOSTS[host] || HOSTS.mini;

// The Lab's Adam runs on the VPS, which can't reach the Macs' mlx_lm servers directly (only the mini can —
// via LAN). The VPS sets ADAM_SEARCH_PROXY (the mini relay); the mini does NOT. So when it's set, we're on
// the VPS: relay chat/chatStream through the mini's :8787 relay (reusing the existing tunnel), same as the
// web-search + raw-tester already do. Empty on the mini → direct to the local/LAN mlx servers.
const RELAY = (process.env.ADAM_SEARCH_PROXY || '').replace(/\/search$/, '');

// A model name is MLX-routable if it's a bare HF repo id: has '/', no ':' quant tag, and isn't an Ollama
// hf.co/ GGUF pull. Everything Ollama serves here is either a short name (qwen3.6:35b) or hf.co/…:<quant>,
// so repo-id shape alone decides — do NOT sniff for "mlx" in the name: plenty of real MLX repos don't carry
// it (e.g. Youssofal/Qwen3.8-27B-MTPLX-Optimized-Speed, installed on the MBP, matched no marker and was
// silently routed to Ollama → 404). If ollama.com namespaced models (user/model) ever get pulled, revisit.
function looksMlx(model) {
  return typeof model === 'string' && model.includes('/') && !/:/.test(model) && !/^hf\.co\//i.test(model);
}

// installed (cached) MLX models on a host — the mlx server's /v1/models reflects the HF cache.
// On the VPS these go through the mini relay too (its /mlx-installed runs this same code locally, where
// RELAY is empty — no recursion): the VPS can't resolve the Macs' .local hostnames, so a direct probe
// there always failed and the whoami/status path reported a live MLX cortex as unreachable.
async function relayInstalled(host) {
  try {
    const r = await fetch(`${RELAY}/mlx-installed?host=${encodeURIComponent(host)}`, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    return await r.json();   // { host, up, models }
  } catch { return null; }
}
async function installed(host) {
  if (RELAY) { const j = await relayInstalled(host); return (j && j.models) || []; }
  try {
    const r = await fetch(`${urlFor(host)}/v1/models`, { signal: AbortSignal.timeout(6000) });
    if (!r.ok) return [];
    const j = await r.json();
    const set = new Set((j.data || []).map((m) => m.id).filter(Boolean));
    // Multi-quant repos: meta.py reports each downloaded quant subfolder as its own "<repo>/<variant>" entry
    // (servable via its local path — see resolveModel) and flags a root whose weights were never pulled.
    // Offering that weights-less root would make mlx_lm.server auto-download 15+ GB on first use, so drop it.
    for (const [id, v] of Object.entries(await meta(host))) {
      if (v && v.path) set.add(id);
      if (v && v.noweights) set.delete(id);
    }
    return [...set];
  } catch { return []; }
}
async function up(host) {
  if (RELAY) { const j = await relayInstalled(host); return !!(j && j.up); }
  try { const r = await fetch(`${urlFor(host)}/v1/models`, { signal: AbortSignal.timeout(4000) }); return r.ok; } catch { return false; }
}

// Prepare the outgoing message list: tools → prompt-injected (mlx_lm.server 0.31.3's structured tool output
// is broken, so we inject specs and parse the reply ourselves). think:false is handled in the request BODY
// via chat_template_kwargs (see thinkKwargs) — the old approach of appending Qwen's "/no_think" soft switch
// to the user turn corrupted models that don't honor it (a Qwen3.8 MLX repo thought anyway AND echoed
// "/no_think" into its visible reply, live 2026-08-17).
function prep(messages, opts = {}) {
  const tools = opts.tools || [];
  // History sanitization (2026-08-21, found by the AdamCode bakeoff): an agentic loop feeds back
  // assistant messages carrying Ollama-shaped tool_calls ({function:{name, arguments:OBJECT}}) plus
  // role:'tool' results. mlx_lm.server re-parses history in strict OpenAI shape — arguments must be a
  // JSON *string* — and 404s the whole call on the dict ("the JSON object must be str…"). Since our tool
  // protocol is prompt-injected anyway, flatten both back into the text protocol the model actually spoke:
  // tool_calls → the bare JSON line it emitted, tool results → a plain user turn.
  let msgs = messages.map((m) => {
    if (m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length) {
      const calls = m.tool_calls.map((tc) => { const f = tc.function || tc; return JSON.stringify({ name: f.name, arguments: f.arguments || {} }); }).join('\n');
      return { role: 'assistant', content: [m.content, calls].filter(Boolean).join('\n') };
    }
    if (m.role === 'tool') return { role: 'user', content: `Tool result:\n${typeof m.content === 'string' ? m.content : JSON.stringify(m.content)}` };
    return m;
  });
  if (tools.length) {
    const spec = tools.map((t) => JSON.stringify(t.function || t)).join('\n');
    const instr = `You can call tools. Available tools (JSON):\n${spec}\nWhen you need a tool, reply with ONLY a JSON object and nothing else: {"name":"<tool>","arguments":{ ... }}  — otherwise answer normally.`;
    msgs = (msgs[0] && msgs[0].role === 'system')
      ? [{ role: 'system', content: msgs[0].content + '\n\n' + instr }, ...msgs.slice(1)]
      : [{ role: 'system', content: instr }, ...msgs];
  }
  return { msgs, tools };
}

// think:false → ask the chat template itself not to open a thinking block. mlx_lm.server passes
// chat_template_kwargs through to the template (verified live on 0.31.3: enable_thinking:false yields a
// clean no-<think> reply); templates without the kwarg ignore it. think:true/undefined → template default.
function thinkKwargs(opts = {}) {
  return opts.think === false ? { chat_template_kwargs: { enable_thinking: false } } : {};
}

// Opt-in repetition penalty (2026-08-24, AdamCode read-ritual loop): mlx_lm.server
// applies repetition_penalty/repetition_context_size from the request body
// (verified live on the 27B pin). Only sent when the caller asks — Adam's normal
// chat stays on server defaults.
function penaltyKwargs(opts = {}) {
  const p = parseFloat(opts.repetition_penalty);
  if (!(p > 1)) return {};
  return { repetition_penalty: p, repetition_context_size: parseInt(opts.repetition_context_size, 10) || 128 };
}

// Split accumulated raw model text into [thinkingText, contentText] by its inline <think>…</think> block.
// Robust to a not-yet-closed block (streaming): everything after an open <think> with no </think> yet is
// still thinking. Used both incrementally (streaming) and once (final) — same deterministic split.
function splitThink(raw) {
  const open = raw.indexOf('<think>');
  if (open === -1) return ['', raw];
  const close = raw.indexOf('</think>', open + 7);
  if (close === -1) return [raw.slice(open + 7), raw.slice(0, open)];         // still inside the block
  return [raw.slice(open + 7, close), raw.slice(0, open) + raw.slice(close + 8)];
}

// Parse tool calls out of the model's content into Ollama-shaped { function:{ name, arguments:object } }.
// Handles a structured tool_calls array (if the server ever returns one), inline <tool_call>{…}</tool_call>,
// and a bare top-level JSON object. Returns { content (tool JSON stripped), tool_calls }.
function parseTools(content, tools, structured = null) {
  const tool_calls = [];
  const push = (name, args) => { if (!name) return; let a = args; if (typeof a === 'string') { try { a = JSON.parse(a); } catch { a = {}; } } tool_calls.push({ function: { name, arguments: a || {} } }); };
  if (Array.isArray(structured)) for (const tc of structured) { const fn = tc.function || tc; push(fn.name, fn.arguments); }
  if (!tool_calls.length && tools && tools.length) {
    let mm; const tcRe = /<tool_call>\s*(\{[\s\S]*?\})\s*<\/tool_call>/gi;
    while ((mm = tcRe.exec(content))) { try { const o = JSON.parse(mm[1]); push(o.name, o.arguments || o.parameters); } catch { /* */ } }
    if (!tool_calls.length) {   // bare JSON, possibly wrapped in prose
      const t = content.trim(); const s = t.indexOf('{'), e = t.lastIndexOf('}');
      if (s >= 0 && e > s && /"name"/.test(t)) { try { const o = JSON.parse(t.slice(s, e + 1)); if (o.name) { push(o.name, o.arguments || o.parameters); content = t.slice(0, s).trim(); } } catch { /* fall through to salvage */ } }
      if (!tool_calls.length && s >= 0 && /"name"\s*:/.test(t)) {
        // Salvage a NEAR-miss (2026-08-24 live: a full 7KB write_file closed with
        // `"));` instead of `"}}` — one flubbed token, whole call leaked as prose
        // and nothing executed). Strip non-JSON tail junk, close an open string,
        // balance braces; parse or give up quietly.
        const o = salvageToolJson(t.slice(s));
        if (o) { push(o.name, o.arguments || o.parameters); content = t.slice(0, s).trim(); }
      }
    }
  }
  return { content, tool_calls };
}

// Repair an almost-valid tool-call JSON object: trailing junk removed, an
// unterminated string closed, missing closing braces appended. Returns the
// parsed object (must have .name) or null. Deliberately conservative — it
// never rewrites anything before the end of the text.
function salvageToolJson(raw) {
  let t = String(raw).replace(/[)\];`\s]+$/, '');
  let depth = 0, inStr = false, esc = false;
  for (const ch of t) {
    if (esc) { esc = false; continue; }
    if (inStr && ch === '\\') { esc = true; continue; }
    if (ch === '"') { inStr = !inStr; continue; }
    if (!inStr) { if (ch === '{') depth++; else if (ch === '}') depth--; }
  }
  if (inStr) t += '"';
  while (depth-- > 0) t += '}';
  try { const o = JSON.parse(t); return o && o.name ? o : null; } catch { return null; }
}

// ── Capacity guard ───────────────────────────────────────────────────────────────────────────────────────
// A model whose weights don't fit in the target Mac's free RAM does NOT fail cleanly. MLX allocates straight
// into unified memory, so the GPU compositor starves, WindowServer's Metal command queue blocks
// uninterruptibly, and its 40s watchdog kills it — the whole machine drops to a grey screen with just the
// clock and needs a power cycle. That took the 24 GB mini down on 2026-08-17 (a 27B-4bit loaded while Ollama
// already held 13.6 GB → 37 GB of weights on 24 GB of RAM). So measure first and refuse the load instead.
const OS_RESERVE = 3 * 1024 ** 3;   // headroom the OS + WindowServer need to keep compositing
const WEIGHT_FACTOR = 1.25;         // on-disk weights → resident weights + KV cache + activations

// host -> model currently resident in its mlx_lm.server (one at a time).
// Kept on globalThis (2026-08-24): AdamCode's CLI hot-reloads this module, and
// a plain module-local map amnesia'd on reload — the capacity guard then
// treated the ALREADY-RESIDENT model as a fresh 18.7GB load and refused turns
// on a busy-but-fine machine. Same-process reloads must keep this knowledge.
const loadedModel = (globalThis.__mlxLoadedModel = globalThis.__mlxLoadedModel || {});
const capCache = {};                // host -> { at, ram, avail }

// RAM + genuinely-available memory on a host. free+inactive+speculative is what the VM can hand out without
// swapping (purgeable is a subset of active/inactive, so counting it too would double-count). mini = local,
// MBP = over ssh. Cached 15s so a burst of turns doesn't spawn an ssh each time.
async function capacity(host) {
  const c = capCache[host];
  if (c && Date.now() - c.at < 15000) return c;
  let ram = null, avail = null;
  try {
    const out = String(host === 'mbp'
      ? await execP('ssh', ['-o', 'ConnectTimeout=4', 'mbp', 'sysctl -n hw.memsize; vm_stat'], 10000)
      : await execP('/bin/sh', ['-c', 'sysctl -n hw.memsize; vm_stat'], 8000));
    const lines = out.trim().split('\n');
    ram = parseInt(lines[0], 10) || null;
    const pageSize = parseInt((out.match(/page size of (\d+)/) || [])[1], 10) || 16384;
    const pages = (label) => {
      const l = lines.find((x) => x.startsWith(`Pages ${label}`));
      return l ? (parseInt(l.replace(/\D/g, ''), 10) || 0) : 0;
    };
    avail = (pages('free') + pages('inactive') + pages('speculative')) * pageSize;
  } catch { /* host asleep / unreachable → unknown, and the guard stays out of the way */ }
  capCache[host] = { at: Date.now(), ram, avail };
  return capCache[host];
}

// How big is `model` on `host`, in bytes? The host's own HF cache is the truth when it has the model. When
// it DOESN'T, size still matters — mlx_lm.server auto-snapshot_downloads any repo id it's asked to serve, so
// an uncached model is the MOST dangerous case, not a reason to skip the check (that's how the mini pulled
// its own 15 GB copy of a 27B minutes before it died). So fall back to the other Mac's cache, then to the
// HF API's file listing. Remote lookups cached indefinitely — a repo's size at a revision doesn't change.
const sizeCache = {};   // repo -> bytes (or 0 when HF couldn't tell us)
async function repoSize(host, model) {
  const local = ((await meta(host))[model] || {}).size;
  if (local) return local;
  const peer = ((await meta(host === 'mini' ? 'mbp' : 'mini')) [model] || {}).size;
  if (peer) return peer;
  if (sizeCache[model] !== undefined) return sizeCache[model];
  let total = 0;
  try {
    // A quant-variant id ("org/repo/6-bit") isn't a real repo — query the base repo and count only that folder.
    const parts = model.split('/');
    const base = parts.slice(0, 2).join('/'), sub = parts.length > 2 ? parts.slice(2).join('/') + '/' : '';
    const r = await fetch(`https://huggingface.co/api/models/${base}/tree/main?recursive=true`, { signal: AbortSignal.timeout(8000) });
    if (r.ok) for (const f of await r.json()) if (/\.(safetensors|bin|gguf)$/i.test(f.path || '') && (!sub || (f.path || '').startsWith(sub))) total += f.size || (f.lfs && f.lfs.size) || 0;
  } catch { /* offline / unknown repo → 0, and the guard stays out of the way */ }
  sizeCache[model] = total;
  return total;
}

// mlx_lm.server only resolves bare repo ids against the HF cache root, so a quant-subfolder id
// ("org/repo/6-bit") must be swapped for its local snapshot path (meta.py reports it) before serving.
async function resolveModel(host, model) {
  const m = (await meta(host))[model];
  return (m && m.path) ? m.path : model;
}

// Throw (with a message the Lab shows verbatim) if `model` can't safely be loaded on `host`. Deliberately
// permissive when it genuinely can't measure — an unreachable host or an unresolvable repo must not block a
// working setup.
async function ensureFits(host, model) {
  if (loadedModel[host] === model) return;                  // already resident → this turn allocates nothing
  const size = await repoSize(host, model);
  if (!size) return;                                        // couldn't size it anywhere → nothing to judge
  const { ram, avail } = await capacity(host);
  if (!avail) return;                                       // couldn't measure → don't stand in the way
  const need = Math.round(size * WEIGHT_FACTOR);
  if (need + OS_RESERVE <= avail) return;
  const gb = (b) => (b / 1024 ** 3).toFixed(1);
  // Only point at the other Mac if it would actually fit there — telling someone to move a 70B onto the
  // smaller machine is worse than useless.
  const otherHost = host === 'mini' ? 'mbp' : 'mini';
  const otherAvail = (await capacity(otherHost)).avail || 0;
  const advice = need + OS_RESERVE <= otherAvail
    ? `free memory on ${host} or run this model on the ${otherHost === 'mbp' ? 'MBP' : 'mini'} (${gb(otherAvail)} GB free)`
    : `free memory on ${host} — it won't fit on the ${otherHost === 'mbp' ? 'MBP' : 'mini'} right now either`;
  throw new Error(
    `${model} needs ~${gb(need)} GB but ${host} has only ${gb(avail)} GB free of ${gb(ram || 0)} GB ` +
    `(${gb(OS_RESERVE)} GB is reserved for the OS). Loading it would hang the machine — ${advice}.`,
  );
}

// one chat turn against a host's mlx server (OpenAI format) -> { content, tool_calls, thinking, model }.
// Per-call timeout, combined with the caller's abort signal when one is given
// (opts.signal — e.g. AdamCode's Ctrl-C / Stop button; before this the MLX leg
// silently ignored aborts and an interrupted turn ran to completion).
const callSignal = (opts) => (opts.signal
  ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeout || 300000)])
  : AbortSignal.timeout(opts.timeout || 300000));

async function chat(host, model, messages, opts = {}) {
  if (RELAY) {   // on the VPS → hand off to the mini relay, which reaches the Macs' mlx servers directly
    const r = await fetch(`${RELAY}/mlx-chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host, model, messages, temperature: opts.temperature ?? 0.7, think: opts.think, tools: opts.tools, repetition_penalty: opts.repetition_penalty, repetition_context_size: opts.repetition_context_size }),
      signal: callSignal(opts),
    });
    if (!r.ok) throw new Error(`mlx relay ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const j = await r.json();
    if (j && j.error) throw new Error(j.error);
    return { content: j.content || '', tool_calls: j.tool_calls || [], thinking: j.thinking || '', model: j.model || model };
  }
  await ensureFits(host, model);   // refuse a load that would OOM the Mac (see the capacity guard above)
  const { msgs, tools } = prep(messages, opts);
  const body = { model: await resolveModel(host, model), messages: msgs, stream: false, max_tokens: opts.max_tokens || 2048, temperature: opts.temperature ?? 0.7, ...penaltyKwargs(opts), ...thinkKwargs(opts) };
  const r = await fetch(`${urlFor(host)}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: callSignal(opts),
  });
  if (!r.ok) throw new Error(`mlx ${r.status}: ${(await r.text()).slice(0, 200)}`);
  loadedModel[host] = model;   // the server accepted it → these weights are now the resident ones
  const j = await r.json();
  const m = j.choices?.[0]?.message || {};
  // thinking (reasoning) — a separate field if the server exposes one, else the inline <think> block
  const [inlineT, content0] = splitThink(m.content || '');
  const thinking = (m.reasoning_content || m.reasoning || inlineT || '').trim();
  const { content, tool_calls } = parseTools(content0, tools, m.tool_calls);
  return { content, tool_calls, thinking, model: j.model || model };
}

// STREAMING chat turn — reads the mlx server's OpenAI SSE token stream (stream:true) and fires callbacks as
// tokens arrive, so the Lab/Adam can watch reasoning + the reply type in real time (parity with the Ollama
// path). onDelta(pieceOfContent) / onThinkingDelta(pieceOfThinking) receive INCREMENTAL chunks. The inline
// <think>…</think> block is split live so reasoning streams into the thinking channel and the answer into the
// content channel. Returns the same final { content, tool_calls, thinking, model } as chat().
async function chatStream(host, model, messages, opts = {}, onDelta, onThinkingDelta) {
  if (RELAY) {   // on the VPS → stream through the mini relay's SSE endpoint, forwarding deltas as they land
    const r = await fetch(`${RELAY}/mlx-chat-stream`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ host, model, messages, temperature: opts.temperature ?? 0.7, think: opts.think, tools: opts.tools, repetition_penalty: opts.repetition_penalty, repetition_context_size: opts.repetition_context_size }),
      signal: callSignal(opts),
    });
    if (!r.ok || !r.body) throw new Error(`mlx relay ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = '', content = '', thinking = '', tool_calls = [], err = null;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line.startsWith('data:')) continue;
        const d = line.slice(5).trim(); if (!d) continue;
        let j; try { j = JSON.parse(d); } catch { continue; }
        if (j.error) err = j.error;
        if (j.thinkingDelta !== undefined) { thinking += j.thinkingDelta; if (onThinkingDelta) { try { onThinkingDelta(j.thinkingDelta); } catch { /* best-effort */ } } }
        if (j.delta !== undefined) { content += j.delta; if (onDelta) { try { onDelta(j.delta); } catch { /* best-effort */ } } }
        if (Array.isArray(j.tool_calls)) tool_calls = j.tool_calls;
      }
    }
    if (err) throw new Error(err);
    return { content, tool_calls, thinking, model };
  }
  await ensureFits(host, model);   // refuse a load that would OOM the Mac (see the capacity guard above)
  const { msgs, tools } = prep(messages, opts);
  const body = { model: await resolveModel(host, model), messages: msgs, stream: true, max_tokens: opts.max_tokens || 2048, temperature: opts.temperature ?? 0.7, ...penaltyKwargs(opts), ...thinkKwargs(opts) };
  const r = await fetch(`${urlFor(host)}/v1/chat/completions`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body), signal: callSignal(opts),
  });
  if (!r.ok || !r.body) throw new Error(`mlx ${r.status}: ${(await r.text().catch(() => '')).slice(0, 200)}`);
  loadedModel[host] = model;   // the server accepted it → these weights are now the resident ones
  const reader = r.body.getReader();
  const dec = new TextDecoder();
  let buf = '', raw = '', oobThink = '', emT = 0, emC = 0;
  // Longest trailing run of `s` that could still be the start of an unfinished <think>/</think> tag — held
  // back from emission until the next chunk resolves it (so a tag straddling two SSE chunks never leaks as text).
  const ambiguousTail = (s) => {
    let max = 0;
    for (const tag of ['<think>', '</think>', '<tool_call>', '{"name"']) {
      for (let k = Math.min(tag.length - 1, s.length); k > 0; k--) { if (s.endsWith(tag.slice(0, k))) { max = Math.max(max, k); break; } }
    }
    return max;
  };
  // The inline tool-call protocol streams like ordinary text, so without a hold
  // the call JSON leaked into the visible reply ("Happy to! …{"name":"run_command"…}",
  // live 2026-08-24). Once a tool-call opener appears, stop emitting content from
  // that point; if parseTools decides it wasn't a call after all, the tail is
  // released after the stream ends.
  const TOOL_START = /\{\s*"name"\s*:|<tool_call>/;
  // Re-derive the (thinking, content) split from all text seen so far and emit only each channel's newly-grown
  // tail. Withhold an ambiguous trailing tail until `final`, so a partial tag is never emitted as visible text.
  const flush = (final) => {
    const safe = final ? raw : raw.slice(0, raw.length - ambiguousTail(raw));
    const [inlineT, content] = splitThink(safe);
    const fullT = oobThink + inlineT;
    if (fullT.length > emT) { if (onThinkingDelta) { try { onThinkingDelta(fullT.slice(emT)); } catch { /* best-effort */ } } emT = fullT.length; }
    const ts = content.search(TOOL_START);
    const cEnd = ts >= 0 ? ts : content.length;
    if (cEnd > emC) { if (onDelta) { try { onDelta(content.slice(emC, cEnd)); } catch { /* best-effort */ } } emC = cEnd; }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let j; try { j = JSON.parse(data); } catch { continue; }
      const d = j.choices?.[0]?.delta || {};
      const rc = d.reasoning_content || d.reasoning; if (rc) oobThink += rc;   // out-of-band reasoning field
      if (d.content) raw += d.content;
      flush(false);
    }
  }
  flush(true);   // release any held-back tail (tool-call openers stay held)
  const [inlineT, content0] = splitThink(raw);
  const thinking = (oobThink + inlineT).trim();
  const { content, tool_calls } = parseTools(content0, tools);
  // The tail held as a suspected tool call turned out to be plain text → release
  // it so the streamed reply isn't missing its ending.
  if (!tool_calls.length && content.length > emC && onDelta) { try { onDelta(content.slice(emC)); } catch { /* best-effort */ } }
  return { content, tool_calls, thinking, model };
}

// Download an MLX repo onto a host (huggingface_hub snapshot_download, background). mini = local exec, mbp = ssh.
// Some MLX repos ship SEVERAL quants as subfolders (2-bit/, 4-bit/, …) — a bare snapshot_download grabs ALL
// of them (orcarouter's 27B is ~94 GB that way). `variant` narrows the pull: a subfolder name fetches just
// that folder (+ the small root configs/tokenizer), the sentinel 'root' fetches only the repo root's quant.
const AUX_PATTERNS = ['*.json', '*.txt', '*.model', '*.py', '*.jinja', '*.tiktoken'];  // fnmatch ignores '/', so these stay small-file-only
const dls = {};  // "host:repo[#variant]" -> { status:'downloading'|'done'|'error', error, at, repo, variant }
function pull(host, repo, variant) {
  const key = `${host}:${repo}${variant ? '#' + variant : ''}`;
  if (dls[key] && dls[key].status === 'downloading') return dls[key];
  dls[key] = { status: 'downloading', at: Date.now(), repo, variant: variant || null };
  const call = variant === 'root'
    ? `snapshot_download(${JSON.stringify(repo)}, ignore_patterns=["*/*"])`
    : variant
      ? `snapshot_download(${JSON.stringify(repo)}, allow_patterns=${JSON.stringify([`${variant}/*`, ...AUX_PATTERNS])})`
      : `snapshot_download(${JSON.stringify(repo)})`;
  const py = `from huggingface_hub import snapshot_download; ${call}`;
  const done = (err) => { dls[key] = { ...dls[key], status: err ? 'error' : 'done', error: err ? String(err.message || err).slice(0, 300) : null, at: Date.now() }; };
  try {
    if (host === 'mbp') execFile('ssh', ['mbp', `~/mlx-server/venv/bin/python -c ${JSON.stringify(py)}`], { timeout: 3 * 3600 * 1000 }, done);
    else execFile(MINI_PY, ['-c', py], { timeout: 3 * 3600 * 1000 }, done);
  } catch (e) { done(e); }
  return dls[key];
}
function pullStatus(host, repo, variant) { return dls[`${host}:${repo}${variant ? '#' + variant : ''}`] || { status: 'idle' }; }
// per-installed-model { ctx, size } read from the host's HF cache (config.json + on-disk size) via meta.py.
// Cached 5min; concurrent calls share one scan. mini = local python, MBP = over ssh.
function execP(cmd, args, timeout = 45000) { return new Promise((res, rej) => execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (e, so) => e ? rej(e) : res(so))); }
let metaCache = {}, metaInflight = {};
async function meta(host) {
  const c = metaCache[host]; if (c && Date.now() - c.at < 300000) return c.data;
  if (metaInflight[host]) return metaInflight[host];
  metaInflight[host] = (async () => {
    const data = {};
    try {
      const out = host === 'mbp'
        ? await execP('ssh', ['mbp', '~/mlx-server/venv/bin/python ~/mlx-server/meta.py'])
        : await execP(MINI_PY, [path.join(os.homedir(), 'mlx-server', 'meta.py')]);
      Object.assign(data, JSON.parse((out || '{}').trim() || '{}'));
    } catch { /* leave empty; retry after cache window */ }
    metaCache[host] = { at: Date.now(), data }; delete metaInflight[host];
    return data;
  })();
  return metaInflight[host];
}

// active (+ recently finished) MLX downloads, for the Lab's live "downloading…" line in the model picker
function active() {
  const now = Date.now();
  return Object.entries(dls).map(([k, v]) => { const i = k.indexOf(':'); return { host: k.slice(0, i), repo: (v.repo || k.slice(i + 1)) + (v.variant ? ` · ${v.variant}` : ''), status: v.status, error: v.error || null, at: v.at }; })
    .filter((d) => d.status === 'downloading' || (d.at && now - d.at < 8 * 60000));   // keep finished ~8min so the ✓ shows
}

// The model this process believes is resident in a host's mlx_lm.server (null = none / unknown).
function resident(host) { return loadedModel[host] || null; }

// Free a Mac's MLX memory. mlx_lm.server has no eviction API — it holds the last-served model resident
// until the process dies — so "unload" = restart its launchd job (label com.obi.mlx on BOTH Macs; a fresh
// server loads nothing until asked). Skipped when we believe nothing is resident, unless `force` (the
// tracked state lives in the mini relay's process — a relay restart forgets a still-resident model).
async function unload(host, force) {
  if (RELAY) {   // on the VPS: the Macs' launchd is only reachable from the mini — relay it
    try {
      const r = await fetch(`${RELAY}/mlx-unload?host=${encodeURIComponent(host)}${force ? '&force=1' : ''}`, { signal: AbortSignal.timeout(30000) });
      return await r.json();
    } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
  }
  const was = loadedModel[host] || null;
  if (!was && !force) return { ok: true, restarted: false, was: null };
  const kick = 'launchctl kickstart -k gui/$(id -u)/com.obi.mlx';
  try {
    if (host === 'mbp') await execP('ssh', ['-o', 'ConnectTimeout=5', 'mbp', kick], 20000);
    else await execP('/bin/sh', ['-c', kick], 20000);
    delete loadedModel[host];
    delete capCache[host];   // the freed RAM should show on the next capacity check, not after 15s
    return { ok: true, restarted: true, was };
  } catch (e) { return { ok: false, error: String(e.message || e).slice(0, 200) }; }
}

module.exports = { HOSTS, urlFor, looksMlx, installed, up, chat, chatStream, pull, pullStatus, active, meta, capacity, ensureFits, resident, unload };
