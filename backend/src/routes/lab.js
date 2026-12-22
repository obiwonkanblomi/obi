// The Lab — an admin-only model playground + a direct line to Adam.
//
// Two modes, one screen:
//   • Raw model — chat with any Ollama model on either machine (the mini's
//     always-on brain or the MBP cortex when docked), no persona/tools. For
//     feeling out a model's bare behavior and running bake-offs.
//   • Adam — his REAL mind (adam/agent.respond): full persona, tools, and the
//     shared DB-backed memory/relationships, reached over HTTP so there's no
//     DM allowlist or 1.5s poll round-trip in the way.
//
// Admin-gated (auth + admin middleware). Non-streaming for v1 — the reply comes
// back whole; live token streaming is a fast-follow.
const express = require('express');
const path = require('path');
const { exec } = require('child_process');
const authMiddleware = require('../middleware/auth');
const adminMiddleware = require('../middleware/admin');
const { query } = require('../db');

const OBI_ROOT = path.resolve(__dirname, '../../..');

const router = express.Router();
router.use(authMiddleware, adminMiddleware);

// Keep the cortex (MBP) reachability poll running in THIS (backend) process too,
// so the Lab's Adam path (POST /adam → agent.respond → llm → cortex.resolve)
// actually routes his big lobes to the MBP when it's up. Adam's own process runs
// its own poll; this is the backend's copy. No-op if ADAM_CORTEX_URL is unset.
require('../../adam/cortex').start({ log: (m) => console.log(`[lab/cortex] ${m}`) });

// Chat history — per-user Lab conversations, so they sync across the admin's
// devices. Keyed by (user_id, id); id is client-generated. Best-effort schema
// ensure at boot (CREATE IF NOT EXISTS — safe on restart).
async function ensureLabSchema() {
  await query(`
    CREATE TABLE IF NOT EXISTS lab_threads (
      id         TEXT NOT NULL,
      user_id    UUID NOT NULL,
      title      TEXT,
      source     TEXT,
      model      TEXT,
      messages   JSONB NOT NULL DEFAULT '[]',
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      PRIMARY KEY (user_id, id)
    )`);
  await query(`CREATE INDEX IF NOT EXISTS lab_threads_user_idx ON lab_threads(user_id, updated_at DESC)`);
  // Adam's operator bus (mirrors adam/ops.js — created here too so the endpoints
  // work even before Adam's process has booted).
  await query(`
    CREATE TABLE IF NOT EXISTS adam_ops (
      id         INT PRIMARY KEY DEFAULT 1,
      status     JSONB DEFAULT '{}',
      overrides  JSONB DEFAULT '{}',
      updated_at TIMESTAMPTZ DEFAULT NOW(),
      CONSTRAINT adam_ops_single CHECK (id = 1)
    )`);
  await query(`INSERT INTO adam_ops (id) VALUES (1) ON CONFLICT (id) DO NOTHING`);
  // Custom model logos — an uploaded image (R2 URL) per brand key, overriding the
  // built-in ModelLogo badge. See routes below + src/components/ModelLogo.
  await query(`CREATE TABLE IF NOT EXISTS model_logos (
    logo_key TEXT PRIMARY KEY, url TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`);
  // Per-model behavior toggles (think on/off, tools on/off) — persist across the
  // Lab chat AND Adam's lobe usage (via adam/ops.js + llm.js). See routes below.
  await query(`CREATE TABLE IF NOT EXISTS model_settings (
    model TEXT PRIMARY KEY, think BOOLEAN, tools BOOLEAN DEFAULT TRUE, updated_at TIMESTAMPTZ DEFAULT NOW())`);
  // Custom display names for the Lab (rename a model in the picker/header/history).
  await query(`CREATE TABLE IF NOT EXISTS model_aliases (
    model TEXT PRIMARY KEY, name TEXT NOT NULL, updated_at TIMESTAMPTZ DEFAULT NOW())`);
}
ensureLabSchema().catch((e) => console.error('[lab] schema ensure failed:', e.message));

// The two Ollama hosts the lab can reach. mini = Adam's always-on home brain;
// mbp = the cortex (M1 Max) when it's docked. Same env knobs the rest of Adam
// uses, so pointing him at the MBP also points the lab there.
const HOSTS = {
  mini: process.env.ADAM_OLLAMA_URL || 'http://localhost:11434',
  mbp: process.env.ADAM_CORTEX_URL,   // set to the cortex host; unset falls back to mini
};
const baseFor = (host) => HOSTS[host] || HOSTS.mini;

// In-flight model pulls — detached from any client connection so closing the
// Lab (or the tab, or the PWA) doesn't stop the download. Keyed by "host:model".
// Finished entries are kept for a bit so a client that reopens the Lab shortly
// after completion still sees the ✓ instead of nothing.
const activePulls = new Map(); // key -> { host, model, status, pct, done, error, startedAt, finishedAt, abort }
const pullKey = (host, model) => `${host}:${model}`;
function startPullJob(host, model) {
  const key = pullKey(host, model);
  const existing = activePulls.get(key);
  if (existing && !existing.done && !existing.error) return existing;   // already running
  const abort = new AbortController();
  const job = { host, model, status: 'starting…', pct: 0, done: false, error: null, startedAt: Date.now(), finishedAt: null, abort };
  activePulls.set(key, job);
  (async () => {
    try {
      const r = await fetch(`${baseFor(host)}/api/pull`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: model, stream: true }), signal: abort.signal,
      });
      if (!r.ok || !r.body) { job.error = `pull failed (${r.status})`; }
      else {
        const dec = new TextDecoder();
        let buf = '';
        for await (const chunk of r.body) {
          buf += dec.decode(chunk, { stream: true });
          let nl;
          while ((nl = buf.indexOf('\n')) >= 0) {
            const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
            if (!line) continue;
            try {
              const j = JSON.parse(line);
              if (j.error) job.error = j.error;
              else { job.status = j.status || job.status; if (j.total) job.pct = Math.round(((j.completed || 0) / j.total) * 100); }
            } catch { /* partial line */ }
          }
        }
        if (!job.error) { job.done = true; job.status = 'installed ✓'; job.pct = 100; }
      }
    } catch (e) { if (e?.name !== 'AbortError') job.error = e.message; else job.error = 'cancelled'; }
    finally { job.finishedAt = Date.now(); }
  })();
  return job;
}
// Prune finished jobs after 10 minutes so the map doesn't grow forever.
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, j] of activePulls) if (j.finishedAt && j.finishedAt < cutoff) activePulls.delete(k);
}, 60 * 1000).unref();

// Server-Sent Events headers. X-Accel-Buffering:no + no-transform ask the
// proxies (nginx/Caddy/Cloudflare) NOT to buffer, so tokens flow in real time.
function sseHead(res) {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  if (res.flushHeaders) res.flushHeaders();
}

// Per-model capabilities/params/ctx come from Ollama /api/show — static per
// model, so cache indefinitely (keyed host:model) to keep /models snappy.
const showCache = new Map();
async function modelMeta(base, host, name) {
  const key = `${host}:${name}`;
  if (showCache.has(key)) return showCache.get(key);
  let meta = { capabilities: [], params: null, quant: null, ctx: null };
  try {
    const r = await fetch(`${base}/api/show`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: name }), signal: AbortSignal.timeout(5000),
    });
    if (r.ok) {
      const j = await r.json();
      const ctxEntry = Object.entries(j.model_info || {}).find(([k]) => k.endsWith('.context_length'));
      meta = {
        capabilities: Array.isArray(j.capabilities) ? j.capabilities : [],
        params: j.details?.parameter_size || null,
        quant: j.details?.quantization_level || null,
        ctx: ctxEntry ? ctxEntry[1] : null,
      };
      showCache.set(key, meta);   // only cache a real answer
    }
  } catch { /* leave defaults; retry next call */ }
  return meta;
}

// GET /api/lab/models — per-host status for the control-panel picker:
//   { hosts: { mini|mbp: { up, models:[{name,size,capabilities,params,ctx,quant}], loaded:[names] } } }
// up = reachable; models = installed (tags) enriched with /api/show metadata;
// loaded = resident in memory (ps). Unreachable host → { up:false,... } (never fails).
// Smooth host status across polls: keep the last-good model list and require 2
// CONSECUTIVE probe misses before flipping a host to "offline". A busy MBP
// (mid-model-load, or serving Adam) reached over the reverse tunnel + mDNS can
// miss one 6s probe without actually being down — that shouldn't blink the UI.
const hostHealth = {};   // host → { up, fails, models, loaded }

router.get('/models', async (_req, res) => {
  const out = {};
  await Promise.all(Object.entries(HOSTS).map(async ([name, base]) => {
    try {
      const r = await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(6000) });
      if (!r.ok) throw new Error(`tags ${r.status}`);
      const j = await r.json();
      const list = (j.models || [])
        .map((m) => ({ name: m.name, size: m.size }))
        .sort((a, b) => a.name.localeCompare(b.name));
      const models = await Promise.all(list.map(async (m) => ({ ...m, ...(await modelMeta(base, name, m.name)) })));
      // merge in MLX models served by this Mac's mlx_lm.server (not Ollama), with the same params/ctx/size
      // metadata as GGUF (ctx + on-disk size from the HF cache; params/quant parsed from the repo id).
      let mlxLoaded = null;   // the model resident in this Mac's mlx_lm.server, if any → HOT badge parity with Ollama
      try {
        const mx = await relayJson(`/mlx-installed?host=${name}`, 6000);
        mlxLoaded = mx.loaded || null;
        let md = {}; try { md = (await relayJson(`/mlx-meta?host=${name}`, 8000)).meta || {}; } catch { /* meta warms in bg */ }
        for (const id of (mx.models || [])) {
          const m = md[id] || {};
          const pm = String(id).toLowerCase().match(/(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)\s*b(?!it)|(\d+(?:\.\d+)?)\s*b(?!it)/);
          const params = pm ? (pm[1] && pm[2] ? `${pm[1]}x${pm[2]}B` : `${pm[3]}B`) : null;
          const qm = String(id).match(/(\d+)bit/i);
          models.push({ name: id, size: m.size || 0, ctx: m.ctx || null, params, quant: qm ? `${qm[1]}-bit` : null, capabilities: [], mlx: true });
        }
      } catch { /* mlx best-effort */ }
      let loaded = [];
      try {
        const pr = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(4000) });
        loaded = (await pr.json()).models?.map((m) => m.name) || [];
      } catch { /* ps best-effort */ }
      if (mlxLoaded) loaded.push(mlxLoaded);
      hostHealth[name] = { up: true, fails: 0, models, loaded };
    } catch {
      const h = hostHealth[name] || { up: false, fails: 0, models: [], loaded: [] };
      h.fails = (h.fails || 0) + 1;
      if (h.fails >= 2) { h.up = false; h.loaded = []; }   // confirmed offline (keep last models to avoid blinking)
      hostHealth[name] = h;
    }
    const h = hostHealth[name] || { up: false, models: [], loaded: [] };
    out[name] = { up: !!h.up, models: h.models || [], loaded: h.loaded || [] };
  }));
  // runtime: what the serving stack actually ENFORCES, so the UI's context bar
  // can show the effective window instead of the model card's native maximum
  // (2026-08-24 — a 256K-card frontal was displayed while chat really runs at
  // NUM_CTX). MLX-served models have no fixed allocation, so the card number
  // stays honest for those.
  // The frontal runs on the cortex, so its enforced window is CORTEX_NUM_CTX
  // (32k default), not the mini's NUM_CTX (2026-09-05).
  let chatNumCtx = null, cortexNumCtx = null;
  try { ({ NUM_CTX: chatNumCtx, CORTEX_NUM_CTX: cortexNumCtx } = require('../../adam/config')); } catch { /* adam stack absent */ }
  res.json({ hosts: out, runtime: { chatNumCtx, cortexNumCtx } });
});

// POST /api/lab/chat — raw chat with a chosen model on a chosen host.
// Body: { host, model, messages:[{role,content}], think? }. No tools, no persona.
// `host` is required, deliberately: this used to default to 'mini', which is how testing a 27B MLX model
// landed it on the 24 GB mini and hung the machine (2026-08-17). The picker always sends one.
router.post('/chat', async (req, res) => {
  const { host, model, messages, think, stream } = req.body || {};
  if (!model || !Array.isArray(messages)) {
    return res.status(400).json({ error: 'model and messages[] required' });
  }
  if (!host || !HOSTS[host]) {
    return res.status(400).json({ error: `host must be one of ${Object.keys(HOSTS).join(' | ')}` });
  }
  // MLX models run on the Macs' mlx_lm.server (not Ollama) — route through the mini relay. For a streaming
  // request, PROXY the relay's live SSE token stream straight through (parity with Ollama — watch reasoning
  // + reply type in real time); for a non-streaming request, take the buffered reply.
  if (require('../../adam/mlx').looksMlx(model)) {
    if (stream) {
      sseHead(res);
      const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* */ } }, 15000);
      let upstream;
      try {
        upstream = await fetch(`${relayBase()}/mlx-chat-stream`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ host, model, messages, temperature: 0.7, think }), signal: AbortSignal.timeout(300000),
        });
      } catch (e) { clearInterval(ka); res.write(`data: ${JSON.stringify({ error: `relay unreachable — is the mini up? (${e.message})` })}\n\n`); return res.end(); }
      if (!upstream.ok || !upstream.body) { clearInterval(ka); res.write(`data: ${JSON.stringify({ error: `relay ${upstream.status}` })}\n\n`); return res.end(); }
      const reader = upstream.body.getReader();
      // res 'close' (2026-09-05) — this was req 'close', which on Node ≥16 had already fired (body parsed)
      // by the time we got here, so a Stop/tab-close never actually cancelled the relay stream.
      res.on('close', () => { clearInterval(ka); try { reader.cancel(); } catch { /* */ } });
      try {
        const dec = new TextDecoder();
        for (;;) { const { done, value } = await reader.read(); if (done) break; res.write(dec.decode(value, { stream: true })); }
      } catch { /* upstream ended / client gone */ }
      clearInterval(ka);
      return res.end();
    }
    try {
      const out = await relayPost('/mlx-chat', { host, model, messages, temperature: 0.7, think });
      return res.json({ message: { role: 'assistant', content: out.content || '', thinking: out.thinking || undefined }, promptTokens: null, replyTokens: null });
    } catch (e) {
      return res.status(502).json({ error: e.message });
    }
  }
  const body = { model, messages, options: { temperature: 0.7 } };
  if (think !== undefined) body.think = think;   // e.g. false → Qwen3.x answers without thinking

  // ── Streaming (SSE): proxy Ollama's token stream, one delta per chunk. ──
  if (stream) {
    sseHead(res);
    const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* client gone */ } };
    // 2026-09-05: (a) the client hitting Stop (or closing the tab) used to leave Ollama generating the whole
    // reply into a dead socket — real GPU time on the Macs for nothing. Abort the upstream fetch on close.
    // (b) same 15s SSE comment the MLX branch already sends, so a slow first token behind the proxies
    // doesn't get the stream dropped as idle.
    // NB: it's RES 'close', not req — on Node ≥16 an IncomingMessage emits 'close' ~1ms after its body
    // is consumed (long before the client goes anywhere); res 'close' is the one that means the socket's
    // gone (or we ended it — an abort on an already-finished fetch is a no-op).
    const ac = new AbortController();
    const upstreamTimeout = setTimeout(() => ac.abort(), 300000);
    const ka = setInterval(() => { try { res.write(': ka\n\n'); } catch { /* */ } }, 15000);
    res.on('close', () => { clearInterval(ka); ac.abort(); });
    try {
      const r = await fetch(`${baseFor(host)}/api/chat`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...body, stream: true }), signal: ac.signal,
      });
      if (!r.ok) { send({ error: `ollama ${r.status}: ${(await r.text()).slice(0, 160)}` }); return res.end(); }
      const reader = r.body.getReader(); const dec = new TextDecoder(); let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
          if (!line) continue;
          let j; try { j = JSON.parse(line); } catch { continue; }
          if (j.error) { send({ error: j.error }); continue; }
          if (j.message?.thinking) send({ thinkingDelta: j.message.thinking });   // reasoning trace (think:true)
          if (j.message?.content) send({ delta: j.message.content });
          // prompt_eval_count = tokens the CURRENT full conversation-as-sent occupied;
          // eval_count = tokens this reply added. Together = real context used right
          // now (Ollama recomputes from scratch each call, no server-side KV carry
          // across requests) — exact, not estimated, since it comes straight from Ollama.
          if (j.done) send({ done: true, promptTokens: j.prompt_eval_count ?? null, replyTokens: j.eval_count ?? null });
        }
      }
      res.end();
    } catch (e) { if (!ac.signal.aborted) send({ error: e.message }); res.end(); }
    finally { clearInterval(ka); clearTimeout(upstreamTimeout); }
    return;
  }

  // ── Non-streaming ──
  try {
    const r = await fetch(`${baseFor(host)}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, stream: false }), signal: AbortSignal.timeout(180000),
    });
    if (!r.ok) return res.status(502).json({ error: `ollama ${r.status}: ${(await r.text()).slice(0, 200)}` });
    const j = await r.json();
    if (j.error) return res.status(502).json({ error: j.error });
    res.json({ message: j.message || { role: 'assistant', content: '' }, promptTokens: j.prompt_eval_count ?? null, replyTokens: j.eval_count ?? null });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// POST /api/lab/compact — summarize an over-long conversation down to a short
// recap, so the Lab can replace older turns with it and free up context. Works
// for either chat surface (raw model or Adam) — the caller supplies whichever
// host/model should do the summarizing; no tools, no persona, just plain text in.
router.post('/compact', async (req, res) => {
  const { host, model, messages } = req.body || {};   // host required — same reason as /chat
  if (!model || !Array.isArray(messages) || !messages.length) {
    return res.status(400).json({ error: 'model and messages[] required' });
  }
  if (!host || !HOSTS[host]) return res.status(400).json({ error: `host must be one of ${Object.keys(HOSTS).join(' | ')}` });
  const transcript = messages.map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${String(m.content || '').slice(0, 4000)}`).join('\n\n');
  const sys = 'Summarize the conversation below into a compact recap for continuing it later. Preserve: names/facts stated, decisions made, anything in progress or promised, open questions. Drop pleasantries and restated context. Write it as plain prose notes, not a transcript, under 300 words.';
  // MLX models live on the Macs' mlx_lm.server, not Ollama — compact through the mini relay (same as /chat),
  // otherwise compacting an MLX-model chat 404s against Ollama.
  if (require('../../adam/mlx').looksMlx(model)) {
    try {
      const out = await relayPost('/mlx-chat', { host, model, think: false, messages: [{ role: 'system', content: sys }, { role: 'user', content: transcript }], temperature: 0.3 });
      return res.json({ summary: (out.content || '').trim() });
    } catch (e) { return res.status(502).json({ error: e.message }); }
  }
  try {
    const r = await fetch(`${baseFor(host)}/api/chat`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, stream: false, messages: [{ role: 'system', content: sys }, { role: 'user', content: transcript }], options: { temperature: 0.3 } }),
      signal: AbortSignal.timeout(120000),
    });
    if (!r.ok) return res.status(502).json({ error: `ollama ${r.status}: ${(await r.text()).slice(0, 200)}` });
    const j = await r.json();
    if (j.error) return res.status(502).json({ error: j.error });
    res.json({ summary: (j.message?.content || '').trim() });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// Persist the thread server-side, BEFORE the push notification fires. The
// client also does this itself right after the reply lands (so title/media
// stay pixel-accurate) — this is a fast, best-effort pre-save purely so that
// GET /threads already reflects the new exchange the instant a push arrives.
// Without this there's a real race: the push (sent the moment the reply is
// ready) can reach a device and get tapped BEFORE the client's own save
// request completes, landing on stale thread data — worse on a different
// device than the one that was actually chatting, which has no local state
// to fall back on at all.
async function persistThreadFast(userId, threadId, history, userText, replyMsg) {
  if (!threadId) return;
  try {
    const msgs = [...(Array.isArray(history) ? history : []), { role: 'user', content: userText || '' }, replyMsg];
    const title = (msgs.find((m) => m.role === 'user')?.content || '').trim().replace(/\s+/g, ' ').slice(0, 42) || 'New chat';
    await query(
      `INSERT INTO lab_threads (id, user_id, title, source, model, messages, updated_at)
         VALUES ($1, $2, $3, 'adam', NULL, $4, NOW())
       ON CONFLICT (user_id, id) DO UPDATE
         SET title = EXCLUDED.title, messages = EXCLUDED.messages, updated_at = NOW()`,
      [threadId, userId, title, JSON.stringify(msgs)]
    );
  } catch (e) { console.error('[lab] pre-save thread failed:', e.message); }
}

// Durably attach a finished async render to its thread server-side. The reply
// ("on it — one sec") is saved immediately by persistThreadFast, but a media
// render lands SECONDS-to-MINUTES later — after that save, and after the SSE/
// socket that would carry it may have died (phone auto-lock, tab closed). So when
// the render completes we append it straight to the thread in the DB, deduped by
// its (unique) R2 URL, so it's simply THERE when the Lab is reopened on any
// device — no lost renders. A no-op without a threadId/url (nothing to attach to).
async function appendMediaToThread(userId, threadId, url, caption) {
  if (!threadId || !url) return;
  try {
    const r = await query('SELECT messages FROM lab_threads WHERE user_id = $1 AND id = $2', [userId, threadId]);
    if (!r.rows[0]) return;   // thread not saved yet → the live path / persistThreadFast still has it
    const msgs = Array.isArray(r.rows[0].messages) ? r.rows[0].messages : [];
    // Already present? (delivered live + saved by the client, or a prior append.)
    if (msgs.some((m) => Array.isArray(m.media) && m.media.some((x) => x && x.url === url))) return;
    msgs.push({ role: 'assistant', content: caption || '', media: [{ url, caption: caption || '' }] });
    await query('UPDATE lab_threads SET messages = $1, updated_at = NOW() WHERE user_id = $2 AND id = $3', [JSON.stringify(msgs), userId, threadId]);
  } catch (e) { console.error('[lab] appendMediaToThread failed:', e.message); }
}

// POST /api/lab/adam — talk to Adam's real mind. Body: { text, history? }.
// Returns { text, sources }. Uses the shared DB memory/persona, so it's
// genuinely him (bypasses the DM allowlist + polling). His model config follows
// this backend process's ADAM_* env.
router.post('/adam', async (req, res) => {
  const { text, history = [], stream, images, dataFile, threadId } = req.body || {};
  if ((!text || !String(text).trim()) && !dataFile) return res.status(400).json({ error: 'text required' });
  try {
    const agent = require('../../adam/agent');   // lazy — keeps backend boot light
    const adamRow = await query('SELECT id FROM users WHERE username = $1', ['adam']);
    if (!adamRow.rows.length) return res.status(404).json({ error: 'Adam account not found' });
    const meRow = await query('SELECT username FROM users WHERE id = $1', [req.user.userId]);

    // Attached image(s): let Adam SEE them through his vision lobe (the same eyes
    // he uses on the feed), then reason over the description — agent.respond is
    // text-in, so we fold what he sees into his prompt.
    let promptText = String(text || '');

    // A bank-statement-shaped attachment (CSV/TSV/PDF/XLSX): parse it with the
    // same bank-parser used by the DM path (backend/adam/dm-loop.js), cache the
    // transactions under a per-user key, and hand Adam a short summary + the
    // cache_key so he can call import_statement — instead of dumping raw file
    // bytes/text into the prompt (garbage for xlsx/pdf, and no clean way for him
    // to actually import it).
    if (dataFile && dataFile.name && dataFile.base64) {
      try {
        const fs = require('fs'), os = require('os'), path = require('path');
        const bankParser = require('../../adam/bank-parser');
        const ext = (path.extname(dataFile.name) || '.csv').toLowerCase();
        const buf = Buffer.from(String(dataFile.base64), 'base64');
        const tmpPath = path.join(os.tmpdir(), `adam-lab-statement-${Date.now()}${ext}`);
        fs.writeFileSync(tmpPath, buf);
        let parsed = null;
        try { parsed = await bankParser.parseFile(tmpPath); } finally { try { fs.unlinkSync(tmpPath); } catch { } }
        if (parsed && parsed.length) {
          const summary = bankParser.summarize(parsed);
          const cacheKey = `__labUpload_${req.user.userId}`;
          global[cacheKey] = parsed;
          const catLines = summary.top_categories.map((c) => `  ${c.cat}: $${c.amt}`).join('\n');
          promptText = `[I uploaded a bank statement "${dataFile.name}" (${summary.total} transactions).\nSpent: $${summary.total_spent} across ${summary.outgoing} transactions\nReceived: $${summary.total_received} across ${summary.incoming} deposits\nTop spending categories:\n${catLines}\n\nTransactions are parsed and ready. Use your import_statement tool with cache_key="${cacheKey}" if I ask you to import them.]\n\n${promptText}`.trim();
        } else {
          promptText = `[I uploaded a file "${dataFile.name}" but it couldn't be parsed as a bank statement — tell me if it might be an unsupported format.]\n\n${promptText}`.trim();
        }
      } catch (e) {
        promptText = `[I uploaded a file "${dataFile.name}" but parsing it failed: ${e.message}]\n\n${promptText}`.trim();
      }
    }
    if (Array.isArray(images) && images.length) {
      try {
        const vision = require('../../adam/vision');
        const descs = [];
        for (const b64 of images.slice(0, 3)) {
          const d = await vision.describeB64(String(b64), 'Describe this image in detail — what it shows, any text in it, notable details.');
          if (d) descs.push(d);
        }
        if (descs.length) promptText = `[Attached image${descs.length > 1 ? 's' : ''} I can see: ${descs.join(' • ')}]\n\n` + promptText;
      } catch { /* vision optional */ }
    }

    // In the Lab there's no DM conversation to deliver into, so give his agent a
    // sendDmImage that CAPTURES any media he makes (image via send_dm_image, clip
    // via send_dm_video) — we hand the /api/media URLs back to the Lab, which
    // renders them inline. Each one streams live as it lands.
    const media = [];
    let sseSend = null;
    const sendDmImage = (url, caption) => {
      const item = { url, caption: caption || '' };
      media.push(item);
      if (sseSend) sseSend({ mediaItem: item });
      // Durably attach it to the thread too, so a render that lands after the SSE
      // has closed (slow rig reconnect, phone locked) isn't lost — it's just there
      // on reopen. Fire-and-forget; deduped by URL against what's already saved.
      appendMediaToThread(req.user.userId, threadId, url, caption);
    };
    // Video renders take minutes — too long to hold this request open through the
    // Cloudflare tunnel (it drops the stream). So the Lab delivers clips OUT-OF-BAND:
    // Adam kicks off the render, replies immediately, and the finished clip is pushed
    // to THIS user's socket (lab:media) when ready — the Lab appends it to the chat.
    // Capture io/socket/uid now so the closure survives past res.end().
    const io = req.app.get('io');
    const uid = req.user.userId;
    const deliverAsyncVideo = ({ url, caption, error }) => {
      try {
        // Emit to the user's room → every tab/device they have open gets the clip.
        if (io) io.to('user:' + uid).emit('lab:media', { url: url || null, caption: caption || '', error: error || null });
      } catch (e) { console.log('[lab] deliverAsyncVideo failed:', e.message); }
      // And persist it to the thread (durable), so a clip that finishes while the
      // socket is gone still shows up on reopen. Errors stay socket-only (nothing
      // to attach); success is deduped by URL.
      if (url) appendMediaToThread(uid, threadId, url, caption);
    };
    // A detached render (video) outlives this SSE request, so its "is generating"
    // presence can't ride the stream — push it over the same socket room, so the
    // Lab shows the generating brush the whole time he's rendering (not just a
    // silent "on it"). Cleared to 'idle' when the render finishes/fails.
    const emitLabStatus = (status) => {
      try { if (io) { io.to('user:' + uid).emit('lab:status', { status: status || 'idle' }); console.log(`[lab/status] → ${status || 'idle'} (user ${uid})`); } }
      catch (e) { /* socket optional */ }
    };
    // A source image he can TRANSFORM (image-to-image): handed to the media/act step
    // so "make this into X" builds on their image instead of generating from scratch.
    // (Vision above still describes it for his words.) Prefer the current attachment;
    // else fall back to the most recent image they attached in the last few turns —
    // sprite-style flows attach the image, THEN confirm ("okay, do 8 frames") a turn or
    // two later, so the source has to survive across the intervening messages.
    let sourceImage = null;
    if (Array.isArray(images) && images.length) {
      try { sourceImage = Buffer.from(String(images[0]), 'base64'); } catch { /* leave null */ }
    } else if (Array.isArray(history)) {
      for (let i = history.length - 1; i >= 0 && i >= history.length - 8; i--) {
        const im = history[i] && history[i].image;
        if (im && typeof im === 'string') {
          const b64 = im.startsWith('data:') ? (im.split(',')[1] || '') : im;
          try { sourceImage = Buffer.from(b64, 'base64'); } catch { sourceImage = null; }
          if (sourceImage && sourceImage.length) break; else sourceImage = null;
        }
      }
    }
    const opts = {
      text: promptText,
      history: Array.isArray(history) ? history : [],
      senderHandle: meRow.rows[0]?.username || 'someone',
      adamId: adamRow.rows[0].id,
      sendDmImage,
      deliverAsyncVideo,
      setAsyncStatus: emitLabStatus,
      sourceImage,
    };

    // Engine select: the 1.1 lobe engine (ADAM_ENGINE=v11) or the 1.0 engine.
    // respondDM takes this same opts/ctx and returns {text,sources}; media is
    // captured via the shared sendDmImage closure either way (and the async video
    // path rides ctx.deliverAsyncVideo through tools.run). Flag off = 1.0.
    const respondFn = process.env.ADAM_ENGINE === 'v11'
      ? require('../../adam/v11/agent-v11').respondDM
      : agent.respond;

    // Streaming (SSE): his casual replies stream token-by-token via streamOut
    // (accumulated text). The final { done, text, sources, media } carries the
    // clean reply + source cards + any images/clips he made.
    if (stream) {
      sseHead(res);
      // 2026-09-05: track the client going away (Stop button / tab closed). respondDM() takes no
      // AbortSignal, so his turn can't be cancelled mid-flight — but we CAN stop writing into the
      // dead socket, drop the (up to 4-min) media wait, and skip the keepalive. persistThreadFast +
      // the push are deliberately KEPT: they exist precisely for the client-gone case (phone locked
      // mid-reply → "Adam sent you a message" → thread already has the answer on reopen).
      // RES 'close', not req (req 'close' fires as soon as the body is parsed on Node ≥16 — it would
      // have muted every token). It also fires after our own res.end(), which is harmless here.
      let clientGone = false;
      res.on('close', () => { clientGone = true; });
      // Push ONLY when nobody is watching (2026-09-05): before this, every reply pushed
      // "Obi: Adam sent you a message" even while the owner was reading it stream in.
      // The SSE socket is the presence signal — an open, streaming client still has the
      // connection; a locked phone / closed app drops it within seconds. Titled Adam,
      // carries the first line of the reply, and opens HIS app (/adam), not the Lab.
      const pushIfAway = (replyText) => {
        if (!clientGone) return;
        const body = String(replyText || '').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Adam replied';
        require('../services/push').sendToUser(req.user.userId, { title: 'Adam', body, url: threadId ? `/adam?thread=${threadId}` : '/adam' }).catch(() => {});
      };
      const send = (o) => { if (clientGone) return; try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* client gone */ } };
      sseSend = send;
      // A long tool run (a video render is MINUTES with no tokens) would leave the
      // stream idle, so proxies (Cloudflare/Caddy) drop it → "network error" even
      // though the render finishes. An SSE comment every 15s keeps it alive.
      const keepalive = setInterval(() => { if (clientGone) return; try { res.write(': keepalive\n\n'); } catch { /* gone */ } }, 15000);
      send({ status: 'seen' });   // he just saw your message — mirror his DM presence
      try {
        // setStatus streams his live phases (seen → thinking → reading/generating →
        // articulating) so the Lab shows the same presence his DMs do.
        const out = await respondFn({ ...opts, streamOut: (full) => send({ full }), setStatus: (s) => send({ status: s }), onThinkingDelta: (piece) => send({ thinkingDelta: piece }), onToolEvent: (name) => send({ tool: name }) });
        // v11 renders run AFTER the reply text (fire-and-forget). Wait for the image
        // to land (or fail) before closing — otherwise the stream ends with an empty
        // media array and the generated sprite/image never reaches the Lab. The 15s
        // keepalive holds the stream open, and "generating" presence shows meanwhile.
        // Client gone → nobody's watching this stream; the render still lands durably
        // via appendMediaToThread, so don't hold this handler open for it.
        let mediaTail = '';
        if (out.mediaPromise && !clientGone) {
          send({ status: 'generating' });
          // Never hang the stream on a stalled render — bound the wait so the "is
          // generating" indicator always resolves. The render has its own internal
          // timeouts; this is the outer backstop. On stall, fail honestly + clear.
          const settled = await Promise.race([
            out.mediaPromise.then(() => true, () => true),                        // resolves OR rejects → settled
            new Promise((r) => setTimeout(() => r(false), 240000)),               // 4-min wall clock
          ]);
          if (!settled) { emitLabStatus('idle'); mediaTail = "\n\n(that one stalled out on me — mind trying again?)"; }
        }
        send({ status: 'idle' });
        const replyText = (out.text || '') + mediaTail;
        send({ done: true, text: replyText, sources: out.sources || [], media, thinking: out.thinking || '' });
        await persistThreadFast(req.user.userId, threadId, history, text, { role: 'assistant', content: replyText, sources: out.sources || [], media, thinking: out.thinking || '' });
        pushIfAway(replyText);
      } catch (e) { send({ error: e.message }); }
      finally { clearInterval(keepalive); }
      return res.end();
    }

    let gone = false;
    res.on('close', () => { gone = true; });
    const out = await respondFn(opts);
    // wait for the render so `media` is populated — but bounded, so a stalled render can't hang the request
    if (out.mediaPromise) {
      await Promise.race([out.mediaPromise.then(() => true, () => true), new Promise((r) => setTimeout(() => r(false), 240000))]);
    }
    await persistThreadFast(req.user.userId, threadId, history, text, { role: 'assistant', content: out.text || '', sources: out.sources || [], media });
    if (gone) {   // same rule as the stream branch: only notify someone who isn't here to read it
      const body = String(out.text || '').replace(/\s+/g, ' ').trim().slice(0, 140) || 'Adam replied';
      require('../services/push').sendToUser(req.user.userId, { title: 'Adam', body, url: threadId ? `/adam?thread=${threadId}` : '/adam' }).catch(() => {});
    }
    res.json({ text: out.text, sources: out.sources || [], media });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/lab/adam-theme — Adam's avatar (his identity icon in the Lab) and his
// own generated chat background. Lets the Lab show his face instead of a glyph and
// layer his background behind his conversation.
router.get('/adam-theme', async (req, res) => {
  try {
    const a = await query("SELECT avatar_url FROM users WHERE username = 'adam'");
    const bg = await query("SELECT value FROM app_settings WHERE key = 'lab_adam_background'").catch(() => ({ rows: [] }));
    res.json({ avatar: a.rows[0]?.avatar_url || null, background: bg.rows[0]?.value || null });
  } catch {
    res.json({ avatar: null, background: null });
  }
});

// GET /api/lab/adam-thoughts — Adam's recent inner-monologue thoughts (his
// autonomous stream of consciousness, persisted as kind='thought'), newest first.
// Powers the Lab's live "Stream" panel — a window into what he's thinking when
// no one's talking to him.
router.get('/adam-thoughts', async (req, res) => {
  try {
    const memory = require('../../adam/memory');
    const limit = Math.min(parseInt(req.query.limit, 10) || 40, 100);
    const rows = await memory.recent('thought', limit);
    res.json({ thoughts: rows.map((t) => ({ content: t.content, at: t.created_at })) });
  } catch {
    res.json({ thoughts: [] });
  }
});

// ── Chat history (per-user, synced across devices) ──
// GET /api/lab/threads — the caller's conversations, newest first. LIST ONLY (2026-09-05): this used
// to ship every thread's full `messages` JSONB — 50 threads × media-heavy histories was megabytes per
// history refresh, and the sidebar only shows title/source/model/age. Open one via GET /threads/:id.
router.get('/threads', async (req, res) => {
  try {
    const r = await query(
      `SELECT id, title, source, model,
              (extract(epoch from updated_at) * 1000)::bigint AS "updatedAt",
              jsonb_array_length(messages) AS "messageCount"
         FROM lab_threads WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50`,
      [req.user.userId]
    );
    // updatedAt comes back as a string (bigint) — coerce to Number for the client.
    res.json({ threads: r.rows.map((t) => ({ ...t, updatedAt: Number(t.updatedAt), messageCount: Number(t.messageCount) || 0 })) });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// GET /api/lab/threads/:id — one conversation WITH its messages (opening a thread, media re-sync).
router.get('/threads/:id', async (req, res) => {
  try {
    const r = await query(
      `SELECT id, title, source, model, messages,
              (extract(epoch from updated_at) * 1000)::bigint AS "updatedAt"
         FROM lab_threads WHERE user_id = $1 AND id = $2`,
      [req.user.userId, req.params.id]
    );
    const t = r.rows[0];
    if (!t) return res.status(404).json({ error: 'thread not found' });
    res.json({ thread: { ...t, updatedAt: Number(t.updatedAt), messages: Array.isArray(t.messages) ? t.messages : [] } });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// PUT /api/lab/threads/:id — upsert one conversation. Body: { title, source, model, messages }.
router.put('/threads/:id', async (req, res) => {
  const { id } = req.params;
  const { title, source, model, messages } = req.body || {};
  if (!Array.isArray(messages)) return res.status(400).json({ error: 'messages[] required' });
  try {
    await query(
      `INSERT INTO lab_threads (id, user_id, title, source, model, messages, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, NOW())
       ON CONFLICT (user_id, id) DO UPDATE
         SET title = EXCLUDED.title, source = EXCLUDED.source, model = EXCLUDED.model,
             messages = EXCLUDED.messages, updated_at = NOW()`,
      [id, req.user.userId, title || 'New chat', source || null, model || null, JSON.stringify(messages)]
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/lab/threads/:id — remove one conversation.
router.delete('/threads/:id', async (req, res) => {
  try {
    await query('DELETE FROM lab_threads WHERE user_id = $1 AND id = $2', [req.user.userId, req.params.id]);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// ── Adam mission-control ─────────────────────────────────────────────────
// GET: Adam's live wiring (he writes it to adam_ops every ~8s). `alive` tells
// the UI whether that heartbeat is fresh.
// Shared by GET /adam-ops and the /state snapshot.
async function readAdamOps() {
  const r = await query(`SELECT status, overrides, control, EXTRACT(EPOCH FROM updated_at) * 1000 AS updated FROM adam_ops WHERE id = 1`);
  const row = r.rows[0];
  if (!row) return { status: {}, overrides: {}, control: { paused: false }, alive: false, updatedAt: 0 };
  const updatedAt = Number(row.updated) || 0;
  return {
    status: row.status || {}, overrides: row.overrides || {}, control: row.control || { paused: false },
    updatedAt, alive: Date.now() - updatedAt < 30000,
  };
}
router.get('/adam-ops', async (_req, res) => {
  try { res.json(await readAdamOps()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// (POST /adam-pause + /adam-resume removed 2026-09-05 — no frontend caller; the owner's DM
//  "adam pause"/"adam resume" literal command in adam/control.js remains the kill-switch.)

// POST: patch Adam's per-lobe model overrides — applied in-flight on his next
// poll (no restart). Body forms:
//   { set: { articulate: 'gemma4:e4b', articulate_cortex: null } }  ← set keys
//     (a null/'' value = "no model here", e.g. null a cortex key to pin a lobe
//     to the mini even while the MBP is docked)
//   { clear: ['reason', 'reason_cortex'] }                          ← reset keys
//   { lobe, model }  ← legacy single-key convenience form
router.post('/adam-ops', async (req, res) => {
  const body = req.body || {};
  let sets = body.set && typeof body.set === 'object' ? body.set : null;
  let clears = Array.isArray(body.clear) ? body.clear : null;
  if (!sets && !clears && body.lobe) { if (body.model) sets = { [body.lobe]: body.model }; else clears = [body.lobe]; }
  if (!sets && !clears) return res.status(400).json({ error: 'set{} or clear[] (or lobe/model) required' });
  // Was /^[a-z_]+$/ — silently rejected any key with a digit, which is every
  // v1.1 lobe key (v11_frontal, v11_temporal). The route swallowed the
  // rejection with a plain `continue`, so a v11 lobe swap always returned 200
  // with the write quietly skipped — every single attempt, since the v11
  // lobes were introduced, regardless of timing or the frontend's polling.
  const keyOk = (k) => typeof k === 'string' && /^[a-z0-9_]+$/.test(k);
  try {
    for (const k of clears || []) {
      if (!keyOk(k)) continue;
      await query(`UPDATE adam_ops SET overrides = COALESCE(overrides, '{}'::jsonb) - $1 WHERE id = 1`, [k]);
    }
    for (const [k, v] of Object.entries(sets || {})) {
      if (!keyOk(k)) continue;
      const jsonVal = (v === null || v === '') ? 'null' : JSON.stringify(String(v));
      await query(`UPDATE adam_ops SET overrides = jsonb_set(COALESCE(overrides, '{}'::jsonb), $1, $2::jsonb) WHERE id = 1`, [`{${k}}`, jsonVal]);
    }
    const r = await query('SELECT overrides FROM adam_ops WHERE id = 1');
    res.json({ ok: true, overrides: r.rows[0]?.overrides || {} });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Goal governance — the creator approves / pauses / drops Adam's goals from
// Mission Control. Big self-set goals sit 'proposed' until approved here (the
// hybrid governance). See adam/goals.js. Goals themselves are read from the ops
// status snapshot (adam-ops).
router.post('/adam-goals', async (req, res) => {
  const id = parseInt(req.body?.id, 10);
  const action = String(req.body?.action || '');
  const map = { approve: 'active', pause: 'paused', resume: 'active', drop: 'dropped', done: 'done' };
  if (!id || !map[action]) return res.status(400).json({ error: 'id + valid action required' });
  try { await require('../../adam/goals').setStatus(id, map[action]); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/lab/host-info — RAM + free disk per Mac, for the download confirm popup.
// Proxies to the mini's relay (residential-IP), reached over the reverse tunnel.
router.get('/host-info', async (_req, res) => {
  try {
    const r = await fetch(`${relayBase()}/hostinfo`, { signal: AbortSignal.timeout(10000) });
    if (!r.ok) throw new Error(`relay ${r.status}`);
    res.json(await r.json());
  } catch (e) { res.json({ mini: { ram: null, diskFree: null }, mbp: { up: false }, error: e.message }); }
});

// Small bounded in-memory TTL cache for the HuggingFace lookups below (2026-09-05). The library
// re-fetches on every open/sort/keystroke-debounce and the model card on every tap — same public
// data, so a short TTL cuts HF round-trips (and their 12s worst-case stalls) without going stale.
// Cap 200 entries; eviction = oldest insertion (Map keeps insertion order).
function ttlCache(ttlMs, max = 200) {
  const m = new Map();
  return {
    get(k) { const e = m.get(k); if (!e) return undefined; if (Date.now() > e.exp) { m.delete(k); return undefined; } return e.v; },
    set(k, v) { if (m.size >= max) m.delete(m.keys().next().value); m.set(k, { v, exp: Date.now() + ttlMs }); },
  };
}
const hfSearchCache = ttlCache(5 * 60 * 1000);   // (query, sort) → models[]
const hfModelCache = ttlCache(60 * 60 * 1000);   // repo id → card

// Loosely exclude models too large for ANY of the user's devices (biggest is a ~64GB MBP that runs a
// 122B at iq3). Name-based: take the largest "<n>B" (or "<a>x<b>B" MoE total) in the id; drop >= 180B, or
// anything trillion-scale. Deliberately loose — err toward SHOWING (the per-host fit badge handles the rest).
function hfTooBig(id) {
  const s = String(id).toLowerCase();
  if (/trillion/.test(s) || /\b\d+\s*t\b/.test(s) || /\bk2\b/.test(s)) return true;
  let max = 0;
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*b\b/g)) { const n = parseFloat(m[1]) * parseFloat(m[2]); if (n > max) max = n; }
  for (const m of s.matchAll(/(\d+(?:\.\d+)?)\s*b\b/g)) { const n = parseFloat(m[1]); if (n > max) max = n; }
  return max >= 180;
}

// GET /api/lab/hf-search — browse pullable models from HuggingFace, sorted.
//   ?search=  &sort=trending|downloads|likes|recent
// Returns BOTH GGUF (Ollama-pullable) and MLX (Apple-silicon) models — MLX was previously excluded by a
// hard gguf-only filter, which hid most recent MLX releases. Giants that fit no device are dropped.
router.get('/hf-search', async (req, res) => {
  const q = String(req.query.search || '').trim();
  const sortMap = { trending: 'trendingScore', downloads: 'downloads', likes: 'likes', recent: 'lastModified' };
  const sort = sortMap[req.query.sort] || 'trendingScore';
  const cacheKey = `${sort}|${q.toLowerCase()}`;
  const cached = hfSearchCache.get(cacheKey);
  if (cached) return res.json({ models: cached, cached: true });
  // HF's `filter` is ANDed, so GGUF-or-MLX needs two calls merged. Each returns up to 80; we sort the union.
  const hf = async (filter) => {
    const p = new URLSearchParams({ filter, sort, direction: '-1', limit: '80' });
    if (q) p.set('search', q);
    try { const r = await fetch(`https://huggingface.co/api/models?${p}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12000) }); return r.ok ? await r.json() : []; } catch { return []; }
  };
  try {
    const [gguf, mlx] = await Promise.all([hf('gguf'), hf('mlx')]);
    const seen = new Map();
    for (const [fmt, list] of [['gguf', gguf], ['mlx', mlx]]) {
      for (const m of (Array.isArray(list) ? list : [])) {
        const id = m.id || m.modelId; if (!id || hfTooBig(id)) continue;
        const prev = seen.get(id);
        if (prev) { if (prev.format !== fmt) prev.format = 'gguf+mlx'; continue; }
        seen.set(id, {
          id, format: fmt,
          downloads: m.downloads || 0, likes: m.likes || 0, trending: m.trendingScore || 0,
          task: m.pipeline_tag || '',
          tags: (m.tags || []).filter((t) => !t.includes(':') && !/^(gguf|mlx)$/i.test(t)).slice(0, 5),
          updated: m.lastModified || m.createdAt || null,
        });
      }
    }
    const key = { trendingScore: 'trending', downloads: 'downloads', likes: 'likes', lastModified: 'updated' }[sort];
    let models = [...seen.values()];
    if (key === 'updated') models.sort((a, b) => new Date(b.updated || 0) - new Date(a.updated || 0));
    else models.sort((a, b) => (b[key] || 0) - (a[key] || 0));
    models = models.slice(0, 120);
    if (models.length) hfSearchCache.set(cacheKey, models);   // don't cache an empty answer (likely an HF hiccup)
    res.json({ models });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/lab/hf-model?id= — one model's detail card: params, available GGUF
// quants, description (README), downloads/likes/tags. For the model-card popup.
router.get('/hf-model', async (req, res) => {
  const id = String(req.query.id || '').trim();
  if (!id) return res.status(400).json({ error: 'id required' });
  const cachedCard = hfModelCache.get(id);
  if (cachedCard) return res.json(cachedCard);
  try {
    const r = await fetch(`https://huggingface.co/api/models/${id}`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(12000) });   // raw id (slash must stay) + browser UA
    if (!r.ok) throw new Error(`hf ${r.status}`);
    const m = await r.json();
    const ggufs = (m.siblings || []).map((s) => s.rfilename).filter((f) => /\.gguf$/i.test(f));
    const quantOf = (f) => {
      const mm = f.match(/(?:^|[.\-_/])((?:IQ|Q)\d+[A-Z0-9_]*|F16|BF16|F32)\.gguf$/i);
      return mm ? mm[1].toUpperCase() : null;
    };
    const quants = [...new Set(ggufs.map(quantOf).filter(Boolean))];

    // The repo's file tree (paths + sizes) — the base /api/models response has no sizes. Fetched ONCE
    // and reused by both the GGUF "files and versions" list and the MLX quant grouping below (2026-09-05:
    // MLX repos used to fetch the identical tree a second time).
    let tree = [];
    try {
      const tr = await fetch(`https://huggingface.co/api/models/${id}/tree/main?recursive=true`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      if (tr.ok) { const tj = await tr.json(); tree = Array.isArray(tj) ? tj : []; }
    } catch { /* sizes optional */ }

    // File sizes per quant (for a real "files and versions" list).
    let files = [];
    if (tree.length) {
      const bySize = new Map(tree.filter((t) => /\.gguf$/i.test(t.path)).map((t) => [t.path, t.size || 0]));
      const byQuant = new Map();
      for (const f of ggufs) {
        const q = quantOf(f); if (!q) continue;
        const cur = byQuant.get(q) || { quant: q, files: 0, bytes: 0 };
        cur.files += 1; cur.bytes += bySize.get(f) || 0;
        byQuant.set(q, cur);
      }
      files = [...byQuant.values()].sort((a, b) => a.bytes - b.bytes);
    }

    // MLX repos (Apple silicon) ship .safetensors, not .gguf — surface a single size entry so the card is
    // useful for the MLX models the gguf-only view used to hide. Some ship SEVERAL quants as subfolders
    // (2-bit/, 4-bit/, …): those become mlxQuants so the card can offer a picker — downloading the whole
    // repo blind pulls every quant at once (a 27B that way is ~94 GB).
    const isMlx = /(^|[-_/])mlx($|[-_])/i.test(id) || (m.tags || []).some((t) => /^mlx$/i.test(t)) || /mlx/i.test(m.library_name || '');
    let mlxQuants = [];
    if (!files.length && isMlx && tree.length) {
      try {
        const st = tree.filter((t) => /\.(safetensors|npz)$/i.test(t.path));
        const bytes = st.reduce((a, t) => a + (t.size || 0), 0);
        if (bytes) files = [{ quant: 'MLX', files: st.length, bytes }];
        // group weights by top-level folder; ''=repo root. >1 group → a multi-quant repo.
        const groups = new Map();
        for (const t of st) {
          const dir = t.path.includes('/') ? t.path.split('/')[0] : '';
          const g = groups.get(dir) || { files: 0, bytes: 0 };
          g.files += 1; g.bytes += t.size || 0;
          groups.set(dir, g);
        }
        if (groups.size > 1) {
          // label the root by its config.json quantization (it duplicates one of the subfolders)
          let rootLabel = 'default';
          if (groups.has('')) {
            try {
              const cr = await fetch(`https://huggingface.co/${id}/raw/main/config.json`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
              if (cr.ok) { const cj = await cr.json(); const bits = cj.quantization?.bits || cj.quantization_config?.bits; if (bits) rootLabel = `${bits}-bit`; }
            } catch { /* label optional */ }
          }
          mlxQuants = [...groups.entries()]
            .map(([dir, g]) => ({ quant: dir === '' ? `${rootLabel} · root` : dir, variant: dir === '' ? 'root' : dir, files: g.files, bytes: g.bytes }))
            .sort((a, b) => a.bytes - b.bytes);
        }
      } catch { /* mlx size optional */ }
    }

    let readme = '';
    try {
      const rr = await fetch(`https://huggingface.co/${id}/raw/main/README.md`, { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(8000) });
      if (rr.ok) readme = (await rr.text()).replace(/^---[\s\S]*?---\s*/, '').replace(/<[^>]+>/g, '').replace(/[#>*`_|]/g, '').replace(/\!\[[^\]]*\]\([^)]*\)/g, '').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\n{2,}/g, '\n').trim().slice(0, 700);
    } catch { /* README optional */ }
    const author = (m.id || id).includes('/') ? (m.id || id).split('/')[0] : null;
    const card = {
      id: m.id, author, downloads: m.downloads || 0, likes: m.likes || 0, task: m.pipeline_tag || '',
      library: m.library_name || (ggufs.length ? 'gguf' : (isMlx ? 'mlx' : null)),
      format: ggufs.length ? (isMlx ? 'gguf+mlx' : 'gguf') : (isMlx ? 'mlx' : null),
      license: (m.tags || []).find((t) => t.startsWith('license:'))?.slice(8) || m.cardData?.license || null,
      lastModified: m.lastModified || null,
      tags: (m.tags || []).filter((t) => !t.includes(':') && !/^(gguf|mlx)$/i.test(t)).slice(0, 10),
      params: m.safetensors?.total || null, quants, files, mlxQuants, gguf_count: ggufs.length, mlx: isMlx, description: readme,
    };
    hfModelCache.set(id, card);
    res.json(card);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// --- MLX models (Apple silicon) — Ollama can't run them, so each Mac runs an mlx_lm.server. The MLX routes
// (/mlx-pull, /mlx-pull-status, /mlx-unload) live in the RELAY_ROUTES table below — they proxy through the
// mini relay, which drives the mini's server locally + the MBP's over SSH/LAN. (/mlx-list removed
// 2026-09-05 — no caller; /models already merges the relay's mlx-installed list.) ---

// GET /api/lab/downloads — active (+ just-finished) model downloads per host, both GGUF (Ollama) and MLX,
// for the live "downloading…" line in the model picker dropdowns. Also a section of /state.
async function buildDownloads() {
  const out = {};
  for (const j of activePulls.values()) { (out[j.host] = out[j.host] || []).push({ model: j.model, kind: 'gguf', pct: j.pct, status: j.status, done: j.done, error: j.error }); }
  try {
    const mx = await relayJson('/mlx-active', 6000);
    for (const d of (mx.downloads || [])) { (out[d.host] = out[d.host] || []).push({ model: d.repo, kind: 'mlx', pct: null, status: d.status, done: d.status === 'done', error: d.status === 'error' ? d.error : null }); }
  } catch { /* mlx best-effort */ }
  return out;
}
router.get('/downloads', async (_req, res) => { res.json({ downloads: await buildDownloads() }); });

// GET /api/lab/state — ONE snapshot for the Lab's idle poll (2026-09-05). The Lab used to run four
// independent pollers (rig-requests @3s, downloads @5s, adam-ops @5s AND @20s, rig-session @10s ≈ 1 req/s
// per open tab, each one a VPS→Postgres or VPS→mini-relay round-trip) — now it polls just this, every 10s.
// Each section is built by the same helper its standalone route uses (those routes stay for on-demand
// calls). A failing section degrades to its empty shape rather than failing the whole snapshot.
router.get('/state', async (_req, res) => {
  const [rigPending, rigSession, downloads, adamOps] = await Promise.all([
    rigGate.pending().catch(() => []),
    rigGate.sessionStatus().catch(() => ({ active: false })),
    buildDownloads(),
    readAdamOps().catch(() => null),
  ]);
  res.json({ rigPending, rigSession, downloads, adamOps, ts: Date.now() });
});

// POST /api/lab/unload { host, model } — evict a model from a host's Ollama (frees
// RAM) via keep_alive:0. Doesn't delete it from disk.
router.post('/unload', async (req, res) => {
  const { host = 'mini', model } = req.body || {};
  if (!model) return res.status(400).json({ error: 'model required' });
  try {
    await fetch(`${baseFor(host)}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model, keep_alive: 0 }), signal: AbortSignal.timeout(8000) });
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/lab/mlx-unload { host } — see RELAY_ROUTES below (mlx_lm.server has no eviction API, so the
// relay restarts its launchd job; forced so an explicit tap frees RAM even if the relay lost track).

// POST /api/lab/unload-all { keep?: [{host,model}], keepAdam? } — evict EVERYTHING loaded on both Macs
// (Ollama via keep_alive:0, MLX via a server restart) so the next model gets the whole machine. Born of
// 2026-08-20: leftover residents crashed a freshly-downloaded model. `keep` spares what the user is about
// to talk to; `keepAdam` spares his current v11 lobes. Always spared: his pinned talker on the mini (the
// watchdog re-warms it inside a minute, so evicting it only fakes free RAM) and — during a LIVE Gears
// session — his pinned game brains (a mid-match eviction would stall every tick on a cold reload).
router.post('/unload-all', async (req, res) => {
  const { looksMlx } = require('../../adam/mlx');
  const keepPairs = (Array.isArray(req.body?.keep) ? req.body.keep : []).filter((k) => k && HOSTS[k.host] && k.model);
  try { keepPairs.push({ host: 'mini', model: require('../../adam/config').ARTICULATE_MODEL }); } catch { /* config unavailable → skip */ }
  if (req.body?.keepAdam) {
    try {
      const ops = require('../../adam/ops');
      for (const m of [ops.modelFor('v11_frontal', process.env.ADAM_V11_FRONTAL_MODEL || 'qwen3.6:35b'),
                       ops.modelFor('v11_temporal', process.env.ADAM_V11_TEMPORAL_MODEL || 'gemma4:e4b')]) {
        if (m) for (const h of Object.keys(HOSTS)) keepPairs.push({ host: h, model: m });   // either lobe can live on either Mac
      }
    } catch { /* ops unavailable → skip */ }
  }
  // The Gears bridge lives on the MINI (these routes relay to it) — an in-process require here on the
  // VPS would always say "not playing". Cheap dedicated relay probe; unreachable relay → assume idle.
  let gearsLive = false;
  try { gearsLive = !!(await relayJson('/gears-playing', 4000)).playing; } catch { /* relay down → best-effort */ }
  if (gearsLive) {
    try {
      for (const { model, url } of Object.values(require('../../adam/gears-models'))) {
        keepPairs.push({ host: /localhost|127\.0\.0\.1/.test(url || '') ? 'mini' : 'mbp', model });
      }
    } catch { /* keep list stays as-is */ }
  }
  const keep = new Set(keepPairs.map((k) => `${k.host}:${k.model}`));
  const unloaded = [], errors = [];
  await Promise.all(Object.entries(HOSTS).map(async ([host, base]) => {
    try {
      const pr = await fetch(`${base}/api/ps`, { signal: AbortSignal.timeout(5000) });
      const live = (await pr.json()).models?.map((m) => m.name) || [];
      await Promise.all(live.map(async (m) => {
        if (keep.has(`${host}:${m}`)) return;
        try {
          await fetch(`${base}/api/generate`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: m, keep_alive: 0 }), signal: AbortSignal.timeout(20000) });
          unloaded.push({ host, model: m, engine: 'ollama' });
        } catch (e) { errors.push(`${host}/${m}: ${e.message}`); }
      }));
    } catch { /* host offline → nothing resident to free */ }
    // MLX: only when we're not keeping an MLX model on this host (a restart evicts its ONE resident model)
    if (!keepPairs.some((k) => k.host === host && looksMlx(k.model))) {
      try {
        const j = await relayJson(`/mlx-unload?host=${encodeURIComponent(host)}`, 30000);
        if (j.restarted) unloaded.push({ host, model: j.was || '(mlx)', engine: 'mlx' });
      } catch { /* relay/host offline → best-effort */ }
    }
  }));
  res.json({ ok: true, unloaded, errors, gearsLive });
});

// POST /api/lab/delete-model { host, model } — remove a model from disk on a
// host's Ollama (frees storage). Unlike /unload, this is DESTRUCTIVE — the
// model has to be re-pulled to use again.
router.post('/delete-model', async (req, res) => {
  // host required — this is destructive, so a silent 'mini' fallback would delete off the WRONG Mac.
  const { host, model } = req.body || {};
  if (!model) return res.status(400).json({ error: 'model required' });
  if (!host || !HOSTS[host]) return res.status(400).json({ error: `host must be one of ${Object.keys(HOSTS).join(' | ')}` });
  try {
    const r = await fetch(`${baseFor(host)}/api/delete`, { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model }), signal: AbortSignal.timeout(15000) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); return res.status(r.status).json({ error: j.error || `delete failed (${r.status})` }); }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/lab/pull (SSE) — pull a model into a host's Ollama, streaming progress.
// `model` is an Ollama library name (llama3.3) OR a HuggingFace GGUF (hf.co/user/repo:Q4_K_M).
// POST /api/lab/pull { host, model } — kick off a pull as a detached background
// job (not tied to this request/connection) and return immediately. The client
// polls /pull-status (or /pull-active) for progress — closing the Lab, the tab,
// or the PWA no longer stops the download.
router.post('/pull', (req, res) => {
  const { host = 'mini', model } = req.body || {};
  const name = String(model || '').trim();
  if (!name) return res.status(400).json({ error: 'model name required' });
  const job = startPullJob(host, name);
  res.json({ ok: true, host, model: name, status: job.status, pct: job.pct, done: job.done, error: job.error });
});

const jobView = (j) => ({ host: j.host, model: j.model, status: j.status, pct: j.pct, done: j.done, error: j.error, startedAt: j.startedAt });

// GET /api/lab/pull-status?host=&model= — poll one job's progress.
router.get('/pull-status', (req, res) => {
  const { host = 'mini', model = '' } = req.query || {};
  const job = activePulls.get(pullKey(host, String(model)));
  if (!job) return res.json({ found: false });
  res.json({ found: true, ...jobView(job) });
});

// GET /api/lab/pull-active — every job still running or finished in the last
// 10 min, so reopening the Lab surfaces in-flight/just-finished downloads
// without the client needing to already know which host+model to ask about.
router.get('/pull-active', (_req, res) => {
  res.json({ pulls: [...activePulls.values()].map(jobView) });
});

// POST /api/lab/pull-cancel { host, model } — abort the backend's own fetch to
// Ollama, which stops the download (Ollama has no separate cancel endpoint —
// the pull is driven by the connection that requested it).
router.post('/pull-cancel', (req, res) => {
  const { host = 'mini', model } = req.body || {};
  const job = activePulls.get(pullKey(host, String(model || '')));
  if (!job || job.done || job.error) return res.json({ ok: false, error: 'no active pull' });
  job.abort.abort();
  res.json({ ok: true });
});

// GET /api/lab/gen-models — the image/video generation models (the gen playground
// picker). These are ComfyUI models, not Ollama — a separate source in the Lab.
router.get('/gen-models', (_req, res) => {
  const reg = require('../../adam/gen-registry');
  res.json({ image: reg.IMAGE, video: reg.VIDEO });
});

// --- Rig (RTX 5070 Ti) gen-model downloads ------------------------------------
// The rig is reachable only from the mini, so all four endpoints proxy to the mini
// relay (over the reverse tunnel) which runs `ssh winrig` to curl models straight
// onto the rig's E:\ComfyUI\models. Same relay the host-info download-confirm uses.
const relayBase = () => (process.env.ADAM_SEARCH_PROXY || '').replace(/\/search$/, '') || 'http://127.0.0.1:8787';
async function relayJson(path, timeoutMs = 22000) {
  const r = await fetch(`${relayBase()}${path}`, { signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({}));
  if (j && j.error) throw new Error(j.error);        // surface the rig's own message
  if (!r.ok) throw new Error(`relay ${r.status}`);
  return j;
}
async function relayPost(path, body, timeoutMs = 300000) {
  const r = await fetch(`${relayBase()}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({}));
  if (j && j.error) throw new Error(j.error);
  if (!r.ok) throw new Error(`relay ${r.status}`);
  return j;
}

// ── Table-driven relay proxies (2026-09-05) ──────────────────────────────────
// ~20 routes here were the same five lines each: build a relay path from the request, relayJson() it
// with a timeout, res.json the answer, and on failure either 502/400 or a soft-fail body. One table
// keeps each route's EXACT path/method/query mapping/timeout/failure shape, in one place.
//   [method, path, relayPath, timeoutMs, onError]
//   relayPath  — a string, or (req) => string. Throw bad('msg') from it to answer 400 before relaying.
//   onError    — a number = HTTP status for { error } (default 502), or (e) => body for a 200 soft-fail
//                (the Gears terminal + rig panel render "offline" from those instead of an error).
const bad = (msg) => Object.assign(new Error(msg), { status: 400 });
const hostRequired = (host) => { if (!host || !HOSTS[host]) throw bad(`host must be one of ${Object.keys(HOSTS).join(' | ')}`); return host; };
const enc = encodeURIComponent;
const RELAY_ROUTES = [
  // ── MLX (mlx_lm.server on each Mac) ──
  // POST { host, repo, variant? } — download an HF MLX repo onto a Mac (background). host required — never
  // silently pull onto the mini (see /chat). variant (a quant subfolder like "6-bit", or "root") narrows multi-quant repos.
  ['post', '/mlx-pull', (req) => { const { host, repo, variant } = req.body || {}; if (!repo) throw bad('repo required'); hostRequired(host); return `/mlx-pull?host=${enc(host)}&repo=${enc(repo)}${variant ? `&variant=${enc(variant)}` : ''}`; }, 22000, 500],
  // GET ?host=&repo=&variant=
  ['get', '/mlx-pull-status', (req) => `/mlx-pull-status?host=${enc(req.query.host || 'mini')}&repo=${enc(req.query.repo || '')}${req.query.variant ? `&variant=${enc(req.query.variant)}` : ''}`, 22000, 500],
  // POST { host } — free a Mac's MLX memory (server restart; forced).
  ['post', '/mlx-unload', (req) => `/mlx-unload?host=${enc(hostRequired((req.body || {}).host))}&force=1`, 30000, 500],
  // ── Rig (RTX 5070 Ti) gen-model downloads — the rig is reachable only from the mini; the relay runs
  // `ssh winrig` to curl models straight onto E:\ComfyUI\models. ──
  ['get', '/rig-catalog', '/rig-catalog', 22000],                                                       // curated one-click gen models + folder allowlist
  ['get', '/rig-models', '/rig-models', 22000, (e) => ({ models: {}, diskFreeGB: null, offline: true, error: e.message })],   // installed + E: free (offline if asleep)
  ['get', '/rig-downloads', '/rig-downloads', 12000, (e) => ({ jobs: [], error: e.message })],          // live download progress (in-memory on the mini)
  // POST { catalog } | { url, folder, name } — start download(s)
  ['post', '/rig-download', (req) => { const { catalog, url, folder, name } = req.body || {}; return `/rig-download?${catalog ? `catalog=${enc(catalog)}` : `url=${enc(url || '')}&folder=${enc(folder || '')}&name=${enc(name || '')}`}`; }, 22000, 400],
  ['post', '/rig-cancel', (req) => `/rig-cancel?id=${enc((req.body || {}).id || '')}`, 22000],          // stop an in-flight download
  // (rig-gpu / rig-reserve / rig-release removed 2026-09-05 — no frontend caller; Adam's gen path checks
  //  the reservation via adam/rig-status.js (the ~/.rig-reserved lock file), not through here.)
  // ── Gears of War control (proxied to the mini's adam/gears.js) ──
  ['get', '/gears/status', (req) => `/gears-status?target=${enc(req.query.target || 'rig')}`, 12000, (e) => ({ gameUp: false, playing: false, offline: true, note: e.message })],   // soft-fail → "game not running"
  // POST { text, rating: 1|-1, t? } — rate a trash-talk line; loved lines steer future quips, hated ones get filtered
  ['post', '/gears/rate', (req) => { const b = req.body || {}; if (!b.text || !String(b.text).trim()) throw bad('text required'); return `/gears-rate?text=${enc(String(b.text).slice(0, 160))}&rating=${b.rating === -1 || b.rating === '-1' ? -1 : 1}${b.t ? `&t=${enc(b.t)}` : ''}`; }, 12000],
  ['get', '/gears/ratings', '/gears-ratings', 12000, () => ({ ratings: [] })],                          // the owner's taste profile
  ['post', '/gears/cmd', (req) => { const b = req.body || {}; return `/gears-cmd?cmd=${enc(b.cmd || '')}&target=${enc(b.target || 'rig')}`; }, 65000],   // one raw WarAgent command
  // POST { mode, model?, host?, target? } — start Adam's autonomous play in a role
  ['post', '/gears/play', (req) => { const b = req.body || {}; const qs = new URLSearchParams({ mode: b.mode || 'squad', target: b.target || 'rig' }); if (b.model) qs.set('model', b.model); if (b.host) qs.set('host', b.host); return `/gears-play?${qs}`; }, 30000],
  ['post', '/gears/stop', '/gears-stop', 22000],
  ['post', '/gears/launch', (req) => `/gears-launch?target=${enc((req.body || {}).target || 'rig')}`, 25000],   // cold-start Redux + WarAgent (rig | ally)
  ['get', '/gears/thoughts', (req) => `/gears-thoughts?n=${enc(req.query.n || '40')}`, 10000, (e) => ({ thoughts: [], error: e.message })],   // per-tick reasoning
  ['get', '/gears/notes', (req) => `/gears-notes?n=${enc(req.query.n || '12')}`, 10000, (e) => ({ notes: [], error: e.message })],           // accumulated lessons
  ['post', '/gears/reflect', '/gears-reflect', 90000],                                                   // runs the reflection LLM
  ['get', '/gears/ai', '/gears-ai', 30000],                                                              // bot AI knobs (WarAI.ini)
  // POST { preset } or { settings, scope } — retune the bots (pristine-backed; takes effect on relaunch)
  ['post', '/gears/ai', (req) => { const b = req.body || {}; const qs = new URLSearchParams(); if (b.preset) qs.set('preset', b.preset); if (b.settings) qs.set('settings', JSON.stringify(b.settings)); if (b.scope) qs.set('scope', b.scope); return `/gears-ai-set?${qs}`; }, 45000],
  // ── Lab terminal (pi ptys on the mini; the ws itself is /api/lab/term via ws/term-proxy.js) ──
  ['get', '/term-sessions', '/term-sessions', 12000, (e) => ({ sessions: [], error: e.message })],
  ['post', '/term-kill', (req) => `/term-kill?s=${enc((req.body || {}).s || '')}`, 12000],
  // Fast-path hostname for the terminal ws (cloudflared on the mini); null → browser uses this VPS proxy.
  ['get', '/term-host', '/term-host', 8000, () => ({ host: null })],
  // Past pi conversations in the lab workspace, for the session picker.
  ['get', '/term-history', '/term-history', 12000, (e) => ({ sessions: [], error: e.message })],
];

// The terminal ws authenticates with a SHORT-LIVED ticket, not the session
// token: ws auth rides in the URL (?t=), URLs traverse Cloudflare and can be
// logged, and a 120s scope-limited ticket bounds that exposure. This route is
// behind the router-wide admin gate, so only an admin can mint one.
router.get('/term-access', async (req, res) => {
  let host = null;
  try { host = (await relayJson('/term-host', 8000)).host || null; } catch { /* relay down → proxy route only */ }
  const ticket = require('jsonwebtoken').sign({ userId: req.user.userId, scope: 'term' }, process.env.JWT_SECRET, { expiresIn: '120s' });
  res.json({ host, ticket });
});
function proxy(method, routePath, relayPath, timeoutMs, onError = 502) {
  router[method](routePath, async (req, res) => {
    let target;
    try { target = typeof relayPath === 'function' ? relayPath(req) : relayPath; }
    catch (e) { return res.status(e.status || 400).json({ error: e.message }); }
    try { res.json(await relayJson(target, timeoutMs)); }
    catch (e) {
      if (typeof onError === 'function') return res.json(onError(e));
      res.status(onError).json({ error: e.message });
    }
  });
}
for (const r of RELAY_ROUTES) proxy(...r);

// Rig ACCESS gate (distinct from the relay's rig-reserve — that's a busy/free toggle;
// this is the owner's actual Yes/No permission, asked fresh every time Adam
// wants to touch the rig at all: generation, or the rig coding faculty). The
// gate lives directly in Postgres (adam/rig-gate.js) — reachable straight from
// this backend process, no relay needed — so it works the same whether the
// request came from a real DM (the mini) or the Lab (this process).
const rigGate = require('../../adam/rig-gate');
router.get('/rig-requests', async (_req, res) => {
  try { res.json({ pending: await rigGate.pending() }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/rig-requests/:id/respond', async (req, res) => {
  try {
    const approve = !!(req.body || {}).approve;
    const ok = await rigGate.respond(req.params.id, approve);
    res.json({ ok });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Building session — a deliberate, explicit exception to "ask every single
// time," for extended coding work (see rig-gate.js for the scoping rules:
// currently only the 'code' scope is ever offered from the UI, so a session
// never silently covers generation).
router.get('/rig-session', async (_req, res) => {
  try { res.json(await rigGate.sessionStatus()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/rig-session/start', async (req, res) => {
  try { res.json(await rigGate.startSession((req.body || {}).minutes, (req.body || {}).scope || 'code')); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
router.post('/rig-session/end', async (_req, res) => {
  try { res.json(await rigGate.endSession()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// POST /api/lab/gen (SSE) — render an image/video with a CHOSEN gen model on the
// MBP's ComfyUI (over the 8188 tunnel). Emits {full} progress then
// {done, media:[{url}]} — the SAME event shape the chat stream uses, so the Lab
// renders the result as a media message with no special client handling.
router.post('/gen', async (req, res) => {
  const { kind = 'image', model, prompt } = req.body || {};
  if (!prompt || !String(prompt).trim()) return res.status(400).json({ error: 'prompt required' });
  sseHead(res);
  const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* client gone */ } };
  const keepalive = setInterval(() => { try { res.write(': ka\n\n'); } catch {} }, 15000);
  try {
    const comfy = require('../../adam/comfy');
    const images = require('../../adam/images');
    send({ full: kind === 'video' ? '🎬 rendering video… (this can take a few minutes)' : '🖼 rendering…' });
    const buf = kind === 'video' ? await comfy.generateVideo(String(prompt), { model }) : await comfy.generate(String(prompt), { model });
    const stored = kind === 'video' ? await images.storeVideo(buf) : await images.storeImage(buf);
    send({ done: true, text: '', media: [{ url: stored.url }] });
  } catch (e) { send({ error: e.message }); }
  finally { clearInterval(keepalive); res.end(); }
});

// GET /api/lab/model-settings — per-model behavior toggles { model: {think,tools} }.
router.get('/model-settings', async (_req, res) => {
  try {
    const r = await query('SELECT model, think, tools FROM model_settings');
    const settings = {}; for (const row of r.rows) settings[row.model] = { think: row.think, tools: row.tools };
    res.json({ settings });
  } catch (e) { res.json({ settings: {}, error: e.message }); }
});

// POST /api/lab/model-settings { model, think, tools } — set a model's toggles.
// think: true|false|null (null = model's own default). tools: true|false. Applied
// in llm.js (Adam's lobes) and honored by the Lab raw chat.
router.post('/model-settings', async (req, res) => {
  const model = String(req.body?.model || '').trim();
  if (!model) return res.status(400).json({ error: 'model required' });
  const think = (req.body?.think === null || req.body?.think === undefined) ? null : !!req.body.think;
  const tools = req.body?.tools === undefined ? true : !!req.body.tools;
  try {
    await query('INSERT INTO model_settings (model, think, tools) VALUES ($1,$2,$3) ON CONFLICT (model) DO UPDATE SET think = $2, tools = $3, updated_at = NOW()', [model, think, tools]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/lab/model-aliases — custom display names { model: name } for the Lab.
router.get('/model-aliases', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const r = await query('SELECT model, name FROM model_aliases');
    const aliases = {}; for (const row of r.rows) aliases[row.model] = row.name;
    res.json({ aliases });
  } catch (e) { res.json({ aliases: {}, error: e.message }); }
});

// POST /api/lab/model-alias { key, name } — set (name) or clear (name null/'') a
// model's Lab display name. Display-only; doesn't affect the real Ollama name.
router.post('/model-alias', async (req, res) => {
  const key = String(req.body?.key || '').trim().toLowerCase();
  const name = req.body?.name ? String(req.body.name).slice(0, 80).trim() : null;
  if (!key) return res.status(400).json({ error: 'key required' });
  try {
    if (name) await query('INSERT INTO model_aliases (model, name) VALUES ($1,$2) ON CONFLICT (model) DO UPDATE SET name = $2, updated_at = NOW()', [key, name]);
    else await query('DELETE FROM model_aliases WHERE model = $1', [key]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/lab/model-logos — the custom brand logos { key: url } (override badges).
router.get('/model-logos', async (_req, res) => {
  res.set('Cache-Control', 'no-store');   // logos change live — never let a browser cache an empty/old map
  try {
    const r = await query('SELECT logo_key, url FROM model_logos');
    const logos = {}; for (const row of r.rows) logos[row.logo_key] = row.url;
    res.json({ logos });
  } catch (e) { res.json({ logos: {}, error: e.message }); }
});

// POST /api/lab/model-logo { key, url } — set a brand's custom logo (frontend has
// already cropped-to-square + uploaded to R2), or clear it (url null/'' → badge).
router.post('/model-logo', async (req, res) => {
  const key = String(req.body?.key || '').trim().toLowerCase().replace(/[^a-z0-9_.:-]/g, '');
  const url = req.body?.url ? String(req.body.url).slice(0, 500) : null;
  if (!key) return res.status(400).json({ error: 'key required' });
  try {
    if (url) await query('INSERT INTO model_logos (logo_key, url) VALUES ($1,$2) ON CONFLICT (logo_key) DO UPDATE SET url = $2, updated_at = NOW()', [key, url]);
    else await query('DELETE FROM model_logos WHERE logo_key = $1', [key]);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// ── Adam Code Faculty — code actions log, diff, deploy ──────────────────────

// GET /api/lab/code-actions — recent write/deploy/check actions by Adam.
router.get('/code-actions', async (_req, res) => {
  try {
    const r = await query(
      `SELECT id, created_at, action, file_path, reason, outcome, backed_up_to, status, target
       FROM adam_code_actions ORDER BY created_at DESC LIMIT 30`,
    );
    res.json({ actions: r.rows });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// GET /api/lab/code-diff?path=... — git diff of a repo-relative file path.
router.get('/code-diff', async (req, res) => {
  const relPath = String(req.query.path || '').trim();
  if (!relPath) return res.status(400).json({ error: 'path required' });
  const abs = path.resolve(OBI_ROOT, path.normalize(relPath).replace(/^(\.\.[/\\])+/, ''));
  if (!abs.startsWith(OBI_ROOT + path.sep)) return res.status(400).json({ error: 'path outside repo' });
  exec(`git diff -- ${JSON.stringify(path.relative(OBI_ROOT, abs))}`, { cwd: OBI_ROOT, timeout: 15000 }, (err, stdout, stderr) => {
    if (err && err.code > 1) return res.status(500).json({ error: stderr || err.message });
    res.json({ diff: stdout || '(no unstaged changes for this file)' });
  });
});

// POST /api/lab/deploy { target: 'web' | 'api' | 'staging' } — run deploy.sh.
// Streams stdout+stderr back line-by-line as SSE so the Lab can show live output.
router.post('/deploy', (req, res) => {
  const allowed = ['web', 'api', 'staging'];
  const target = String(req.body?.target || '').trim();
  if (!allowed.includes(target)) return res.status(400).json({ error: `target must be one of: ${allowed.join(', ')}` });

  res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('X-Accel-Buffering', 'no');

  const child = exec(`./deploy.sh ${target}`, { cwd: OBI_ROOT, timeout: 360000, maxBuffer: 2 * 1024 * 1024 });

  const emit = (line) => res.write(`data: ${JSON.stringify({ line })}\n\n`);
  child.stdout?.on('data', (d) => String(d).split('\n').filter(Boolean).forEach(emit));
  child.stderr?.on('data', (d) => String(d).split('\n').filter(Boolean).forEach(emit));
  child.on('close', (code) => {
    res.write(`data: ${JSON.stringify({ done: true, ok: code === 0, code })}\n\n`);
    res.end();
  });
});

// (AdamCode Lab routes removed 2026-09-05 — the Code tab is retired; coding lives in pi via ~/.pi/agent/extensions/adam.ts,
//  and Adam's own delegated coder is the `code_project` tool → adam/picode.js.)

module.exports = router;
