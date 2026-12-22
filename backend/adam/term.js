// Lab terminal (2026-09-13): real pi sessions in a pty, streamed to the browser
// over WebSocket. The Lab web UI is an xterm.js view of THIS — same agent, same
// tools, same /model /pull /rigging verbs as pi in a real terminal, because it
// IS pi. Sessions outlive the browser tab (ring-buffer replay on reattach), and
// `pi --session-id lab-<name>` means even a killed pty resumes the same
// conversation when respawned.
//
// The relay process must never die because of this feature: node-pty is a
// native module (optionalDependency), so everything here degrades to a clear
// error frame if it's missing or broken.

const fs = require('fs');
const os = require('os');
const path = require('path');

const PI_BIN = process.env.LAB_TERM_PI_BIN || '/opt/homebrew/bin/pi';
const WORKDIR = process.env.LAB_TERM_CWD || path.join(os.homedir(), 'lab-work');
const RING_MAX = 2 * 1024 * 1024;          // replay buffer per session
const IDLE_MS = parseInt(process.env.LAB_TERM_IDLE_MS || String(24 * 60 * 60 * 1000), 10);
const MAX_SESSIONS = 8;
const NAME_RE = /^[a-z0-9-]{1,32}$/;

const sessions = new Map();                // name -> { pty, ring, ringBytes, client, lastAttached, createdAt, exited, exitCode }
let ptyMod = null;                         // lazy; null = not tried, false = broken
let wss = null;
let reaper = null;

function loadPty() {
  if (ptyMod !== null) return ptyMod;
  try {
    // npm drops the exec bit on node-pty's prebuilt spawn-helper (seen 2026-09-13:
    // posix_spawnp failed) — re-assert it before the first spawn.
    const helper = path.join(__dirname, '..', 'node_modules', 'node-pty', 'prebuilds', `${process.platform}-${process.arch}`, 'spawn-helper');
    try { fs.chmodSync(helper, 0o755); } catch { /* linux/x64 layouts have no helper */ }
    ptyMod = require('node-pty');
  } catch (e) {
    console.log('[adam/term] disabled — node-pty unavailable:', e.message);
    ptyMod = false;
  }
  return ptyMod;
}

function spawnSession(name, cols, rows) {
  const pty = loadPty();
  if (!pty) return null;
  fs.mkdirSync(WORKDIR, { recursive: true });
  // The pty inherits the relay's env, which carries the DB URL and signing
  // secret — a shell doesn't need those (defense in depth: a session is
  // owner-only, but `env` shouldn't print the crown jewels anyway).
  const env = { ...process.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' };
  for (const k of Object.keys(env)) if (/SECRET|TOKEN|PASSWORD|API_KEY|INVITE_KEY|DATABASE_URL/i.test(k)) delete env[k];
  const proc = pty.spawn(PI_BIN, ['--session-id', `lab-${name}`], {
    name: 'xterm-256color',
    cols, rows,
    cwd: WORKDIR,
    // launchd gives us no locale; pi's TUI needs UTF-8 for box-drawing glyphs.
    env,
  });
  const s = { pty: proc, ring: [], ringBytes: 0, client: null, lastAttached: Date.now(), createdAt: Date.now(), exited: false, exitCode: null };
  proc.onData((d) => {
    const buf = Buffer.from(d, 'utf8');
    s.ring.push(buf); s.ringBytes += buf.length;
    while (s.ringBytes > RING_MAX && s.ring.length > 1) s.ringBytes -= s.ring.shift().length;
    if (s.client && s.client.readyState === 1) { try { s.client.send(buf); } catch { /* client gone */ } }
  });
  proc.onExit(({ exitCode }) => {
    s.exited = true; s.exitCode = exitCode;
    if (s.client && s.client.readyState === 1) { try { s.client.send(JSON.stringify({ t: 'exit', code: exitCode })); } catch { /* */ } }
    console.log(`[adam/term] session '${name}' pi exited (${exitCode})`);
  });
  sessions.set(name, s);
  console.log(`[adam/term] session '${name}' spawned (${cols}x${rows}, cwd ${WORKDIR})`);
  return s;
}

function attach(ws, name, cols, rows, via) {
  let s = sessions.get(name);
  if (s && s.exited) { sessions.delete(name); s = null; }   // respawn resumes via --session-id
  if (!s) {
    const live = [...sessions.values()].filter((x) => !x.exited).length;
    if (live >= MAX_SESSIONS) return ws.close(4001, 'too-many-sessions');
    s = spawnSession(name, cols, rows);
    if (!s) return ws.close(4002, 'pty-unavailable');
  }
  if (s.client && s.client !== ws) { try { s.client.close(4000, 'superseded'); } catch { /* */ } }  // last attach wins (phone<->desktop handoff)
  try { ws._socket.setNoDelay(true); } catch { /* */ }   // Nagle adds ~40ms+ per echo on a keystroke-sized frame
  s.client = ws;
  s.lastAttached = Date.now();
  try { s.pty.resize(cols, rows); } catch { /* exited between checks */ }
  console.log(`[adam/term] attach '${name}' via ${via}`);
  ws.send(JSON.stringify({ t: 'hello', s: name, c: cols, r: rows, replay: s.ringBytes, via }));
  if (s.ringBytes) ws.send(Buffer.concat(s.ring));
  ws.send(JSON.stringify({ t: 'live' }));
  ws.on('message', (data, isBinary) => {
    if (isBinary) return;                  // protocol: client sends JSON text only
    let m; try { m = JSON.parse(data.toString()); } catch { return; }
    try {
      if (m.t === 'i' && typeof m.d === 'string') s.pty.write(m.d);
      else if (m.t === 'r' && m.c > 0 && m.r > 0) s.pty.resize(Math.min(m.c, 500), Math.min(m.r, 200));
      else if (m.t === 'p') ws.send(JSON.stringify({ t: 'p' }));
    } catch { /* pty gone */ }
  });
  ws.on('close', () => { if (s.client === ws) { s.client = null; s.lastAttached = Date.now(); } });
  ws.on('error', () => { try { ws.close(); } catch { /* */ } });
}

async function authed(u) {
  // /term always requires an admin JWT (?t=), even from loopback: with a
  // cloudflared fast path terminating on this machine, remote browsers arrive
  // as 127.0.0.1 — the IP allowlist alone is not an authentication boundary.
  //
  // Only short-lived scope:'term' TICKETS are accepted (minted by the VPS's
  // /api/lab/term-access, 120s TTL) — never full Obi session tokens. The ?t=
  // rides in a URL, and URLs pass through Cloudflare and can land in logs; a
  // leaked ticket is dead in two minutes, a leaked session token is not.
  try {
    const decoded = require('jsonwebtoken').verify(u.searchParams.get('t') || '', process.env.JWT_SECRET);
    if (decoded.scope !== 'term') return false;
    const r = await require('../src/db').query('SELECT is_admin, banned_at FROM users WHERE id = $1', [decoded.userId]);
    return !!(r.rows.length && r.rows[0].is_admin && !r.rows[0].banned_at);
  } catch { return false; }
}

// Failed-auth throttle keyed by the real client IP (cloudflared stamps
// CF-Connecting-IP; everything else arrives as tunnel/LAN addresses).
const authFails = new Map();
function failKey(req) { return String(req.headers['cf-connecting-ip'] || req.socket.remoteAddress || '?'); }
function throttled(key) {
  const e = authFails.get(key);
  return !!(e && e.count >= 10 && Date.now() - e.first < 10 * 60 * 1000);
}
function noteFail(key) {
  if (authFails.size > 1000) authFails.clear();
  const e = authFails.get(key) || { count: 0, first: Date.now() };
  if (Date.now() - e.first > 10 * 60 * 1000) { e.count = 0; e.first = Date.now(); }
  e.count += 1;
  authFails.set(key, e);
}

async function handleUpgrade(req, socket, head) {
  if (!loadPty()) { socket.write('HTTP/1.1 503 Service Unavailable\r\n\r\n'); return socket.destroy(); }
  if (!wss) {
    const { WebSocketServer } = require('ws');
    // No compression (adds latency to tiny keystroke frames, terminal bytes
    // barely compress) — this is an interactive terminal, favor latency always.
    wss = new WebSocketServer({ noServer: true, perMessageDeflate: false });
    reaper = setInterval(() => {
      for (const [name, s] of sessions) {
        if (s.exited && Date.now() - s.lastAttached > 10 * 60 * 1000) sessions.delete(name);
        else if (!s.exited && !s.client && Date.now() - s.lastAttached > IDLE_MS) {
          console.log(`[adam/term] reaping idle session '${name}' (pi session lab-${name} resumes on next attach)`);
          try { s.pty.kill(); } catch { /* */ }
        }
      }
    }, 10 * 60 * 1000);
    if (reaper.unref) reaper.unref();
  }
  const u = new URL(req.url, 'http://localhost');
  const key = failKey(req);
  if (throttled(key)) { socket.write('HTTP/1.1 429 Too Many Requests\r\n\r\n'); return socket.destroy(); }
  if (!(await authed(u))) { noteFail(key); socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n'); return socket.destroy(); }
  const name = u.searchParams.get('s') || 'main';
  if (!NAME_RE.test(name)) { socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); return socket.destroy(); }
  const cols = Math.min(Math.max(parseInt(u.searchParams.get('cols') || '80', 10) || 80, 20), 500);
  const rows = Math.min(Math.max(parseInt(u.searchParams.get('rows') || '24', 10) || 24, 5), 200);
  // cloudflared (the direct tunnel) stamps CF-Connecting-IP; the VPS proxy doesn't.
  const via = req.headers['cf-connecting-ip'] ? 'direct' : 'proxy';
  wss.handleUpgrade(req, socket, head, (ws) => attach(ws, name, cols, rows, via));
}

// ── Public fast path ────────────────────────────────────────────────────────
// The proxy route (browser→CF→VPS→tunnel→here) pays the WAN round trip twice:
// ~390ms per keystroke echo, because the VPS is 181ms away while the CF edge
// is ~2ms from home. A cloudflared QUICK tunnel (no account/login needed)
// terminates on this machine instead: browser→CF edge→mini.
//
// It points at PUBLIC_PORT below — a loopback listener that serves ONLY the
// JWT-gated /term upgrade and 404s everything else — never at :8787, because a
// quick tunnel has no ingress path rules and would expose the whole relay.
// Once the owner provisions the named tunnel (setup-term-tunnel.sh →
// term.obi.lat, path-restricted), termHost() prefers it and the quick tunnel
// becomes redundant (disable with LAB_TERM_PUBLIC=off).
const PUBLIC_PORT = parseInt(process.env.LAB_TERM_PUBLIC_PORT || '8790', 10);
const CFD_BIN = process.env.LAB_TERM_CFD_BIN || '/opt/homebrew/bin/cloudflared';
let quickHost = null;
let cfdProc = null;

function namedHost() {
  try {
    const cfg = fs.readFileSync(path.join(os.homedir(), '.cloudflared', 'config.yml'), 'utf8');
    const m = cfg.match(/hostname:\s*(\S+)/);
    return m ? m[1] : null;
  } catch { return null; }
}

function termHost() {
  return namedHost() || quickHost;
}

function startQuickTunnel(log) {
  if (!fs.existsSync(CFD_BIN)) { log(`[adam/term] no cloudflared at ${CFD_BIN} — fast path off`); return; }
  const { spawn } = require('child_process');
  const boot = () => {
    quickHost = null;
    cfdProc = spawn(CFD_BIN, ['tunnel', '--url', `http://127.0.0.1:${PUBLIC_PORT}`, '--no-autoupdate'], { stdio: ['ignore', 'pipe', 'pipe'] });
    const scan = (chunk) => {
      const m = String(chunk).match(/https:\/\/([a-z0-9-]+\.trycloudflare\.com)/);
      if (m && !quickHost) { quickHost = m[1]; log(`[adam/term] quick tunnel up: ${quickHost} → :${PUBLIC_PORT} (/term only)`); }
    };
    cfdProc.stdout.on('data', scan);
    cfdProc.stderr.on('data', scan);
    cfdProc.on('exit', (code) => {
      quickHost = null;
      log(`[adam/term] quick tunnel exited (${code}) — respawning in 10s`);
      setTimeout(boot, 10000);
    });
  };
  boot();
}

function startPublic({ log = console.log } = {}) {
  // The loopback listener always runs (it serves whichever tunnel exists), but
  // the QUICK tunnel — an internet ingress — only starts on explicit owner
  // opt-in (LAB_TERM_PUBLIC=quick in .env.adam). The named tunnel is its own
  // opt-in (cloudflared login + setup-term-tunnel.sh). No silent exposure.
  const srv = require('http').createServer((req, res) => { res.writeHead(404); res.end(); });
  srv.on('upgrade', (req, socket, head) => {
    try {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname !== '/term') return socket.destroy();
      handleUpgrade(req, socket, head);   // JWT+admin enforced inside — the only gate this listener needs
    } catch { try { socket.destroy(); } catch { /* */ } }
  });
  srv.listen(PUBLIC_PORT, '127.0.0.1', () => log(`[adam/term] public /term listener on 127.0.0.1:${PUBLIC_PORT}`));
  if (!namedHost() && process.env.LAB_TERM_PUBLIC === 'quick') startQuickTunnel(log);
}

function list() {
  return [...sessions.entries()].map(([name, s]) => ({
    name, attached: !!s.client, exited: s.exited, exitCode: s.exitCode,
    createdAt: s.createdAt, lastAttached: s.lastAttached, replayBytes: s.ringBytes,
  }));
}

// pi encodes the cwd into the sessions dir name: /home/<user>/lab-work →
// --home-<user>-lab-work-- (leading/trailing --, slashes → dashes).
function projectDir() {
  return path.join(os.homedir(), '.pi', 'agent', 'sessions', '--' + WORKDIR.replace(/^\//, '').replace(/\//g, '-') + '--');
}

// Past pi conversations in the lab workspace, for the Lab's session picker.
// Each is a <ISO>_lab-<name>.jsonl file; we surface the first user line as a
// preview and mark which are currently live ptys. The ws `s=` param is the
// name WITHOUT pi's "lab-" prefix, so the picker can pass `name` straight back.
function history() {
  let files = [];
  try { files = fs.readdirSync(projectDir()).filter((f) => f.endsWith('.jsonl')); } catch { return { sessions: [] }; }
  const out = [];
  for (const f of files) {
    const full = path.join(projectDir(), f);
    let st; try { st = fs.statSync(full); } catch { continue; }
    const idMatch = f.match(/_(.+)\.jsonl$/);
    const id = idMatch ? idMatch[1] : f.replace(/\.jsonl$/, '');
    const name = id.replace(/^lab-/, '');
    let preview = '', messages = 0, created = null;
    if (st.size <= 4 * 1024 * 1024) {
      try {
        for (const line of fs.readFileSync(full, 'utf8').split('\n')) {
          if (!line.trim()) continue;
          let o; try { o = JSON.parse(line); } catch { continue; }
          if (o.type === 'session' && o.timestamp) created = o.timestamp;
          if (o.type === 'message' && o.message) {
            messages += 1;
            if (!preview && o.message.role === 'user') {
              const t = (o.message.content || []).find((c) => c.type === 'text');
              if (t) preview = String(t.text).replace(/\s+/g, ' ').slice(0, 120);
            }
          }
        }
      } catch { /* unreadable — still list it */ }
    }
    out.push({ name, id, preview, messages, created, modified: st.mtimeMs, live: sessions.has(name) && !sessions.get(name).exited });
  }
  out.sort((a, b) => b.modified - a.modified);
  return { sessions: out };
}

function kill(name) {
  const s = sessions.get(name);
  if (!s) return { ok: false, error: 'no such session' };
  if (s.client) { try { s.client.close(4003, 'killed'); } catch { /* */ } }
  try { s.pty.kill(); } catch { /* */ }
  sessions.delete(name);
  return { ok: true };
}

module.exports = { handleUpgrade, list, history, kill, startPublic, termHost };
