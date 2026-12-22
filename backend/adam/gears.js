// Adam's Gears of War faculty: sense the game + start/stop the play bridge in a chosen role.
// The bridge (~/adam-gears-bridge/adam-play.sh) connects to his game machine's WarAgent over a
// tunnel and lets his brain perceive + command bots. This manages the tunnel, the process, and sensing.
const { spawn, execFile } = require('child_process');
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = path.join(os.homedir(), 'adam-gears-bridge');
const BRIDGE = path.join(DIR, 'adam-play.sh');
const LOG = path.join(DIR, 'gears.log');
const TPORT = 18099;           // mini-local port for the WarAgent tunnel (same for both targets)
const CPORT = 18100;           // mini-local port for the Ally's control listener (via the VPS)
const VPS_HOST = process.env.OBI_VPS_SSH || 'obi-vps';
// Two game machines, one active at a time: the home RIG (direct LAN SSH) and the
// ROG ALLY (reached through the VPS — the Ally opens a reverse tunnel out to the
// VPS exposing its WarAgent :8099 and a control listener :8100; the mini forwards
// through the VPS to reach them).
const TARGETS = {
  rig:  { label: 'PC (rig)', fwd: ['-L', `${TPORT}:127.0.0.1:8099`, 'winrig'],       relay: 'home' },
  ally: { label: 'ROG Ally', fwd: ['-L', `${TPORT}:localhost:${TPORT}`, VPS_HOST],   relay: 'obi' },
};
let curTarget = 'rig';
function tgt() { return TARGETS[curTarget] || TARGETS.rig; }
function setTarget(t) {
  t = (t === 'ally') ? 'ally' : 'rig';
  if (t !== curTarget) { try { spawn('pkill', ['-f', `ssh.* -L ${TPORT}:`]); } catch { /* */ } curTarget = t; }   // drop the old tunnel; ensureTunnel reopens for the new target
  return curTarget;
}

// natural phrasings -> the bridge's role
const MODES = {
  coop: 'ally-solo', 'co-op': 'ally-solo', teammate: 'ally-solo', ally: 'ally-solo', together: 'ally-solo', pvp: 'ally-solo',
  solo: 'enemy-solo', duel: 'enemy-solo', one: 'enemy-solo', 'one-bot': 'enemy-solo', single: 'enemy-solo', individual: 'enemy-solo',
  squad: 'enemy-squad', team: 'enemy-squad', commander: 'enemy-squad', enemy: 'enemy-squad', all: 'enemy-squad',
  campaign: 'campaign', story: 'campaign', mission: 'campaign',
};
const ROLE_HUMAN = { 'ally-solo': 'co-op (I play one of your teammates)', 'enemy-solo': 'a single enemy bot', 'enemy-squad': 'commanding the whole enemy team', 'campaign': 'campaign co-op (I command your squad through the story)' };

let child = null, curMode = null;

function running() { return !!(child && child.exitCode === null && !child.killed); }

// ── tunnel + sensing ──────────────────────────────────────────────────────
function tunnelUp(ms = 1500) {
  return new Promise((res) => { const s = net.connect(TPORT, '127.0.0.1'); s.setTimeout(ms, () => { s.destroy(); res(false); }); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); });
}
async function ensureTunnel() {
  if (await tunnelUp()) return true;
  try { spawn('ssh', ['-f', '-N', ...tgt().fwd], { detached: true, stdio: 'ignore' }).unref(); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 2500));
  return tunnelUp();
}
// Control channel to the ROG Ally (mini → VPS → the Ally's control listener),
// used to launch/stop the game there since the mini can't SSH into the Ally.
function ctrlUp(ms = 1200) { return new Promise((res) => { const s = net.connect(CPORT, '127.0.0.1'); s.setTimeout(ms, () => { s.destroy(); res(false); }); s.on('connect', () => { s.destroy(); res(true); }); s.on('error', () => res(false)); }); }
async function ensureCtrlTunnel() {
  if (await ctrlUp()) return true;
  try { spawn('ssh', ['-f', '-N', '-L', `${CPORT}:localhost:${CPORT}`, VPS_HOST], { detached: true, stdio: 'ignore' }).unref(); } catch { /* */ }
  await new Promise((r) => setTimeout(r, 2500));
  return ctrlUp();
}
function ctrlSend(cmd, ms = 9000) {
  return new Promise((res) => {
    const s = net.connect(CPORT, '127.0.0.1'); let buf = '', done = false;
    const fin = (v) => { if (!done) { done = true; try { s.destroy(); } catch { /* */ } res(v); } };
    s.setTimeout(ms, () => fin({ ok: true, note: 'sent to the Ally (no reply).' }));
    s.on('connect', () => s.write(cmd + '\n'));
    s.on('data', (d) => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { try { fin({ ok: true, ...JSON.parse(buf.slice(0, nl)) }); } catch { fin({ ok: true, note: buf.trim() }); } } });
    s.on('error', (e) => fin({ ok: false, error: e.message }));
  });
}
function ask(cmd, ms = 6000) {
  return new Promise((res) => {
    const s = net.connect(TPORT, '127.0.0.1'); let buf = '', done = false;
    const fin = (v) => { if (!done) { done = true; try { s.destroy(); } catch {} res(v); } };
    s.setTimeout(ms, () => fin(null));
    s.on('connect', () => s.write(cmd + '\n'));
    s.on('data', (d) => { buf += d; const nl = buf.indexOf('\n'); if (nl >= 0) { try { fin(JSON.parse(buf.slice(0, nl))); } catch { fin(null); } } });
    s.on('error', () => fin(null));
  });
}
// What's happening in the game right now (agent up? game up? in a match? who's who?)
// Three distinct states: no reply at all = WarAgent/tunnel down; a reply with
// ok:false = agent up but Redux not running; ok:true = game up (bots = a match).
async function probe() {
  await ensureTunnel();
  const p = await ask('perceive');
  if (!p) return { agentUp: false, gameUp: false, note: "can't reach the WarAgent — is the rig on and the launcher (GearsAgent) running?" };
  if (!p.ok) return { agentUp: true, gameUp: false, note: `WarAgent is up, but ${p.err || "the game isn't running"} — launch Gears of War: Redux and drop into an offline Warzone bots match.` };
  const bots = p.bots || [];
  return { agentUp: true, gameUp: true, inMatch: bots.length > 0, humanTeam: p.humanTeam || null, bots: bots.length,
    note: bots.length ? `you're in a match (${bots.length} bots on the field).` : "the game's up but you're not in a match yet — jump into an offline Warzone bots match." };
}

// ── play control ──────────────────────────────────────────────────────────
async function status() {
  const pr = await probe();
  const st = { playing: running(), mode: curMode, ...pr };
  // live scoreboard (the agent's `score` command) — best-effort, only when in a match
  if (pr.gameUp && pr.inMatch) { try { const sc = await ask('score', 8000); if (sc && sc.ok) st.score = { teams: sc.teams, players: sc.players }; } catch { /* */ } }
  return st;
}

// Adam's live thoughts — the tail of the bridge's per-tick reasoning log, for the
// Lab's Gears tab to render in real time (and on the phone).
function thoughts(n = 40) {
  try {
    const p = path.join(DIR, 'thoughts.jsonl');
    if (!fs.existsSync(p)) return { thoughts: [], playing: running() };
    const lines = fs.readFileSync(p, 'utf8').trim().split('\n').filter(Boolean);
    const items = lines.slice(-Math.max(1, Math.min(200, n))).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    return { thoughts: items, playing: running(), mode: curMode };
  } catch (e) { return { thoughts: [], error: e.message }; }
}

// Trash-talk ratings — the owner's 👍/👎 on Adam's 🗣 lines from the Lab. Appended here (last rating
// for a line wins on read); the bridge re-reads the file every ~60s and steers quip generation with it
// (loved = style exemplars, hated = banned style + output filter). Tiny JSONL, no DB — lives with the
// rest of the bridge's session state so the whole taste profile travels with the bridge dir.
const RATINGS = path.join(DIR, 'talk-ratings.jsonl');
function rateTalk({ text, rating, t }) {
  const line = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 140);
  const r = rating === -1 || rating === '-1' || rating === 'down' ? -1 : 1;
  if (line.length < 2) return { ok: false, error: 'text required' };
  fs.appendFileSync(RATINGS, JSON.stringify({ text: line, rating: r, t: t || null, at: Date.now() }) + '\n');
  return { ok: true, text: line, rating: r };
}
function talkRatings() {
  const by = {};   // exact text -> last rating wins (re-rating flips)
  try {
    for (const l of fs.readFileSync(RATINGS, 'utf8').trim().split('\n').filter(Boolean)) {
      try { const o = JSON.parse(l); if (o && o.text) by[o.text] = { text: o.text, rating: o.rating, at: o.at }; } catch { /* skip bad line */ }
    }
  } catch { /* no ratings yet */ }
  return { ratings: Object.values(by).sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, 200) };
}

// Cold-start the whole stack on the rig: boot Gears of War: Redux to the title
// screen (via the AdamBootGears scheduled task) and (re)launch the WarAgent.
// Fired detached via WMI so the long-running script survives the SSH session;
// returns quickly and the status poll picks up the game as it comes up.
async function launch() {
  if (curTarget === 'ally') {   // boot the game on the Ally via its control listener (through the VPS)
    if (!(await ensureCtrlTunnel())) return { ok: false, error: "can't reach the ROG Ally — is it powered on with Gears-Adam running (did you run the .bat)?" };
    const r = await ctrlSend('launch');
    if (!r.ok) return { ok: false, error: 'Ally control not reachable: ' + (r.error || '?') };
    return { ok: true, target: 'ally', note: r.note || 'Booting Gears on the ROG Ally — give it ~60–90s, then drop into an offline Warzone bots match and I\'ll pick it up.' };
  }
  return new Promise((resolve) => {   // rig: WMI-detached start_stack.ps1 over SSH
    const inner = "powershell -NoProfile -ExecutionPolicy Bypass -File C:\\adam_gears\\obs\\start_stack.ps1";
    const wmi = `([wmiclass]'Win32_Process').Create('${inner}')`;
    execFile('ssh', ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', 'winrig', `powershell -NoProfile -Command "${wmi}"`], { timeout: 20000 }, (err) => {
      if (err) return resolve({ ok: false, error: `couldn't reach the rig to launch — is it powered on? (${err.message})` });
      resolve({ ok: true, target: 'rig', note: 'Booting Gears of War: Redux on the rig (to the title screen) and starting the WarAgent — give it ~60–90s. Then navigate into an offline Warzone bots match and I\'ll pick it up automatically.' });
    });
  });
}

// Send one raw command to the WarAgent (perceive / order … / setname …) and
// return its JSON reply — the manual lever behind the Lab's Gears terminal.
async function command(cmd) {
  await ensureTunnel();
  const r = await ask(String(cmd || '').trim());
  return r || { ok: false, err: 'no reply — is the game machine + WarAgent up?' };
}

function stop(opts = {}) {
  const was = curMode;
  if (running()) { try { process.kill(-child.pid); } catch { try { child.kill('SIGTERM'); } catch {} } }
  // Also sweep any STRAY bridge that `child` no longer tracks (e.g. one spawned before a backend restart)
  // so play()'s stop()→spawn always converges to exactly one bridge — no accidental duplicates.
  try { spawn('pkill', ['-f', 'adam-play.sh']); } catch { /* */ }
  try { spawn('pkill', ['-f', 'gears-bridge.js']); } catch { /* */ }
  child = null; curMode = null;
  // On an explicit stop after a real session, reflect on the match (async, non-blocking)
  // → a durable 'gears' lesson. play()'s internal stop() passes nothing, so switching
  // modes doesn't trigger it.
  if (opts.reflect && was) { setTimeout(() => { require('./gears-learn').reflect().catch(() => {}); }, 1500); }
  return { ok: true, stopped: true, was, reflecting: !!(opts.reflect && was) };
}

async function play(mode, relay = 'home', opts = {}) {
  if (!fs.existsSync(BRIDGE)) return { ok: false, error: 'bridge not installed at ' + BRIDGE };
  const role = MODES[String(mode || '').toLowerCase()] || 'ally-solo';
  relay = tgt().relay;   // 'home' (rig, LAN) or 'obi' (Ally, via the VPS) — follows the chosen target
  await ensureTunnel();
  stop();
  const out = fs.openSync(LOG, 'a');
  // The launcher respects BRAIN_MODEL / BRAIN_URL — let the caller pick which
  // model (and host) drives Adam's play; default stays lfm2:24b-a2b on the mini.
  // Starting a role only QUEUES Adam: the bridge waits for a live match and
  // auto-injects when it goes live. Launching the game is a separate action.
  // PINNED Gears models (gears-models.js) — set explicitly so Adam's chat/code config can never alter
  // his Gears play. opts.model/url still allow a deliberate one-off override from the Lab's Gears picker.
  const GM = require('./gears-models');
  // Voice: he SPEAKS his trash talk out the game machine's speakers (his real Kokoro voice). On by
  // default; opts.voice===false or ADAM_GEARS_VOICE=0 turns it off (e.g. on the Ally with no relay path).
  const voiceOn = opts.voice === false ? false : (process.env.ADAM_GEARS_VOICE !== '0');
  const env = { ...process.env, INTERVAL: '5000',
    BRAIN_MODEL: opts.model || GM.tactician.model, BRAIN_URL: opts.url || GM.tactician.url,
    STRAT_MODEL: GM.strategist.model, STRAT_URL: GM.strategist.url,
    WIT_MODEL: GM.wit.model, WIT_URL: GM.wit.url,
    GEARS_VOICE: voiceOn ? '1' : '0' };
  // Feed his accumulated Gears lessons into this session so his training compounds.
  try { const learned = await require('./gears-learn').lessonsText(20); if (learned) env.GEARS_LESSONS = learned; } catch { /* */ }
  child = spawn('bash', [BRIDGE, role, relay], { detached: true, stdio: ['ignore', out, out], env });
  child.unref();
  curMode = role;
  const pr = await probe();
  const where = pr.gameUp ? (pr.inMatch ? "I'm jumping in now." : "I'll slot in the moment you're in a match — I'm watching for it.") : "I'm ready and watching — I'll slot in the moment you launch the game and start a match.";
  return { ok: true, role, mode: ROLE_HUMAN[role], model: opts.model || GM.tactician.model, strategist: GM.strategist.model, pid: child.pid, gameUp: pr.gameUp, inMatch: pr.inMatch,
    note: `Queued as ${ROLE_HUMAN[role]}. ${where} The bot(s) I control show my name.` };
}

module.exports = { play, stop, status, probe, command, launch, thoughts, setTarget, running, rateTalk, talkRatings, MODES, TARGETS };
