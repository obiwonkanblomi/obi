// A thin driver for the Stockfish UCI engine — Adam's chess sparring partner
// and teacher. Two jobs: pick a move at a tunable strength (the opponent), and
// evaluate a position at full strength (the coach who tells him whether his own
// move was good). Spawns the engine per query — simple and robust; chess isn't
// latency-critical here.
const { spawn } = require('child_process');

const BIN = process.env.ADAM_STOCKFISH || '/opt/homebrew/bin/stockfish';

// Analyze a position. opts.skill 0–20 (engine strength), opts.movetime ms.
// Returns { bestmove (UCI like 'e2e4'|'(none)'), scoreCp, mate } where score is
// from the side-to-move's perspective.
function analyze(fen, { movetime = 350, skill = 20 } = {}) {
  return new Promise((resolve, reject) => {
    let sf;
    try { sf = spawn(BIN); } catch (e) { return reject(e); }
    let out = '', bestmove = null, scoreCp = null, mate = null, done = false;
    const finish = (err) => {
      if (done) return; done = true;
      clearTimeout(timer);
      try { sf.stdin.write('quit\n'); } catch { /* ignore */ }
      try { sf.kill(); } catch { /* ignore */ }
      err ? reject(err) : resolve({ bestmove, scoreCp, mate });
    };
    const timer = setTimeout(() => finish(new Error('stockfish timeout')), movetime + 9000);
    sf.stdout.on('data', (d) => {
      out += d.toString();
      let nl;
      while ((nl = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, nl).trim(); out = out.slice(nl + 1);
        if (line.startsWith('info') && line.includes(' score ')) {
          const cp = line.match(/score cp (-?\d+)/);
          const mt = line.match(/score mate (-?\d+)/);
          if (cp) { scoreCp = parseInt(cp[1], 10); mate = null; }
          else if (mt) { mate = parseInt(mt[1], 10); scoreCp = null; }
        }
        if (line.startsWith('bestmove')) { const m = line.match(/bestmove (\S+)/); bestmove = m ? m[1] : '(none)'; finish(); }
      }
    });
    sf.on('error', (e) => finish(e));
    try {
      sf.stdin.write('uci\n');
      sf.stdin.write(`setoption name Skill Level value ${Math.max(0, Math.min(20, skill))}\n`);
      sf.stdin.write('ucinewgame\n');
      sf.stdin.write('isready\n');
      sf.stdin.write(`position fen ${fen}\n`);
      sf.stdin.write(`go movetime ${movetime}\n`);
    } catch (e) { finish(e); }
  });
}

// Centipawn score from the side-to-move's view, with mate folded into a large
// magnitude so it sorts correctly.
function scoreForMover(r) {
  if (!r) return 0;
  if (r.mate != null) return r.mate > 0 ? 100000 - r.mate : -100000 - r.mate;
  return r.scoreCp || 0;
}

module.exports = { analyze, scoreForMover, BIN };
