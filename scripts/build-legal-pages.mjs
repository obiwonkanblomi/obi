#!/usr/bin/env node
/**
 * Emit standalone HTML for the public legal pages.
 *
 * The Expo static export produces JS-only shells, so /privacy would render
 * blank without JavaScript — unacceptable for a legal page that crawlers and
 * link previews need to read. This generator reuses the same source of truth
 * (src/lib/legal.ts) and writes fully static files into dist/.
 *
 * Run automatically by deploy.sh after `expo export`.
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = process.cwd();
const SRC = join(ROOT, 'src/lib/legal.ts');
const DIST = join(ROOT, 'dist');

const escapeHtml = (s = '') =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function loadDocs() {
  const src = readFileSync(SRC, 'utf8');
  const literal = src.match(/export const LEGAL[^=]*= (\{[\s\S]*?\n\});/);
  if (!literal) throw new Error('could not locate the LEGAL object in src/lib/legal.ts');
  const updated = (src.match(/const UPDATED = '([^']+)'/) || [])[1] || '';
  // The literal contains only plain strings and arrays, so evaluating it is safe here.
  // eslint-disable-next-line no-new-func
  return new Function('UPDATED', `return ${literal[1]};`)(updated);
}

const STYLE = `
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #0A0A0A; color: #BBBBBB;
         font: 16px/1.6 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }
  main { max-width: 760px; margin: 0 auto; padding: 48px 20px 80px; }
  h1 { color: #FFF; font-size: 28px; margin: 0 0 6px; }
  h2 { color: #FFF; font-size: 17px; margin: 28px 0 8px; }
  p { margin: 0 0 10px; }
  .meta { color: #666; font-size: 13px; margin-bottom: 22px; }
  .summary { color: #CCC; margin-bottom: 26px; }
  footer { border-top: 1px solid #1A1A1A; margin-top: 32px; padding-top: 16px; color: #888; font-size: 14px; }
  a { color: #6EA8FE; }
`;

function render(doc) {
  const sections = doc.sections
    .map((s) => `<h2>${escapeHtml(s.heading)}</h2>\n${s.body.map((p) => `      <p>${escapeHtml(p)}</p>`).join('\n')}`)
    .join('\n    ');
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escapeHtml(doc.title)} — Obi</title>
  <meta name="description" content="${escapeHtml(doc.summary)}" />
  <link rel="canonical" href="https://obi.lat/${doc.slug}" />
  <meta property="og:type" content="website" />
  <meta property="og:title" content="${escapeHtml(doc.title)} — Obi" />
  <meta property="og:description" content="${escapeHtml(doc.summary)}" />
  <meta property="og:url" content="https://obi.lat/${doc.slug}" />
  <link rel="icon" href="/favicon.ico" />
  <style>${STYLE}</style>
</head>
<body>
  <main>
    <h1>${escapeHtml(doc.title)}</h1>
    <div class="meta">Last updated ${escapeHtml(doc.updated)}</div>
    <p class="summary">${escapeHtml(doc.summary)}</p>
    ${sections}
    <footer>
      Questions: <a href="mailto:${escapeHtml(doc.contact)}">${escapeHtml(doc.contact)}</a> ·
      <a href="/">Back to Obi</a>
    </footer>
  </main>
</body>
</html>
`;
}

const docs = loadDocs();
if (!existsSync(DIST)) {
  console.error('dist/ not found — run `npx expo export -p web` first');
  process.exit(1);
}
for (const key of ['privacy', 'terms', 'rights']) {
  const doc = { ...docs[key], slug: key };
  writeFileSync(join(DIST, `${key}.html`), render(doc));
  console.log(`  wrote dist/${key}.html (${doc.sections.length} sections)`);
}
console.log('legal pages built');
