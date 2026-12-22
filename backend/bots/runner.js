// Daemon entrypoint for the bot scheduler.
//
// Writes its PID to backend/bots/.runner.pid and tees logs to
// backend/bots/runner.log. SIGTERM / SIGINT trigger a clean shutdown.
// Designed to be detached (nohup / setsid / pm2). Not for interactive
// foreground use.

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { pool } = require('../src/db');
const scheduler = require('./scheduler');

const PID_FILE = path.join(__dirname, '.runner.pid');
const LOG_FILE = path.join(__dirname, 'runner.log');

function writePidFile() {
  if (fs.existsSync(PID_FILE)) {
    const old = parseInt(fs.readFileSync(PID_FILE, 'utf8').trim(), 10);
    if (Number.isFinite(old)) {
      try {
        // Signal 0 = "is this PID alive?"
        process.kill(old, 0);
        console.error(`runner already running (pid ${old}). Stop it first.`);
        process.exit(2);
      } catch {
        // stale pid file; fall through
      }
    }
  }
  fs.writeFileSync(PID_FILE, String(process.pid));
}

function removePidFile() {
  try { fs.unlinkSync(PID_FILE); } catch {}
}

async function main() {
  writePidFile();
  const out = fs.createWriteStream(LOG_FILE, { flags: 'a' });
  out.write(`\n=== runner pid=${process.pid} started at ${new Date().toISOString()} ===\n`);

  const ctrl = await scheduler.run({ out });

  const shutdown = (signal) => {
    out.write(`[${new Date().toISOString()}] received ${signal}, shutting down\n`);
    ctrl.stop();
    // Give in-flight workers a brief window to finish.
    setTimeout(async () => {
      try { await pool.end(); } catch {}
      removePidFile();
      out.end(() => process.exit(0));
    }, 1500);
  };

  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('uncaughtException', (e) => {
    out.write(`[${new Date().toISOString()}] uncaughtException ${e && e.stack || e}\n`);
  });
  process.on('unhandledRejection', (e) => {
    out.write(`[${new Date().toISOString()}] unhandledRejection ${e && e.stack || e}\n`);
  });
}

main().catch(e => {
  console.error('runner crashed:', e);
  removePidFile();
  process.exit(1);
});
