// Adam's eyes. A small vision model (moondream) describes an image so his main
// brain can reason over it. Used when he's browsing the feed and wants to look
// closer at a post's image. Kept as a separate, small model so it co-resides
// with his 7GB brain without thrashing memory.
const fs = require('fs');
const { VISION_OLLAMA_URL, VISION_MODEL, VISION_THINK } = require('./config');
const brain = require('./brain');
const ops = require('./ops');

// Core: describe a base64 image via the vision model. Runs through the brain
// scheduler (one model at a time); background=true yields to live DMs.
async function describeB64(b64, prompt, { background = false } = {}) {
  return brain.schedule(async () => {
    const res = await fetch(`${VISION_OLLAMA_URL}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: ops.modelFor('vision', VISION_MODEL),
        stream: false,
        messages: [{ role: 'user', content: prompt || 'Describe this image in one or two sentences.', images: [b64] }],
        options: { temperature: 0.2 },
        keep_alive: '15m',   // stay warm through an active session, release when idle
        // gemma4:e4b is a thinking model — describing an image needs no reasoning,
        // so think:false keeps it fast. Unset for llava (no think field sent).
        ...(VISION_THINK !== undefined ? { think: VISION_THINK } : {}),
      }),
      signal: AbortSignal.timeout(120000),
    });
    if (!res.ok) return `（couldn't see it: vision ${res.status}）`;
    const j = await res.json();
    return (j.message?.content || '').trim() || '(saw nothing describable)';
  }, { background });
}

// Describe a local image file (e.g. a sampled video frame).
async function describeImageFile(path, { prompt, background = false } = {}) {
  try { return await describeB64(fs.readFileSync(path).toString('base64'), prompt, { background }); }
  catch (e) { return `（couldn't see it: ${e.message}）`; }
}

// Fetch an image (http(s) URL or /api/media path on our backend) → base64.
async function fetchImageB64(src, backendBase) {
  let url = src;
  if (typeof url === 'string' && url.startsWith('/')) url = `${backendBase}${url}`;
  const res = await fetch(url, {
    headers: { 'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36', 'X-Invite-Key': process.env.INVITE_KEY || '' },
    signal: AbortSignal.timeout(15000),
  });
  if (!res.ok) throw new Error(`image fetch ${res.status}`);
  const ct = res.headers.get('content-type') || '';
  if (!ct.startsWith('image/')) throw new Error(`not an image (${ct || 'unknown'})`);
  const buf = Buffer.from(await res.arrayBuffer());
  return buf.toString('base64');
}

// Describe an image. Returns a short natural-language description (or an error
// note Adam can reason about). prompt lets him ask a specific question.
async function describeImage(src, { backendBase = '', prompt = 'Describe this image in one or two sentences.', background = false } = {}) {
  try {
    const b64 = await fetchImageB64(src, backendBase);
    return await describeB64(b64, prompt, { background });
  } catch (e) {
    return `（couldn't see it: ${e.message}）`;
  }
}

module.exports = { describeImage, describeImageFile, describeB64 };
