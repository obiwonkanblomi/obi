// One-shot seeder for the LLM-driven bot system.
//
// Idempotent — safe to re-run. Skips bots that already exist (matched
// by username). Use --count N to seed only the first N from the full
// 500-bot plan; useful for an end-to-end smoke test before going wide.
//
// Usage:
//   node bots/seed-personas.js             # full 500
//   node bots/seed-personas.js --count 10  # first 10 from the plan
//   node bots/seed-personas.js --no-llm    # skip LLM bio generation
//                                          # (use stock bios). Much faster
//                                          # but bios are generic.
//   node bots/seed-personas.js --follows   # also build a starter follow
//                                          # graph among new bots.

require('dotenv').config();
const { query, pool } = require('../src/db');
const { makeFullPlan, makePersonaSpec, basePrompt, CATEGORIES, randInt } = require('./personas');
const { deriveHash } = require('./credentials');
const { chat } = require('./lm');
const { urlFor: avatarUrlFor } = require('./avatars');

const args = process.argv.slice(2);
function flagVal(name, fallback) {
  const i = args.indexOf('--' + name);
  return i < 0 ? fallback : args[i + 1];
}
const LIMIT = parseInt(flagVal('count', String(Number.MAX_SAFE_INTEGER)), 10);
const NO_LLM = args.includes('--no-llm');
const BUILD_FOLLOWS = args.includes('--follows');

const STOCK_BIOS = {
  cel: ['actor. occasional director.', 'currently filming. press inquiries via management.', 'storyteller. on tour.'],
  ath: ['#11. grateful every day.', 'play hard, recover harder.', 'training szn.'],
  mus: ['making sounds. soft launches only.', 'studio rat. new ep soon.', 'mostly nights.'],
  str: ['twitch every weeknight. !discord', 'streaming variety. raid trains welcome.', 'comeback szn.'],
  pol: ['public servant. opinions my own, retweets not endorsements.', 'working for the district.', 'fighting for working families.'],
  inf: ['lifestyle + wellness. dm for collabs ✨', 'small life, big love.', 'sharing the good stuff.'],
  gov: ['official agency account. follow for service updates.', 'public information. monitored business hours.', 'safety, service, transparency.'],
  std: ['stories that move people.', 'releasing music we believe in.', 'films & series. tickets in bio.'],
  adt: ['18+. fan-only zone. links in profile.', 'mostly tease.', 'thanks for being here ♡'],
  usr: ['just here.', 'reading more, scrolling less.', 'two cats, one plant.'],
};

async function ensureBotExists(persona, indexInCategory) {
  const username = `bot_${persona.code}_${persona.handleLocal}`.toLowerCase().slice(0, 50);
  // Collision: if it already exists, return its id and treat as seeded.
  const existing = await query('SELECT id FROM users WHERE username = $1', [username]);
  if (existing.rows.length) {
    return { id: existing.rows[0].id, username, alreadyExisted: true };
  }
  const email = `${username}@bots.obi.local`;
  const obiEmail = `${username}@obi.lat`;
  const passwordHash = await deriveHash(username);
  const displayName = persona.handleLocal
    .replace(/[._]/g, ' ')
    .replace(/\b\w/g, c => c.toUpperCase())
    .slice(0, 100);
  const ins = await query(
    `INSERT INTO users (username, email, obi_email, password_hash, display_name, bio, avatar_url)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
    [
      username, email, obiEmail, passwordHash,
      displayName,
      pickStockBio(persona.code),
      avatarUrlFor(persona.code, username),
    ]
  );
  return { id: ins.rows[0].id, username, alreadyExisted: false };
}

function pickStockBio(code) {
  const arr = STOCK_BIOS[code] || STOCK_BIOS.usr;
  return arr[Math.floor(Math.random() * arr.length)];
}

async function generateBio(persona) {
  if (NO_LLM) return pickStockBio(persona.code);
  const { sys } = basePrompt(persona);
  const user =
    `Write a profile bio for this persona. Output ONLY the bio text. ` +
    `Maximum 120 characters. Lowercase if it feels right for the voice. ` +
    `Do not use hashtags unless the persona would. Do not say "bio:". ` +
    `Be specific to the archetype — avoid generic platitudes.`;
  try {
    const out = await chat({ sys, user, contentTokens: 50, temperature: 0.9 });
    const trimmed = out.replace(/\s+/g, ' ').trim().slice(0, 160);
    return trimmed || pickStockBio(persona.code);
  } catch (e) {
    return pickStockBio(persona.code);
  }
}

async function upsertPersonaRow(userId, persona) {
  await query(
    `INSERT INTO bot_personas
       (user_id, category, archetype, voice, topics,
        active_hour_start, active_hour_end,
        daily_posts_target, daily_likes_target, daily_comments_target, daily_reposts_target)
     VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9,$10,$11)
     ON CONFLICT (user_id) DO UPDATE SET
       category = EXCLUDED.category,
       archetype = EXCLUDED.archetype,
       voice = EXCLUDED.voice,
       topics = EXCLUDED.topics,
       active_hour_start = EXCLUDED.active_hour_start,
       active_hour_end = EXCLUDED.active_hour_end,
       daily_posts_target = EXCLUDED.daily_posts_target,
       daily_likes_target = EXCLUDED.daily_likes_target,
       daily_comments_target = EXCLUDED.daily_comments_target,
       daily_reposts_target = EXCLUDED.daily_reposts_target`,
    [
      userId, persona.code, persona.archetype, persona.voice,
      JSON.stringify(persona.topics),
      persona.activeHourStart, persona.activeHourEnd,
      persona.dailyPostsTarget, persona.dailyLikesTarget,
      persona.dailyCommentsTarget, persona.dailyRepostsTarget,
    ]
  );
}

async function upsertStateRow(userId) {
  // Stagger the next-scheduled time so we don't dispatch all bots at once
  // when the runner starts. Spread across the next 30 minutes.
  const jitterSec = randInt(0, 30 * 60);
  await query(
    `INSERT INTO bot_state (user_id, day_bucket, next_scheduled_at)
     VALUES ($1, CURRENT_DATE, NOW() + ($2 || ' seconds')::interval)
     ON CONFLICT (user_id) DO NOTHING`,
    [userId, jitterSec]
  );
}

async function seedOne(planEntry, ordinal, total) {
  const persona = makePersonaSpec(planEntry.code, planEntry.indexInCategory);
  // For categories that hand-generate handles (gov, std), dedupe by
  // suffixing the ordinal if a collision is detected.
  let result;
  let attempts = 0;
  while (attempts < 3) {
    try {
      result = await ensureBotExists(persona, planEntry.indexInCategory);
      break;
    } catch (e) {
      if (e.code === '23505') {
        persona.handleLocal = persona.handleLocal + '_' + randInt(10, 99);
        attempts++;
        continue;
      }
      throw e;
    }
  }
  if (!result) throw new Error('failed to create bot after collisions: ' + persona.handleLocal);

  if (!result.alreadyExisted) {
    const bio = await generateBio(persona);
    await query('UPDATE users SET bio = $1 WHERE id = $2', [bio, result.id]);
  }
  await upsertPersonaRow(result.id, persona);
  await upsertStateRow(result.id);

  const tag = result.alreadyExisted ? 'exists' : 'new';
  if (ordinal % 10 === 0 || total <= 20) {
    console.log(`  [${ordinal}/${total}] ${persona.code} @${result.username} (${tag})`);
  }
  return result.id;
}

async function buildStarterFollowGraph(createdIds) {
  // Each new bot follows 3-10 others from the new cohort. Skewed toward
  // earlier-created bots (which tend to be celebrities/athletes/etc).
  let edges = 0;
  for (const a of createdIds) {
    const n = randInt(3, 10);
    const targets = new Set();
    // 60% pick from the first 90 ids (the high-profile categories).
    const highProfile = createdIds.slice(0, Math.min(90, createdIds.length));
    while (targets.size < n) {
      const pool = Math.random() < 0.6 && highProfile.length ? highProfile : createdIds;
      const t = pool[Math.floor(Math.random() * pool.length)];
      if (t !== a) targets.add(t);
    }
    for (const t of targets) {
      const r = await query(
        'INSERT INTO follows (follower_id, following_id) VALUES ($1,$2) ON CONFLICT DO NOTHING',
        [a, t]
      );
      edges += r.rowCount;
    }
  }
  return edges;
}

async function main() {
  console.log(`seed-personas: limit=${LIMIT === Number.MAX_SAFE_INTEGER ? 'full' : LIMIT} no-llm=${NO_LLM} follows=${BUILD_FOLLOWS}`);
  // Cap each category at CATEGORIES[code].count. If the DB already has
  // N bots in a category, drop the first N entries of that category
  // from the plan so re-runs don't over-create. Crucial because handles
  // are minted randomly each run, so usernames would otherwise differ
  // and ON CONFLICT wouldn't dedupe.
  const existing = await query(
    `SELECT category, COUNT(*)::int AS n FROM bot_personas GROUP BY category`
  );
  const have = new Map(existing.rows.map(r => [r.category, r.n]));
  const skipPerCategory = new Map();
  for (const code of Object.keys(CATEGORIES)) {
    const cap = CATEGORIES[code].count;
    const present = Math.min(have.get(code) || 0, cap);
    skipPerCategory.set(code, present);
  }
  const fullPlan = makeFullPlan();
  const planLeft = [];
  const seenByCode = new Map();
  for (const step of fullPlan) {
    const used = seenByCode.get(step.code) || 0;
    seenByCode.set(step.code, used + 1);
    if (used < skipPerCategory.get(step.code)) continue;
    planLeft.push(step);
  }
  const plan = planLeft.slice(0, LIMIT);
  console.log(`plan: ${plan.length} bots to create (skipping ` +
    [...skipPerCategory.entries()].filter(([_, n]) => n > 0).map(([c, n]) => `${c}=${n}`).join(', ') + ')');

  const createdIds = [];
  const start = Date.now();
  for (let i = 0; i < plan.length; i++) {
    const id = await seedOne(plan[i], i + 1, plan.length);
    createdIds.push(id);
  }
  const dur = ((Date.now() - start) / 1000).toFixed(1);
  console.log(`seeded ${createdIds.length} bots in ${dur}s`);

  if (BUILD_FOLLOWS) {
    process.stdout.write('building starter follow graph... ');
    const e = await buildStarterFollowGraph(createdIds);
    console.log(`${e} edges`);
  }

  const counts = await query(
    `SELECT category, COUNT(*) FROM bot_personas GROUP BY category ORDER BY category`
  );
  console.log('persona counts in DB:');
  for (const row of counts.rows) console.log(`  ${row.category}: ${row.count}`);

  await pool.end();
}

main().catch(e => {
  console.error('seed-personas failed:', e);
  process.exit(1);
});
