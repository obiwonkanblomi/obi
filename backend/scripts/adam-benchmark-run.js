'use strict';
// Batch benchmark runner for Adam's v11 engine (owner tooling, 2026-08-19).
// Runs the question set through agent-v11.respond() DIRECTLY — the same core
// turn the Lab uses, minus respondDM's episodic-memory write, so 52 test turns
// don't pollute his memory with recallable test answers (the self-poisoning
// class bug found 2026-08-18). Sequential on purpose: the lobes serialize on
// the home GPUs anyway, and parallel turns would just contend.
//
// Usage (on the VPS, where the Lab's Adam runs):
//   cd /opt/obi/backend && nohup node scripts/adam-benchmark-run.js > /var/log/adam-bench.log 2>&1 &
// Results stream incrementally to scripts/bench-results.json after every turn,
// so a crash mid-run loses nothing already answered.

const fs = require('fs');
const path = require('path');
const { respond } = require('../adam/v11/agent-v11');

// argv: [questions.json] [out.json] — defaults keep the original single-run behavior
const QUESTIONS = JSON.parse(fs.readFileSync(process.argv[2] ? path.resolve(process.argv[2]) : path.join(__dirname, 'benchmark-questions.json'), 'utf8'));
const OUT = process.argv[3] ? path.resolve(process.argv[3]) : path.join(__dirname, 'bench-results.json');
const PER_TURN_TIMEOUT_MS = 300000;   // 5 min — beyond this the turn is recorded as a timeout and the run moves on

(async () => {
  const results = [];
  const t0 = Date.now();
  console.log(`BENCH START — ${QUESTIONS.length} questions`);
  for (const q of QUESTIONS) {
    const start = Date.now();
    let row;
    try {
      const r = await Promise.race([
        respond({ text: q.text, history: [], senderHandle: 'demo-user' }),
        new Promise((_, rej) => setTimeout(() => rej(new Error('TURN TIMEOUT')), PER_TURN_TIMEOUT_MS)),
      ]);
      row = {
        id: q.id, category: q.category, text: q.text,
        mode: r.route && r.route.mode, needs_fresh: !!(r.route && r.route.needs_fresh),
        ms: r.ms, reply: r.reply || '', sources: r.sources || [],
      };
    } catch (e) {
      row = { id: q.id, category: q.category, text: q.text, error: e.message, ms: Date.now() - start };
    }
    results.push(row);
    fs.writeFileSync(OUT, JSON.stringify(results, null, 2));
    console.log(`DONE ${q.id}/${QUESTIONS.length} [${row.mode || 'ERR'}] ${Math.round(row.ms / 1000)}s — ${String(row.reply || row.error).slice(0, 70).replace(/\n/g, ' ')}`);
  }
  const errs = results.filter((r) => r.error).length;
  console.log(`ALL COMPLETE — ${results.length} turns, ${errs} errors, ${Math.round((Date.now() - t0) / 60000)} min total → ${OUT}`);
  process.exit(0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
