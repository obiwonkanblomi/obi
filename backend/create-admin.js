// One-shot seed for an admin account. Run once after wiping the DB:
//   node create-admin.js <username> <password>
//
// Creates (or upgrades) a user with is_admin = TRUE. Idempotent: if a
// user with that username already exists, it just flips the flag and
// updates the password. Email is auto-derived (admin+<username>@obi.local).
const bcrypt = require('bcrypt');
const { query } = require('./src/db');

(async () => {
  const [, , username, password] = process.argv;
  if (!username || !password) {
    console.error('usage: node create-admin.js <username> <password>');
    process.exit(1);
  }
  if (password.length < 6) {
    console.error('password must be at least 6 characters');
    process.exit(1);
  }

  try {
    const existing = await query('SELECT id FROM users WHERE username = $1', [username]);
    const hash = await bcrypt.hash(password, 10);

    // Admin accounts are system accounts — invisible to users.
    // We pin discoverable = FALSE so they never surface in search /
    // suggested / explore / channels lineup. The discovery routes
    // additionally hard-filter is_admin so this is belt + suspenders.
    if (existing.rows.length) {
      await query(
        `UPDATE users
            SET password_hash = $1,
                is_admin = TRUE,
                discoverable = FALSE
          WHERE username = $2`,
        [hash, username]
      );
      console.log(`✓ existing user @${username} upgraded to admin & password reset (hidden from discovery)`);
    } else {
      const email    = `admin+${username}@obi.local`;
      const obiEmail = `${username}@obi.lat`;
      const insert   = await query(
        `INSERT INTO users (username, email, obi_email, display_name, password_hash, is_admin, discoverable)
         VALUES ($1, $2, $3, $4, $5, TRUE, FALSE)
         RETURNING id`,
        [username, email, obiEmail, username, hash]
      );
      console.log(`✓ admin @${username} created (id=${insert.rows[0].id}, hidden from discovery)`);
    }
    console.log('  log in with these credentials to access admin actions.');
    process.exit(0);
  } catch (e) {
    console.error('create-admin failed:', e.message);
    process.exit(1);
  }
})();
