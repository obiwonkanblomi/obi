'use strict';
// Adam's DELEGATED CODER (2026-08-28) — the persona A/B verdict made the
// division of labor official: identity conditioning (full OR slim persona)
// tips the 27B into verbatim-repeat loops the moment a bug resists its first
// fix, while the bare model finishes. So Adam no longer types code in long
// agentic sessions — he DELEGATES: this module spawns the pi coding agent
// (bare Qwen coder, no persona) on the mini, in a sandboxed work folder, and
// Adam dispatches/reviews via the code_project / code_project_status tools.
// Runs ON THE MINI (pi + the MLX bridge live here); the VPS Lab reaches it
// through the :8787 relay like every other mini-delegated capability.
//
// Ops facts baked in from the bake-off: `pi -p` MUST get closed stdin or it
// hangs at 0% CPU waiting for EOF; and pi has NO loop containment, so every
// job carries a hard wall-clock cap (the model's repeat-attractor otherwise
// grinds silently for hours).
//
// DORMANT since 2026-09-13 (Adam parked): the `adam-coder/` provider below was
// registered by ~/.pi/agent/extensions/adam.ts, now moved to extensions-parked/.
// Unpark adam.ts or repoint ADAM_CODER... to a rigging provider to revive this.
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const WORK_ROOT = process.env.ADAM_PICODE_ROOT || path.join(os.homedir(), 'adam-pi-work');
const PI_BIN = process.env.ADAM_PICODE_BIN || '/opt/homebrew/bin/pi';
const MODEL = () => process.env.ADAM_CODER_MODEL || 'mlx-community/Qwen3.8-27B-4bit';   // same env name adam.ts (pi) reads — one coder pin (2026-09-05)
const CAP_MIN = () => parseInt(process.env.ADAM_PICODE_TIMEOUT_MIN || '45', 10);

const jobs = new Map();   // id → { id, project, dir, log, started, state, exit }

const slug = (s) => String(s || 'project').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[-.]+|[-.]+$/g, '').slice(0, 60) || 'project';

function start({ task, project } = {}) {
  if (!task || !String(task).trim()) return { error: 'task is required — describe what to build or fix, with concrete details' };
  const p = slug(project);
  for (const j of jobs.values()) {
    if (j.project === p && j.state === 'running') return { error: `a coding job is already running on "${p}" — check code_project_status for job "${j.id}" instead of starting another`, job: j.id };
  }
  const dir = path.join(WORK_ROOT, p);
  const logDir = path.join(WORK_ROOT, '.logs');
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(logDir, { recursive: true });
  const id = `${p}-${Date.now().toString(36)}`;
  const log = path.join(logDir, `${id}.log`);
  let child;
  try {
    const out = fs.openSync(log, 'w');
    // stdin MUST be closed ('ignore') — pi -p waits forever for stdin EOF otherwise.
    // Provider `adam-coder` is registered unconditionally by ~/.pi/agent/extensions/adam.ts
    // (the old `mbp-mlx` only existed while the owner's interactive /rigging was set to
    // mbp — Adam's coder silently broke whenever it wasn't, 2026-09-05). ADAM_SUBAGENT=1
    // makes adam.ts/guards.ts/rigging.ts run in headless sub-agent mode (providers +
    // degeneracy guard only; no persona, no prompts, no network refresh).
    child = spawn(PI_BIN, ['--no-session', '--model', `adam-coder/${MODEL()}`, '--thinking', 'off', '-p', String(task)],
      { cwd: dir, stdio: ['ignore', out, out], env: { ...process.env, ADAM_SUBAGENT: '1', RIGGING_SUBAGENT: '1' } });
    const job = { id, project: p, dir, log, started: Date.now(), state: 'running', exit: null };
    jobs.set(id, job);
    // Hard cap: pi only has the extension guards (guards.ts degeneracy/repeat), and the coder's known failure mode is a
    // silent verbatim-repeat grind. Better a killed job with a readable log
    // than hours of wasted MBP compute.
    const killer = setTimeout(() => { if (job.state === 'running') { job.state = 'timeout'; try { child.kill('SIGKILL'); } catch { /* gone */ } } }, CAP_MIN() * 60000);
    child.on('exit', (code) => { clearTimeout(killer); if (job.state === 'running') job.state = code === 0 ? 'done' : 'error'; job.exit = code; try { fs.closeSync(out); } catch { /* closed */ } });
    child.on('error', (e) => { clearTimeout(killer); job.state = 'error'; job.err = e.message; });
    return { job: id, dir, note: `coder dispatched on "${p}" — it typically needs 15–40 minutes. Check code_project_status with this job id later (do NOT start another job on this project meanwhile). Hard cap ${CAP_MIN()} min.` };
  } catch (e) { return { error: `could not start the coder: ${e.message}` }; }
}

// Shallow project listing so Adam can see what the coder produced without a
// separate file-tool round trip. Depth 2, capped count — a summary, not a dump.
function listFiles(dir, depth = 2, cap = 40) {
  const outFiles = [];
  const walk = (d, lvl) => {
    if (lvl > depth || outFiles.length >= cap) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (outFiles.length >= cap) return;
      if (e.name.startsWith('.')) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) walk(full, lvl + 1);
      else { let sz = 0; try { sz = fs.statSync(full).size; } catch { /* */ } outFiles.push(`${path.relative(dir, full)} (${sz}b)`); }
    }
  };
  walk(dir, 0);
  return outFiles;
}

function status(jobId) {
  const job = jobs.get(String(jobId || ''));
  if (!job) {
    const running = [...jobs.values()].filter((j) => j.state === 'running').map((j) => j.id);
    return { error: `unknown job id "${jobId}"${running.length ? ` — currently running: ${running.join(', ')}` : ' — no jobs are running (the relay may have restarted; the work folder itself survives under ' + WORK_ROOT + ')'}` };
  }
  let tail = '';
  try { const s = fs.readFileSync(job.log, 'utf8'); tail = s.slice(-1500); } catch { /* no log yet */ }
  return {
    job: job.id,
    state: job.state,   // running | done | error | timeout
    minutes: Math.round((Date.now() - job.started) / 60000),
    dir: job.dir,
    files: listFiles(job.dir),
    coder_output_tail: tail,
    ...(job.state === 'timeout' ? { note: `the coder hit the ${CAP_MIN()}-minute cap and was stopped — it likely looped on a stubborn bug. Review the files and output tail; a NEW code_project task can describe the specific remaining bug for a fresh attempt.` } : {}),
    ...(job.err ? { err: job.err } : {}),
  };
}

module.exports = { start, status };
