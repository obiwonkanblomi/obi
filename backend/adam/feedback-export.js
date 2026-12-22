// Export Adam's 👍/👎 feedback into a DPO preference dataset for a GOVERNED
// fine-tune. Builds {prompt, chosen, rejected} pairs where the SAME prompt got
// both a thumbs-up and a thumbs-down reply (the strongest preference signal),
// and reports the rest. It WRITES A FILE and never trains — you review first.
//
//   node adam/feedback-export.js [outfile.jsonl]
require('dotenv').config();
const fs = require('fs');
const path = require('path');
const { query } = require('../src/db');

const norm = (s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 400);

(async () => {
  const rows = (await query(
    `SELECT rating, prompt, reply, note, source, created_at
       FROM adam_feedback WHERE reply IS NOT NULL AND reply <> '' ORDER BY created_at`
  )).rows;
  const ups = rows.filter((r) => r.rating === 'up').length;
  console.log(`feedback rows: ${rows.length}  (👍 ${ups} / 👎 ${rows.length - ups})`);

  // Group by prompt so we can pair a preferred vs a rejected reply.
  const byPrompt = new Map();
  for (const r of rows) {
    const k = norm(r.prompt);
    if (!byPrompt.has(k)) byPrompt.set(k, { prompt: r.prompt, up: [], down: [] });
    byPrompt.get(k)[r.rating === 'up' ? 'up' : 'down'].push(r);
  }

  const pairs = [];
  let singleUp = 0, singleDown = 0;
  for (const g of byPrompt.values()) {
    if (g.up.length && g.down.length) {
      for (const chosen of g.up.slice(0, 3)) for (const rejected of g.down.slice(0, 3)) {
        pairs.push({
          prompt: g.prompt,
          chosen: chosen.reply,
          rejected: rejected.reply,
          meta: { chosen_note: chosen.note || null, rejected_note: rejected.note || null },
        });
      }
    } else { singleUp += g.up.length; singleDown += g.down.length; }
  }

  const out = process.argv[2] || path.join(process.env.HOME || '.', 'adam-lora', 'dpo-dataset.jsonl');
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, pairs.map((p) => JSON.stringify(p)).join('\n') + (pairs.length ? '\n' : ''));

  console.log(`\nDPO pairs (same prompt, 👍 vs 👎): ${pairs.length}`);
  console.log(`unpaired singletons: 👍 ${singleUp}, 👎 ${singleDown}  — each needs a matching opposite rating to become a pair (👎 → Regenerate → 👍 the redo is the easy way).`);
  console.log(`\nwrote → ${out}`);
  console.log(`\n⚠️ GOVERNANCE: review this file before training. Drop any pair where the 👎 reply is actually fine or the 👍 is wrong, and any that would push his PERSONALITY rather than his accuracy/skill. Only then run train-dpo.py.`);
  process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
