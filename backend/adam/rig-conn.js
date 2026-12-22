'use strict';
// The mini ↔ 5070 Ti-rig ComfyUI link: diagnose it, and reconnect it on demand.
//
// Adam reaches the rig's ComfyUI at COMFY_RIG_URL (normally the rig's LAN IP:8188,
// or a 127.0.0.1 SSH port-forward). Three states drive his pivot logic in comfy.js:
//   • 'up'      — the render endpoint answers; render on the rig as usual.
//   • 'severed' — the endpoint is down BUT the rig machine still answers over ssh;
//                 the link was cut and can be brought back (with the owner's OK).
//   • 'offline' — the machine itself is unreachable (powered off / away from home);
//                 no point asking to reconnect — pivot straight to a local fallback.
//
// Reconnect = relaunch ComfyUI on the rig via its Interactive/Highest scheduled
// task (the same cross-session pattern AdamBootGears uses for the game), or, if
// COMFY_RIG_URL is a loopback URL, re-open the SSH port-forward. Both overridable
// by env for the owner's exact setup. See [[adam-gen-cortex]] / rigdl.js.
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);
const { COMFY_RIG_URL, RELAY_BASE } = require('./config');

// On the VPS (RELAY_BASE set) only the mini can reach the rig, so the machine
// check + reconnect are delegated to the mini's relay; on the mini they run here.
const VIA_RELAY = !!RELAY_BASE;
async function relayGet(path, ms) {
  const r = await fetch(`${RELAY_BASE}${path}`, { signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`relay ${r.status}`);
  return r.json();
}

const SSH_HOST = process.env.ADAM_RIG_SSH || 'winrig';
const COMFY_TASK = process.env.ADAM_RIG_COMFY_TASK || 'ComfyUI';   // the rig's ComfyUI scheduled task
const COMFY_PORT = process.env.ADAM_RIG_COMFY_PORT || '8188';       // rig-side ComfyUI port (for the tunnel form)
const RECONNECT_WAIT_MS = parseInt(process.env.ADAM_RIG_RECONNECT_WAIT_MS || '75000', 10);

// Does the ComfyUI endpoint itself answer right now?
async function endpointUp(ms = 2500) {
  if (!COMFY_RIG_URL) return false;
  try { const r = await fetch(`${COMFY_RIG_URL}/system_stats`, { signal: AbortSignal.timeout(ms) }); return r.ok; }
  catch { return false; }
}

// Is the rig MACHINE reachable over ssh (distinct from ComfyUI being up)? This is
// what separates "the link was severed" (fixable) from "the rig is off" (pivot).
async function machineUp(ms = 6000) {
  try {
    await pexec('ssh', ['-o', `ConnectTimeout=${Math.max(3, Math.round(ms / 1000))}`, '-o', 'BatchMode=yes', SSH_HOST, 'echo ok'], { timeout: ms + 3000 });
    return true;
  } catch { return false; }
}

// 'up' | 'severed' | 'offline'
async function diagnose() {
  if (await endpointUp()) return { state: 'up' };
  // Endpoint down. Only the mini can tell if the rig MACHINE is reachable; from the
  // VPS, ask it (it checks the rig directly). Relay unreachable → treat as offline.
  if (VIA_RELAY) { try { return await relayGet('/comfy-rig-state', 12000); } catch { return { state: 'offline' }; } }
  if (await machineUp()) return { state: 'severed' };
  return { state: 'offline' };
}

function isLoopbackUrl() {
  try { const h = new URL(COMFY_RIG_URL).hostname; return h === '127.0.0.1' || h === 'localhost'; }
  catch { return false; }
}

// Bring the link back, then wait for the endpoint to actually answer. Returns
// true only once ComfyUI responds (so the caller can render immediately after).
async function reestablish({ waitMs = RECONNECT_WAIT_MS, log = () => {} } = {}) {
  if (!COMFY_RIG_URL) return false;
  // On the VPS: have the mini do the actual reconnect (it starts the rig's ComfyUI),
  // then wait for OUR own endpoint (the tunnel to the rig) to come up.
  if (VIA_RELAY) {
    log('reconnecting the rig via the mini relay');
    try { await relayGet('/comfy-rig-reconnect', waitMs + 15000); } catch (e) { log(`relay reconnect failed: ${e.message}`); }
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) { await new Promise((r) => setTimeout(r, 2000)); if (await endpointUp(2500)) return true; }
    return endpointUp(2500);
  }
  if (isLoopbackUrl()) {
    // Loopback COMFY_RIG_URL ⇒ the link is an SSH port-forward; (re)open it.
    const localPort = new URL(COMFY_RIG_URL).port || COMFY_PORT;
    log(`re-opening the SSH port-forward ${localPort} → ${SSH_HOST}:${COMFY_PORT}`);
    try { spawn('ssh', ['-f', '-N', '-o', 'ExitOnForwardFailure=yes', '-L', `${localPort}:127.0.0.1:${COMFY_PORT}`, SSH_HOST], { detached: true, stdio: 'ignore' }).unref(); }
    catch (e) { log(`tunnel spawn failed: ${e.message}`); }
  } else {
    // Direct-LAN COMFY_RIG_URL ⇒ ComfyUI isn't running; relaunch it via its
    // Interactive/Highest scheduled task (crosses the ssh session into the rig's
    // GPU desktop session, like AdamBootGears). Fire-and-forget; we poll below.
    log(`starting the '${COMFY_TASK}' scheduled task on ${SSH_HOST}`);
    try {
      await pexec('ssh', ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', SSH_HOST,
        `schtasks /run /tn "${COMFY_TASK}"`], { timeout: 20000 });
    } catch (e) { log(`schtasks run failed: ${e.message}`); }
  }
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2500));
    if (await endpointUp(2500)) { log('endpoint is back up'); return true; }
  }
  log('endpoint did not come back in time');
  return false;
}

module.exports = { diagnose, reestablish, endpointUp, machineUp, SSH_HOST, COMFY_TASK };
