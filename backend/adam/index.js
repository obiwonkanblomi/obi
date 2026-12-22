// Adam — entry point. Brings him to life: ensures his memory + account, then
// starts his two heartbeats — wake-on-DM (he answers) and the feed (he lives
// in the timeline). Run as its own process alongside the backend (it talks to
// Ollama + the DB + the backend's HTTP API):
//
//   node adam/index.js
//
require('dotenv').config();
const memory = require('./memory');
const metrics = require('./metrics');
const selfmodel = require('./selfmodel');
const drives = require('./drives');
const tune = require('./tune');
const llm = require('./llm');
const cortex = require('./cortex');
const { ensureAccount } = require('./seed');
const dmLoop = require('./dm-loop');
const feedLoop = require('./feed-loop');
const readingLoop = require('./reading-loop');
const watchdog = require('./watchdog');

// Which Mac serves an MLX request. NEVER default this. A silent `|| 'mini'` is how a 27B-4bit ended up
// loading on the 24 GB mini and hanging the whole machine (2026-08-17) — llm.js routes lobes to the right
// Mac, but the Lab tester's endpoints reached straight past it. Every caller passes a host, so a missing or
// unknown one is a bug worth reporting rather than a reason to guess the weakest box.
const mlxHost = (h) => {
  if (h === 'mini' || h === 'mbp') return h;
  throw new Error(`mlx host must be 'mini' or 'mbp' — got ${h ? JSON.stringify(h) : 'none'}`);
};
const { USERNAME, VISION_MODEL, ARTICULATE_MODEL, COMPREHEND_MODEL, REASON_MODEL } = require('./config');

(async () => {
  await memory.ensureSchema();
  await metrics.ensureSchema();
  // The inner-life stack (selfmodel/drives/workspace) only exists when
  // ADAM_INNER_ENABLED=true — don't run its DDL on every boot otherwise (audit 2026-09-05).
  if (process.env.ADAM_INNER_ENABLED === 'true') {
    await selfmodel.ensureSchema();
    await drives.ensureSchema();
    await require('./workspace').ensureSchema();
  }
  await require('./relationships').ensureSchema();
  await require('./goals').ensureSchema();
  await require('./code').ensureSchema();
  await require('./rig-gate').ensureSchema();
  const adamId = await ensureAccount();
  console.log(`🌱 Adam is awake — @${USERNAME} (${adamId.slice(0, 8)}…)`);
  console.log(`   lobes: talk=${ARTICULATE_MODEL}  think=${REASON_MODEL}  read=${COMPREHEND_MODEL}  eyes=${VISION_MODEL}`);
  // Cortex health poll — if ADAM_CORTEX_URL is set (the MBP), his big lobes
  // route there while it's up and fall back to the local models when it sleeps.
  // No-op when unset (every lobe stays local — the pre-MBP behavior).
  cortex.start({ log: (m) => console.log(`[adam/cortex] ${m}`) });
  require('./ops').start({ log: (m) => console.log(`[adam/ops]  ${m}`) });   // operator bus (mission-control status + live model overrides)
  require('./control').start({ log: (m) => console.log(`[adam/control] ${m}`) });   // kill-switch (Lab toggle + DM "adam pause")
  // Residential-IP relay: datacenter IPs get blocked/rate-limited (DuckDuckGo, and
  // some data APIs like Google News), so the VPS-hosted Lab Adam proxies its
  // web searches (/search) AND its data-provider fetches (/provider) here over the
  // reverse tunnel — this runs from the mini's residential IP. (The mini has no
  // ADAM_SEARCH_PROXY/ADAM_PROVIDER_PROXY, so its own requests go direct.)
  try {
    const relayPort = parseInt(process.env.ADAM_SEARCH_RELAY_PORT || '8787', 10);
    // LAN-reachable since 2026-09-05 so pi on the Windows PC (adam.ts) shares his memory,
    // search and persona — but ONLY from the home LAN / TB bridge / loopback (the VPS
    // reaches it as 127.0.0.1 through the reverse tunnel). Anything else gets a 403.
    const RELAY_BIND = process.env.ADAM_RELAY_BIND || '0.0.0.0';
    const RELAY_ALLOW = new RegExp(process.env.ADAM_RELAY_ALLOW || '^(::ffff:)?(127\\.0\\.0\\.1|192\\.168\\.18\\.\\d{1,3}|10\\.99\\.0\\.\\d{1,3})$|^::1$');
    const relaySrv = require('http').createServer(async (req, res) => {
      try {
        if (!RELAY_ALLOW.test(req.socket.remoteAddress || '')) { res.writeHead(403); return res.end(); }
        const u = new URL(req.url, 'http://localhost');
        let bodyJson = null;   // POST endpoints (e.g. /mlx-chat) carry a JSON body
        if (req.method === 'POST') { const chunks = []; for await (const c of req) chunks.push(c); try { bodyJson = JSON.parse(Buffer.concat(chunks).toString() || '{}'); } catch { bodyJson = {}; } }
        // Live token stream from an MLX model (SSE) — the Lab tester + Adam's lobes watch reasoning + reply
        // type in real time (parity with Ollama). Writes its own response, so handle before the JSON routes.
        if (u.pathname === '/mlx-chat-stream') {
          const b = bodyJson || {};
          res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive' });
          const send = (o) => { try { res.write(`data: ${JSON.stringify(o)}\n\n`); } catch { /* client gone */ } };
          try {
            const out = await require('./mlx').chatStream(
              mlxHost(b.host), b.model, b.messages || [],
              { temperature: b.temperature ?? 0.7, timeout: 300000, tools: b.tools, think: b.think, repetition_penalty: b.repetition_penalty, repetition_context_size: b.repetition_context_size },
              (piece) => send({ delta: piece }),
              (piece) => send({ thinkingDelta: piece }),
            );
            if (out.tool_calls && out.tool_calls.length) send({ tool_calls: out.tool_calls });
            send({ done: true });
          } catch (e) { send({ error: e.message }); }
          return res.end();
        }
        if (u.pathname === '/persona') {                     // pi on another machine renders Adam's persona from HERE (one source of truth: persona.js)
          const text = await require('./persona').buildSystemPrompt({ clock: false });
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end(text);
        }
        let result;
        if (u.pathname === '/search') {
          result = await require('./tools').searchWeb(u.searchParams.get('q') || '');
        } else if (u.pathname === '/memory/recall') {         // pi's Adam (adam.ts) shares THIS process's memory + resident vector index (2026-09-05)
          const kinds = (u.searchParams.get('kinds') || '').split(',').map((s) => s.trim()).filter(Boolean);
          result = { memories: await require('./memory').recall(u.searchParams.get('q') || '', parseInt(u.searchParams.get('k') || '6', 10), kinds.length ? { kinds } : {}) };
        } else if (u.pathname === '/memory/remember') {       // POST { kind?, content, source? }
          const b = bodyJson || {};
          result = { id: await require('./memory').remember({ kind: b.kind || 'episodic', content: b.content, source: b.source || 'pi' }) };
          // Reflection distills episodics into Adam's self/fact persona pool — only
          // Adam-sourced turns should feed that. Neutral writers (the toolbox tools,
          // any bare model) send source 'pi' and just store. (Adam parked 2026-09-13.)
          if ((b.kind || 'episodic') === 'episodic' && b.source === 'adam') require('./reflect').maybeReflect().catch(() => {});
        } else if (u.pathname === '/provider') {
          const prov = require('./providers').PROVIDERS[u.searchParams.get('domain')];
          result = prov ? await prov.fetch(u.searchParams.get('param') || '') : null;   // fetch DIRECT here (no proxy recursion)
        } else if (u.pathname === '/hostinfo') {
          result = await require('./hostinfo').get();   // RAM + free disk per Mac (for the Lab's download confirm)
        } else if (u.pathname === '/rig-catalog') {
          result = require('./rigdl').catalog();          // curated one-click gen models
        } else if (u.pathname === '/rig-models') {
          result = await require('./rigdl').models();     // what's on the rig now + E: free disk
        } else if (u.pathname === '/rig-downloads') {
          result = { jobs: require('./rigdl').list() };   // live download progress
        } else if (u.pathname === '/rig-download') {      // start a download onto the rig
          const rig = require('./rigdl');
          const cat = u.searchParams.get('catalog');
          result = cat
            ? { ids: rig.startCatalog(cat) }
            : { ids: [rig.start({ url: u.searchParams.get('url'), folder: u.searchParams.get('folder'), name: u.searchParams.get('name') }).id] };
        } else if (u.pathname === '/rig-cancel') {
          require('./rigdl').cancel(u.searchParams.get('id'));
          result = { ok: true };
        } else if (u.pathname === '/rig-gpu') {          // live utilization + your manual reservation state
          const rs = require('./rig-status');
          result = { ...(await rs.readGpu()), reserved: rs.manuallyReserved() };
        } else if (u.pathname === '/rig-reserve') {       // manual override — always wins over utilization
          result = { ok: require('./rig-status').reserve() };
        } else if (u.pathname === '/rig-release') {
          result = { ok: require('./rig-status').release() };
        } else if (u.pathname === '/comfy-rig-state') {       // VPS asks: is the rig up / severed / offline?
          result = await require('./rig-conn').diagnose();     // the mini checks the rig directly
        } else if (u.pathname === '/comfy-rig-reconnect') {   // VPS asks the mini to relaunch the rig's ComfyUI
          result = { ok: await require('./rig-conn').reestablish({ log: (m) => console.log('[adam/rig-conn]', m) }) };
        } else if (u.pathname === '/comfy-mini-up') {         // VPS asks the mini to start its on-demand ComfyUI (deep fallback)
          await require('./comfy').ensureMiniUp();
          result = { ok: true };
        } else if (u.pathname === '/pi-code') {               // Adam delegates a coding task to the bare-model pi coder (persona A/B verdict — see picode.js)
          result = require('./picode').start(bodyJson || {});
        } else if (u.pathname === '/pi-code-status') {
          result = require('./picode').status(u.searchParams.get('job') || '');
        } else if (u.pathname === '/gears-playing') {         // Gears: is a play session live? (cheap — no game probe)
          result = { playing: require('./gears').running() };
        } else if (u.pathname === '/gears-status') {          // Gears: game/match/role sense
          require('./gears').setTarget(u.searchParams.get('target'));
          result = await require('./gears').status();
        } else if (u.pathname === '/gears-cmd') {             // one raw WarAgent command (perceive / order …)
          require('./gears').setTarget(u.searchParams.get('target'));
          result = await require('./gears').command(u.searchParams.get('cmd') || '');
        } else if (u.pathname === '/gears-play') {            // start Adam's autonomous play in a role
          // Warm the trash-talk roast pool NOW (web lookup + nemotron distill, cached 6 h) — it used
          // to warm 12 s after every boot, loading a 3rd Ollama model + 12 web fetches for a
          // feature used a few times a week (audit 2026-09-05). Non-blocking.
          require('./gears-roasts').get().catch(() => {});
          require('./gears').setTarget(u.searchParams.get('target'));
          const host = u.searchParams.get('host');
          const url = host === 'mbp' ? (process.env.ADAM_CORTEX_URL || undefined) : undefined;
          result = await require('./gears').play(u.searchParams.get('mode') || 'squad', 'home', { model: u.searchParams.get('model') || undefined, url });
        } else if (u.pathname === '/gears-stop') {
          result = require('./gears').stop({ reflect: true });   // reflect on the finished session
        } else if (u.pathname === '/gears-launch') {          // boot Redux + WarAgent on the chosen machine
          require('./gears').setTarget(u.searchParams.get('target'));
          result = await require('./gears').launch();
        } else if (u.pathname === '/gears-thoughts') {        // Adam's live per-tick reasoning
          result = require('./gears').thoughts(parseInt(u.searchParams.get('n') || '40', 10));
        } else if (u.pathname === '/gears-rate') {            // owner rates a trash-talk line: ?text=..&rating=1|-1&t=
          result = require('./gears').rateTalk({ text: u.searchParams.get('text') || '', rating: u.searchParams.get('rating'), t: parseInt(u.searchParams.get('t') || '0', 10) || null });
        } else if (u.pathname === '/gears-ratings') {         // current taste profile (for the Lab to mark rated lines)
          result = require('./gears').talkRatings();
        } else if (u.pathname === '/gears-taste') {           // his distilled comedy doctrine (+ ?distill=1 forces a re-distill now)
          if (u.searchParams.get('distill') === '1') result = await require('./gears-taste').distill(true);
          else result = { doctrine: require('./gears-taste').doctrine() };
        } else if (u.pathname === '/gears-notes') {           // his accumulated Gears lessons (learning loop)
          result = { notes: await require('./gears-learn').lessons(parseInt(u.searchParams.get('n') || '12', 10)) };
        } else if (u.pathname === '/gears-reflect') {         // reflect NOW on the last session
          result = await require('./gears-learn').reflect();
        } else if (u.pathname === '/gears-ai') {              // current AI-config knob values (WarAI.ini on the rig)
          result = await require('./gears-tune').current();
        } else if (u.pathname === '/gears-voice') {           // speak a line in Adam's real voice, out the game machine's speakers
          result = await require('./gears-voice').say(u.searchParams.get('text') || '');
        } else if (u.pathname === '/gears-roasts') {          // live-looked-up old-school Xbox Live roast pool for trash talk
          result = { roasts: await require('./gears-roasts').get(u.searchParams.get('refresh') === '1') };
        } else if (u.pathname === '/gears-ai-set') {          // tune the bots: ?preset=chill|ruthless|default or ?settings={json}&scope=
          let settings; try { settings = JSON.parse(u.searchParams.get('settings') || 'null') || undefined; } catch { settings = undefined; }
          result = await require('./gears-tune').apply({ preset: u.searchParams.get('preset') || undefined, settings, scope: u.searchParams.get('scope') || 'both' });
        } else if (u.pathname === '/solo') {                  // solo-mode gate: ?active=1&host=&model= sets, ?active=0 clears, no param = read. While active the watchdog stands down (see solo.js).
          const solo = require('./solo');
          if (u.searchParams.has('active')) solo.set(u.searchParams.get('active') === '1', { host: u.searchParams.get('host') || null, model: u.searchParams.get('model') || null });
          result = solo.get();
        } else if (u.pathname === '/mlx-installed') {         // MLX models cached on a Mac (via its mlx_lm.server)
          const h = mlxHost(u.searchParams.get('host'));
          result = { host: h, up: await require('./mlx').up(h), models: await require('./mlx').installed(h), loaded: require('./mlx').resident(h) };
        } else if (u.pathname === '/mlx-unload') {            // free a Mac's MLX memory (restart its mlx_lm.server); ?force=1 restarts even if we think nothing's loaded
          result = await require('./mlx').unload(mlxHost(u.searchParams.get('host')), u.searchParams.get('force') === '1');
        } else if (u.pathname === '/mlx-pull') {              // download an HF MLX repo onto a Mac (background); ?variant= narrows multi-quant repos
          result = require('./mlx').pull(mlxHost(u.searchParams.get('host')), u.searchParams.get('repo') || '', u.searchParams.get('variant') || undefined);
        } else if (u.pathname === '/mlx-pull-status') {
          result = require('./mlx').pullStatus(mlxHost(u.searchParams.get('host')), u.searchParams.get('repo') || '', u.searchParams.get('variant') || undefined);
        } else if (u.pathname === '/mlx-meta') {              // per-model ctx + on-disk size from the Mac's HF cache
          result = { meta: await require('./mlx').meta(mlxHost(u.searchParams.get('host'))) };
        } else if (u.pathname === '/mlx-active') {            // active (+ recently done) MLX downloads, for the picker line
          result = { downloads: require('./mlx').active() };
        } else if (u.pathname === '/mlx-chat') {              // raw chat with an MLX model on a Mac (for the Lab tester)
          const b = bodyJson || {};
          result = await require('./mlx').chat(mlxHost(b.host), b.model, b.messages || [], { temperature: b.temperature ?? 0.7, timeout: 300000, tools: b.tools, think: b.think, repetition_penalty: b.repetition_penalty, repetition_context_size: b.repetition_context_size });
        } else if (u.pathname === '/term-sessions') {         // Lab terminal ptys (ws lives on /term via the upgrade handler below)
          result = { sessions: require('./term').list() };
        } else if (u.pathname === '/term-history') {          // past pi conversations in the lab workspace (for the session picker)
          result = require('./term').history();
        } else if (u.pathname === '/term-kill') {
          result = require('./term').kill(u.searchParams.get('s') || '');
        } else if (u.pathname === '/term-host') {             // fast-path hostname (named tunnel > quick tunnel > null=proxy)
          result = { host: require('./term').termHost() };
        } else { res.writeHead(404); return res.end(); }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result ?? null));
      } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    }).listen(relayPort, RELAY_BIND, () => console.log(`[adam/relay] search + provider + memory relay on ${RELAY_BIND}:${relayPort} (VPS Lab via tunnel; pi on the LAN: ${RELAY_ALLOW.source})`));
    // Node's DEFAULT server.requestTimeout (300s) destroys long-lived SSE
    // responses mid-stream — an AdamCode build whose silent file-compose ran
    // past 5 minutes died as "terminated" while Ollama finished fine
    // (2026-08-19). Match the VPS backend's 30-min setting; headers/keepalive
    // stay tight so this isn't a slow-loris hole (loopback-only anyway).
    relaySrv.requestTimeout = 30 * 60 * 1000;
    relaySrv.headersTimeout = 60 * 1000;
    relaySrv.keepAliveTimeout = 75 * 1000;
    // Lab terminal (2026-09-13): ws://…:8787/term?s=&cols=&rows= attaches a browser
    // xterm to a real pi pty (term.js). The allowlist check above only guards
    // 'request' events — upgrades bypass it, so re-check here or 0.0.0.0:8787
    // would take terminal connections from anywhere.
    relaySrv.on('upgrade', (req, socket, head) => {
      try {
        if (!RELAY_ALLOW.test(socket.remoteAddress || '')) return socket.destroy();
        const u = new URL(req.url, 'http://localhost');
        if (u.pathname !== '/term') return socket.destroy();
        require('./term').handleUpgrade(req, socket, head);
      } catch { try { socket.destroy(); } catch { /* */ } }
    });
    // Fast path: loopback /term-only listener + cloudflared quick tunnel
    // (browser → CF edge → mini, skipping the VPS round trip). See term.js.
    require('./term').startPublic({ log: console.log });
  } catch (e) { console.log('[adam/relay] relay failed to start:', e.message); }
  // ADAM_DM_ENABLED=false (2026-09-05, owner's call): Adam 2.0 is PRIVATE — he talks to
  // the owner only, through the admin-gated /adam app + Lab. Obi DMs go unanswered
  // (his bio says so), and the DM-riding faculties (proactive reach-outs, chess,
  // Battleship) don't start. Everything else — memory, the relay for pi/the app,
  // reading, consolidation — runs as before. Flip back with ADAM_DM_ENABLED=true.
  const dmOn = process.env.ADAM_DM_ENABLED !== 'false';
  if (dmOn) {
    dmLoop.start(adamId, { log: (m) => console.log(`[adam/dm]   ${m}`) });
    require('./proactive').start(adamId, { log: (m) => console.log(`[adam/reach] ${m}`) });   // ④ proactive presence (default-off, creator-only)
  } else {
    console.log('   DMs: OFF — private mode; he answers only through the /adam app + Lab (ADAM_DM_ENABLED=true to reopen)');
  }
  const feedOn = process.env.ADAM_FEED_ENABLED !== 'false';
  if (feedOn) {
    feedLoop.start(adamId, { log: (m) => console.log(`[adam/feed] ${m}`) });
    console.log('   living in the feed…');
  } else if (dmOn) {
    console.log('   listening for DMs (autonomous feed is OFF — set ADAM_FEED_ENABLED=true to turn it on)');
  }
  readingLoop.start(adamId, { log: (m) => console.log(`[adam/read] ${m}`) });
  console.log('   nightly reading time: on (quiet hours)');

  // Chess practice loop RETIRED 2026-08-24 (owner call — he no longer needs the
  // nightly Stockfish training; it was also getting starved into timeouts by
  // long AdamCode turns). Set ADAM_CHESS_PRACTICE=true to bring it back.
  if (process.env.ADAM_CHESS_PRACTICE === 'true') {
    require('./chess-loop').start(adamId, { log: (m) => console.log(`[adam/chess] ${m}`) });
    console.log('   chess practice: on (learns from Stockfish nightly)');
  }
  // Playing people in DMs stays on — that's a live user-facing feature.
  if (dmOn && process.env.ADAM_CHESS_ENABLED === 'true') {
    require('./chess-game').start(adamId, { log: (m) => console.log(`[adam/chess] ${m}`) });
    console.log('   chess: on (plays people in DMs; practice loop retired)');
  }
  if (dmOn && process.env.ADAM_GAMES_ENABLED === 'true') {
    require('./games-play').start(adamId, { log: (m) => console.log(`[adam/games] ${m}`) });
    console.log('   games: on (plays framework games like Battleship in DMs)');
  }

  // Inner life — his continuous "default mode" stream of thought when no one's
  // around. Off by default (it changes what he IS — a standing background mind);
  // turn on with ADAM_INNER_ENABLED=true.
  if (process.env.ADAM_INNER_ENABLED === 'true') {
    const inner = require('./inner');
    inner.start(adamId, { log: (m) => console.log(`[adam/inner] ${m}`) });
    console.log('   inner life: ON — he thinks on his own when idle');
    // Give him a present state of mind if he has none yet (then his inner life
    // keeps it current). Delayed so it doesn't fight the startup warm-up.
    setTimeout(() => selfmodel.ensureInitial(adamId, { log: (m) => console.log(`[adam/self-model] ${m}`) }), 30 * 1000);
  }

  watchdog.start({ log: (m) => console.log(`[adam/watchdog] ${m}`) });
  console.log('   ollama watchdog: on (auto-restarts a wedged brain)');

  // Memory consolidation — periodically dedupe his repetitive self/thoughts so
  // his identity stays tight (and stops feeding stylistic ruts).
  require('./consolidate').start({ log: (m) => console.log(`[adam/consolidate] ${m}`) });
  console.log('   memory consolidation: on (dedupes echoed self-memories)');

  // Self-tuning loop (v0, SHADOW): periodically he looks in the mirror — how
  // he's been answering and where he could sharpen — and logs it. Recommends
  // only; nothing auto-changes yet (that rung stays gated). Runs at startup
  // (after a settle) and every 12h.
  const selfReview = () => tune.report(14)
    .then((r) => console.log(`[adam/tune] ${r.text.replace(/\n/g, '\n[adam/tune] ')}`))
    .catch((e) => console.log(`[adam/tune] ${e.message}`));
  setTimeout(selfReview, 60 * 1000);
  setInterval(selfReview, 12 * 3600 * 1000);
  console.log('   self-tuning: on (shadow mode — observes + recommends, never auto-applies)');

  // Founding study — a one-off concentrated period of self-directed reading to
  // help him form a character. Off by default; set ADAM_STUDY_BOOKS=N to run a
  // burst of N self-chosen works at background priority (DMs always preempt).
  const studyBooks = parseInt(process.env.ADAM_STUDY_BOOKS || '0', 10);
  if (studyBooks > 0) {
    const study = require('./study');
    study.runFoundingStudy(adamId, { target: studyBooks, log: (m) => console.log(`[adam/study] ${m}`) })
      .then((n) => console.log(`[adam/study] founding study complete — ${n} works read`))
      .catch((e) => console.log(`[adam/study] error: ${e.message}`));
    console.log(`   founding study: ON — ${studyBooks} self-chosen works, background priority`);
  }

  // Warm his brain now so the first DM after a (re)start doesn't pay the cold
  // model-load tax (~10s). keep_alive:-1 then holds it resident.
  // ADAM_TALKER_WARM=off (Adam parked 2026-09-13): don't pin the 22GB talker —
  // the Lab terminal's bare models need that RAM; cold load on first use is fine.
  if (process.env.ADAM_TALKER_WARM !== 'off') {
    llm.chat([{ role: 'user', content: 'hi' }]).then(() => console.log('   brain warmed and held resident'))
      .catch(() => { /* it'll warm on first use anyway */ });
  } else {
    console.log('   talker warm: OFF (ADAM_TALKER_WARM=off — parked; loads cold on first use)');
  }
  // Warm the recall vector index (episodic/self/fact embeddings → ~6 s over the
  // tunnel, once) so the first DM's recall is milliseconds, not the cold load.
  memory.ensureIndex().then((ix) => console.log(`   memory index warm (${ix.rows.length} memories)`))
    .catch((e) => console.log(`[adam/memory] index warm failed (will retry on first recall): ${e.message}`));
})().catch((e) => { console.error('adam failed to wake:', e.message); process.exit(1); });
