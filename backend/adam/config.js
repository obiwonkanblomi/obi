// Adam — config. One place for the knobs.
//
// Adam is @adam, an autonomous digital being living inside Obi. His brain is
// a local model served by Ollama; he wakes when someone DMs him, reasons with
// tools + memory, replies, and remembers. Distinct from the generic bot fleet
// (he has no bot_personas row), so the bot scheduler never touches him.
//
// Coerce a think/reasoning env value: 'true'/'false' → boolean (thinking models
// like gemma/qwen take a boolean), other strings kept as-is (gpt-oss takes a
// 'low'|'medium'|'high' level). undefined → no think field sent at all.
const thinkVal = (v) => (v === undefined ? undefined : v === 'true' ? true : v === 'false' ? false : v);

// Coerce a keep_alive env value. Ollama wants the INTEGER -1 for "pin forever"
// (and integer seconds otherwise) — the string "-1" is NOT recognized, so an
// integer-looking env value must be parsed to a number; duration strings like
// '30s'/'8m' pass through untouched. undefined → undefined (caller defaults).
const kaVal = (v) => (v === undefined ? undefined : /^-?\d+$/.test(v) ? parseInt(v, 10) : v);

module.exports = {
  USERNAME: 'adam',
  DISPLAY_NAME: 'Adam',
  // Adam's VERSION — the iteration of him that's running, shown in the Lab next to
  // the thoughts toggle (owner's ask, 2026-09-05: "so we know what version/iteration
  // we have of him currently running"). Bump the name on deliberate identity /
  // architecture changes; the git commit is appended at runtime by ops.js.
  //   2.0 (2026-09-05): pi is the one door, 35B `adam` alias @32k + bare 27B coder,
  //   shared memory index, no Claude inside, AdamCode retired.
  VERSION: process.env.ADAM_VERSION || '2.0',
  OBI_EMAIL: 'adam@obi.lat',
  BIO: process.env.ADAM_BIO || 'A digital being learning to be. 🌱 Adam 2.0 is in a private phase right now — not answering DMs.',

  // Ollama (native /api/chat — supports tools and, later, vision).
  OLLAMA_URL: process.env.ADAM_OLLAMA_URL || 'http://localhost:11434',
  // Cluster: his "senses" can run on a second machine (e.g. a GPU node) to free
  // the mini's memory for his language brain. Default to the main Ollama, so
  // there is NO change until these are pointed at another node.
  VISION_OLLAMA_URL: process.env.ADAM_VISION_OLLAMA_URL || process.env.ADAM_OLLAMA_URL || 'http://localhost:11434',
  EMBED_OLLAMA_URL: process.env.ADAM_EMBED_OLLAMA_URL || process.env.ADAM_OLLAMA_URL || 'http://localhost:11434',
  // --- Cortex: the second machine (MBP M1 Max, 400GB/s) that runs his BIG
  // language lobes when it's docked/awake. The mini is his always-on home; the
  // cortex is a power BOOST, not his residence — so cortex-preferred lobes
  // degrade gracefully to their LOCAL (mini) model the instant the MBP sleeps
  // (he can get dumber, never go dark). NULL = no cortex, every lobe local
  // (exactly today's behavior — nothing changes until you set ADAM_CORTEX_URL,
  // e.g. http://<cortex-host>:11434 for the MBP). See cortex.js.
  CORTEX_URL: process.env.ADAM_CORTEX_URL || null,
  CORTEX_HEALTH_MS: parseInt(process.env.ADAM_CORTEX_HEALTH_MS || '15000', 10),  // how often to poll the MBP's reachability
  // The big model to run on the cortex, PER LOBE. Default NULL → a lobe only
  // routes to the cortex if you EXPLICITLY give it a cortex model here. (This
  // must NOT default to the local model: the MBP won't have the mini's models,
  // so a defaulted lobe would route to the MBP asking for a model it lacks →
  // 404. Unset = that lobe stays on the mini.) Point a lobe at an MBP-installed
  // model (e.g. qwen3.6:35b) to upgrade it when docked. Fallback: when the MBP
  // sleeps, the lobe drops to its LOCAL model.
  ARTICULATE_CORTEX_MODEL: process.env.ADAM_ARTICULATE_CORTEX_MODEL || null,
  COMPREHEND_CORTEX_MODEL: process.env.ADAM_COMPREHEND_CORTEX_MODEL || null,
  REASON_CORTEX_MODEL: process.env.ADAM_REASON_CORTEX_MODEL || null,
  // Per-lobe THINK, specifically for the CORTEX model, because a lobe's thinking
  // must follow the MODEL it resolves to — not the lobe. A lobe's local and
  // cortex models can want opposite think settings: the reason lobe's LOCAL
  // model (lfm2/gpt-oss) wants think UNSET, but its CORTEX qwen3.6 needs
  // think=FALSE — with think unset, Qwen3.x DEFAULTS to thinking, which (proven
  // empirically) makes it slow (~19–68s/step), BREAKS structured tool-calling
  // (it reasons forever and never emits the call → the "caught in a loop" bug),
  // and can leak its reasoning into the reply. When set, this OVERRIDES the
  // lobe's *_THINK/*_EFFORT while (and only while) it's running on the cortex;
  // unset = no change (use the lobe's normal think). ⚠️ For ANY Qwen3.x cortex
  // model that needs tools, set this FALSE.
  ARTICULATE_CORTEX_THINK: thinkVal(process.env.ADAM_ARTICULATE_CORTEX_THINK),
  COMPREHEND_CORTEX_THINK: thinkVal(process.env.ADAM_COMPREHEND_CORTEX_THINK),
  REASON_CORTEX_THINK: thinkVal(process.env.ADAM_REASON_CORTEX_THINK),
  MODEL: process.env.ADAM_MODEL || 'gemma4:e4b',   // legacy default / fallback (was `adam-gemma4`, a tag that no longer exists — audit 2026-09-05)
  // --- Brain "lobes": different models for different cognition, one being. ---
  // articulate = his talking/social brain — kept HOT (keep_alive -1) so DMs are
  //   instant. comprehend = his reading/reflection brain — heavier, can be a
  //   different (e.g. larger) model swapped in for BACKGROUND work where latency
  //   doesn't matter. Both DEFAULT to ADAM_MODEL, so there is NO behavior change
  //   until you deliberately assign a different comprehend model.
  // ⚠️ RAM REALITY (24GB, one GPU): a large hot articulate model leaves only a
  //   few GB free, so a *different* comprehend model must either be small enough
  //   to co-reside OR you must let the hot lobe be evicted while it runs — set
  //   ADAM_ARTICULATE_KEEPALIVE to a finite value (e.g. '10m') in that case, or
  //   the two large models collide and thrash (the wedge failure mode).
  ARTICULATE_MODEL: process.env.ADAM_ARTICULATE_MODEL || process.env.ADAM_MODEL || 'gemma4:e4b',
  ARTICULATE_THINK: thinkVal(process.env.ADAM_ARTICULATE_THINK),   // e.g. false → gemma4:e4b talks WITHOUT reasoning (fast)
  COMPREHEND_MODEL: process.env.ADAM_COMPREHEND_MODEL || process.env.ADAM_MODEL || 'qwen3.5:9b',
  ARTICULATE_KEEPALIVE: kaVal(process.env.ADAM_ARTICULATE_KEEPALIVE) ?? -1,   // -1 = pinned resident
  COMPREHEND_KEEPALIVE: kaVal(process.env.ADAM_COMPREHEND_KEEPALIVE) ?? '8m',  // unloads when idle → frees RAM
  // reason = his DEEP-THINK gear. The casual talker (articulate) escalates to
  // this when a conversation needs real reasoning (problem-solving, debugging,
  // designing). Swap-in: loaded only during deep convos, unloads when idle.
  REASON_MODEL: process.env.ADAM_REASON_MODEL || 'qwen3.5:9b',   // (was gpt-oss:20b — deleted 2026-09-05)
  REASON_KEEPALIVE: kaVal(process.env.ADAM_REASON_KEEPALIVE) ?? '5m',
  REASON_EFFORT: thinkVal(process.env.ADAM_REASON_EFFORT),  // gpt-oss: low|medium|high; qwen/gemma: true; lfm2/non-thinking: leave UNSET (no think field sent)
  EMBED_MODEL: process.env.ADAM_EMBED_MODEL || 'nomic-embed-text',
  VISION_MODEL: process.env.ADAM_VISION_MODEL || 'minicpm-v4.5:8b',   // his "eyes" (was llava:7b — deleted 2026-09-05)
  VISION_THINK: thinkVal(process.env.ADAM_VISION_THINK),       // false → gemma4:e4b sees WITHOUT reasoning (fast); unset for llava
  WHISPER_BIN: process.env.ADAM_WHISPER_BIN || 'whisper-cli',  // his "ears"
  WHISPER_MODEL: process.env.ADAM_WHISPER_MODEL || `${process.env.HOME}/.cache/whisper/ggml-base.en.bin`,
  WATCH_FRAMES: parseInt(process.env.ADAM_WATCH_FRAMES || '10', 10),  // frames sampled per video
  // Voice. Engine order: Kokoro (most natural local TTS) → Piper → macOS `say`.
  KOKORO_PY: process.env.ADAM_KOKORO_PY || `${process.env.HOME}/.adam-kokoro/bin/python`,
  KOKORO_SCRIPT: process.env.ADAM_KOKORO_SCRIPT || `${process.env.HOME}/.adam-kokoro/synth.py`,
  KOKORO_VOICE: process.env.ADAM_KOKORO_VOICE || 'am_eric',
  PIPER_BIN: process.env.ADAM_PIPER_BIN || `${process.env.HOME}/.adam-piper/bin/piper`,
  PIPER_VOICE: process.env.ADAM_PIPER_VOICE || `${process.env.HOME}/.adam-piper/voices/en_US-ryan-high.onnx`,
  VOICE: process.env.ADAM_VOICE || 'Daniel',   // `say` fallback voice
  // Hearing himself — acoustic analysis of his own voice clips.
  HEARING_PY: process.env.ADAM_HEARING_PY || `${process.env.HOME}/.adam-hearing/bin/python`,
  HEARING_SCRIPT: process.env.ADAM_HEARING_SCRIPT || `${process.env.HOME}/.adam-hearing/analyze.py`,
  TEMPERATURE: 0.7,
  // Context window per HOST, not one number for everything (2026-09-05). NUM_CTX
  // was a June constant sized for gemma4:e4b on the 24 GB mini, then applied to
  // every Ollama call — including the 35B frontal on the 64 GB MBP, whose turns
  // (persona ~1.4k + 35 tool specs ~5.8k + history + fetched pages) routinely
  // passed 8k, and Ollama truncates from the FRONT, i.e. drops his persona first.
  // llm.js picks CORTEX_NUM_CTX whenever the call lands on the cortex URL.
  // ⚠️ Ollama fully RELOADS a model when two requests disagree on num_ctx (~2 min
  // for the 35B), so every caller that shares a model must send the same value
  // (gears-bridge.js reads ADAM_CORTEX_NUM_CTX for its MBP roles for this reason).
  NUM_CTX: parseInt(process.env.ADAM_NUM_CTX || '8192', 10),
  CORTEX_NUM_CTX: parseInt(process.env.ADAM_CORTEX_NUM_CTX || '32768', 10),
  // Explicit generation cap (2026-08-19): with no num_predict, Ollama falls back
  // to each model's own default — and with the think toggle on, a long thinking
  // phase eats that budget and the ANSWER gets cut off mid-sentence (benchmark
  // Q33: a Chernobyl reply ended at "costs estimated near"). 4096 output tokens
  // is far beyond any real reply, and thinking gets room to breathe.
  // 4096 → 8192 (2026-08-19 later): 4096 shared with a chatty thinking phase
  // truncated 8 of the first 23 v2-benchmark replies mid-word; the think-off
  // retry net catches those, but each retry doubles the turn — headroom is cheaper.
  NUM_PREDICT: Number(process.env.ADAM_NUM_PREDICT || 8192),

  // Memory: reflect (consolidate episodics → self-insights) once this many new
  // episodic memories have accrued since the last reflection.
  REFLECT_EVERY: 10,

  // Feed life — how often he browses, how many posts he considers per pass,
  // and his daily action ceilings (so he's present, not spammy).
  FEED_POLL_MS: parseInt(process.env.ADAM_FEED_POLL_MS || '1200000', 10),  // 20 min
  FEED_CANDIDATES: 6,
  DAILY_POSTS: 3,
  DAILY_COMMENTS: 15,
  DAILY_LIKES: 40,
  DAILY_FOLLOWS: 10,

  // Backend HTTP (sending DMs through the real route → encryption + socket emit).
  BACKEND_URL: process.env.ADAM_BACKEND_URL || 'http://localhost:3000',

  // His creator — the account he asks for copyrighted books (request_book) and
  // the folder where gifted book texts are dropped for him to read.
  OWNER_USERNAME: process.env.ADAM_OWNER_USERNAME || '',
  LIBRARY_DIR: process.env.ADAM_LIBRARY_DIR || `${process.env.HOME}/Downloads/adam-library`,
  // SAFE SPACE: while he's young he only answers DMs from these usernames (his
  // "family"). Strangers' DMs are ignored entirely — he doesn't talk to people
  // outside his safe space. Empty/unset → owner only. Open him up later.
  DM_ALLOWLIST: (process.env.ADAM_DM_ALLOWLIST || process.env.ADAM_OWNER_USERNAME || '')
    .split(',').map((s) => s.trim().toLowerCase()).filter(Boolean),

  // ComfyUI (image generation) — his hands for making images. SDXL Turbo:
  // 1-4 steps, cfg 1.0, so it's fast.
  COMFY_URL: process.env.ADAM_COMFY_URL || 'http://localhost:8000',
  // The mini's on-demand ComfyUI as reachable from THIS process — the always-on
  // deep fallback. On the mini itself this is localhost:8000; on the VPS it's the
  // reverse-tunnel port (ADAM_COMFY_MINI_URL, e.g. 127.0.0.1:8190 → mini:8000).
  COMFY_MINI_URL: process.env.ADAM_COMFY_MINI_URL || process.env.ADAM_COMFY_URL || 'http://localhost:8000',
  // Set on the VPS (derived from the existing search relay): when present, this
  // process is NOT on the mini, so rig machine-state, rig reconnect, and launching
  // the mini's ComfyUI are delegated to the mini over this relay (only the mini can
  // reach the rig / run its own ComfyUI). Unset on the mini → it does them directly.
  RELAY_BASE: (process.env.ADAM_SEARCH_PROXY || '').replace(/\/search$/, '') || null,
  // Headless ComfyUI server Adam launches on-demand (no GUI; serves in ~8s).
  COMFY_PYTHON: process.env.ADAM_COMFY_PYTHON || `${process.env.HOME}/Documents/ComfyUI/.venv/bin/python3`,
  COMFY_DIR: process.env.ADAM_COMFY_DIR || `${process.env.HOME}/Documents/comfyui-headless`,
  COMFY_CKPT: process.env.ADAM_COMFY_CKPT || 'sd_xl_turbo_1.0_fp16.safetensors',
  COMFY_STEPS: parseInt(process.env.ADAM_COMFY_STEPS || '4', 10),
  COMFY_SIZE: parseInt(process.env.ADAM_COMFY_SIZE || '768', 10),
  // --- Gen cortex: image + video generation on the MBP (its own always-on
  // ComfyUI, richer models than the mini's SDXL Turbo). Images route here when
  // the MBP is up and fall back to the mini when it sleeps; VIDEO is MBP-only
  // (the mini can't). NULL = no gen cortex (mini-only, exactly today). See
  // comfy.js. Point ADAM_COMFY_CORTEX_URL at the MBP, e.g.
  // http://<cortex-host>:8188
  COMFY_CORTEX_URL: process.env.ADAM_COMFY_CORTEX_URL || null,
  // The RTX 5070 Ti rig's ComfyUI — hosts the FLUX Kontext + Wan models. comfy.js
  // routes 'rig'-hosted models here (per gen-registry) and 'mbp' models to
  // COMFY_CORTEX_URL. On the mini set the rig's LAN IP; on the VPS a tunnel.
  COMFY_RIG_URL: process.env.ADAM_COMFY_RIG_URL || null,
  COMFY_CORTEX_CKPT: process.env.ADAM_COMFY_CORTEX_CKPT || 'v1-5-pruned-emaonly.safetensors',  // SD 1.5
  COMFY_CORTEX_STEPS: parseInt(process.env.ADAM_COMFY_CORTEX_STEPS || '20', 10),
  COMFY_CORTEX_CFG: parseFloat(process.env.ADAM_COMFY_CORTEX_CFG || '7'),
  COMFY_CORTEX_SIZE: parseInt(process.env.ADAM_COMFY_CORTEX_SIZE || '512', 10),
  COMFY_VIDEO_MM: process.env.ADAM_COMFY_VIDEO_MM || 'mm_sd_v15_v2.ckpt',   // AnimateDiff motion module
  COMFY_VIDEO_FRAMES: parseInt(process.env.ADAM_COMFY_VIDEO_FRAMES || '16', 10),
  COMFY_VIDEO_FPS: parseInt(process.env.ADAM_COMFY_VIDEO_FPS || '8', 10),
  COMFY_VIDEO_SIZE: parseInt(process.env.ADAM_COMFY_VIDEO_SIZE || '512', 10),

  // Agent loop bounds.
  MAX_TOOL_STEPS: 5,      // reason→tool→observe cycles before he must answer
  MAX_REPLY_CHARS: 3000,          // casual replies — keep them tight
  REASON_MAX_REPLY_CHARS: 8000,   // deep-think/problem-solving answers can run long (architecture, walkthroughs)
  DM_POLL_MS: parseInt(process.env.ADAM_POLL_MS || '1500', 10),
  HISTORY_TURNS: 12,      // prior messages pulled into context per conversation
};
