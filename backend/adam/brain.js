// Adam has ONE brain (and one GPU). When his feed-browsing, reading, and a live
// DM all hit Ollama at once, the models thrash and requests time out. This is a
// single-flight scheduler: only one model generation runs at a time, and a live
// DM always jumps ahead of background work (feed, reading, reflection), which
// yields to it. That keeps conversations snappy and kills the timeouts.
let running = false;
let runningSince = 0;   // when the in-flight job started (for the watchdog)
const queue = [];      // { fn, background, resolve, reject }
let dmActive = 0;      // # of DMs currently being handled

function schedule(fn, { background = false } = {}) {
  return new Promise((resolve, reject) => {
    queue.push({ fn, background, resolve, reject });
    drain();
  });
}

function drain() {
  if (running) return;
  // Prefer foreground (DM) work. Background work only runs when nothing
  // foreground is waiting AND no DM is mid-flight.
  let idx = queue.findIndex((q) => !q.background);
  if (idx < 0) {
    if (dmActive > 0) return;   // hold background while a conversation is live
    idx = queue.length ? 0 : -1;
  }
  if (idx < 0) return;
  const job = queue.splice(idx, 1)[0];
  running = true;
  runningSince = Date.now();
  Promise.resolve()
    .then(job.fn)
    .then(job.resolve, job.reject)
    .finally(() => { running = false; runningSince = 0; drain(); });
}

// Watchdog hooks: is a generation in flight, and for how long? A healthy
// generation finishes in well under a minute; a job stuck far longer means
// Ollama has wedged (model resident but not generating).
const isBusy = () => running;
const stuckMs = () => (running && runningSince ? Date.now() - runningSince : 0);
const inDM = () => dmActive > 0;   // a live conversation is in progress

// Mark the window around handling a DM so background work yields even between
// the DM's individual model calls (e.g. while a tool runs).
function beginDM() { dmActive += 1; }
function endDM() { dmActive = Math.max(0, dmActive - 1); drain(); }

module.exports = { schedule, beginDM, endDM, isBusy, stuckMs, inDM };
