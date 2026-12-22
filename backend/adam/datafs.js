'use strict';
// Adam's data filesystem — his own workspace on disk and in Postgres.
// ~/adam-data/ on the mini:
//   statements/   — bank statements the user drops in (read-only input)
//   exports/      — files Adam creates (CSV, JSON, etc.)
//
// DB autonomy: Adam can create/query his own tracking tables. To keep him from
// touching Obi's data, all his custom tables MUST be prefixed "adam_tracker_".
// Core Obi tables (users, posts, messages, etc.) are off-limits for writes.

const fs = require('fs');
const path = require('path');
const os = require('os');
const { query } = require('../src/db');

const DATA_ROOT = path.join(os.homedir(), 'adam-data');
const STATEMENTS_DIR = path.join(DATA_ROOT, 'statements');
const EXPORTS_DIR = path.join(DATA_ROOT, 'exports');

function ensureDirs() {
  fs.mkdirSync(STATEMENTS_DIR, { recursive: true });
  fs.mkdirSync(EXPORTS_DIR, { recursive: true });
}

// ── Files ─────────────────────────────────────────────────────────────────────

function safeExportPath(filename) {
  const base = path.basename(filename).replace(/[^a-zA-Z0-9_\-. ]/g, '_');
  return path.join(EXPORTS_DIR, base);
}

function safeStatementPath(filename) {
  const base = path.basename(filename);
  return path.join(STATEMENTS_DIR, base);
}

function listStatements() {
  ensureDirs();
  return fs.readdirSync(STATEMENTS_DIR).filter(f => !f.startsWith('.'));
}

function listExports() {
  ensureDirs();
  return fs.readdirSync(EXPORTS_DIR).filter(f => !f.startsWith('.'));
}

// Write a CSV file to ~/adam-data/exports/
function writeCSV(filename, rows, columns) {
  ensureDirs();
  if (!filename.endsWith('.csv')) filename += '.csv';
  const filePath = safeExportPath(filename);
  const cols = columns || (rows[0] ? Object.keys(rows[0]) : []);
  const header = cols.join(',');
  const body = rows.map(r => cols.map(c => {
    const v = String(r[c] === undefined || r[c] === null ? '' : r[c]).replace(/"/g, '""');
    return /[,"\n]/.test(v) ? `"${v}"` : v;
  }).join(',')).join('\n');
  fs.writeFileSync(filePath, header + '\n' + body, 'utf8');
  return filePath;
}

// Write a JSON file to ~/adam-data/exports/
function writeJSON(filename, data) {
  ensureDirs();
  if (!filename.endsWith('.json')) filename += '.json';
  const filePath = safeExportPath(filename);
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
  return filePath;
}

// Write RAW text to ~/adam-data/exports/ — for actual source files (.py, .js,
// .md, .sh, etc.), unlike writeCSV/writeJSON which are row-shaped/report-only.
function writeText(filename, content) {
  ensureDirs();
  const filePath = safeExportPath(filename);
  fs.writeFileSync(filePath, String(content ?? ''), 'utf8');
  return filePath;
}

// Read any file from ~/adam-data/
function readDataFile(filename) {
  ensureDirs();
  // Try exports first, then statements
  for (const dir of [EXPORTS_DIR, STATEMENTS_DIR]) {
    const p = path.join(dir, path.basename(filename));
    if (fs.existsSync(p)) return { path: p, content: fs.readFileSync(p, 'utf8'), dir: path.relative(DATA_ROOT, dir) };
  }
  throw new Error(`file not found: ${filename} — put statements in ~/adam-data/statements/, or check ~/adam-data/exports/ for created files`);
}

// ── DB autonomy ───────────────────────────────────────────────────────────────

// Block DDL/DML on core Obi tables. Adam can only touch his own adam_tracker_* namespace.
const BLOCKED_TABLES = /\b(users|posts|messages|conversations|follows|likes|comments|channels|broadcasts|albums|tracks|media|notifications|invite_keys|blocked_users|push_subscriptions|obi_code_chunks|adam_ops|adam_memory|adam_self_model|adam_people|adam_feedback|adam_goals|adam_focus|adam_drives|adam_instinct|adam_chess|adam_code_actions|adam_claude_calls|adam_budget_income|adam_budget_expenses|adam_budget_transactions|adam_budget_goals|adam_reading_queue)\b/i;
const TRACKER_PREFIX = /adam_tracker_[a-z][a-z0-9_]{0,60}/i;

function guardSQL(sql) {
  const normalized = sql.replace(/--.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '').trim();
  const upper = normalized.toUpperCase();
  // No DROP on anything, no TRUNCATE
  if (/\bDROP\b/.test(upper)) throw new Error('DROP is not allowed — use DELETE to remove rows, or ask me to delete the tracker table for you');
  // CREATE TABLE must use adam_tracker_ prefix
  if (/\bCREATE\s+TABLE\b/i.test(normalized)) {
    if (!TRACKER_PREFIX.test(normalized)) throw new Error('custom tables must be named adam_tracker_<name> to stay in your own namespace');
  }
  // INSERT/UPDATE/DELETE/TRUNCATE must not touch core Obi tables
  if (/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/.test(upper)) {
    if (BLOCKED_TABLES.test(normalized)) throw new Error('writes to core Obi tables are off-limits — I can only write to my own adam_tracker_* tables');
  }
  return normalized;
}

async function runSQL(sql, label = '') {
  const safe = guardSQL(sql);
  const result = await query(safe);
  return { rows: result.rows || [], rowCount: result.rowCount, command: result.command, label };
}

async function listTrackerTables() {
  const r = await query(`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name LIKE 'adam_tracker_%' ORDER BY table_name`);
  return r.rows.map(x => x.table_name);
}

module.exports = {
  DATA_ROOT, STATEMENTS_DIR, EXPORTS_DIR,
  listStatements, listExports, writeCSV, writeJSON, writeText, readDataFile,
  safeStatementPath, safeExportPath,
  runSQL, listTrackerTables, guardSQL,
};
