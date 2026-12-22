// Markdown → PDF renderer for the Obi rundown. Uses the pdfkit vendored in the
// Obi backend. GOTCHAS (see memory): pdfkit's built-in Helvetica renders
// invisible in this install, so we embed the DejaVu TTFs via registerFont; and
// doc.x must be reset to the left margin per block or continued runs drift.
const fs = require('fs');
const path = require('path');
const REPO_ROOT = path.join(__dirname, '..');
const PDFDocument = require(path.join(REPO_ROOT, 'backend/node_modules/pdfkit'));

const SRC = process.argv[2] || path.join(REPO_ROOT, 'Obi-Rundown.md');
const OUT = process.argv[3] || SRC.replace(/\.md$/, '.pdf');
const FONT_DIR = path.join(REPO_ROOT, 'backend/src/assets/fonts');

const md = fs.readFileSync(SRC, 'utf8');
const doc = new PDFDocument({ size: 'LETTER', margins: { top: 64, bottom: 64, left: 64, right: 64 } });
doc.registerFont('body', path.join(FONT_DIR, 'DejaVuSans.ttf'));
doc.registerFont('bold', path.join(FONT_DIR, 'DejaVuSans-Bold.ttf'));
doc.pipe(fs.createWriteStream(OUT));

const M = doc.page.margins.left;
const W = doc.page.width - doc.page.margins.left - doc.page.margins.right;
const left = () => { doc.x = M; };

// Split "a **b** c" into [{t,bold}] runs (markers consumed, single * stripped).
function runsOf(text) {
  let bold = false; const runs = [];
  for (const s of text.split(/(\*\*)/)) {
    if (s === '**') { bold = !bold; continue; }
    if (s === '') continue;
    runs.push({ t: s.replace(/[`*]/g, ''), bold });
  }
  return runs;
}

// Render inline text with **bold** runs. The genuine last run gets continued:false
// so the line always advances (a fully-bold line otherwise wouldn't break).
function inline(text, opts = {}) {
  const size = opts.size || 10.5;
  const runs = runsOf(text);
  left();
  if (!runs.length) { doc.moveDown(0.3); return; }
  runs.forEach((r, idx) => {
    const last = idx === runs.length - 1;
    doc.font(r.bold ? 'bold' : 'body').fontSize(size).fillColor(opts.color || '#1a1a1a')
      .text(r.t, { continued: !last, lineGap: 3 });
  });
}

function hr() {
  left();
  doc.moveDown(0.4);
  doc.strokeColor('#cccccc').lineWidth(0.7).moveTo(M, doc.y).lineTo(M + W, doc.y).stroke();
  doc.moveDown(0.6);
}

function table(rows) {
  const cols = rows[0].length;
  const colW = W / cols;
  const pad = 5;
  left();
  doc.moveDown(0.3);
  rows.forEach((cells, r) => {
    const header = r === 0;
    const y0 = doc.y;
    let maxH = 0;
    // measure
    cells.forEach((c) => {
      doc.font(header ? 'bold' : 'body').fontSize(9);
      const h = doc.heightOfString(c.replace(/[*]/g, ''), { width: colW - pad * 2 });
      if (h > maxH) maxH = h;
    });
    const rowH = maxH + pad * 2;
    if (y0 + rowH > doc.page.height - doc.page.margins.bottom) { doc.addPage(); }
    const y = doc.y;
    cells.forEach((c, ci) => {
      const x = M + ci * colW;
      doc.rect(x, y, colW, rowH).fillAndStroke(header ? '#f0f0f0' : '#ffffff', '#dddddd');
      doc.font(header ? 'bold' : 'body').fontSize(9).fillColor('#1a1a1a')
        .text(c.replace(/[*]/g, ''), x + pad, y + pad, { width: colW - pad * 2 });
    });
    doc.y = y + rowH;
  });
  doc.moveDown(0.6);
  doc.fillColor('#1a1a1a');
}

const lines = md.split('\n');
let i = 0;
while (i < lines.length) {
  let line = lines[i];

  // table block
  if (/^\s*\|/.test(line)) {
    const rows = [];
    while (i < lines.length && /^\s*\|/.test(lines[i])) {
      const cells = lines[i].trim().replace(/^\||\|$/g, '').split('|').map((s) => s.trim());
      if (!cells.every((c) => /^-+$/.test(c.replace(/:/g, '')) || c === '')) rows.push(cells);
      i++;
    }
    table(rows);
    continue;
  }

  const trimmed = line.trim();
  if (trimmed === '') { doc.moveDown(0.45); i++; continue; }
  if (trimmed === '---') { hr(); i++; continue; }

  if (trimmed.startsWith('### ')) {
    left(); doc.moveDown(0.4); doc.font('bold').fontSize(12).fillColor('#000').text(trimmed.slice(4), { lineGap: 2 }); doc.moveDown(0.15);
  } else if (trimmed.startsWith('## ')) {
    left(); doc.moveDown(0.7); doc.font('bold').fontSize(15).fillColor('#000').text(trimmed.slice(3), { lineGap: 2 }); doc.moveDown(0.2);
  } else if (trimmed.startsWith('# ')) {
    left(); doc.moveDown(0.3); doc.font('bold').fontSize(24).fillColor('#000').text(trimmed.slice(2), { align: 'left' }); doc.moveDown(0.3);
  } else if (trimmed.startsWith('> ')) {
    left();
    const y = doc.y;
    doc.font('body').fontSize(10).fillColor('#444');
    doc.text(trimmed.slice(2).replace(/[`*]/g, ''), M + 12, doc.y, { width: W - 12, lineGap: 3 });
    doc.strokeColor('#bbbbbb').lineWidth(2).moveTo(M + 2, y).lineTo(M + 2, doc.y).stroke();
    doc.fillColor('#1a1a1a'); doc.moveDown(0.3);
  } else if (trimmed.startsWith('- ') || /^\d+\.\s/.test(trimmed)) {
    const isNum = /^\d+\.\s/.test(trimmed);
    const marker = isNum ? trimmed.match(/^\d+\./)[0] : '•';
    const content = isNum ? trimmed.replace(/^\d+\.\s/, '') : trimmed.slice(2);
    left();
    // Bug fix: the marker used to be drawn at doc.y BEFORE checking whether the
    // (possibly multi-line) body text would actually fit on the current page.
    // pdfkit auto-paginates the body text itself when it doesn't fit — but by
    // then the marker was already committed to the old page, stranding a lone
    // bullet dot on a near-empty page with its text starting on the next one.
    // Mirrors the same overflow check table() already does: measure first,
    // addPage() BEFORE drawing anything if the whole item won't fit.
    doc.font('body').fontSize(10.5);
    const estH = doc.heightOfString(content.replace(/\*\*/g, ''), { width: W - 26, lineGap: 3 });
    if (doc.y + estH > doc.page.height - doc.page.margins.bottom) { doc.addPage(); left(); }
    const startY = doc.y;
    doc.font('body').fontSize(10.5).fillColor('#1a1a1a').text(marker, M + 6, startY, { width: 18 });
    // bold-aware body, indented
    doc.x = M + 26; doc.y = startY;
    const runs = runsOf(content);
    runs.forEach((r, idx) => {
      const last = idx === runs.length - 1;
      doc.font(r.bold ? 'bold' : 'body').fontSize(10.5).fillColor('#1a1a1a').text(r.t, { continued: !last, width: W - 26, lineGap: 3 });
    });
    doc.moveDown(0.1);
  } else if (trimmed.startsWith('*') && trimmed.endsWith('*') && !trimmed.includes('**')) {
    left(); doc.font('body').fontSize(10.5).fillColor('#666').text(trimmed.replace(/^\*|\*$/g, ''), { lineGap: 3 }); doc.moveDown(0.1);
  } else {
    inline(trimmed, { size: 10.5 });
    doc.moveDown(0.1);
  }
  i++;
}

doc.end();
console.log('rendered →', OUT);
