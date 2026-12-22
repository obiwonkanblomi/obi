'use strict';
// Is the RTX 5070 Ti rig "yours right now," or free for Adam to render on?
// Two signals, either one can call it busy:
//   1. Live GPU utilization, read via `nvidia-smi.exe` over the same ssh
//      channel rigdl.js already uses to reach the rig (it's a separate
//      Windows box — see rigdl.js's header comment).
//   2. A manual lockfile you control directly (`touch`/`rm` it, or the Lab
//      toggle below writes it) — this ALWAYS wins over the utilization read,
//      because auto-detection can be wrong and your "no" should be
//      unconditional, not a vote.
// comfy.js calls isAvailable() right before it would dispatch a job to the
// rig; it does NOT replace the existing up()/system_stats reachability check
// (this answers "busy or free," not "on or off").
const { execFile } = require('child_process');
const { promisify } = require('util');
const fs = require('fs');
const pexec = promisify(execFile);

const SSH_HOST = process.env.ADAM_RIG_SSH || 'winrig';
const LOCK_FILE = process.env.ADAM_RIG_LOCK_FILE || `${process.env.HOME}/.rig-reserved`;
const BUSY_PCT = parseInt(process.env.ADAM_RIG_BUSY_PCT || '25', 10);   // GPU util % treated as "someone's using it"
const CACHE_MS = 8000;   // an ssh round-trip per generation request is fine; per-tick would not be

function sshArgs(remote) {
  return ['-o', 'ConnectTimeout=6', '-o', 'BatchMode=yes', SSH_HOST, remote];
}

let cache = { at: 0, data: null };

// One ssh round-trip: current GPU utilization % + VRAM used. offline=true
// means the rig couldn't be reached at all (distinct from "reachable but
// idle") — callers should NOT treat offline as busy, since the existing
// up()/system_stats check in comfy.js already handles "rig asleep" and this
// module only answers the separate "busy vs free" question.
async function readGpu() {
  if (Date.now() - cache.at < CACHE_MS && cache.data) return cache.data;
  let data;
  try {
    const { stdout } = await pexec('ssh', sshArgs('nvidia-smi.exe --query-gpu=utilization.gpu,memory.used --format=csv,noheader,nounits'), { timeout: 10000, maxBuffer: 1 << 16 });
    const [utilPct, memUsedMB] = String(stdout).trim().split(',').map((s) => parseInt(s.trim(), 10));
    data = { utilPct: Number.isFinite(utilPct) ? utilPct : null, memUsedMB: Number.isFinite(memUsedMB) ? memUsedMB : null, offline: false };
  } catch {
    data = { utilPct: null, memUsedMB: null, offline: true };
  }
  cache = { at: Date.now(), data };
  return data;
}

function manuallyReserved() {
  try { return fs.existsSync(LOCK_FILE); } catch { return false; }
}

// Does ComfyUI itself have anything queued/running right now? Used to avoid
// blaming Adam's own render for the utilization it's causing.
async function comfyBusy(comfyUrl) {
  if (!comfyUrl) return null;   // unknown — caller falls back to the raw utilization read
  try {
    const r = await fetch(`${comfyUrl}/queue`, { signal: AbortSignal.timeout(3000) });
    if (!r.ok) return null;
    const j = await r.json();
    return (j.queue_running?.length || 0) + (j.queue_pending?.length || 0) > 0;
  } catch { return null; }
}

// The one function callers need. Pass the rig's ComfyUI url (comfy.js already
// has it) so a job Adam himself queued doesn't get mistaken for you gaming.
async function isAvailable({ comfyUrl } = {}) {
  if (manuallyReserved()) return { available: false, reason: 'reserved — the lockfile is set, so this is a hard no regardless of GPU load' };
  const [g, ownJob] = await Promise.all([readGpu(), comfyBusy(comfyUrl)]);
  if (g.offline) return { available: true, reason: null };   // can't tell; don't block on an unreachable read
  if (ownJob === true) return { available: true, reason: null };   // it's his own render driving the number
  if (g.utilPct != null && g.utilPct >= BUSY_PCT) {
    return { available: false, reason: `GPU at ${g.utilPct}% with nothing of his queued — looks like you're using it` };
  }
  return { available: true, reason: null };
}

function reserve() { try { fs.writeFileSync(LOCK_FILE, new Date().toISOString()); return true; } catch { return false; } }
function release() { try { fs.unlinkSync(LOCK_FILE); return true; } catch { return false; } }

module.exports = { isAvailable, readGpu, manuallyReserved, reserve, release };
