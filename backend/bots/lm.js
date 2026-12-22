// LM Studio client.
//
// Wraps the OpenAI-compatible /v1/chat/completions endpoint with:
//   - a concurrency semaphore (default 5) so we never exceed what
//     LM Studio can serve in parallel
//   - retry on transient errors
//   - a request-timeout
//   - light output cleanup (strip wrapping quotes, drop "Post:" preambles
//     models love to add despite system prompts).
//
// Caller passes { sys, user } and gets back a string. No streaming.

// Defaults target Ollama's OpenAI-compatible endpoint (port 11434).
// LM Studio (port 1234) works too — both speak the same chat-completions
// shape. Override via LM_STUDIO_URL / LM_STUDIO_MODEL in backend/.env.
const URL = process.env.LM_STUDIO_URL || 'http://localhost:11434/v1/chat/completions';
const MODEL = process.env.LM_STUDIO_MODEL || 'gemma4:e4b';
const CONCURRENCY = parseInt(process.env.LM_STUDIO_CONCURRENCY || '4', 10);
const REQUEST_TIMEOUT_MS = 60000;

// Simple counting semaphore.
let inFlight = 0;
const waiters = [];

function acquire() {
  return new Promise(resolve => {
    if (inFlight < CONCURRENCY) {
      inFlight++;
      resolve();
    } else {
      waiters.push(resolve);
    }
  });
}

function release() {
  inFlight--;
  const next = waiters.shift();
  if (next) {
    inFlight++;
    next();
  }
}

// When the model puts its draft inside reasoning_content and runs out of
// tokens before emitting it as content, try to recover the last
// quoted/labeled candidate.
function extractFinalFromReasoning(r) {
  if (!r) return null;
  // Look for the last occurrence of common "final draft" markers.
  const patterns = [
    /(?:final|refined|chosen|output|answer|post|caption|reply)\s*[:\-]\s*["“]?([\s\S]{4,500}?)["”]?\s*(?:\n|$)/gi,
    /["“]([^"”\n]{8,400})["”]/g,
  ];
  let candidate = null;
  for (const pat of patterns) {
    let m;
    while ((m = pat.exec(r)) !== null) candidate = m[1].trim();
    if (candidate) return candidate;
  }
  return null;
}

function cleanText(s) {
  if (!s) return '';
  let t = String(s).trim();
  // Drop common preambles models inject even when told not to.
  t = t.replace(/^(post|caption|tweet|reply|message|bio)\s*[:\-]\s*/i, '');
  // Strip leading/trailing wrapping quotes.
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith('“') && t.endsWith('”'))) {
    t = t.slice(1, -1).trim();
  }
  // Collapse stray triple-backtick wrapping.
  t = t.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '').trim();
  return t;
}

// Models like gemma-4-e4b stream a reasoning_content block before the
// actual content. We can't reliably disable that via API kwargs, so we
// budget enough tokens for the reasoning AND the response — and we
// expose a `contentTokens` caller-facing hint that gets multiplied
// internally by a reasoning-overhead factor.
const REASONING_OVERHEAD = 6;
const REASONING_FLOOR = 800;

async function chat({ sys, user, maxTokens = 160, contentTokens = null, temperature = 0.9, topP = 0.95, stop = null }) {
  await acquire();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  // If caller passed contentTokens, multiply for reasoning headroom; else
  // honor maxTokens as-is but also enforce a floor so reasoning fits.
  const effectiveMax = contentTokens != null
    ? Math.max(contentTokens * REASONING_OVERHEAD, REASONING_FLOOR)
    : Math.max(maxTokens, REASONING_FLOOR);
  try {
    const res = await fetch(URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          { role: 'system', content: sys },
          { role: 'user', content: user },
        ],
        max_tokens: effectiveMax,
        temperature,
        top_p: topP,
        ...(stop ? { stop } : {}),
      }),
      signal: controller.signal,
    });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(`LM Studio ${res.status}: ${body.slice(0, 200)}`);
    }
    const json = await res.json();
    const msg = json?.choices?.[0]?.message;
    const content = msg?.content;
    // If content is empty but reasoning_content exists, try to extract a
    // final draft from it (reasoning blocks often end with the actual
    // candidate after "Final:" / "Refined:" / "Output:" markers). This is
    // a best-effort salvage; usually a high enough max_tokens means
    // content is populated and we never hit this path.
    if (!content || content.trim().length < 2) {
      const reasoning = msg?.reasoning_content || '';
      const salvage = extractFinalFromReasoning(reasoning);
      if (salvage) return cleanText(salvage);
    }
    return cleanText(content);
  } finally {
    clearTimeout(timer);
    release();
  }
}

async function chatWithRetry(opts, retries = 2) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await chat(opts);
    } catch (e) {
      lastErr = e;
      if (attempt < retries) {
        await new Promise(r => setTimeout(r, 500 * (attempt + 1)));
      }
    }
  }
  throw lastErr;
}

function stats() {
  return { model: MODEL, inFlight, queued: waiters.length, concurrency: CONCURRENCY };
}

module.exports = { chat: chatWithRetry, chatOnce: chat, stats };
