// Adam's chess practice time — once a day, in his quiet hours (alongside his
// reading), he plays a training game against Stockfish and documents what he
// learns. Same rhythm as reading: a deliberate, recurring stretch of getting
// better at something on his own. Runs on his learning brain (background).
const { query } = require('../src/db');
const chess = require('./chess-learn');

const QUIET_START = 1, QUIET_END = 6;   // 1am–6am local

async function lastPlayedAt() {
  try {
    const r = await query("SELECT max(created_at) m FROM adam_memory WHERE source = 'chess' AND kind = 'episodic'");
    return r.rows[0].m ? new Date(r.rows[0].m).getTime() : 0;
  } catch { return 0; }
}

function start(adamId, { log = console.log } = {}) {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      const hour = new Date().getHours();
      const quiet = QUIET_START <= hour && hour < QUIET_END;
      const due = Date.now() - (await lastPlayedAt()) > 20 * 3600 * 1000;   // ~once/day
      if (quiet && due) { log('chess practice time'); await chess.practice(adamId, { log, maxPlies: 60 }); }
    } catch (e) { log(`chess-loop error: ${e.message}`); }
    if (!stopped) setTimeout(tick, 30 * 60 * 1000);   // check every 30 min
  };
  setTimeout(tick, 120 * 1000);
  return () => { stopped = true; };
}

module.exports = { start };
