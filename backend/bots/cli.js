// Thin CLI wrapper for the bot runner.
//
//   node bots/cli.js start     -- detach + start runner.js
//   node bots/cli.js stop      -- SIGTERM the running runner
//   node bots/cli.js status    -- alive? pid? log tail?
//   node bots/cli.js logs      -- tail runner.log
//
// Designed to be wired into package.json scripts. Each command exits 0
// on success, non-zero on failure.

const fs = require('fs');
const path = require('path');
const { spawn, execSync } = require('child_process');

const ROOT = __dirname;
const PID_FILE = path.join(ROOT, '.runner.pid');
const LOG_FILE = path.join(ROOT, 'runner.log');
const RUNNER = path.join(ROOT, 'runner.js');

function readPid() {
  if (!fs.existsSync(PID_FILE)) return null;
  const n = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
  return Number.isFinite(n) ? n : null;
}

function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function cmdStart() {
  const existing = readPid();
  if (isAlive(existing)) {
    console.log(`already running (pid ${existing})`);
    process.exit(0);
  }
  if (existing && !isAlive(existing)) {
    fs.unlinkSync(PID_FILE);
  }
  const child = spawn(process.execPath, [RUNNER], {
    detached: true,
    stdio: 'ignore',
    cwd: path.join(ROOT, '..'),
    env: process.env,
  });
  child.unref();
  // The runner writes its own PID file once started. We just wait briefly
  // and then report status.
  setTimeout(() => {
    const pid = readPid();
    if (isAlive(pid)) {
      console.log(`started (pid ${pid}). logs: ${LOG_FILE}`);
      process.exit(0);
    } else {
      console.error('failed to start; check logs');
      process.exit(1);
    }
  }, 1200);
}

function cmdStop() {
  const pid = readPid();
  if (!pid) {
    console.log('not running (no pid file)');
    process.exit(0);
  }
  if (!isAlive(pid)) {
    console.log(`stale pid file (pid ${pid} not alive); cleaning up`);
    try { fs.unlinkSync(PID_FILE); } catch {}
    process.exit(0);
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    console.error(`failed to signal pid ${pid}:`, e.message);
    process.exit(1);
  }
  // Wait up to 6s for it to exit.
  const deadline = Date.now() + 6000;
  const wait = () => {
    if (!isAlive(pid)) {
      console.log(`stopped (pid ${pid})`);
      process.exit(0);
    }
    if (Date.now() > deadline) {
      console.error(`pid ${pid} did not exit after 6s; you may need to kill -9`);
      process.exit(1);
    }
    setTimeout(wait, 200);
  };
  wait();
}

function cmdStatus() {
  const pid = readPid();
  const alive = isAlive(pid);
  if (alive) {
    console.log(`running (pid ${pid})`);
    // Show last 5 log lines for context.
    try {
      const out = execSync(`tail -n 5 "${LOG_FILE}"`, { encoding: 'utf8' });
      process.stdout.write(out);
    } catch {}
  } else if (pid) {
    console.log(`not running (stale pid file at ${PID_FILE}, pid ${pid} dead)`);
  } else {
    console.log('not running');
  }
}

function cmdLogs() {
  if (!fs.existsSync(LOG_FILE)) {
    console.log('no log file yet');
    return;
  }
  const child = spawn('tail', ['-f', LOG_FILE], { stdio: 'inherit' });
  child.on('exit', code => process.exit(code || 0));
}

const cmd = process.argv[2];
switch (cmd) {
  case 'start':  cmdStart();  break;
  case 'stop':   cmdStop();   break;
  case 'status': cmdStatus(); break;
  case 'logs':   cmdLogs();   break;
  default:
    console.error('usage: cli.js {start|stop|status|logs}');
    process.exit(2);
}
