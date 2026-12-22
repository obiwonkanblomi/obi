'use strict';
// Adam's coding faculty, Phase 1 ("Hands") — file read/search/edit/write over
// SSH against a Windows project on the rig, hard-scoped to ONE allowlisted
// project root (ADAM_CODE_ROOT). File tools only for now — no run_command
// (arbitrary execution is a materially bigger trust surface; deferred as its
// own fast-follow with a dedicated approval-gating decision).
//
// Runs on the mini (the only machine that can reach the rig — see rigdl.js).
// Follows rigdl.js's proven pattern: PowerShell via -EncodedCommand (UTF-16LE
// base64) to dodge cmd/PowerShell quoting entirely, rather than trying to
// escape shell metacharacters in interpolated strings. File content ALSO
// travels as base64 in both directions (not raw text over the SSH channel)
// so arbitrary bytes (quotes, newlines, unicode) can never corrupt the
// script or get mangled in transit.
//
// Containment is two-layer: a LOCAL pre-check rejects any path with ".."
// segments, a drive letter, or a UNC prefix before anything goes over SSH;
// a REMOTE PowerShell-side Resolve-Path + prefix check is the actual
// authority (only the remote side can resolve symlinks/junctions on that
// filesystem). Two variants: existing-target (read/list/search — the target
// itself must already exist) and write-target (its PARENT must resolve
// inside root; the file itself may not exist yet).
const { execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);
const { query } = require('../src/db');
const rigGate = require('./rig-gate');

// The rig requires the owner's explicit Yes/No before any SSH call reaches
// it — every single time by default, UNLESS the owner has explicitly opened
// a time-boxed 'code' building session (see rig-gate.js), scoped to this
// faculty only (never generation). Throws a plain error (surfaces as a
// normal tool error to the reasoning loop, which reports it honestly) on
// denial/timeout.
async function gate(reason) {
  const r = await rigGate.requestAccess(reason, { scope: 'code' });
  if (!r.approved) throw new Error(r.timedOut ? 'no answer from the owner in time — rig access not granted' : 'the owner said no — rig access not granted');
}

const SSH_HOST = process.env.ADAM_RIG_SSH || 'winrig';
const PROJECT_ROOT = process.env.ADAM_CODE_ROOT || null;   // one allowlisted Windows path

function sshArgs(remote) {
  return ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=20', SSH_HOST, remote];
}

function requireRoot() {
  if (!PROJECT_ROOT) throw new Error('ADAM_CODE_ROOT is not set — no project root allowlisted');
}

// A relative path we're willing to send over SSH at all — checked BEFORE
// anything touches the network. Forward or back slashes both normalized;
// ".." anywhere, a drive letter, or a UNC prefix are rejected outright.
function safeRelPath(p) {
  const raw = String(p || '').trim();
  // Checked on the RAW string, before any stripping — a leading-slash strip
  // done first would erase the very prefix a UNC check needs to see.
  if (/^[a-zA-Z]:/.test(raw) || /^\\\\/.test(raw) || /^\/\//.test(raw)) throw new Error('absolute paths / drive letters / UNC paths are not allowed — must be relative to the project root');
  const s = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!s) throw new Error('a relative path is required');
  if (s.split('/').includes('..')) throw new Error('".." is not allowed in the path');
  return s;
}

async function runPS(psScript, { timeout = 20000, maxBuffer = 8 << 20 } = {}) {
  const b64 = Buffer.from(psScript, 'utf16le').toString('base64');
  try {
    const { stdout } = await pexec('ssh', sshArgs(`powershell -NoProfile -NonInteractive -EncodedCommand ${b64}`), { timeout, maxBuffer });
    return JSON.parse(String(stdout).trim() || '{}');
  } catch (e) {
    const s = String(e.stderr || e.message || '');
    if (/Could not resolve hostname|Connection (timed out|refused)|kex_exchange|ssh:/i.test(s)) throw new Error('rig unreachable — is it powered on?');
    throw new Error(s.replace(/\s+/g, ' ').trim().slice(-300) || 'command failed');
  }
}

// $rel is delivered base64-encoded and decoded ON THE REMOTE SIDE so it never
// has to be string-interpolated into the PS script (eliminates injection risk
// entirely, regardless of what characters the path contains).
const PS_PREAMBLE = (root, rel) => `
$ErrorActionPreference = 'Stop'
$root = '${root.replace(/'/g, "''")}'
$relB64 = '${Buffer.from(rel, 'utf8').toString('base64')}'
$rel = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($relB64))
$target = Join-Path $root $rel
$rootFull = (Resolve-Path -LiteralPath $root).Path
`;

// For read/list/search — the target itself must already exist and resolve
// inside root.
const CONTAIN_CHECK_EXISTING = `
if (-not (Test-Path -LiteralPath $target)) { Write-Output (ConvertTo-Json @{ error = 'not found: ' + $rel }); exit 0 }
$targetFull = (Resolve-Path -LiteralPath $target).Path
if (-not ($targetFull -eq $rootFull -or $targetFull.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar))) {
  Write-Output (ConvertTo-Json @{ error = 'path escaped the project root — rejected' }); exit 0
}
`;

// For write — the file may not exist yet, so we validate its PARENT
// directory instead (creating it first if needed).
const CONTAIN_CHECK_WRITE = `
$parent = Split-Path $target
if (-not (Test-Path -LiteralPath $parent)) { New-Item -ItemType Directory -Force -Path $parent | Out-Null }
$parentFull = (Resolve-Path -LiteralPath $parent).Path
if (-not ($parentFull -eq $rootFull -or $parentFull.StartsWith($rootFull + [IO.Path]::DirectorySeparatorChar))) {
  Write-Output (ConvertTo-Json @{ error = 'path escaped the project root — rejected' }); exit 0
}
`;

async function listDir(relPath) {
  requireRoot();
  const rel = safeRelPath(relPath || '.');
  await gate(`List directory: ${rel}`);
  const ps = PS_PREAMBLE(PROJECT_ROOT, rel) + CONTAIN_CHECK_EXISTING + `
$items = Get-ChildItem -LiteralPath $target | ForEach-Object { @{ name = $_.Name; isDir = $_.PSIsContainer; size = if ($_.PSIsContainer) { $null } else { $_.Length } } }
Write-Output (ConvertTo-Json @{ path = $rel; items = @($items) } -Depth 4)`;
  return runPS(ps);
}

// Ungated internal implementation — editFile() gates once for the whole
// logical edit, then calls this directly so a single edit doesn't trigger two
// separate owner prompts (one for the read, one for the write).
async function readFileImpl(relPath) {
  requireRoot();
  const rel = safeRelPath(relPath);
  const ps = PS_PREAMBLE(PROJECT_ROOT, rel) + CONTAIN_CHECK_EXISTING + `
if ((Get-Item -LiteralPath $target).PSIsContainer) { Write-Output (ConvertTo-Json @{ error = $rel + ' is a directory, not a file' }); exit 0 }
$bytes = [IO.File]::ReadAllBytes($target)
Write-Output (ConvertTo-Json @{ path = $rel; b64 = [Convert]::ToBase64String($bytes); bytes = $bytes.Length })`;
  const out = await runPS(ps, { maxBuffer: 16 << 20 });
  if (out.error) return out;
  const content = Buffer.from(out.b64, 'base64').toString('utf8');
  const lines = content.split('\n');
  const truncated = lines.length > 400;
  return { path: out.path, content: truncated ? lines.slice(0, 400).join('\n') : content, total_lines: lines.length, truncated };
}

async function readFile(relPath) {
  const rel = safeRelPath(relPath);
  await gate(`Read file: ${rel}`);
  return readFileImpl(rel);
}

// grep-equivalent — PowerShell Select-String, literal-string match (not regex,
// matching grep_obi_code's semantics) so an LLM-supplied pattern with regex
// metacharacters behaves predictably.
async function searchCode(pattern, relDir) {
  requireRoot();
  const rel = safeRelPath(relDir || '.');
  await gate(`Search code: "${String(pattern || '').slice(0, 60)}" in ${rel}`);
  const patB64 = Buffer.from(String(pattern || ''), 'utf8').toString('base64');
  const ps = PS_PREAMBLE(PROJECT_ROOT, rel) + CONTAIN_CHECK_EXISTING + `
$patB64 = '${patB64}'
$pat = [System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($patB64))
if (-not $pat) { Write-Output (ConvertTo-Json @{ error = 'pattern required' }); exit 0 }
$hits = Get-ChildItem -LiteralPath $target -Recurse -File -ErrorAction SilentlyContinue |
  Where-Object { $_.Extension -match '\\.(js|ts|tsx|jsx|json|zs|zc|acs|txt|md|cfg|ini)$' } |
  Select-String -SimpleMatch -Pattern $pat -ErrorAction SilentlyContinue |
  Select-Object -First 40
$matches = $hits | ForEach-Object { @{ file = $_.Path.Substring($rootFull.Length + 1); line = $_.LineNumber; text = $_.Line.Trim() } }
Write-Output (ConvertTo-Json @{ matches = @($matches) } -Depth 4)`;
  return runPS(ps, { timeout: 30000 });
}

// Extends the existing adam_code_actions table (008_adam_code_faculty.sql,
// Obi-repo-only originally) with a target column so winrig actions log
// alongside the existing Obi-repo rows in the same review surface, instead
// of a separate table.
// Non-fatal: adam_code_actions was created by an earlier migration under a
// different DB role, and the app's normal connection user doesn't own it —
// ALTER TABLE requires ownership, not just INSERT/SELECT privileges. A
// permission failure here must NOT crash the whole boot sequence (this
// learned the hard way: it did, once). logAction()'s own INSERT is already
// wrapped separately and degrades gracefully (falls back to no target
// column) if this never succeeds.
async function ensureSchema() {
  try { await query(`ALTER TABLE adam_code_actions ADD COLUMN IF NOT EXISTS target TEXT DEFAULT 'obi'`); }
  catch (e) { console.log(`[adam/code] ensureSchema skipped (non-fatal): ${e.message}`); }
}

async function logAction(action, filePath, reason, outcome) {
  try {
    await query(
      `INSERT INTO adam_code_actions (action, file_path, reason, outcome, status, target) VALUES ($1,$2,$3,$4,'done','winrig')`,
      [action, filePath, reason, outcome || null],
    );
  } catch { /* non-fatal — log failure shouldn't block the write */ }
}

// Full overwrite (create or replace) — file-write trust model is unchanged
// (no separate approval gate for the EDIT ITSELF, a pre-write backup + audit
// log), but reaching the rig at all still requires the owner's Yes/No.
async function writeFileImpl(relPath, content, reason) {
  requireRoot();
  if (content == null || !reason) throw new Error('content and reason are required');
  const rel = safeRelPath(relPath);
  const b64 = Buffer.from(String(content), 'utf8').toString('base64');
  const ps = PS_PREAMBLE(PROJECT_ROOT, rel) + CONTAIN_CHECK_WRITE + `
$backupPath = $null
if (Test-Path -LiteralPath $target -PathType Leaf) {
  $backupPath = "$target.adam-backup-$([DateTimeOffset]::UtcNow.ToUnixTimeSeconds())"
  Copy-Item -LiteralPath $target -Destination $backupPath -Force
}
$bytes = [Convert]::FromBase64String('${b64}')
[IO.File]::WriteAllBytes($target, $bytes)
Write-Output (ConvertTo-Json @{ ok = $true; bytes = $bytes.Length; backed_up_to = $backupPath })`;
  const out = await runPS(ps, { maxBuffer: 16 << 20 });
  await logAction('write', rel, reason, out.error || null);
  return out;
}

async function writeFile(relPath, content, reason) {
  const rel = safeRelPath(relPath);
  await gate(`Write file: ${rel} — ${String(reason || '').slice(0, 100)}`);
  return writeFileImpl(rel, content, reason);
}

// Surgical edit — verifies oldText appears EXACTLY ONCE in the current file
// before replacing (mirrors how an LLM should edit: small, targeted,
// verified changes rather than reproducing a whole file — small models
// fumble full-file diffs). Refuses on zero or multiple matches so an
// ambiguous edit never silently clobbers the wrong occurrence. Gates ONCE for
// the whole logical edit (not once for the read and again for the write).
async function editFile(relPath, oldText, newText, reason) {
  requireRoot();
  if (!oldText || newText == null || !reason) throw new Error('oldText, newText, and reason are required');
  const rel = safeRelPath(relPath);
  await gate(`Edit file: ${rel} — ${String(reason).slice(0, 100)}`);
  const current = await readFileImpl(rel);
  if (current.error) return current;
  if (current.truncated) return { error: 'file is too large to edit safely via this tool (truncated on read) — use write_file with the full intended content instead' };
  const count = current.content.split(oldText).length - 1;
  if (count === 0) return { error: 'oldText not found in the file — nothing changed' };
  if (count > 1) return { error: `oldText matches ${count} times — must be unique; include more surrounding context` };
  const next = current.content.replace(oldText, newText);
  return writeFileImpl(rel, next, reason);
}

module.exports = { listDir, readFile, searchCode, writeFile, editFile, ensureSchema };
