'use strict';
// Downloading gen models straight onto the RTX 5070 Ti rig for its ComfyUI.
//
// Runs on the mini — the ONLY machine allowed to reach the rig (8188 + ssh are
// firewalled to the mini). It kicks `curl.exe` ON THE RIG via `ssh winrig`, so the
// file comes down over the RIG's own internet into E:\ComfyUI\models\<folder>
// (the mini never carries the bytes — it just holds the tiny ssh control channel
// and reads curl's progress meter off stderr). The Lab (on the VPS) drives this
// through the mini relay's /rig-* endpoints over the reverse tunnel — same path
// as /hostinfo. See [[adam-gen-cortex]].
const { spawn, execFile } = require('child_process');
const { promisify } = require('util');
const pexec = promisify(execFile);

const MODELS_ROOT = process.env.ADAM_RIG_MODELS_ROOT || 'E:\\ComfyUI\\models';
const SSH_HOST = process.env.ADAM_RIG_SSH || 'winrig';
// ComfyUI's model subfolders we allow writing into (allowlist — no path escape).
const FOLDERS = ['diffusion_models', 'checkpoints', 'text_encoders', 'clip', 'vae', 'loras', 'controlnet', 'clip_vision', 'unet', 'upscale_models'];

// Curated, one-click gen models with KNOWN-GOOD non-gated URLs. Where a workflow
// in comfy.js already expects the exact filename, downloading it here lights up
// that (currently greyed) option in Mission Control's gen picker on the rig.
const CATALOG = [
  { key: 'flux1-schnell', label: 'FLUX.1 schnell (fp8)', kind: 'image', sizeGB: 17, note: '4-step, all-in-one — lights up the "FLUX.1 schnell" gen option',
    files: [{ url: 'https://huggingface.co/Comfy-Org/flux1-schnell/resolve/main/flux1-schnell-fp8.safetensors', folder: 'checkpoints', name: 'flux1-schnell-fp8.safetensors' }] },
  { key: 'flux1-dev', label: 'FLUX.1 dev (fp8)', kind: 'image', sizeGB: 17, note: 'higher fidelity, slower — full FLUX dev in one file',
    files: [{ url: 'https://huggingface.co/Comfy-Org/flux1-dev/resolve/main/flux1-dev-fp8.safetensors', folder: 'checkpoints', name: 'flux1-dev-fp8.safetensors' }] },
  { key: 'sdxl', label: 'SDXL base 1.0', kind: 'image', sizeGB: 6.9, note: 'versatile 1024px base — huge LoRA ecosystem',
    files: [{ url: 'https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/resolve/main/sd_xl_base_1.0.safetensors', folder: 'checkpoints', name: 'sd_xl_base_1.0.safetensors' }] },
  { key: 'sd15', label: 'Stable Diffusion 1.5', kind: 'image', sizeGB: 2, note: 'light + fast, ControlNet-friendly — backs img2img/sprite paths',
    files: [{ url: 'https://huggingface.co/Comfy-Org/stable-diffusion-v1-5-archive/resolve/main/v1-5-pruned-emaonly-fp16.safetensors', folder: 'checkpoints', name: 'v1-5-pruned-emaonly.safetensors' }] },
  { key: 'ltx', label: 'LTX-Video 0.9.5', kind: 'video', sizeGB: 9, note: 'cinematic clips — lights up the "LTX-Video" gen option (2 files)',
    files: [
      { url: 'https://huggingface.co/Lightricks/LTX-Video/resolve/main/ltx-video-2b-v0.9.5.safetensors', folder: 'checkpoints', name: 'ltx-video-2b-v0.9.5.safetensors' },
      { url: 'https://huggingface.co/comfyanonymous/flux_text_encoders/resolve/main/t5xxl_fp16.safetensors', folder: 'text_encoders', name: 't5xxl_fp16.safetensors' },
    ] },
  { key: 'canny-sd15', label: 'ControlNet Canny (SD1.5)', kind: 'controlnet', sizeGB: 0.7, note: 'edge-guided generation — great for keeping a sprite silhouette',
    files: [{ url: 'https://huggingface.co/comfyanonymous/ControlNet-v1-1_fp16_safetensors/resolve/main/control_v11p_sd15_canny_fp16.safetensors', folder: 'controlnet', name: 'control_v11p_sd15_canny_fp16.safetensors' }] },
  { key: 'realesrgan', label: 'Real-ESRGAN x4+', kind: 'upscale', sizeGB: 0.07, note: '4× photo upscaler',
    files: [{ url: 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth', folder: 'upscale_models', name: 'RealESRGAN_x4plus.pth' }] },
];

const jobs = new Map();   // id -> job (in-memory; the mini holds the download)
let seq = 0;
let installedCache = { at: 0, data: null };

function sshArgs(remote) {
  return ['-o', 'ConnectTimeout=8', '-o', 'BatchMode=yes', '-o', 'ServerAliveInterval=20', SSH_HOST, remote];
}

// A filename we're willing to write: basename only, no separators or funny chars.
function safeName(url, override) {
  let n = String(override || '').trim();
  if (!n) { try { n = decodeURIComponent(new URL(url).pathname.split('/').pop() || ''); } catch { n = ''; } }
  n = n.split('?')[0].trim();
  if (!/^[\w.\-]+$/.test(n) || n.length > 128) throw new Error('bad filename');
  return n;
}

// Best-effort total size, so the UI can show MB/total (not just curl's %). The
// mini has internet; follow redirects and take the LAST content-length (final hop).
async function headTotal(url) {
  try {
    const { stdout } = await pexec('curl', ['-sIL', '--max-time', '12', url], { timeout: 14000, maxBuffer: 1 << 20 });
    const all = String(stdout).match(/content-length:\s*(\d+)/ig) || [];
    const last = all[all.length - 1];
    const n = last ? parseInt(last.replace(/[^\d]/g, ''), 10) : NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

function parseErr(stderr, code) {
  const s = String(stderr || '');
  if (/Could not resolve hostname|Connection (timed out|refused)|kex_exchange|ssh:/i.test(s)) return 'rig unreachable — is it powered on?';
  if (/curl: \(22\)|HTTP\/\S+ 4\d\d|The requested URL returned error/i.test(s) || code === 22) return 'download rejected (404 / gated URL?)';
  if (/curl: \(6\)/.test(s)) return "couldn't resolve the download host";
  if (/No space left|not enough space/i.test(s)) return 'rig disk full';
  const tail = s.replace(/\s+/g, ' ').trim().slice(-140);
  return tail ? `failed (exit ${code}): ${tail}` : `failed (exit ${code})`;
}

// Kick one file download on the rig; returns { id } immediately.
function start({ url, folder, name }) {
  url = String(url || '').trim();
  if (!/^https:\/\//i.test(url)) throw new Error('an https URL is required');
  let host;
  try { host = new URL(url).hostname; } catch { throw new Error('invalid URL'); }
  if (/^(localhost$|127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/i.test(host)) throw new Error('refusing internal/LAN host');
  if (!FOLDERS.includes(folder)) throw new Error(`folder must be one of: ${FOLDERS.join(', ')}`);
  const fname = safeName(url, name);
  const target = `${MODELS_ROOT}\\${folder}\\${fname}`;
  const id = `dl${++seq}`;
  const job = { id, url, folder, name: fname, target, pct: 0, total: null, done: false, error: null, cancelled: false, startedAt: Date.now(), stderr: '' };
  jobs.set(id, job);

  headTotal(url).then((t) => { if (jobs.has(id) && !job.done) job.total = t; });

  // Runs in the rig's default shell (cmd.exe). --fail → nonzero on HTTP errors;
  // --create-dirs → make the model subfolder if missing. curl draws its progress
  // meter to stderr, redrawing each tick with \r.
  const remote = `curl.exe -L --fail --create-dirs -o "${target}" "${url}"`;
  const child = spawn('ssh', sshArgs(remote));
  job.child = child;

  let sbuf = '';
  child.stderr.on('data', (d) => {
    sbuf += d.toString();
    const seg = sbuf.split(/[\r\n]/).filter((x) => x.trim()).pop() || '';
    const m = /^\s*(\d{1,3})\s+[\d.]+[kMGT]?\s/.exec(seg) || /^\s*(\d{1,3})[ \t]/.exec(seg);
    if (m) { const p = parseInt(m[1], 10); if (Number.isFinite(p)) job.pct = Math.max(job.pct, Math.min(100, p)); }
    job.stderr = sbuf.slice(-800);
    if (sbuf.length > 6000) sbuf = sbuf.slice(-2500);
  });
  child.on('error', (e) => { if (!job.error) job.error = e.message; });
  child.on('close', (code) => {
    job.child = null;
    if (job.cancelled) job.error = job.error || 'cancelled';
    else if (code === 0) { job.done = true; job.pct = 100; installedCache = { at: 0, data: null }; }
    else if (!job.error) job.error = parseErr(job.stderr, code);
  });
  return { id };
}

// Kick every file for a curated catalog entry; returns the new job ids.
function startCatalog(key) {
  const entry = CATALOG.find((c) => c.key === key);
  if (!entry) throw new Error('unknown catalog item');
  return entry.files.map((f) => start(f).id);
}

function cancel(id) {
  const job = jobs.get(id);
  if (!job) return;
  job.cancelled = true;
  try { job.child?.kill(); } catch { /* already gone */ }
}

// Prune finished jobs older than 10 min so the map stays small; return the rest
// newest-first for the Lab to render.
function list() {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [id, j] of jobs) if ((j.done || j.error) && j.startedAt < cutoff) jobs.delete(id);
  return [...jobs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((j) => ({ id: j.id, url: j.url, folder: j.folder, name: j.name, pct: j.pct, total: j.total, done: j.done, error: j.error, startedAt: j.startedAt }));
}

// What's already on the rig + free disk on E: — one ssh round-trip, cached 15s.
// Uses PowerShell via -EncodedCommand (UTF-16LE base64) to dodge cmd/PS quoting.
const PS = `$ErrorActionPreference='SilentlyContinue'
$root='${MODELS_ROOT}'
$fld=@(${FOLDERS.map((f) => `'${f}'`).join(',')})
$out=[ordered]@{}
foreach($f in $fld){ $p=Join-Path $root $f; if(Test-Path $p){ $items=@(); foreach($i in (Get-ChildItem -LiteralPath $p -File | Where-Object { $_.Length -gt 0 })){ $items+=@{ name=$i.Name; size=$i.Length } }; if($items.Count){ $out[$f]=$items } } }
$d=Get-PSDrive -Name E
@{ models=$out; diskFreeGB=[math]::Round($d.Free/1GB,1); diskUsedGB=[math]::Round($d.Used/1GB,1) } | ConvertTo-Json -Depth 6 -Compress`;

async function models() {
  if (Date.now() - installedCache.at < 15000 && installedCache.data) return installedCache.data;
  try {
    const b64 = Buffer.from(PS, 'utf16le').toString('base64');
    const { stdout } = await pexec('ssh', sshArgs(`powershell -NoProfile -NonInteractive -EncodedCommand ${b64}`), { timeout: 20000, maxBuffer: 4 << 20 });
    const data = JSON.parse(String(stdout).trim() || '{}');
    installedCache = { at: Date.now(), data };
    return data;
  } catch (e) {
    return { models: {}, diskFreeGB: null, diskUsedGB: null, offline: true, error: e.message };
  }
}

function catalog() { return { catalog: CATALOG, folders: FOLDERS }; }

module.exports = { start, startCatalog, cancel, list, models, catalog, CATALOG, FOLDERS };
