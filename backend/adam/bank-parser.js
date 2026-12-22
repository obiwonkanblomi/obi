'use strict';
// Bank statement parser — reads CSV or PDF statements and extracts transactions.
// Claude handles both the messy PDF text extraction AND category classification,
// since it's far better at understanding "WHOLEFDS #123" = groceries than any
// rule-based approach.
//
// Output: [{ date, description, amount, direction, category, raw }]
//
// Supported inputs:
//   .csv / .tsv  — auto-detects column mapping, falls back to Claude
//   .pdf         — extracts text with pdf-parse, then Claude parses structure
//   .xlsx / .xls — reads the first sheet (SheetJS), same column-detection as CSV
//   raw string   — treated as CSV/text and parsed by Claude

const fs = require('fs');
const path = require('path');

// ── CSV parsing ───────────────────────────────────────────────────────────────

function parseCSVLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (const ch of line) {
    if (ch === '"') { inQ = !inQ; continue; }
    if (ch === ',' && !inQ) { out.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  out.push(cur.trim());
  return out;
}

function parseCSV(text) {
  const lines = text.replace(/\r/g, '').split('\n').filter(l => l.trim());
  if (!lines.length) return [];
  const headers = parseCSVLine(lines[0]).map(h => h.toLowerCase().replace(/[^a-z0-9]/g, '_'));
  return lines.slice(1).map(l => {
    const vals = parseCSVLine(l);
    const row = {};
    headers.forEach((h, i) => { row[h] = vals[i] || ''; });
    return row;
  }).filter(r => Object.values(r).some(v => v));
}

// Try to map CSV columns to our schema without Claude — works for well-known formats.
function detectColumns(headers) {
  const h = headers.map(x => String(x).toLowerCase());
  const find = (...terms) => h.findIndex(x => terms.some(t => x.includes(t)));
  return {
    date:   find('date', 'posted', 'trans'),
    desc:   find('description', 'memo', 'narrative', 'payee', 'merchant', 'details'),
    amount: find('amount', 'debit', 'credit', 'withdrawal', 'deposit'),
    debit:  find('debit', 'withdrawal', 'charges'),
    credit: find('credit', 'deposit', 'payment'),
  };
}

function parseAmountDirection(amtStr) {
  if (!amtStr && amtStr !== 0) return null;
  const s = String(amtStr).replace(/[$,\s]/g, '');
  const n = parseFloat(s);
  if (isNaN(n)) return null;
  return { amount: Math.abs(n), direction: n < 0 ? 'out' : 'in' };
}

function tryNativeCSV(rows) {
  if (!rows.length) return null;
  const headers = Object.keys(rows[0]);
  const cols = detectColumns(headers);
  if (cols.date < 0 || cols.desc < 0 || (cols.amount < 0 && cols.debit < 0 && cols.credit < 0)) return null;

  const out = [];
  for (const row of rows) {
    const vals = Object.values(row);
    const date = vals[cols.date] || '';
    const desc = vals[cols.desc] || '';
    let amount = 0, direction = 'out';

    if (cols.amount >= 0) {
      const parsed = parseAmountDirection(vals[cols.amount]);
      if (!parsed) continue;
      amount = parsed.amount; direction = parsed.direction;
    } else {
      const deb = parseFloat(String(vals[cols.debit] || '0').replace(/[$,]/g, ''));
      const cred = parseFloat(String(vals[cols.credit] || '0').replace(/[$,]/g, ''));
      if (deb > 0) { amount = deb; direction = 'out'; }
      else if (cred > 0) { amount = cred; direction = 'in'; }
      else continue;
    }
    if (!date || !desc || amount === 0) continue;
    out.push({ date: date.trim(), description: desc.trim(), amount: +amount.toFixed(2), direction, category: null, raw: JSON.stringify(row) });
  }
  return out.length >= 3 ? out : null;   // if too few rows, fall back to Claude
}

// ── PDF text extraction ────────────────────────────────────────────────────────

async function extractPDFText(filePath) {
  const pdfParse = require('pdf-parse');
  const buf = fs.readFileSync(filePath);
  const data = await pdfParse(buf);
  return data.text || '';
}

// ── Claude-powered parsing ────────────────────────────────────────────────────
// For PDFs, ambiguous CSV layouts, or when native parsing finds too few rows.

async function parseWithClaude(rawText, purpose = 'extract') {
  let claudeLobe; try { claudeLobe = require('./claude-lobe'); } catch { return null; }
  if (!process.env.ANTHROPIC_API_KEY) return null;

  const prompt = purpose === 'extract'
    ? `Extract ALL transactions from this bank statement text. Return ONLY a JSON array, nothing else. Each item: {"date":"YYYY-MM-DD","description":"string","amount":number,"direction":"in"|"out"}. Use "out" for purchases/withdrawals/payments, "in" for deposits/credits/refunds. Amount is always positive. If a date has no year, use the most recent plausible year. Skip header rows, balances, and totals.\n\nBANK STATEMENT:\n${rawText.slice(0, 12000)}`
    : `Categorize each transaction in this JSON array. Return the SAME array with a "category" field added to each item. Use these categories: groceries, dining, transport, entertainment, subscriptions, utilities, housing, healthcare, clothing, income, transfer, atm, fees, shopping, other. Return ONLY the JSON array.\n\n${rawText.slice(0, 8000)}`;

  try {
    const Anthropic = require('@anthropic-ai/sdk');
    const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
    const resp = await client.messages.create({
      model: process.env.ADAM_CLAUDE_MODEL || 'claude-sonnet-4-6',
      max_tokens: 4096,
      system: 'You are a financial data parser. Return only valid JSON arrays, no explanation, no markdown fences.',
      messages: [{ role: 'user', content: prompt }],
    });
    const text = (resp.content[0]?.text || '').trim().replace(/^```json?\n?|```$/gm, '');
    const arr = JSON.parse(text);
    return Array.isArray(arr) ? arr : null;
  } catch { return null; }
}

// ── Main entry ────────────────────────────────────────────────────────────────

// Parse a bank statement file (CSV or PDF) and return structured transactions.
// filePath: absolute path to the file
async function parseFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  let transactions = null;

  if (ext === '.pdf') {
    const text = await extractPDFText(filePath);
    if (!text || text.length < 50) throw new Error('could not extract text from PDF');
    transactions = await parseWithClaude(text, 'extract');
  } else if (ext === '.xlsx' || ext === '.xls') {
    const XLSX = require('xlsx');
    const wb = XLSX.readFile(filePath);
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(sheet, { defval: '', raw: false });
    transactions = tryNativeCSV(rows);
    if (!transactions) {
      transactions = await parseWithClaude(XLSX.utils.sheet_to_csv(sheet), 'extract');
    }
  } else {
    // CSV / TSV / TXT
    const raw = fs.readFileSync(filePath, 'utf8');
    const rows = parseCSV(raw);
    transactions = tryNativeCSV(rows);
    if (!transactions) {
      // Fall back to Claude with the raw text
      transactions = await parseWithClaude(raw, 'extract');
    }
  }

  if (!transactions || !transactions.length) throw new Error('no transactions found — try a different export format');

  // Normalize dates, amounts
  transactions = transactions.map(t => ({
    date: String(t.date || '').trim(),
    description: String(t.description || t.desc || t.memo || t.narrative || '').trim(),
    amount: Math.abs(parseFloat(t.amount) || 0),
    direction: String(t.direction || 'out').toLowerCase() === 'in' ? 'in' : 'out',
    category: t.category || null,
    raw: t.raw || null,
  })).filter(t => t.description && t.amount > 0);

  // Classify any uncategorized transactions with Claude (batch)
  const needsCat = transactions.filter(t => !t.category);
  if (needsCat.length > 0) {
    const classified = await parseWithClaude(JSON.stringify(needsCat.map(t => ({ date: t.date, description: t.description, amount: t.amount, direction: t.direction }))), 'categorize');
    if (classified && classified.length === needsCat.length) {
      let i = 0;
      for (const t of transactions) { if (!t.category) { t.category = classified[i++]?.category || 'other'; } }
    } else {
      for (const t of transactions) { if (!t.category) t.category = 'other'; }
    }
  }

  return transactions;
}

// Parse raw text/CSV string (when content is passed directly, not a file path)
async function parseText(text, hint = 'csv') {
  if (hint === 'pdf' || text.length > 5000) {
    return parseWithClaude(text, 'extract');
  }
  const rows = parseCSV(text);
  const native = tryNativeCSV(rows);
  return native || parseWithClaude(text, 'extract');
}

// Build a summary of parsed transactions for preview before importing
function summarize(transactions) {
  const total = transactions.length;
  const out = transactions.filter(t => t.direction === 'out');
  const inn = transactions.filter(t => t.direction === 'in');
  const totalSpent = out.reduce((s, t) => s + t.amount, 0);
  const totalReceived = inn.reduce((s, t) => s + t.amount, 0);
  const byCat = {};
  for (const t of out) { byCat[t.category] = (byCat[t.category] || 0) + t.amount; }
  const topCats = Object.entries(byCat).sort((a, b) => b[1] - a[1]).slice(0, 6);
  return { total, outgoing: out.length, incoming: inn.length, total_spent: +totalSpent.toFixed(2), total_received: +totalReceived.toFixed(2), top_categories: topCats.map(([cat, amt]) => ({ cat, amt: +amt.toFixed(2) })) };
}

module.exports = { parseFile, parseText, summarize };
