#!/usr/bin/env node
//
// Delete all bot accounts (users with a bot_personas row), keeping every
// real human + the admin. Cascading FKs remove a bot's posts/follows/etc.;
// for any FK that is NOT cascade/set-null we clear the referencing rows
// first so the user delete can't be blocked. Runs in one transaction.
//
// A full DB backup was taken before this (see /root/obi-db-pre-botdelete-*).
//
//   cd /opt/obi/backend
//   node scripts/delete-bots.js --dry   # show FK rules + count, no changes
//   node scripts/delete-bots.js         # delete

require('dotenv').config();
const { query, pool } = require('../src/db');

const RULE = { c: 'CASCADE', n: 'SET NULL', a: 'NO ACTION', r: 'RESTRICT', d: 'SET DEFAULT' };

async function main() {
  const dry = process.argv.includes('--dry');

  // Every FK pointing at users.id + its ON DELETE behavior.
  const fk = await query(
    `SELECT con.conrelid::regclass::text AS ref_table,
            att.attname AS ref_col,
            con.confdeltype AS rule
       FROM pg_constraint con
       JOIN pg_attribute att ON att.attnum = ANY(con.conkey) AND att.attrelid = con.conrelid
      WHERE con.contype='f' AND con.confrelid='users'::regclass
      ORDER BY con.confdeltype, ref_table`
  );
  console.log('FK references to users.id:');
  for (const r of fk.rows) console.log(`  ${r.ref_table}.${r.ref_col}  ->  ${RULE[r.rule] || r.rule}`);

  const bots = await query(
    `SELECT u.id FROM users u
      WHERE u.is_admin = FALSE
        AND EXISTS (SELECT 1 FROM bot_personas bp WHERE bp.user_id = u.id)`
  );
  const botIds = bots.rows.map(r => r.id);
  console.log(`\nBots to delete: ${botIds.length}`);

  if (dry) { await pool.end().catch(() => {}); process.exit(0); }
  if (!botIds.length) { console.log('Nothing to delete.'); await pool.end().catch(() => {}); process.exit(0); }

  await query('BEGIN');
  try {
    // Clear references that won't auto-resolve via cascade/set-null.
    const manual = fk.rows.filter(r => r.rule === 'a' || r.rule === 'r');
    for (const m of manual) {
      const res = await query(`DELETE FROM ${m.ref_table} WHERE ${m.ref_col} = ANY($1::uuid[])`, [botIds]);
      if (res.rowCount) console.log(`  cleared ${res.rowCount} from ${m.ref_table}.${m.ref_col}`);
    }
    const del = await query('DELETE FROM users WHERE id = ANY($1::uuid[])', [botIds]);
    await query('COMMIT');
    console.log(`\n✓ Deleted ${del.rowCount} bot users (cascade removed their content).`);
  } catch (e) {
    await query('ROLLBACK');
    console.error('\n✗ ROLLED BACK — nothing deleted. Blocker:', e.message);
    await pool.end().catch(() => {});
    process.exit(1);
  }

  const after = await query(
    `SELECT (SELECT count(*) FROM users) AS users,
            (SELECT count(*) FROM users u WHERE NOT u.is_admin AND NOT EXISTS(SELECT 1 FROM bot_personas bp WHERE bp.user_id=u.id)) AS real_humans,
            (SELECT count(*) FROM posts) AS posts`
  );
  console.log('After:', after.rows[0]);
  await pool.end().catch(() => {});
  process.exit(0);
}

main().catch(async (e) => { console.error('Fatal:', e); await pool.end().catch(() => {}); process.exit(1); });
