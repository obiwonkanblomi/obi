#!/usr/bin/env node
//
// Delete specific user accounts by username (e.g. test accounts), the same
// FK-aware + transactional way delete-bots.js works: cascading FKs remove
// their posts/follows/etc.; FKs that are NOT cascade/set-null get their
// referencing rows cleared first so the delete can't be blocked. REFUSES to
// touch is_admin accounts. Also frees any Bunny/CF Stream videos the accounts
// had (a raw cascade delete drops the posts rows but would otherwise strand
// the videos in storage, still billing).
//
// ⚠ Take a DB backup first (see /root/obi-db-pre-* for the pattern).
//
//   cd /opt/obi/backend
//   node scripts/delete-users.js --dry user1 user2 ...   # preview
//   node scripts/delete-users.js user1 user2 ...          # delete
require('dotenv').config();
const { query, pool } = require('../src/db');
const bunny = require('../src/services/bunny');
const stream = require('../src/services/stream');

const dry = process.argv.includes('--dry');
const targets = process.argv.slice(2).filter(a => !a.startsWith('--')).map(s => s.toLowerCase());

async function main() {
  if (!targets.length) { console.error('Usage: node scripts/delete-users.js [--dry] <username> ...'); process.exit(1); }

  const found = (await query(
    `SELECT id, username, is_admin FROM users WHERE lower(username) = ANY($1)`, [targets]
  )).rows;

  const admins = found.filter(u => u.is_admin);
  if (admins.length) { console.error('✗ REFUSING — admin account(s) in list:', admins.map(u => '@' + u.username).join(', ')); await pool.end().catch(()=>{}); process.exit(1); }

  const ids = found.map(u => u.id);
  console.log('Resolved:', found.map(u => '@' + u.username).join(', ') || '(none)');
  const missing = targets.filter(t => !found.some(u => u.username.toLowerCase() === t));
  if (missing.length) console.log('Not found (skipped):', missing.join(', '));
  if (!ids.length) { console.log('Nothing to delete.'); await pool.end().catch(()=>{}); process.exit(0); }

  // Videos to free from storage (cascade won't — it just drops the posts row).
  const vids = (await query(
    `SELECT stream_uid, bunny_uid FROM posts
      WHERE user_id = ANY($1::uuid[]) AND (stream_uid IS NOT NULL OR bunny_uid IS NOT NULL)`, [ids]
  )).rows;
  console.log(`Videos to free from storage: ${vids.length}`);

  // Every FK pointing at users.id + its ON DELETE behavior.
  const fk = (await query(
    `SELECT con.conrelid::regclass::text AS ref_table, att.attname AS ref_col, con.confdeltype AS rule
       FROM pg_constraint con
       JOIN pg_attribute att ON att.attnum = ANY(con.conkey) AND att.attrelid = con.conrelid
      WHERE con.contype='f' AND con.confrelid='users'::regclass`
  )).rows;

  if (dry) { console.log(`DRY — would delete ${ids.length} user(s) + free ${vids.length} video(s). No changes.`); await pool.end().catch(()=>{}); process.exit(0); }

  await query('BEGIN');
  try {
    for (const m of fk.filter(r => r.rule === 'a' || r.rule === 'r')) {
      const res = await query(`DELETE FROM ${m.ref_table} WHERE ${m.ref_col} = ANY($1::uuid[])`, [ids]);
      if (res.rowCount) console.log(`  cleared ${res.rowCount} from ${m.ref_table}.${m.ref_col}`);
    }
    const del = await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [ids]);
    await query('COMMIT');
    console.log(`✓ Deleted ${del.rowCount} user(s) — cascade removed their content.`);
  } catch (e) {
    await query('ROLLBACK');
    console.error('✗ ROLLED BACK — nothing deleted. Blocker:', e.message);
    await pool.end().catch(()=>{}); process.exit(1);
  }

  // Free videos AFTER the commit (best-effort; storage cleanup isn't critical).
  let freed = 0;
  for (const v of vids) {
    try { if (v.bunny_uid) { await bunny.deleteVideo(v.bunny_uid); freed++; } else if (v.stream_uid) { await stream.deleteVideo(v.stream_uid); freed++; } } catch {}
  }
  if (vids.length) console.log(`freed ${freed}/${vids.length} video(s) from storage.`);
  await pool.end().catch(()=>{});
  process.exit(0);
}
main().catch(async e => { console.error('Fatal:', e.message); await pool.end().catch(()=>{}); process.exit(1); });
