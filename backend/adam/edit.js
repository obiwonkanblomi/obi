// Instruction editing WITH a vision-verify loop. Adam edits the image (FLUX.1
// Kontext on the rig), then LOOKS at the result with his own eyes (his vision lobe)
// and judges whether the change he was asked for actually happened. If it didn't, he
// retries with a fresh seed up to `tries` more times; then he sends the best attempt,
// honestly flagging it if he couldn't get it right. This is his craftsmanship — he
// doesn't hand over an edit he hasn't actually looked at.
const comfy = require('./comfy');
const vision = require('./vision');

async function editWithVision(inputBuffer, instruction, { tries = 2, log } = {}) {
  let best = null, bestNote = '';
  const meta = {};   // comfy fills this in with how the edit resolved (rig Kontext vs a fallback)
  for (let attempt = 0; attempt <= tries; attempt++) {
    const seed = attempt === 0 ? undefined : Math.floor(Math.random() * 1e15);
    let edited;
    try { edited = await comfy.generateImg2Img(inputBuffer, instruction, { seed, meta }); }
    catch (e) { if (best) break; throw e; }   // hard render failure on the first try → surface it
    best = edited;
    // A fallback edit (rig unavailable) is a whole-image reinterpretation, not a
    // surgical Kontext change — the vision check would fail it and burn retries for
    // no gain, so take the one best-effort pass and let the caller flag it honestly.
    if (meta.via === 'fallback') return { buffer: edited, verified: false, attempts: attempt + 1, note: meta.narrate || '', meta };
    // He looks at what he just made and checks it against the ask.
    let verdict;
    try {
      verdict = await vision.describeB64(
        edited.toString('base64'),
        `The instruction was: "${instruction}". Look closely at this image and decide whether that specific change was actually made and looks right. Answer with ONLY "YES" or "NO" as the very first word, then a brief reason.`,
        { background: true },
      );
    } catch { return { buffer: edited, verified: null, attempts: attempt + 1, note: '', meta }; }   // eyes unavailable → just send it
    bestNote = verdict;
    const ok = /^[^a-z]*yes\b/i.test(String(verdict).trim());
    if (log) log(`edit attempt ${attempt + 1}/${tries + 1}: ${ok ? 'looks right ✓' : 'not yet ✗'} — ${String(verdict).replace(/\s+/g, ' ').slice(0, 90)}`);
    if (ok) return { buffer: edited, verified: true, attempts: attempt + 1, note: verdict, meta };
  }
  return { buffer: best, verified: false, attempts: tries + 1, note: bestNote, meta };
}

module.exports = { editWithVision };
