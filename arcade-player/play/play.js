// Self-hosted UZDoom /play loader (v5 — doom.ws 4.12.1, MODULARIZE factory).
//
// doom.ws's uzdoom.js is a MODULARIZE/pthreads Emscripten build: the script
// defines `Module` as an async FACTORY you must CALL (Module(config)) — it does
// NOT auto-run off window.Module like the old classic build. v4 set up a
// classic Module and waited forever. v5 loads the script, calls the factory,
// awaits the initialized instance, mounts the user's files into instance.FS,
// then callMain. Core resources are baked into uzdoom.data (/uzdoom/) and
// autoloaded by the engine, so we mount only the IWAD + mod to /wads/.

// --- upstream audio-crash shims (non-finite WebAudio args) ----------------
(function guardAudioParam() {
  if (typeof AudioParam === 'undefined') return;
  const proto = AudioParam.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'value');
  if (desc && desc.set) {
    const origSet = desc.set;
    Object.defineProperty(proto, 'value', {
      get: desc.get, set(v) { origSet.call(this, Number.isFinite(v) ? v : 0); },
      configurable: true, enumerable: desc.enumerable,
    });
  }
  for (const m of ['setValueAtTime', 'linearRampToValueAtTime', 'setTargetAtTime']) {
    if (typeof proto[m] !== 'function') continue;
    const orig = proto[m];
    proto[m] = function (value, ...rest) { return orig.call(this, Number.isFinite(value) ? value : 0, ...rest); };
  }
})();
(function guardScheduledSource() {
  const sanitize = (a) => (a === undefined || Number.isFinite(a) ? a : 0);
  const protos = [
    typeof AudioScheduledSourceNode !== 'undefined' && AudioScheduledSourceNode.prototype,
    typeof AudioBufferSourceNode !== 'undefined' && AudioBufferSourceNode.prototype,
    typeof OscillatorNode !== 'undefined' && OscillatorNode.prototype,
    typeof ConstantSourceNode !== 'undefined' && ConstantSourceNode.prototype,
  ].filter(Boolean);
  for (const proto of protos) {
    for (const m of ['start', 'stop']) {
      if (!Object.prototype.hasOwnProperty.call(proto, m)) continue;
      if (typeof proto[m] !== 'function') continue;
      const orig = proto[m];
      proto[m] = function (...args) { return orig.apply(this, args.map(sanitize)); };
    }
  }
})();

// Prevent Ctrl+W (close tab) from ejecting the player mid-game.
// Browsers handle Ctrl+W before the engine sees the keydown, so pressing
// Ctrl (crouch) + W (forward) closes the window. Capture-phase lets us
// call preventDefault() before any other handler (including the browser's own).
window.addEventListener('keydown', (e) => {
  if (e.ctrlKey && (e.key === 'w' || e.key === 'W')) e.preventDefault();
}, true);

// Which files to mount. Arcade mode (/play/?g=<id>): Freedoom (static) + the
// published game's normalized pk3, streamed SAME-ORIGIN via the live-origin
// proxy → backend → R2 (so it doesn't trip COEP). Standalone (no ?g): bundled demo.
// Diagnostic: ?bare=1 boots ONLY the Freedoom IWAD (no mod) — vanilla maps with
// small stock textures. If that runs on a phone but ATGPC doesn't, the wall is
// the mod's texture/asset footprint (→ mobile-lite build), not the engine.
const BARE = new URLSearchParams(location.search).get('bare') === '1';

// Keep the browser tab titled with the GAME name — GZDoom otherwise overwrites
// it with the IWAD name ("Freedoom"). A MutationObserver re-applies our title
// whenever the engine changes it (it settles after one bounce, no loop).
let GAME_TITLE = null;
let titleObserver = null;
function enforceTabTitle() {
  if (!GAME_TITLE) return;
  const want = GAME_TITLE;
  const apply = () => { if (document.title !== want) document.title = want; };
  apply();
  if (titleObserver || typeof MutationObserver === 'undefined') return;
  const t = document.querySelector('title');
  if (!t) return;
  titleObserver = new MutationObserver(apply);
  titleObserver.observe(t, { childList: true, characterData: true, subtree: true });
}

async function resolveGame() {
  if (BARE) {
    logline('[play] BARE mode — Freedoom IWAD only, no mod');
    return [{ url: 'freedoom/freedoom2.wad', fs: '/wads/freedoom2.wad' }];
  }
  const g = new URLSearchParams(location.search).get('g');
  if (g) {
    let iwad = 'freedoom2';
    let ver = '';
    try {
      const m = await (await fetch('/gamemeta/' + encodeURIComponent(g))).json();
      if (m && m.game) {
        if (m.game.iwad) iwad = m.game.iwad;
        if (m.game.pk3Version) ver = '?v=' + encodeURIComponent(m.game.pk3Version);   // cache-bust on game update
        if (m.game.title) { setLoadTitle(m.game.title); GAME_TITLE = m.game.title; enforceTabTitle(); }
        if (m.game.coverDataUri) setTitleCard(m.game.coverDataUri);
      }
    } catch (_) {}
    logline('[play] arcade game ' + g + ' (iwad=' + iwad + ') v=' + ver);
    return [
      { url: 'freedoom/' + iwad + '.wad', fs: '/wads/freedoom2.wad' },
      { url: '/gamepk3/' + encodeURIComponent(g) + ver, fs: '/wads/game.pk3' },
    ];
  }
  return [
    { url: 'game/freedoom2.wad', fs: '/wads/freedoom2.wad' },
    { url: 'game/game.pk3', fs: '/wads/game.pk3' },
  ];
}
const ARGV = ['-iwad', '/wads/freedoom2.wad', '-file', '/wads/game.pk3', '+vid_fullscreen', '0'];

// --- engine log capture (POSTs to /play-log for server-side reading) ------
const LOG = [];
function logline(s) { LOG.push(s); if (LOG.length > 5000) LOG.shift(); }
// Cap the sent body so sendBeacon (≈64 KB limit) never silently drops the
// crucial recent lines — the tail is what matters for a crash post-mortem.
function payload() { return LOG.slice(-400).join('\n'); }
let lastSent = -1;
async function flushLog() {
  if (LOG.length === lastSent) return;
  lastSent = LOG.length;
  try { await fetch('/play-log', { method: 'POST', body: payload() }); } catch (_) {}
}
setInterval(flushLog, 400);
// Last-gasp capture right before the tab is killed/reloaded (sendBeacon works
// on unload where fetch doesn't), so a crash's final lines survive. sendBeacon
// is queued in the BROWSER process, so it also survives a renderer OOM kill —
// which is why the memory sampler beacons on every tick.
function beacon() { try { navigator.sendBeacon('/play-log', payload()); } catch (_) {} }
window.addEventListener('pagehide', beacon);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') beacon(); });

const $status = () => document.getElementById('status');
function setStatus(t) { const el = $status(); if (el && t != null) el.textContent = t; }

// ── loading screen (centered title card + progress bar) ───────────────────
const $el = (id) => document.getElementById(id);
let loaderHidden = false;
function setLoadTitle(t) { const el = $el('loadtitle'); if (el && t) el.textContent = t; }
function setTitleCard(uri) { const el = $el('titlecard'); if (el && uri) { el.onload = () => el.classList.add('show'); el.src = uri; } }
function setProgress(frac, label) {
  const fill = $el('loadfill'); if (fill) { fill.classList.remove('indet'); fill.style.width = Math.max(0, Math.min(100, frac * 100)).toFixed(1) + '%'; }
  const st = $el('loadstatus'); if (st && label != null) st.textContent = label;
}
function loadIndeterminate(label) {
  const fill = $el('loadfill'); if (fill) fill.classList.add('indet');
  const st = $el('loadstatus'); if (st && label != null) st.textContent = label;
}
function hideLoader() {
  if (loaderHidden) return; loaderHidden = true;
  const el = $el('loader'); if (el) { el.classList.add('hide'); setTimeout(() => { try { el.remove(); } catch (_) {} }, 700); }
}
// The engine prints "Init complete." once startup is done. The (broken) intro
// cinematic fires RIGHT AFTER that — its VPX error / black frame — so keep the
// loader up a short grace after Init complete, landing on the title/menu with
// the broken intro hidden underneath. Called from both print + printErr.
let readyArmed = false;
function maybeReady(t) {
  if (loaderHidden || readyArmed) return;
  if (/init complete/i.test(String(t))) { readyArmed = true; setTimeout(hideLoader, 2600); }
}

// ── leaderboard ───────────────────────────────────────────────────────────
// The game prints its result to the console on death/victory (see the ZScript
// contract). We parse it, submit to Obi, and show the board. Signed-in players
// carry a score token in the URL (?st=) → username; anonymous players type a
// 3-char arcade name.
const GAME_ID = new URLSearchParams(location.search).get('g');
const SCORE_TOKEN = new URLSearchParams(location.search).get('st');
const SCORE_UN = new URLSearchParams(location.search).get('un');
let resultHandled = false;

function parseObiScore(t) {
  const s = String(t);
  const i = s.indexOf('OBISCORE');
  if (i < 0) return null;
  const seg = s.slice(i);
  const num = (k) => { const m = seg.match(new RegExp(k + '=(-?\\d+)')); return m ? parseInt(m[1], 10) : 0; };
  const o = seg.match(/outcome=(won|died)/i);
  return { outcome: o ? o[1].toLowerCase() : 'died', score: num('score'), time: num('time'), completion: num('completion') };
}
function fmtTime(sec) { sec = sec | 0; const m = (sec / 60) | 0, s = sec % 60; return m + ':' + (s < 10 ? '0' : '') + s; }
function escapeHtml(x) { return String(x).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

function onGameResult(result) {
  if (resultHandled || !GAME_ID) return;
  resultHandled = true;
  logline('[play] result ' + JSON.stringify(result) + ' st=' + (SCORE_TOKEN ? 'yes' : 'no') + ' un=' + (SCORE_UN || ''));
  showResult(result);
}
async function submitScore(result, who) {
  try {
    const body = Object.assign({ score: result.score, time: result.time, completion: result.completion, outcome: result.outcome }, who);
    const r = await fetch('/gamescore/' + encodeURIComponent(GAME_ID), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    const d = await r.json().catch(() => ({}));
    logline('[play] submit ' + r.status + ' ' + JSON.stringify(d));
    return d;
  } catch (e) { logline('[play] submit FAILED ' + (e && e.message || e)); return {}; }
}
function lbStyle() {
  if (document.getElementById('lb-style')) return;
  const s = document.createElement('style'); s.id = 'lb-style';
  s.textContent = `
  #lb { position:fixed; inset:0; z-index:200; background:rgba(4,7,12,.86); display:flex; align-items:center; justify-content:center; font-family:ui-monospace,monospace; }
  #lbcard { width:min(92vw,440px); max-height:88vh; overflow:auto; background:#0b1119; border:1px solid #1b2634; border-radius:16px; padding:22px; color:#dfefff; box-shadow:0 16px 60px rgba(0,0,0,.6); }
  #lbcard h2 { margin:0 0 4px; font-size:18px; letter-spacing:.5px; }
  #lbcard .sub { color:#7c97b0; font-size:12px; margin-bottom:14px; }
  #lbcard .row { display:flex; align-items:center; gap:10px; padding:6px 0; border-bottom:1px dashed #16202e; font-size:13px; }
  #lbcard .row:last-child { border-bottom:0; }
  #lbcard .rk { width:26px; color:#6b86a1; text-align:right; }
  #lbcard .nm { flex:1; color:#eaf6ff; font-weight:700; }
  #lbcard .nm.me { color:#8fe9ff; }
  #lbcard .sc { color:#cfe3f5; }
  #lbcard input { width:140px; background:#060a10; border:1px solid #24405c; color:#fff; font:700 22px ui-monospace,monospace; letter-spacing:10px; text-align:center; text-transform:uppercase; padding:10px; border-radius:8px; }
  #lbcard .btn { margin-top:14px; background:#2aa7ff; color:#031018; font-weight:800; border:0; border-radius:10px; padding:11px 16px; cursor:pointer; font-family:inherit; font-size:13px; }
  #lbcard .btn.ghost { background:transparent; color:#7c97b0; margin-left:8px; }
  `;
  document.head.appendChild(s);
}
// While the modal is open, keep keys out of the game engine so typing goes to
// the overlay (initials input) and gameplay doesn't react behind it. Capture on
// window fires before the engine's document/canvas listeners; we don't
// preventDefault, so the focused <input> still receives the character.
let lbKeyGuard = null;
function lbInstallGuard() {
  if (lbKeyGuard) return;
  lbKeyGuard = (e) => { if (document.getElementById('lb')) e.stopImmediatePropagation(); };
  for (const t of ['keydown', 'keyup', 'keypress']) window.addEventListener(t, lbKeyGuard, true);
}
function lbRemoveGuard() {
  if (!lbKeyGuard) return;
  for (const t of ['keydown', 'keyup', 'keypress']) window.removeEventListener(t, lbKeyGuard, true);
  lbKeyGuard = null;
}
function lbCard() {
  lbStyle();
  let el = document.getElementById('lb');
  if (!el) {
    el = document.createElement('div'); el.id = 'lb'; el.innerHTML = '<div id="lbcard"></div>';
    document.body.appendChild(el);
    // Take input away from the game so the modal is actually usable: release the
    // pointer lock (frees the cursor without needing Esc), drop canvas focus,
    // and start intercepting keys.
    try { if (document.exitPointerLock) document.exitPointerLock(); } catch (_) {}
    try { const cv = document.getElementById('canvas'); if (cv) cv.blur(); } catch (_) {}
    lbInstallGuard();
  }
  return document.getElementById('lbcard');
}
function lbClose() { const el = document.getElementById('lb'); if (el) el.remove(); lbRemoveGuard(); }
function showResult(result) {
  const c = lbCard();
  let inner =
    '<h2>' + (result.outcome === 'won' ? 'You made it out!' : 'You died') + '</h2>' +
    '<div class="sub">Score ' + result.score.toLocaleString() + ' · ' + fmtTime(result.time) + ' survived</div>';
  if (SCORE_TOKEN) {
    inner += '<div class="sub">Save your run as <b style="color:#8fe9ff">@' + escapeHtml(SCORE_UN || 'you') + '</b></div>';
  } else {
    inner += '<div class="sub">Enter your initials for the leaderboard:</div>' +
      '<input id="lbname" maxlength="3" placeholder="AAA" autocomplete="off" />';
  }
  inner += '<div><button class="btn" id="lbsave">Save score</button><button class="btn ghost" id="lbskip">Skip</button></div>' +
    '<div id="lbmsg" class="sub" style="margin-top:10px"></div>';
  c.innerHTML = inner;
  const inp = document.getElementById('lbname'); if (inp) try { inp.focus(); } catch (_) {}
  document.getElementById('lbskip').onclick = () => showLeaderboard(result);
  document.getElementById('lbsave').onclick = async () => {
    const m = document.getElementById('lbmsg'); if (m) m.textContent = 'Saving…';
    const who = SCORE_TOKEN ? { token: SCORE_TOKEN }
      : { name: ((inp && inp.value) || 'AAA').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 3) || 'AAA' };
    const d = await submitScore(result, who);
    if (d && d.ok) showLeaderboard(result, d.rank);
    else if (m) m.textContent = "Couldn't save — check your connection and tap Save again.";
  };
}
async function showLeaderboard(result, myRank) {
  const c = lbCard();
  c.innerHTML =
    '<h2>Leaderboard</h2>' +
    '<div class="sub">' + (result ? 'Your run: ' + result.score.toLocaleString() + ' pts' + (myRank ? ' · #' + myRank : '') : '') + '</div>' +
    '<div id="lblist" class="sub">Loading…</div>' +
    '<div><button class="btn" id="lbagain">Play again</button><button class="btn ghost" id="lbdone">Close</button></div>';
  document.getElementById('lbagain').onclick = () => location.reload();
  document.getElementById('lbdone').onclick = lbClose;
  try {
    const d = await (await fetch('/gamescores/' + encodeURIComponent(GAME_ID))).json();
    const list = document.getElementById('lblist');
    if (d.scores && d.scores.length) {
      list.className = '';
      list.innerHTML = d.scores.map((s) =>
        '<div class="row"><span class="rk">' + s.rank + '</span><span class="nm ' + (s.isMember ? 'me' : '') + '">' +
        (s.isMember ? '@' : '') + escapeHtml(s.name) + '</span><span class="sc">' + s.score.toLocaleString() + ' · ' + fmtTime(s.time) + '</span></div>').join('');
    } else { list.textContent = 'No scores yet — be the first!'; }
  } catch (_) { const l = document.getElementById('lblist'); if (l) l.textContent = 'Could not load scores.'; }
}
let firstError = null;
function fatal(msg) {
  console.error('[play]', msg);
  logline('[fatal] ' + msg);
  if (!firstError) { firstError = String(msg); setStatus('ERROR: ' + firstError); }
}
window.addEventListener('error', (e) => { const m = 'js: ' + (e.message || (e.error && e.error.message) || e); logline('[jserror] ' + m); fatal(m); });
window.addEventListener('unhandledrejection', (e) => { const m = 'promise: ' + ((e.reason && e.reason.message) || e.reason); logline('[reject] ' + m); fatal(m); });

const MB = (n) => (n / 1048576).toFixed(1);

// --- memory telemetry (find the mobile map-load OOM) ----------------------
// A hard renderer OOM gives NO JS event — the tab is just killed. So we sample
// the WASM heap size (Module.HEAPU8.length — where the 176 MB pk3 + engine +
// map live) on a timer and beacon each sample, so the LAST value before death
// survives in play-engine.log.prev and tells us the real ceiling we hit.
let ENGINE = null;
let memPeak = 0;
function memSample(tag) {
  let wasm = 0;
  try { if (ENGINE && ENGINE.HEAPU8) wasm = ENGINE.HEAPU8.length; } catch (_) {}
  if (wasm > memPeak) memPeak = wasm;
  let js = '';
  try { const m = performance.memory; if (m) js = ' js=' + MB(m.usedJSHeapSize) + '/' + MB(m.jsHeapSizeLimit) + 'MB'; } catch (_) {}
  logline('[mem]' + (tag ? ' ' + tag : '') + ' wasm=' + MB(wasm) + 'MB peak=' + MB(memPeak) + 'MB' + js);
}
let memTimer = null;
// Per-frame peak tracker: a hard renderer OOM can happen between timer ticks,
// so we update memPeak every animation frame (cheap — just a length read) and
// the 250 ms timer logs+beacons it. The last beacon before death then carries
// a peak that's at most ~1 frame stale — the true high-water mark.
function rafPeak() {
  try { if (ENGINE && ENGINE.HEAPU8 && ENGINE.HEAPU8.length > memPeak) memPeak = ENGINE.HEAPU8.length; } catch (_) {}
  requestAnimationFrame(rafPeak);
}
function startMemSampler() {
  if (memTimer) return;
  memSample('engine-init');
  requestAnimationFrame(rafPeak);
  memTimer = setInterval(() => { memSample(); beacon(); }, 250);
}

async function streamIntoFS(FS, url, fsPath, idx, total) {
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('HTTP ' + resp.status + ' for ' + url);
  const totalBytes = parseInt(resp.headers.get('Content-Length') || '0', 10);
  const dir = fsPath.substring(0, fsPath.lastIndexOf('/'));
  if (dir) { try { FS.mkdirTree(dir); } catch (_) {} }
  const stream = FS.open(fsPath, 'w');
  let written = 0;
  if (resp.body && resp.body.getReader) {
    const reader = resp.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      FS.write(stream, value, 0, value.length, written);
      written += value.length;
      const pct = totalBytes ? ((written / totalBytes) * 100).toFixed(0) + '%' : '';
      setStatus(`Loading ${idx}/${total}: ${url} — ${MB(written)}${totalBytes ? '/' + MB(totalBytes) : ''} MB ${pct}`);
      // Overall progress across all files (each file is one segment of the bar).
      const overall = (idx - 1 + (totalBytes ? written / totalBytes : 0)) / total;
      setProgress(overall, `Downloading game — ${MB(written)}${totalBytes ? ' / ' + MB(totalBytes) : ''} MB`);
    }
  } else {
    const buf = new Uint8Array(await resp.arrayBuffer());
    FS.write(stream, buf, 0, buf.length, 0);
    written = buf.length;
  }
  FS.close(stream);
  return written;
}

function loadScript(src) {
  return new Promise((res, rej) => {
    const s = document.createElement('script');
    s.src = src;
    s.onload = () => res();
    s.onerror = () => rej(new Error('failed to load ' + src));
    document.body.appendChild(s);
  });
}

async function boot() {
  if (!self.crossOriginIsolated) { fatal('not cross-origin isolated (COOP/COEP missing) — pthreads engine needs SharedArrayBuffer'); return; }
  setStatus('Loading engine (uzdoom-wasm 4.12.1)…');
  logline('[play] v5 boot; argv=' + ARGV.join(' '));
  try {
    const n = navigator;
    logline('[env] ua=' + n.userAgent);
    logline('[env] deviceMemory=' + (n.deviceMemory || '?') + 'GB cores=' + (n.hardwareConcurrency || '?')
      + ' dpr=' + window.devicePixelRatio + ' screen=' + screen.width + 'x' + screen.height
      + ' touch=' + (!!window.matchMedia && matchMedia('(pointer: coarse)').matches));
  } catch (_) {}

  await loadScript('uzdoom.js');
  const factory = window.Module;                       // MODULARIZE: global `Module` is the async factory
  if (typeof factory !== 'function') { fatal('uzdoom.js did not expose a module factory (got ' + typeof factory + ')'); return; }

  // Player quit the game → close the tab. uzdoom fires its OWN `onEngineExit`
  // (what "Quit Game" triggers); standard exit fires `onExit`. The gallery opens
  // the player via window.open, so the tab is script-closeable.
  let quitting = false;
  function quitClose(code) {
    if (quitting) return; quitting = true;
    logline('[play] engine exit (' + code + ') — closing tab');
    try { window.close(); } catch (_) {}
    setTimeout(() => { try { window.close(); } catch (_) {} setStatus('Thanks for playing — you can close this tab.'); }, 250);
  }

  setStatus('Initializing engine…');
  const instance = await factory({
    canvas: document.getElementById('canvas'),
    noInitialRun: true,                                // we call main ourselves after staging files
    // Core resources are preloaded into /uzdoom/; point the engine's progdir
    // there so BaseFileSearch finds uzdoom.pk3 (+ chdir below, belt & braces).
    thisProgram: '/uzdoom/uzdoom',
    locateFile: (p, prefix) => prefix + p,             // uzdoom.wasm / uzdoom.data next to the page
    print: (t) => { console.log('[uzdoom]', t); logline('[out] ' + t); maybeReady(t); { const r = parseObiScore(t); if (r) onGameResult(r); } },
    printErr: (t) => {
      console.warn('[uzdoom]', t); logline('[err] ' + t);
      maybeReady(t);
      { const r = parseObiScore(t); if (r) onGameResult(r); }
      // uzdoom's "Quit Game" doesn't call exit() — it throws this in the main
      // loop, which only gets printed. That IS the quit signal, so close on it.
      if (/the game wants to exit/i.test(String(t))) quitClose(0);
    },
    setStatus: (t) => { if (t) setStatus(t); },
    onAbort: (r) => { logline('[abort] ' + r); fatal('engine abort: ' + r); },
    onExit: quitClose,
    onEngineExit: quitClose,      // uzdoom's OWN quit callback — what "Quit Game" fires
  });
  // Belt & braces: some builds read these off the live instance, not the config.
  try { instance.onEngineExit = quitClose; instance.onExit = quitClose; } catch (_) {}
  try { if (instance.Module) { instance.Module.onEngineExit = quitClose; instance.Module.onExit = quitClose; } } catch (_) {}

  ENGINE = instance;
  startMemSampler();      // begin sampling the WASM heap now (menu → map load)

  const FS = instance.FS;

  // Persist settings + save games across reloads via IndexedDB (IDBFS).
  try {
    FS.mkdirTree('/home/web_user/.config');
    FS.mount(FS.filesystems.IDBFS, {}, '/home/web_user/.config');
    await new Promise((res) => FS.syncfs(true, () => res()));      // load anything persisted
    try { FS.mkdir('/home/web_user/.config/uzdoom'); } catch (_) {}
    logline('[play] IDBFS mounted — saves + video/audio settings persist');
  } catch (e) { logline('[play] IDBFS unavailable (no persistence): ' + e); }

  // Load the game. Desktop: stream fully into memory (fast, smooth). Mobile:
  // LAZY-load so we don't hold the whole 176 MB in the tab's heap — iOS WebKit
  // caps per-tab memory (~1-1.5 GB regardless of device RAM), so full-load +
  // a map crashes it. createLazyFile fetches lump byte-ranges on demand (server
  // supports Range), keeping only the accessed chunks resident.
  // (Lazy-load was attempted here but the engine reads on the main thread, where
  // modern browsers block synchronous binary XHR — so we full-load on all
  // platforms. Mobile-iOS therefore still hits WebKit's memory cap on map load.)
  const isTouch = !!window.matchMedia && window.matchMedia('(pointer: coarse)').matches && window.matchMedia('(hover: none)').matches;
  const files = await resolveGame();
  // Mobile Safari intermittently aborts these fetches with "Load failed"
  // (transient network / memory pressure). A dropped download shouldn't kill
  // the whole session — retry each file a few times, re-fetching from scratch
  // (FS.open 'w' truncates any partial write).
  for (let i = 0; i < files.length; i++) {
    let ok = false, lastErr;
    for (let attempt = 1; attempt <= 4 && !ok; attempt++) {
      try {
        await streamIntoFS(FS, files[i].url, files[i].fs, i + 1, files.length);
        ok = true;
      } catch (e) {
        lastErr = e;
        logline('[play] fetch attempt ' + attempt + '/4 failed for ' + files[i].url + ': ' + (e && e.message || e));
        setStatus('Download hiccup — retrying (' + attempt + '/4)…');
        await new Promise((r) => setTimeout(r, 600 * attempt));
      }
    }
    if (!ok) throw lastErr;
  }

  // Universal control scheme — the SAME curated controls for EVERY player, so
  // nobody has to configure anything. Modern WASD + mouse on top of the mod's
  // own action binds (F flashlight, Z flare, Q tracker, Mouse3 sights, 1-5
  // weapons). -exec'd every launch (after the persisted ini loads), so controls
  // stay consistent while video/audio/gamma/saves still persist per-user.
  const argv = (BARE ? ['-iwad', '/wads/freedoom2.wad', '+vid_fullscreen', '0'] : ARGV).slice();
  try {
    const CONTROLS = [
      'freelook true', 'cl_run 0',                 // mouselook; always-run OFF (hold Shift to sprint)
      'screenblocks 11',                           // fullscreen size → shows the custom HUD (cmhud2_0)
      'crosshair 0', 'crosshairhealth 0',          // no crosshair (Freedoom/GZDoom default) — creator wants it off
      'bind w +forward', 'bind s +back', 'bind a +moveleft', 'bind d +moveright',
      'bind e +use', 'bind space +jump', 'bind c +crouch', 'bind shift +speed', 'bind r +reload',
      'bind mouse1 +attack', 'bind mouse2 +altattack', 'bind mouse3 isight',   // iron sights on middle-click
      'bind mwheelup weapprev', 'bind mwheeldown weapnext',
      'bind [ weapprev', 'bind ] weapnext', 'bind v isight',   // key aliases the mobile touch buttons drive
    ].join('\n') + '\n';
    FS.writeFile('/obi-controls.cfg', CONTROLS);
    argv.push('-exec', '/obi-controls.cfg');
    logline('[play] applied universal control scheme');
  } catch (e) { logline('[play] controls cfg skipped: ' + e); }

  // Mobile low-memory profile — phones (esp. iOS Safari) have a hard per-tab
  // memory limit that a texture-heavy game blows past on map load. Cut the
  // biggest offenders: texture up-resizing (can 4-16x texture RAM), precache,
  // and heavy lighting features. Only on touch devices.
  if (isTouch) {
    try {
      FS.writeFile('/obi-mobile.cfg', [
        // Aggressive "potato" profile — isolate whether the mobile crash is the
        // GPU render pipeline. Kill every post-process + effect, force nearest
        // filtering (no mip cost), no dynamic lights, and render at half res.
        'gl_texture_hqresize 0', 'gl_texture_hqresizemult 1',
        'gl_precache 0',
        'gl_bloom 0', 'gl_lens 0', 'gl_ssao 0', 'gl_ssao_portals 0',
        'gl_fxaa 0', 'gl_multisample 0',
        'gl_usehires 0', 'gl_texture_filter 0',
        'gl_lights 0', 'gl_dynlight 0',
        'gl_light_shadowmap 0', 'gl_light_shadow_grid 0',
        'gl_render_precise 0', 'r_drawvoxels 0',
        // NOTE: no vid_scalefactor / vid_max here — changing the render
        // resolution breaks the touch tap→click coordinate mapping (menus
        // become unselectable). Effect-disables above are input-safe.
      ].join('\n') + '\n');
      argv.push('-exec', '/obi-mobile.cfg');
      logline('[play] applied mobile low-memory profile');
    } catch (e) { logline('[play] mobile cfg skipped: ' + e); }
  }

  try { FS.chdir('/uzdoom'); } catch (e) { logline('[play] chdir failed: ' + e); }

  // Mouse capture: click the game to lock the pointer so the camera keeps
  // turning past the window edge; Esc releases it, click re-locks. This fixes
  // "the camera stops when the mouse leaves the screen".
  const canvas = document.getElementById('canvas');
  canvas.addEventListener('webglcontextlost', () => { logline('[gl] *** WEBGL CONTEXT LOST *** (GPU/texture memory exhausted)'); memSample('gl-lost'); beacon(); }, false);
  // Pointer lock is left to the ENGINE: GZDoom grabs the mouse (SDL relative
  // mode → pointer lock) during LIVE gameplay and releases it in menus — so the
  // cursor is free to click menu items and locks only while actually playing.
  // (We no longer force-lock on every click, which used to lock it in menus too.)

  // iOS: let game audio play with the ring/silent switch ON. WebAudio alone
  // respects the mute switch; a looping silent <audio> element nudges the audio
  // session into "playback" mode (which ignores it). Fired on first gesture.
  let audioNudged = false;
  function nudgeAudio() {
    if (audioNudged) return; audioNudged = true;
    try {
      const rate = 8000, n = rate;                       // 1s of silence
      const buf = new ArrayBuffer(44 + n), dv = new DataView(buf);
      const w = (o, str) => { for (let i = 0; i < str.length; i++) dv.setUint8(o + i, str.charCodeAt(i)); };
      w(0, 'RIFF'); dv.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
      dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true);
      dv.setUint32(24, rate, true); dv.setUint32(28, rate, true); dv.setUint16(32, 1, true); dv.setUint16(34, 8, true);
      w(36, 'data'); dv.setUint32(40, n, true);
      for (let i = 0; i < n; i++) dv.setUint8(44 + i, 128);
      let bin = ''; const by = new Uint8Array(buf); for (let i = 0; i < by.length; i++) bin += String.fromCharCode(by[i]);
      const a = document.createElement('audio');
      a.setAttribute('playsinline', ''); a.loop = true;
      a.src = 'data:audio/wav;base64,' + btoa(bin);
      a.play().catch(() => {});
      window.__obiSilence = a;                            // keep a ref so it isn't GC'd
    } catch (_) {}
  }
  ['pointerdown', 'touchstart', 'click'].forEach((ev) => document.addEventListener(ev, nudgeAudio, { once: true, passive: true }));

  setStatus('Ready — click the game to capture the mouse. (Esc releases it.)');
  canvas.focus();
  memSample('pre-callMain');
  beacon();
  loadIndeterminate('Starting engine…');
  // Fallback: reveal the game even if the "Init complete" signal never lands.
  // Generous so it never preempts a slow engine init (which would flash the
  // startup text). "Init complete" is the normal trigger.
  setTimeout(hideLoader, 30000);
  try {
    instance.callMain(argv);
    memSample('post-callMain');
    setStatus('');
  } catch (e) {
    if (e && e.name === 'ExitStatus') { try { window.close(); } catch (_) {} setStatus('Thanks for playing.'); return; }
    fatal('launch: ' + (e && e.message || e));
    return;
  }

  // Flush persisted settings/saves periodically and on exit.
  setInterval(() => { try { FS.syncfs(false, () => {}); } catch (_) {} }, 15000);
  window.addEventListener('beforeunload', () => { try { FS.syncfs(false, () => {}); } catch (_) {} });
}

boot().catch((e) => fatal(e && e.message || e));
