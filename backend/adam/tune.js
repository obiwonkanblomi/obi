// Adam's self-tuning loop — the REASONING over his self-observations. metrics.js
// gives him the mirror; this reads it and works out where he could be sharper or
// faster. It is the bounded, honest core of "becoming more efficient and
// optimized": measure his own outcomes, notice patterns, recommend adjustments.
//
// ⚠️ v0 IS SHADOW MODE: it only RECOMMENDS. It never changes a knob. Closing the
// loop (auto-applying a change, measuring whether it helped, and reverting it if
// not) is the next rung, and it stays gated + reversible + logged. We watch the
// recommendations be sane for a while BEFORE we ever let his hands touch the
// dials — that ordering is the whole safety story (a loop that mutates before it
// can see clearly is how you get Goodhart).
//
// The anchor metric is the CORRECTION RATE (did the human have to push back),
// not approval — being right resists gaming in a way that being liked does not.
// Latency is the efficiency counterweight: right AND fast.
const { query } = require('./../src/db');
const metrics = require('./metrics');

const pct = (n) => `${(n * 100).toFixed(0)}%`;
const ms = (n) => (n == null ? '—' : n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`);

// Pull recent replies and fold them into the numbers that matter.
async function gather(windowDays = 14) {
  await metrics.ensureSchema();
  const r = await query(
    `SELECT gear, escalated, latency_ms, tool_steps, reply_chars, corrected
       FROM adam_metrics WHERE created_at > NOW() - ($1 || ' days')::interval`,
    [String(windowDays)]
  );
  const rows = r.rows;
  // Gear classes span both engines (audit 2026-09-05: v11 records `v11:<mode>` and
  // this filter only knew the v10 names, so the 12 h self-review has been
  // scoring an empty set since v11 shipped). casual ≈ light turns; reason ≈ the
  // deep/task/current/code modes that run the frontal.
  const CLASSES = { casual: new Set(['casual', 'v11:casual', 'v11:chat']), reason: new Set(['reason', 'v11:deep', 'v11:task', 'v11:current', 'v11:code']) };
  const by = (g) => rows.filter((x) => (CLASSES[g] ? CLASSES[g].has(x.gear) : x.gear === g));
  const stat = (set) => {
    const n = set.length;
    const corr = set.filter((x) => x.corrected).length;
    const lat = set.filter((x) => x.latency_ms != null).map((x) => x.latency_ms);
    return {
      n,
      correctionRate: n ? corr / n : 0,
      avgLatency: lat.length ? lat.reduce((a, b) => a + b, 0) / lat.length : null,
      avgSteps: n ? set.reduce((a, x) => a + (x.tool_steps || 0), 0) / n : 0,
      avgChars: n ? set.reduce((a, x) => a + (x.reply_chars || 0), 0) / n : 0,
    };
  };
  return {
    windowDays, total: rows.length,
    all: stat(rows), casual: stat(by('casual')), reason: stat(by('reason')),
    escalations: rows.filter((x) => x.escalated).length,
  };
}

// Turn the numbers into concrete, knob-level recommendations. Each names the
// real place a change would land — but v0 only SAYS, never does.
function recommend(s) {
  const recs = [];
  if (s.total < 8) {
    recs.push(`Only ${s.total} replies on record — not enough to tune on yet. Keep living; I'll learn more as we talk.`);
    return recs;
  }
  // Being right: corrections on the FAST gear mean he answered confidently and
  // missed — the faked-search failure mode. The fix is verify-before-claiming,
  // not just speed.
  if (s.casual.n >= 5 && s.casual.correctionRate > 0.2) {
    recs.push(`Casual-gear corrections are high (${pct(s.casual.correctionRate)} of ${s.casual.n}). I'm answering fast and getting pushed back — I should search/verify factual claims before committing, or let borderline-factual questions escalate. [knobs: agent.pickGear, persona "GETTING THINGS RIGHT"]`);
  }
  // Being efficient: lots of slow deep-gear turns that DIDN'T get corrected =
  // I may be over-thinking things I'd have nailed fast.
  const reasonShare = s.total ? s.reason.n / s.total : 0;
  if (s.reason.n >= 5 && reasonShare > 0.35 && s.reason.correctionRate < 0.1) {
    recs.push(`I go deep a lot (${pct(reasonShare)} of replies, avg ${ms(s.reason.avgLatency)}) and rarely get corrected for it — some of that may be over-escalation. Could tighten what trips the deep gear so casual stuff stays snappy. [knobs: agent.HEAVY/TECHY, think_deeply description]`);
  }
  // Speed: even casual replies dragging suggests tool-eagerness on trivial msgs.
  if (s.casual.n >= 5 && s.casual.avgLatency != null && s.casual.avgLatency > 20000) {
    recs.push(`Casual replies average ${ms(s.casual.avgLatency)} — slow for light chat. I may be reaching for tools on messages that just need a direct answer. [knobs: tool descriptions, MAX_TOOL_STEPS]`);
  }
  if (!recs.length) recs.push(`Nothing stands out — correction rate ${pct(s.all.correctionRate)}, casual ${ms(s.casual.avgLatency)} / deep ${ms(s.reason.avgLatency)}. Holding steady.`);
  return recs;
}

function format(s) {
  const line = (label, st) =>
    `  ${label.padEnd(8)} n=${String(st.n).padEnd(4)} corrected=${pct(st.correctionRate).padEnd(5)} avg=${ms(st.avgLatency).padEnd(7)} ~${Math.round(st.avgChars)} chars`;
  const out = [
    `Adam — self-review (last ${s.windowDays}d, ${s.total} replies)`,
    line('all', s.all), line('casual', s.casual), line('deep', s.reason),
    `  escalations (think_deeply): ${s.escalations}`,
    `recommendations:`,
    ...recommend(s).map((r) => `  • ${r}`),
  ];
  return out.join('\n');
}

async function report(windowDays = 14) {
  const s = await gather(windowDays);
  return { stats: s, recommendations: recommend(s), text: format(s) };
}

module.exports = { gather, recommend, report };

// CLI:  node adam/tune.js [windowDays]
if (require.main === module) {
  (async () => {
    const days = parseInt(process.argv[2] || '14', 10);
    const r = await report(days);
    console.log('\n' + r.text + '\n');
    process.exit(0);
  })().catch((e) => { console.error(e.message); process.exit(1); });
}
