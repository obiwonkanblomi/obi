'use strict';
// Host capacity for the Lab's model-download confirm popup: RAM + free disk for
// each machine, so we can tell "which Mac, and will it fit / run?" before pulling.
// Runs on the mini (residential); the MBP is reached over ssh (cached). Served via
// the mini relay's /hostinfo → the VPS Lab proxies to it (like search/providers).
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);

let mbpCache = { at: 0, data: null };

// Free GB on the volume where Ollama keeps its models (~/.ollama → home volume).
async function localDiskFreeGB() {
  try {
    const { stdout } = await pexec('df', ['-g', os.homedir()], { timeout: 4000 });
    const cols = stdout.trim().split('\n').pop().trim().split(/\s+/);
    const avail = parseInt(cols[3], 10);   // macOS `df -g`: … 1G-blocks Used Avail …
    return Number.isFinite(avail) ? avail : null;
  } catch { return null; }
}

// The MBP over ssh — memsize + free disk, in one call, cached 60s (no ssh spam).
async function mbpInfo() {
  if (Date.now() - mbpCache.at < 60000 && mbpCache.data) return mbpCache.data;
  let data = { up: false, ram: null, diskFree: null };
  try {
    const { stdout } = await pexec('ssh', ['-o', 'ConnectTimeout=4', 'mbp', 'sysctl -n hw.memsize; df -g ~ | tail -1'], { timeout: 8000 });
    const lines = stdout.trim().split('\n');
    const mem = parseInt(lines[0], 10);
    const avail = parseInt((lines[1] || '').trim().split(/\s+/)[3], 10);
    data = { up: true, ram: Number.isFinite(mem) ? Math.round(mem / 1e9) : null, diskFree: Number.isFinite(avail) ? avail : null };
  } catch { /* MBP asleep / unreachable → up:false */ }
  mbpCache = { at: Date.now(), data };
  return data;
}

async function get() {
  const [diskFree, mbp] = await Promise.all([localDiskFreeGB(), mbpInfo()]);
  return { mini: { ram: Math.round(os.totalmem() / 1e9), diskFree }, mbp };
}

module.exports = { get };
