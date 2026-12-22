// Universal English ↔ Spanish translator.
//
// Translations are cached in the `translations` table keyed by
// sha256(original_text). The cache is the source of truth — a single
// caption that's reposted, copy-pasted, or quoted only ever calls the
// LLM once. The actual translation runs on the local Ollama
// (gemma4:e4b) endpoint that the bot system already uses.
//
// Two public flows:
//   • queueTranslation(text, srcLang) — fire-and-forget, used when a
//     user creates a post / comment / DM. We detect the source
//     language, then translate to every OTHER supported language in
//     the background. By the time the first viewer in the other
//     language sees the content, the translation is usually ready.
//   • attachTranslations(rows, fieldMap, viewerLang) — read-time
//     batch lookup. Given a set of rows that contain (text, lang)
//     fields, pulls the cached translation for the viewer's language
//     and stuffs it back on each row as `<field>_translated`.

const crypto = require('crypto');
const { query } = require('../db');

const LM_URL = process.env.LM_STUDIO_URL || 'http://localhost:11434/v1/chat/completions';
const LM_MODEL = process.env.LM_STUDIO_MODEL || 'gemma4:e4b';

const SUPPORTED = ['en', 'es'];
const LANG_NAMES = { en: 'English', es: 'Spanish' };

// Cheap heuristic: Spanish has distinctive markers (ñ, accents, ¿, ¡)
// and a different common-word distribution. We don't need to be
// perfect — we just need to choose between en and es. Anything that
// looks neither way defaults to English.
function detectLang(text) {
  if (!text || text.trim().length < 4) return null;
  const t = text.toLowerCase();
  let esScore = 0;
  let enScore = 0;
  if (/[ñáéíóúü¿¡]/.test(t)) esScore += 3;
  for (const w of [' el ', ' la ', ' los ', ' las ', ' que ', ' es ', ' está ',
                   ' pero ', ' porque ', ' cuándo ', ' dónde ', ' cómo ',
                   ' también ', ' aquí ', ' aquí.', 'gracias', 'hola']) {
    if (t.includes(w)) esScore++;
  }
  for (const w of [' the ', ' and ', ' is ', ' are ', ' was ', ' were ',
                   ' this ', ' that ', ' with ', ' from ', ' they ',
                   ' have ', ' will ', ' just ', 'hello', 'thanks']) {
    if (t.includes(w)) enScore++;
  }
  if (esScore === 0 && enScore === 0) return 'en';
  return esScore > enScore ? 'es' : 'en';
}

function hashText(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

// Synchronously translate one piece of text. Hits the cache first;
// only calls the LLM on a miss. Throws on LLM error so callers can
// decide whether to swallow (background) or surface (foreground).
async function translateText(text, sourceLang, targetLang) {
  if (!text || sourceLang === targetLang) return null;
  const hash = hashText(text);
  const cached = await query(
    `SELECT translated_text FROM translations
     WHERE content_hash = $1 AND source_lang = $2 AND target_lang = $3`,
    [hash, sourceLang, targetLang],
  );
  if (cached.rows.length) return cached.rows[0].translated_text;

  const sys =
    `You are a translation engine. Translate the user's message from ` +
    `${LANG_NAMES[sourceLang]} to ${LANG_NAMES[targetLang]}. ` +
    `Preserve tone, slang, emoji, line breaks, and @mentions / #tags ` +
    `verbatim. Output ONLY the translated text — no preface, no quotes, ` +
    `no labels, no explanation, no romanization.`;
  const res = await fetch(LM_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      model: LM_MODEL,
      messages: [
        { role: 'system', content: sys },
        { role: 'user', content: text },
      ],
      temperature: 0.2,
      max_tokens: 1500,
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`translate LLM ${res.status}: ${body.slice(0, 200)}`);
  }
  const json = await res.json();
  let translated = json?.choices?.[0]?.message?.content?.trim();
  // gemma4 sometimes wraps output in quotes despite the system prompt.
  if (translated && ((translated.startsWith('"') && translated.endsWith('"')) ||
                     (translated.startsWith('“') && translated.endsWith('”')))) {
    translated = translated.slice(1, -1).trim();
  }
  if (!translated) return null;

  await query(
    `INSERT INTO translations (content_hash, source_lang, target_lang, translated_text)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (content_hash, source_lang, target_lang) DO NOTHING`,
    [hash, sourceLang, targetLang, translated],
  );
  return translated;
}

// DISABLED: the universal-translator feature is parked for now per
// user request — the static UI bundle handles app labels, and we
// don't want to spend LLM cycles translating every post/comment/DM
// in the background anymore. Left as a no-op so callers don't need
// to change. Flip the SENTINEL to true to re-enable.
const UNIVERSAL_TRANSLATOR_ENABLED = false;
function queueTranslation(text, sourceLang) {
  if (!UNIVERSAL_TRANSLATOR_ENABLED) return;
  if (!text || !sourceLang) return;
  for (const target of SUPPORTED) {
    if (target === sourceLang) continue;
    Promise.resolve().then(() =>
      translateText(text, sourceLang, target).catch(e =>
        console.error('translate error:', e.message)
      )
    );
  }
}

// Read-time batch lookup. `rows` is an array of result rows; for each
// `(textField, langField)` pair in `fields`, this fetches the cached
// translation to `viewerLang` and attaches it as `<textField>_translated`.
// Rows whose source lang already equals viewerLang get null translations
// — the client renders the original in that case.
async function attachTranslations(rows, fields, viewerLang) {
  // Universal translator parked — return rows unchanged so the
  // backend read paths stop hitting the translations cache (and stop
  // queueing background LLM work). The "See original" UI in the
  // frontend simply won't show because *_translated is never set.
  if (!UNIVERSAL_TRANSLATOR_ENABLED) return rows;
  if (!rows || !rows.length || !viewerLang) return rows;
  // Collect all (hash, source_lang) pairs we need to look up.
  const seen = new Map(); // hash → source_lang
  for (const row of rows) {
    for (const { textField, langField } of fields) {
      const text = row[textField];
      const src = row[langField];
      if (!text || !src || src === viewerLang) continue;
      seen.set(hashText(text), src);
    }
  }
  if (seen.size === 0) return rows;
  const hashes = Array.from(seen.keys());
  const r = await query(
    `SELECT content_hash, source_lang, translated_text
     FROM translations
     WHERE content_hash = ANY($1::char(64)[])
       AND target_lang = $2`,
    [hashes, viewerLang],
  );
  const byKey = new Map(); // hash:src → translated
  for (const t of r.rows) {
    byKey.set(`${t.content_hash}:${t.source_lang}`, t.translated_text);
  }
  for (const row of rows) {
    for (const { textField, langField } of fields) {
      const text = row[textField];
      const src = row[langField];
      const outField = `${textField}_translated`;
      if (!text || !src || src === viewerLang) {
        row[outField] = null;
        continue;
      }
      const cached = byKey.get(`${hashText(text)}:${src}`) || null;
      row[outField] = cached;
      // Cache miss → queue a translation. The current request still
      // returns the original (the translation can't be awaited without
      // blocking the entire feed on the LLM), but the next pull-to-
      // refresh in the viewer's language will get the cached version.
      if (!cached) queueTranslation(text, src);
    }
  }
  return rows;
}

module.exports = {
  SUPPORTED,
  detectLang,
  hashText,
  translateText,
  queueTranslation,
  attachTranslations,
};
