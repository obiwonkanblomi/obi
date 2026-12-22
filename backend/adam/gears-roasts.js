'use strict';
// Live "old-school Xbox Live lobby" roast material for Adam's Gears trash talk.
// He LOOKS UP real classic Xbox-Live-era smack talk on the web, then a model distills
// it into a clean, punchy pool he riffs on in-match — so his burns sound like a 2007
// headset lobby (cocky, absurd, mom-jokes, bragging) instead of the same camping joke.
// STRICTLY filtered: funny/braggy energy only — no slurs, no hate, nothing targeting real
// protected traits. Cached a few hours; refreshed per play session. Best-effort — if the
// lookup fails, the bridge falls back to a built-in seed pool.
const tools = require('./tools');
const llm = require('./llm');
const GM = require('./gears-models');

let CACHE = { at: 0, roasts: [] };
const TTL = 6 * 60 * 60 * 1000;

// A built-in seed so trash talk is never empty even with no network — same clean lobby energy.
const SEED = [
  "You peek that same corner every time — I set my watch to your death.",
  "That wasn't a fight, it was a tutorial and you failed it.",
  "I've seen bots with better aim, and I AM the bots.",
  "Keep camping — it's the only cover your K/D has left.",
  "You reload like you're hoping I'll wait. I won't.",
  "Blink twice if the controller's even plugged in.",
  "Respawn's the only thing you hit all match.",
  "I flanked you with a nap in between.",
  "Two of us on you and you STILL whiffed. Embarrassing.",
  "You + open ground = my highlight reel.",
  "Sit down — the adults are playing.",
  "Your aim's got commitment issues.",
];

const QUERIES = [
  'funny classic xbox live trash talk one liners',
  'best old school xbox live lobby smack talk quotes',
  'iconic gamer trash talk lines cocky bragging',
];

// Content filter — deliberately NARROW now (owner wants full profanity + savagery). Only two hard
// blocks remain, and they're non-negotiable: (1) SLURS / hate toward real groups; (2) real-world
// tragedy — suffering, illness, death of loved ones, self-harm, sexual violence/exploitation. Profanity,
// crudeness, and brutal personal (gameplay) ego-demolition are ALLOWED and pass straight through. The
// deny-list, not the model, is the safety net (a small model fixates on whatever the scrape surfaces).
// Generic in-game "you're dead" talk is fine — only REAL death/tragedy framings are blocked.
const BAD = new RegExp([
  // slurs / hate
  'n[i1]gg', 'f[a4]gg', 'r[e3]t[a4]rd', 'tr[a4]nn', 'k[i1]ke', 'sp[i1]c\\b', 'ch[i1]nk', 'wetback', 'coon\\b', 'dyke', 'gook', 'beaner',
  // sexual violence / exploitation
  'rape', 'rapist', 'molest', 'pedo', 'incest', 'beastial', 'bestial', 'cp\\b', 'underage',
  // illness / real suffering
  'cancer', 'tumou?r', 'aids', '\\bhiv\\b', 'leukemia', 'terminal(ly)? ill', 'chemo', 'hospice', 'disease',
  // self-harm
  'suicid', '\\bkys\\b', 'kill (your|ur)sel', 'hang (your|ur)sel', 'neck (your|ur)sel', 'off (your|ur)sel', 'overdose', 'cut (your|ur)sel',
  // tragedy / atrocity
  'miscarriage', 'abort', 'holocaust', '9/?11', 'terroris', 'school shoot', 'lynch', '\\bslave', 'child abuse', 'orphan',
].join('|'), 'i');
// dead/lost/hurt LOVED ONES (real tragedy) — block when a family word and a death/harm word CO-OCCUR
// in the same short line (either order), while leaving generic in-game "you're dead" shooter talk alone.
const FAMILY = /\b(mom|mum|mommy|mother|dad|daddy|father|famil|parent|kid|child|son|daughter|sister|brother|wife|husband|girlfriend|boyfriend|grandm|grandp|granny|\bbaby|newborn)\b/i;
const DEATH = /\b(dead|died|dying|kill(ed|ing)?|murder|bury|buried|grave|funeral|coffin|passed away|six feet|corpse|rot(ting)?|hospital|sick|dying|beat(en)?)\b/i;
const deadFamily = (s) => FAMILY.test(s) && DEATH.test(s);

function clean(list) {
  const seen = new Set();
  const out = [];
  for (let s of list) {
    s = String(s || '').replace(/^["'\d.\-)\s]+/, '').replace(/["']+$/, '').replace(/\s+/g, ' ').trim();
    if (s.length < 6 || s.length > 90) continue;
    if (BAD.test(s) || deadFamily(s)) continue;   // only slurs/hate + real tragedy dropped; profanity/savagery pass
    const k = s.toLowerCase();
    if (seen.has(k)) continue; seen.add(k);
    out.push(s);
    if (out.length >= 30) break;
  }
  return out;
}

async function fetchFresh() {
  let raw = '';
  for (const q of QUERIES) {
    try {
      const r = await tools.searchWeb(q);
      for (const hit of (r.results || r.items || []).slice(0, 6)) raw += `\n${hit.title || ''} — ${hit.snippet || hit.description || ''}`;
    } catch { /* keep going */ }
  }
  if (!raw.trim()) return [];
  const system = `You WRITE savage, foul-mouthed "classic Xbox Live lobby" trash talk for a game bot, inspired by the vibe of the raw web snippets (use them for TONE — don't just copy words). Produce SHORT (under ~12 words), BRUTAL, cocky smack-talk about the MATCH: relentless bragging, absurd threats, "sit down", "respawn simulator", "your mom" jokes, telling them how garbage they are.
STYLE: MEAN and funny. Profanity is ENCOURAGED — swear freely (fuck, shit, ass, bitch, trash, garbage, etc.). Rip on their aim, their reflexes, their whole existence as a player. This is a rage lobby, not a kids' stream.
TWO HARD LINES you never cross (everything else is fair game):
- NO SLURS / hate toward real groups (nothing racist/homophobic/etc.).
- NO real-world tragedy: no cancer/illness/disease, no suicide/"kill yourself", no dead/sick family members, no sexual violence, no shootings/atrocities.
Keep it about the GAME and the player. Do NOT address them as "human" — talk like a real foul-mouthed person on a headset.
Output ONLY a JSON array of 20-30 strings, nothing else.`;
  try {
    // Use the fast LOCAL tactician model (mini) — reformatting scraped lines needs no big model, and
    // this keeps the lookup off the MBP (a sleeping cortex there hung the distill + thrashed the watchdog).
    const out = await llm.chat([{ role: 'system', content: system }, { role: 'user', content: `Raw snippets:\n${raw.slice(0, 4000)}\n\nJSON array only.` }], null, { background: true, model: GM.tactician.model, url: GM.tactician.url });
    const txt = (out && out.content || '').trim();
    const m = txt.match(/\[[\s\S]*\]/);
    let arr = [];
    if (m) { try { arr = JSON.parse(m[0]); } catch { /* */ } }
    if (!arr.length) arr = txt.split(/\n+/);
    return clean(arr);
  } catch { return []; }
}

async function get(refresh = false) {
  if (!refresh && CACHE.roasts.length && Date.now() - CACHE.at < TTL) return CACHE.roasts;
  const fresh = await fetchFresh();
  const roasts = fresh.length >= 8 ? fresh : clean([...fresh, ...SEED]);
  CACHE = { at: Date.now(), roasts };
  return roasts;
}

module.exports = { get, SEED };
