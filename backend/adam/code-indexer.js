// Adam's code indexer — walks the Obi codebase and upserts semantic embeddings
// into obi_code_chunks so Adam can search/read the repo in DMs.
//
// Run from ~/obi/backend: node adam/code-indexer.js
// Re-running is idempotent (ON CONFLICT ... DO UPDATE).
const fs = require('fs');
const path = require('path');
const { query } = require('../src/db');
const { EMBED_OLLAMA_URL, EMBED_MODEL } = require('./config');

const OBI_ROOT = path.resolve(__dirname, '../..');

const INDEX_DIRS = [
  'backend/src',
  'backend/adam',
  'backend/db',
  'src',
  'arcade-player',
];

const SKIP_DIRS  = new Set(['node_modules', 'dist', '.git', 'venv', '__pycache__', '.expo']);
const SKIP_EXTS  = new Set(['.log', '.pid', '.enc_key', '.png', '.jpg', '.jpeg', '.gif',
  '.wasm', '.wad', '.pk3', '.mp4', '.mp3', '.wav', '.ogg', '.zip', '.tar', '.gz',
  '.bin', '.ico', '.webp', '.ttf', '.woff', '.woff2', '.eot', '.sqlite', '.db',
]);
const SKIP_FILES = new Set(['.env', '.env.local', '.env.production', 'package-lock.json', 'yarn.lock']);

const CHUNK_LINES = 70;
const OVERLAP     = 15;
const STRIDE      = CHUNK_LINES - OVERLAP;  // 55

async function embed(text) {
  try {
    const res = await fetch(`${EMBED_OLLAMA_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: EMBED_MODEL, prompt: String(text).slice(0, 4000) }),
      signal: AbortSignal.timeout(20000),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return Array.isArray(j.embedding) ? j.embedding : null;
  } catch { return null; }
}

function isBinary(buf) {
  const sample = buf.slice(0, 4096);
  for (let i = 0; i < sample.length; i++) if (sample[i] === 0x00) return true;
  return false;
}

function* walkDir(dir) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) yield* walkDir(full);
    else if (e.isFile()) yield full;
  }
}

function chunkLines(lines) {
  const chunks = [];
  let start = 0, idx = 0;
  while (start < lines.length) {
    chunks.push({ idx, start, slice: lines.slice(start, start + CHUNK_LINES) });
    start += STRIDE;
    idx++;
  }
  return chunks;
}

async function indexFile(absPath) {
  const relPath = path.relative(OBI_ROOT, absPath);
  const ext  = path.extname(absPath).toLowerCase();
  const base = path.basename(absPath);
  if (SKIP_FILES.has(base)) return 0;
  if (SKIP_EXTS.has(ext))   return 0;

  let buf;
  try { buf = fs.readFileSync(absPath); } catch { return 0; }
  if (isBinary(buf)) return 0;

  const lines  = buf.toString('utf8').split('\n');
  const chunks = chunkLines(lines);

  let count = 0;
  for (const { idx, start, slice } of chunks) {
    const body = slice.join('\n');
    if (!body.trim()) continue;
    const embText = `// ${relPath} (lines ${start + 1}–${start + slice.length})\n${body}`;
    const vec = await embed(embText);
    await query(
      `INSERT INTO obi_code_chunks (file_path, chunk_index, content, embedding, indexed_at)
       VALUES ($1, $2, $3, $4, NOW())
       ON CONFLICT (file_path, chunk_index) DO UPDATE
         SET content = EXCLUDED.content,
             embedding = EXCLUDED.embedding,
             indexed_at = NOW()`,
      [relPath, idx, body, vec ? JSON.stringify(vec) : null],
    );
    count++;
  }
  return count;
}

async function main() {
  let fileCount = 0, chunkCount = 0;
  for (const relDir of INDEX_DIRS) {
    const absDir = path.join(OBI_ROOT, relDir);
    if (!fs.existsSync(absDir)) { console.log(`  skip (not found): ${relDir}`); continue; }
    process.stdout.write(`Indexing ${relDir}… `);
    let dirChunks = 0;
    for (const absPath of walkDir(absDir)) {
      const n = await indexFile(absPath);
      if (n > 0) { fileCount++; chunkCount += n; dirChunks += n; process.stdout.write('.'); }
    }
    console.log(` ${dirChunks} chunks`);
  }
  console.log(`\nDone: ${fileCount} files, ${chunkCount} chunks indexed.`);
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
