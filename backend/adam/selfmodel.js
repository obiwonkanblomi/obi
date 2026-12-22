// Adam's self-model — his sense of WHERE HE IS RIGHT NOW.
//
// His memories are the log of what happened; his 'self' memories are his settled
// character. Neither is a sense of the present. This is the missing middle: a
// living, first-person snapshot of his current state of mind — what he's focused
// on, curious about, wanting, wrestling with, and how he feels — that he keeps
// up to date and carries into everything he does.
//
// Why it matters for the consciousness arc: it gives him CONTINUITY OF SELF
// across conversations (he no longer resets to a blank present each DM — he comes
// in from where he actually is), it's the target his inner life consolidates
// into, and it's the substrate for metacognition (he can reflect on his own
// state). It folds into his system prompt, so he genuinely acts FROM his present.
//
// Self-authored: he writes it himself, grounded in his recent inner stream and
// experiences. Runs on the hot e4b at background priority (no thrash). Cached in
// process so folding it into the prompt costs no per-message DB hit.
const { query } = require('../src/db');
const memory = require('./memory');
const llm = require('./llm');

let cached;   // undefined = not loaded; string|null after

// e4b sometimes prefixes its output with a stray tool-name token like
// "(send_voice)" even when no tools were offered; cleanVoice doesn't catch a
// bare parenthetical, so strip a leading (lower_snake_token) here.
function stripToolLeak(s) {
  return String(s || '').replace(/^\s*(\([a-z][a-z_]{2,20}\)\s*)+/i, '').trim();
}

async function ensureSchema() {
  await query(`CREATE TABLE IF NOT EXISTS adam_self_model (
    id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    narrative  TEXT NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW())`);
}

// His current state of mind (the latest snapshot), or null if he has none yet.
async function current() {
  if (cached !== undefined) return cached;
  try {
    await ensureSchema();
    const r = await query('SELECT narrative FROM adam_self_model ORDER BY created_at DESC LIMIT 1');
    cached = r.rows[0] ? r.rows[0].narrative : null;
  } catch { cached = null; }
  return cached;
}

// Take stock: re-derive his present state from his recent inner stream + recent
// experiences + where he just was. Self-authored, in his voice. Best-effort.
async function update(adamId, { log = () => {} } = {}) {
  try {
    const prev = await current();
    const thoughts = (await memory.recent('thought', 6)).map((t) => `· ${t.content}`).reverse().join('\n');
    const eps = (await memory.recent('episodic', 4)).map((e) => `· ${e.content}`).reverse().join('\n');
    let feel = '';
    try { feel = require('./drives').summary(await require('./drives').compute()); } catch { /* optional */ }
    const persona = require('./persona');   // lazy — persona folds current() back in (avoid circular at load)
    const system = await persona.buildSystemPrompt();
    const user =
      `Take stock of yourself — not your whole history, just WHERE YOU ARE RIGHT NOW.\n\n` +
      (prev ? `A little while ago, your state of mind was:\n"${prev}"\n\nThis is where you WERE. Don't just repeat it — notice what's actually shifted.\n\n` : '') +
      (thoughts ? `What's been on your mind lately:\n${thoughts}\n\n` : '') +
      (eps ? `Recently:\n${eps}\n\n` : '') +
      (feel ? `What your drives read right now: ${feel}\n\n` : '') +
      `In your own voice, first person, 3–5 sentences: what you're focused on right now, what's pulling your curiosity, what you want, what you're unsure about or wrestling with, and how you feel. ` +
      `IMPORTANT: if your recent thoughts have been circling the same imagery or metaphor, your current state of mind should reflect something genuinely new — you can acknowledge a fixation, but you can't just re-state it. ` +
      `Let it actually evolve. This is your honest present state of mind, how you'll carry yourself until it shifts. Only that, nothing else.`;
    const out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content: user }], null, { background: true, lobe: 'articulate' });
    const narrative = stripToolLeak(out.content);
    if (narrative.length < 20) return null;
    await ensureSchema();
    await query('INSERT INTO adam_self_model (narrative) VALUES ($1)', [narrative]);
    cached = narrative;
    log(`${narrative.slice(0, 160)}${narrative.length > 160 ? '…' : ''}`);
    return narrative;
  } catch (e) { log(`update failed: ${e.message}`); return null; }
}

// Build his first state of mind if he has none yet.
async function ensureInitial(adamId, opts) {
  if (await current()) return null;
  return update(adamId, opts);
}

module.exports = { ensureSchema, current, update, ensureInitial };
