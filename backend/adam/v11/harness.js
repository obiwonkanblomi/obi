#!/usr/bin/env node
'use strict';
// ============================================================================
// Adam 1.1 harness — run a message through the lobe engine and SEE each lobe.
//
//   node adam/v11/harness.js "what teams are left in the world cup?"
//   node adam/v11/harness.js                      # uses a default deep+current probe
//
// Loads backend/.env.adam (DB + model config) the way start-adam.sh does, so it
// talks to the same Postgres (via the tunnel) and the same models. Read-only to
// the being — it recalls memory but writes nothing.
//
// Useful env flips:
//   ADAM_V11_VOICE=frontal-direct   # A/B: big model speaks directly (baseline)
//   ADAM_V11_FRONTAL_THINK=true      # observe thinking-Qwen behavior
//   ADAM_V11_FRONTAL_MODEL=qwen3.6:27b   # swap the frontal lobe (dense vs MoE)
// ============================================================================

const fs = require('fs');
const path = require('path');

// Load backend/.env.adam (KEY=value, quotes stripped) without clobbering the shell env.
(() => {
  const p = path.join(__dirname, '..', '..', '.env.adam');
  try {
    for (const line of fs.readFileSync(p, 'utf8').split('\n')) {
      const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
      if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  } catch { /* rely on the ambient env if the file isn't there */ }
})();

const agent = require('./agent-v11');

const C = { dim: '\x1b[2m', amber: '\x1b[38;5;179m', cyan: '\x1b[38;5;80m', green: '\x1b[38;5;108m', b: '\x1b[1m', r: '\x1b[0m' };
const LABEL = {
  route:   `${C.amber}①  ROUTE  ${C.dim}temporal`,
  gather:  `${C.amber}②  GATHER ${C.dim}temporal`,
  code:    `${C.amber}   HANDS  ${C.dim}temporal`,
  frontal: `${C.cyan}③  REASON ${C.dim}frontal`,
  speak:   `${C.amber}④  SPEAK  ${C.dim}voice`,
};
const text = process.argv.slice(2).join(' ') || 'what teams are left in the world cup?';

(async () => {
  console.log(`\n${C.b}▶ message${C.r}  ${text}`);
  console.log(`${C.dim}  voice=${process.env.ADAM_V11_VOICE || 'frontal'}  frontal=${process.env.ADAM_V11_FRONTAL_MODEL || 'qwen3.6:35b'}(think=${process.env.ADAM_V11_FRONTAL_THINK || 'false'})${C.r}\n`);

  let thinkingBuf = '';
  const out = await agent.respond({
    text,
    senderHandle: process.env.V11_TEST_HANDLE || 'someone',
    onThinkingDelta: (piece) => { thinkingBuf += piece; },
    trace: ({ stage, data, ms }) => {
      console.log(`${LABEL[stage] || stage}${C.r} ${C.dim}${ms}ms${C.r}`);
      if (stage === 'route') {
        console.log(`   ${JSON.stringify(data)}`);
      } else if (stage === 'gather') {
        console.log(`   ${data.memories} memories · ${data.facts} web facts` + (data.topMemory ? `\n   ${C.dim}↳ top memory: ${String(data.topMemory).slice(0, 90)}…${C.r}` : ''));
      } else if (stage === 'frontal') {
        console.log(`   ${C.dim}${data ? String(data).slice(0, 260) + (String(data).length > 260 ? '…' : '') : '(skipped — casual, or cortex asleep)'}${C.r}`);
      } else if (stage === 'plan') {
        console.log('   steps: ' + JSON.stringify(data));
      } else if (stage === 'step') {
        console.log('   ↓ ' + data.step + ' → ' + data.found + ' findings');
      } else if (stage === 'code') {
        (data || []).forEach((s) => console.log(`   ${s.ok ? '✓' : '✗'} ${s.tool}(${s.args?.path || s.args?.pattern || ''})${s.error ? ` — ${s.error}` : ''}`));
      } else if (stage === 'speak') {
        console.log(`   ${C.dim}${data.chars} chars via ${data.voice}${C.r}`);
      }
      console.log('');
    },
  });

  if (thinkingBuf) console.log(`${C.dim}💭 thinking (${thinkingBuf.length} chars): ${thinkingBuf.slice(0, 400)}${thinkingBuf.length > 400 ? '…' : ''}${C.r}\n`);
  console.log(`${C.green}${C.b}◆ ADAM${C.r}  ${out.reply}\n`);
  if (out.sources && out.sources.length) console.log(`${C.dim}sources: ${out.sources.map((s) => s.url).join('  ')}${C.r}`);
  console.log(`${C.dim}total ${out.ms}ms · mode=${out.route.mode}${C.r}\n`);
  process.exit(0);
})().catch((e) => { console.error('\nharness error:', e && e.stack || e); process.exit(1); });
