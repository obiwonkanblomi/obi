// Pull readable text out of a document buffer — PDF, EPUB, or plain text — so
// Adam can read things he's given by link or sent in a DM, the same way he reads
// web pages and books. Used by his read_url tool and the DM loop.
const { PDFParse } = require('pdf-parse');
const JSZip = require('jszip');

const MAX = 400000;   // cap extracted text so a giant file can't blow up his read

function strip(html) {
  return String(html)
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&#?[a-z0-9]+;/gi, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function titleFromUrl(url) {
  try {
    const n = decodeURIComponent(String(url).split('?')[0].split('/').pop() || '').replace(/\.[a-z0-9]+$/i, '').replace(/[-_]+/g, ' ').trim();
    return n ? n.slice(0, 120) : null;
  } catch { return null; }
}

// Returns { text, title, kind } — kind is 'pdf'|'epub'|'txt'|null.
async function extractText(buffer, { url = '', contentType = '' } = {}) {
  const u = String(url).toLowerCase(), ct = String(contentType).toLowerCase();
  const title = titleFromUrl(url);
  if (ct.includes('pdf') || /\.pdf(\?|$)/.test(u)) {
    const d = await new PDFParse({ data: buffer }).getText();
    return { text: (d.text || '').replace(/\n{3,}/g, '\n\n').trim().slice(0, MAX), title, kind: 'pdf' };
  }
  if (ct.includes('epub') || /\.epub(\?|$)/.test(u)) {
    const zip = await JSZip.loadAsync(buffer);
    const names = Object.keys(zip.files).filter((n) => /\.(xhtml|html|htm)$/i.test(n)).sort();
    const parts = [];
    for (const n of names) { try { parts.push(strip(await zip.files[n].async('string'))); } catch { /* skip a bad section */ } }
    return { text: parts.join('\n\n').trim().slice(0, MAX), title, kind: 'epub' };
  }
  if (ct.includes('text') || ct.includes('json') || /\.(txt|md|csv)(\?|$)/.test(u)) {
    return { text: buffer.toString('utf8').trim().slice(0, MAX), title, kind: 'txt' };
  }
  return { text: '', title, kind: null };
}

const isDocUrl = (url) => /\.(pdf|epub|txt|md)(\?|$)/i.test(String(url || '').toLowerCase());

module.exports = { extractText, isDocUrl };
