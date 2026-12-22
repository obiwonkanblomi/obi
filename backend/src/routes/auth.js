const express = require('express');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { query } = require('../db');
const {
  validateSignin,
  handleValidationErrors,
  authLimiter,
} = require('../middleware/security');
const { body } = require('express-validator');
const { sensitiveLimiter } = require('../middleware/security');
require('dotenv').config();
const { sendWelcomeEmail } = require('../services/email');
const enc = require('../services/crypto');

const router = express.Router();

// Count real (human) accounts — excludes admins and bots — the same rule the
// signup cap uses. Shared by the cap check, the public signup-status, and the
// waitlist so the number on the page always matches what enforcement sees.
async function countHumanUsers() {
  const r = await query(
    `SELECT COUNT(*)::int AS n FROM users u
       WHERE u.is_admin = FALSE
         AND NOT EXISTS (SELECT 1 FROM bot_personas bp WHERE bp.user_id = u.id)`
  );
  return r.rows[0].n;
}
const signupCap = () => parseInt(process.env.MAX_USER_SIGNUPS || '0', 10);

const MAX_LOGIN_ATTEMPTS = 5;
const LOCKOUT_DURATION = 15 * 60 * 1000;

// ── Recovery key word list ─────────────────────────────────────────────────
const WORDS = [
  'ALPHA','ARROW','ATLAS','BADGE','BARON','BEACH','BLADE','BLAST','BLAZE',
  'BLOCK','BLOOM','BOARD','BOOST','BRAVE','BRICK','BROOK','BUILD','CABLE',
  'CARGO','CEDAR','CHAIN','CHALK','CHASE','CHIEF','CIVIC','CLAIM','CLASH',
  'CLEAN','CLEAR','CLIFF','CLIMB','CLOCK','CLOUD','COBRA','COMET','CORAL',
  'COURT','CRAFT','CRANE','CREEK','CREST','CRISP','CROSS','CROWN','CRUSH',
  'CYCLE','DANCE','DELTA','DENSE','DEPOT','DEPTH','DISCO','DIVER','DODGE',
  'DRAFT','DRAIN','DRAKE','DRAMA','DRIVE','DRONE','EAGLE','EARTH','ELITE',
  'EMBER','EPOCH','ESSAY','EVENT','EXCEL','EXTRA','FABLE','FAITH','FALLS',
  'FEAST','FENCE','FERRY','FIELD','FIGHT','FINAL','FLAME','FLARE','FLASH',
  'FLEET','FLINT','FLORA','FLUTE','FOCUS','FORCE','FORGE','FORTE','FORUM',
  'FRANK','FROST','GAMMA','GIANT','GLADE','GLOBE','GRACE','GRADE','GRAIN',
  'GRAND','GRANT','GRAPH','GRASP','GREAT','GREEN','GRIND','GROVE','GUARD',
  'GUIDE','GUILD','HAVEN','HEART','HELIX','HINGE','HOLLY','HONOR','HORSE',
  'HOUND','HYDRA','IMAGE','INDEX','INPUT','IONIC','IVORY','JEWEL','JOKER',
  'JUDGE','KARMA','KNIFE','KNOLL','KOALA','LANCE','LASER','LATCH','LEMON',
  'LEVEL','LIGHT','LILAC','LINEN','LIONS','LOCAL','LODGE','LOGIC','LOTUS',
  'LUNAR','LYRIC','MANOR','MAPLE','MARCH','MARSH','MERIT','METRO','MIMIC',
  'MODAL','MODEL','MONKS','MOOSE','MORSE','MOTOR','MOTTO','MOUNT','MOUSE',
  'MUSIC','NAVAL','NEXUS','NIGHT','NOBLE','NOMAD','NORTH','NOTCH','NOVEL',
  'NYMPH','OASIS','OCEAN','OLIVE','ONYX','ORBIT','OTTER','OXIDE','OZONE',
  'PANDA','PEARL','PEDAL','PILOT','PINCH','PIXEL','PIVOT','PIXEL','PIZZA',
  'PLANK','PLANT','PLAZA','PLUMB','PLUME','POLAR','POUCH','POUND','POWER',
  'PRESS','PRIDE','PRISM','PROBE','PROSE','PROUD','PULSE','QUARTZ','QUEST',
  'QUICK','QUOTA','QUOTE','RADAR','RADIX','RALLY','RAVEN','REACH','REALM',
  'RELAY','RELIC','REMIX','RESIN','RIDER','RIDGE','RIVET','ROBIN','ROBOT',
  'ROCKY','ROUGE','ROUGH','ROUND','ROVER','ROYAL','RUGBY','RULER','RUMOR',
  'SALVO','SANDY','SANTA','SCALA','SCOUT','SEPIA','SERVE','SEVEN','SHADE',
  'SHAFT','SHARK','SHARP','SHELF','SHELL','SHIFT','SHINE','SHOCK','SHORE',
  'SIGHT','SIGMA','SILKY','SIXTH','SKILL','SLATE','SLEEK','SLICK','SLOPE',
  'SMART','SMOKE','SOLAR','SOLID','SOLVE','SONIC','SOUTH','SPACE','SPARK',
  'SPAWN','SPEED','SPIKE','SPINE','SPOKE','SPOON','SQUAD','STACK','STAFF',
  'STAGE','STAMP','STARK','STARS','STEEL','STEEP','STERN','STONE','STORM',
  'STRAP','STRAW','STRIP','STRUT','STYLE','SUGAR','SUITE','SUNNY','SURGE',
  'SWAMP','SWARM','SWIFT','SWORD','TABLE','TALON','TAPIR','TEMPO','THORN',
  'TIGER','TILTS','TITAN','TOKEN','TORCH','TOTEM','TRACK','TRADE','TRAIL',
  'TRAIN','TRAIT','TRAMP','TREND','TRIAL','TRIBE','TRICK','TROOP','TROUT',
  'TRUST','TURBO','ULTRA','UNITY','UNTIE','URBAN','USHER','VALID','VALOR',
  'VALVE','VAULT','VENUS','VERGE','VIGOR','VIOLA','VIPER','VIRAL','VIRUS',
  'VISOR','VISTA','VITAL','VOCAL','VOICE','VOLTS','VOTER','WALTZ','WATCH',
  'WATER','WAVES','WEAVE','WEDGE','WHEAT','WHEEL','WHIRL','WHITE','WIDER',
  'WINDS','WIRED','WITCH','WOMAN','WOODS','WORLD','WORTH','WRATH','XENON',
  'YACHT','YIELD','YOUNG','ZEBRA','ZONAL','ZONES','ZOOMS',
];

function generateRecoveryWords() {
  const words = [];
  for (let i = 0; i < 4; i++) {
    words.push(WORDS[crypto.randomInt(0, WORDS.length)]);
  }
  // Append 4 random digits — massively increases entropy
  // even against attackers who know the word list
  const digits = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  words.push(digits);
  return words;
}

function generateAccessToken(user) {
  return jwt.sign(
    { userId: user.id, username: user.username, tv: user.token_version ?? 0 },
    process.env.JWT_SECRET,
    { expiresIn: '7d' }
  );
}

function generateRefreshToken() {
  return crypto.randomBytes(64).toString('hex');
}

async function checkLoginAttempts(email) {
  const cutoff = new Date(Date.now() - LOCKOUT_DURATION).toISOString();
  const result = await query(
    `SELECT COUNT(*) FROM login_attempts
     WHERE email = $1 AND success = false AND created_at > $2`,
    [email, cutoff]
  );
  return parseInt(result.rows[0].count);
}

async function logLoginAttempt(email, ip, success) {
  await query(
    `INSERT INTO login_attempts (email, ip_address, success)
     VALUES ($1, $2, $3)`,
    [email, ip, success]
  );
}

const validateSignup = [
  body('username')
    .trim()
    .isLength({ min: 3, max: 30 })
    .matches(/^[a-zA-Z0-9._]+$/)
    .withMessage('Username must be 3-30 characters, letters/numbers/dots/underscores only'),
  body('password')
    .isLength({ min: 8, max: 128 })
    .withMessage('Password must be 8-128 characters'),
];

// ── Signup ─────────────────────────────────────────────────────────────────
router.post('/signup',
  authLimiter,
  validateSignup,
  handleValidationErrors,
  async (req, res) => {
    try {
      const { username, password, email, useObiEmail, inviteKey } = req.body;

      // Invite gate — now enforced HERE (account creation) rather than as a
      // blanket middleware on the whole API. Browsing/viewing public content
      // needs no key; only joining the Union does. Fail closed if unset so we
      // never accidentally open signups with no key configured.
      const expectedInvite = process.env.INVITE_KEY || '';
      if (!expectedInvite) {
        return res.status(503).json({ error: 'Signups are temporarily unavailable.' });
      }
      if (!inviteKey || String(inviteKey) !== expectedInvite) {
        return res.status(403).json({ error: 'A valid invitation key is required to join.', code: 'invite_required' });
      }

      const cleanUsername = username.toLowerCase().replace(/[^a-z0-9._]/g, '');
      const obiEmail = `${cleanUsername}@obi.lat`;

      let accountEmail;
      if (useObiEmail) {
        accountEmail = obiEmail;
      } else {
        if (!email || !email.includes('@')) {
          return res.status(400).json({ error: 'A valid email address is required' });
        }
        accountEmail = email.toLowerCase().trim();
      }

      const existingUser = await query(
        `SELECT id FROM users WHERE email = $1 OR username = $2 OR obi_email = $3`,
        [accountEmail, cleanUsername, obiEmail]
      );
      if (existingUser.rows.length > 0) {
        return res.status(409).json({ error: 'Username or email already registered' });
      }

      // Soft-launch signup cap. MAX_USER_SIGNUPS limits real (human)
      // accounts; admin + bot accounts (those with a bot_personas row) are
      // excluded so the seeded bots don't eat the allotment. 0 / unset =
      // unlimited. Raise it in backend/.env and `./deploy.sh api` to grow.
      const cap = signupCap();
      if (cap > 0 && (await countHumanUsers()) >= cap) {
        return res.status(403).json({
          error: "Obi is at capacity right now — we're keeping things running smoothly while we grow. Join the waitlist and we'll email you the moment a spot opens.",
          code: 'signup_capped',
        });
      }

      const passwordHash = await bcrypt.hash(password, 12);

      // Generate recovery key
      const recoveryWords = generateRecoveryWords();
      const recoveryKeyPlain = recoveryWords.join('-');
      const recoveryKeyHash = await bcrypt.hash(recoveryKeyPlain, 12);

      const result = await query(
        `INSERT INTO users
          (username, email, obi_email, password_hash, recovery_key_hash, recovery_key_set)
         VALUES ($1, $2, $3, $4, $5, true)
         RETURNING id, username, email, obi_email, created_at`,
        [cleanUsername, accountEmail, obiEmail, passwordHash, recoveryKeyHash]
      );

      const user = result.rows[0];
      const accessToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken();

      await query(
        `INSERT INTO refresh_tokens (user_id, token, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
        [user.id, refreshToken]
      );

      // Seed channels 1..10 with up to 10 random creators who have
      // public / obi_only channel content. Gives brand-new users a
      // populated lineup they can either keep, follow into, or swap
      // out via the Guide. Fully best-effort — if there aren't 10
      // eligible creators on the platform yet, we just seed fewer.
      try {
        await query(
          `INSERT INTO channel_lineup (viewer_id, slot_number, creator_id)
           SELECT $1, ROW_NUMBER() OVER (), user_id
           FROM (
             SELECT user_id FROM (
               SELECT DISTINCT p.user_id
               FROM posts p
               WHERE p.user_id != $1
                 AND p.deleted_at IS NULL
                 AND p.post_to_channels = true
                 AND p.visibility IN ('public', 'obi_only')
                 AND (
                   p.media_type IN ('video','album')
                   OR p.original_post_id IS NOT NULL
                 )
             ) d
             ORDER BY RANDOM()
             LIMIT 10
           ) candidates
           ON CONFLICT DO NOTHING`,
          [user.id]
        );
      } catch (e) { console.error('Channel auto-seed:', e.message); }

      try {
        await sendWelcomeEmail({
          username: user.username,
          email: user.email,
          obiEmail: user.obi_email,
        });
      } catch(e) { console.error('Welcome email error:', e.message); }

      res.status(201).json({
        message: 'Account created',
        accessToken,
        refreshToken,
        recoveryWords,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          obiEmail: user.obi_email,
        },
      });
    } catch (error) {
      console.error('Signup error:', error);
      res.status(500).json({ error: 'Something went wrong' });
    }
  }
);

// ── Signup status ────────────────────────────────────────────────────────
// Public (behind the invite gate). Lets the signup page show "X / N spots
// taken" and switch to the waitlist form when full. cap=0 ⇒ unlimited.
router.get('/signup-status', async (req, res) => {
  try {
    const cap = signupCap();
    const used = await countHumanUsers();
    const full = cap > 0 && used >= cap;
    res.json({
      used,
      cap: cap > 0 ? cap : null,
      remaining: cap > 0 ? Math.max(0, cap - used) : null,
      full,
    });
  } catch (e) {
    console.error('signup-status error:', e.message);
    res.status(500).json({ error: 'Failed to load signup status' });
  }
});

// ── Waitlist join ──────────────────────────────────────────────────────────
// When signups are capped, would-be users leave a personal email. We store it
// ENCRYPTED (reversible, so waitlist-notify.js can email them) + a keyed blind
// index for dedup — never plaintext. Idempotent: re-joining is a no-op. Rate-
// limited per IP (authLimiter) to stop someone spamming the table.
router.post('/waitlist', authLimiter, async (req, res) => {
  try {
    const email = String(req.body?.email || '').trim().toLowerCase();
    // Light validation — a real address shape; we don't verify deliverability.
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
      return res.status(400).json({ error: 'Please enter a valid email address.' });
    }
    const hash = enc.blindIndex(email);
    const ins = await query(
      `INSERT INTO waitlist (email_enc, email_hash)
       VALUES ($1, $2)
       ON CONFLICT (email_hash) DO NOTHING
       RETURNING id`,
      [enc.encrypt(email), hash]
    );
    const already = ins.rows.length === 0;
    // Position = where they sit in line (1-based, oldest first).
    const pos = await query(
      `SELECT COUNT(*)::int AS n FROM waitlist
        WHERE created_at <= COALESCE(
          (SELECT created_at FROM waitlist WHERE email_hash = $1), NOW())`,
      [hash]
    );
    res.json({ ok: true, already, position: pos.rows[0].n });
  } catch (e) {
    console.error('waitlist join error:', e.message);
    res.status(500).json({ error: 'Could not join the waitlist. Please try again.' });
  }
});

// ── Signin ─────────────────────────────────────────────────────────────────
router.post('/signin',
  authLimiter,
  validateSignin,
  handleValidationErrors,
  async (req, res) => {
    try {
      const { email, password, recoveryKey } = req.body;
      const ip = req.ip || req.connection.remoteAddress;

      const attempts = await checkLoginAttempts(email);
      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        return res.status(429).json({
          error: 'Account temporarily locked. Please try again in 15 minutes.',
        });
      }

      const result = await query(
        'SELECT * FROM users WHERE email = $1 OR obi_email = $1',
        [email.toLowerCase().trim()]
      );

      if (result.rows.length === 0) {
        await logLoginAttempt(email, ip, false);
        return res.status(401).json({ error: 'Invalid email or password' });
      }

      const user = result.rows[0];
      const valid = await bcrypt.compare(password, user.password_hash);

      if (!valid) {
        await logLoginAttempt(email, ip, false);
        const remaining = MAX_LOGIN_ATTEMPTS - (attempts + 1);
        return res.status(401).json({
          error: remaining > 0
            ? `Invalid email or password. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
            : 'Account locked for 15 minutes. You can still reset your password using your Recovery Key.',
        });
      }

      // Admin accounts must present their Recovery Key on EVERY
      // signin — a stolen password alone is not sufficient. The gate
      // only engages once the admin has set up a key (otherwise they
      // could lock themselves out forever); they should set one
      // immediately on first login.
      if (user.is_admin && user.recovery_key_set) {
        if (!recoveryKey || typeof recoveryKey !== 'string') {
          // Don't log this as a failed attempt — the password was
          // correct, we're just requesting a second factor.
          return res.status(401).json({
            error: 'Recovery key required',
            code: 'recovery_key_required',
          });
        }
        // Normalize the same way the password-reset path does so the
        // key is forgiving about case and space-vs-dash separators
        // (the key is stored as UPPERCASE words joined by dashes, e.g.
        // ALPHA-CRANE-FROST-GUIDE-4821). Previously this compared the
        // raw trimmed input, so a lowercase or space-separated entry
        // failed even when correct — and there's no UI hint about the
        // format, which is how the admin got locked out.
        const normalizedKey = recoveryKey.trim().toUpperCase().replace(/\s+/g, '-');
        const recoveryOk = await bcrypt.compare(normalizedKey, user.recovery_key_hash);
        if (!recoveryOk) {
          await logLoginAttempt(email, ip, false);
          return res.status(401).json({
            error: 'Invalid recovery key',
            code: 'recovery_key_invalid',
          });
        }
      }

      await logLoginAttempt(email, ip, true);

      const accessToken = generateAccessToken(user);
      const refreshToken = generateRefreshToken();

      await query(
        `INSERT INTO refresh_tokens (user_id, token, expires_at)
         VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
        [user.id, refreshToken]
      );

      res.json({
        message: 'Signed in',
        accessToken,
        refreshToken,
        user: {
          id: user.id,
          username: user.username,
          email: user.email,
          obiEmail: user.obi_email,
          displayName: user.display_name,
          bio: user.bio,
          avatarUrl: user.avatar_url,
          is_admin: user.is_admin || false,
        },
      });
    } catch (error) {
      console.error('Signin error:', error);
      res.status(500).json({ error: 'Something went wrong' });
    }
  }
);

// ── Recover account (forgot password) ─────────────────────────────────────
router.post('/recover', authLimiter, sensitiveLimiter, async (req, res) => {
  try {
    const { email, recoveryKey, newPassword } = req.body;

    if (!email || !recoveryKey || !newPassword) {
      return res.status(400).json({ error: 'Email, recovery key, and new password are required' });
    }
    if (newPassword.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters' });
    }

    const result = await query(
      'SELECT * FROM users WHERE email = $1 OR obi_email = $1',
      [email.toLowerCase().trim()]
    );

    if (result.rows.length === 0) {
      // Don't reveal whether email exists
      return res.status(401).json({ error: 'Recovery key does not match' });
    }

    const user = result.rows[0];

    if (!user.recovery_key_hash) {
      return res.status(400).json({ error: 'No recovery key set for this account' });
    }

    // Normalize input — allow spaces or dashes between words
    const normalizedKey = recoveryKey.trim().toUpperCase().replace(/\s+/g, '-');
    const valid = await bcrypt.compare(normalizedKey, user.recovery_key_hash);

    if (!valid) {
      return res.status(401).json({ error: 'Recovery key does not match' });
    }

    const newPasswordHash = await bcrypt.hash(newPassword, 12);
    await query(
      'UPDATE users SET password_hash = $1, token_version = token_version + 1, updated_at = NOW() WHERE id = $2',
      [newPasswordHash, user.id]
    );

    // Revoke all existing refresh tokens for security
    await query(
      'UPDATE refresh_tokens SET revoked = true WHERE user_id = $1',
      [user.id]
    );

    res.json({ message: 'Password reset successfully. Please sign in.' });
  } catch (error) {
    console.error('Recovery error:', error);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ── Set recovery key (existing users from Settings) ────────────────────────
router.post('/set-recovery-key', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
    const { password, customKey } = req.body;

    if (!password) {
      return res.status(400).json({ error: 'Current password required' });
    }

    const result = await query('SELECT * FROM users WHERE id = $1', [decoded.userId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const user = result.rows[0];
    const validPassword = await bcrypt.compare(password, user.password_hash);
    if (!validPassword) return res.status(401).json({ error: 'Incorrect password' });

    let recoveryWords;
    let recoveryKeyPlain;

    if (customKey && customKey.trim().length >= 8) {
      // User provided their own key
      recoveryKeyPlain = customKey.trim();
      recoveryWords = null;
    } else {
      // Generate new words
      recoveryWords = generateRecoveryWords();
      recoveryKeyPlain = recoveryWords.join('-');
    }

    const recoveryKeyHash = await bcrypt.hash(recoveryKeyPlain, 12);
    await query(
      'UPDATE users SET recovery_key_hash = $1, recovery_key_set = true, updated_at = NOW() WHERE id = $2',
      [recoveryKeyHash, user.id]
    );

    res.json({
      message: 'Recovery key set',
      recoveryWords,
      customKey: customKey ? recoveryKeyPlain : null,
    });
  } catch (error) {
    console.error('Set recovery key error:', error);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

// ── Refresh token ──────────────────────────────────────────────────────────
router.post('/refresh', async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(401).json({ error: 'Refresh token required' });

    const result = await query(
      `SELECT rt.*, u.id as uid, u.username, u.email, u.token_version,
        u.obi_email, u.display_name, u.bio, u.avatar_url
       FROM refresh_tokens rt
       JOIN users u ON rt.user_id = u.id
       WHERE rt.token = $1 AND rt.revoked = false AND rt.expires_at > NOW()`,
      [refreshToken]
    );

    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Invalid or expired refresh token' });
    }

    const user = result.rows[0];
    const newAccessToken = generateAccessToken({ id: user.uid, username: user.username, token_version: user.token_version });
    const newRefreshToken = generateRefreshToken();

    await query('UPDATE refresh_tokens SET revoked = true WHERE token = $1', [refreshToken]);
    await query(
      `INSERT INTO refresh_tokens (user_id, token, expires_at)
       VALUES ($1, $2, NOW() + INTERVAL '30 days')`,
      [user.uid, newRefreshToken]
    );

    res.json({
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      user: {
        id: user.uid,
        username: user.username,
        email: user.email,
        obiEmail: user.obi_email,
        displayName: user.display_name,
        bio: user.bio,
        avatarUrl: user.avatar_url,
      },
    });
  } catch (error) {
    res.status(500).json({ error: 'Token refresh failed' });
  }
});

// ── Signout ────────────────────────────────────────────────────────────────
router.post('/signout', async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (refreshToken) {
      await query('UPDATE refresh_tokens SET revoked = true WHERE token = $1', [refreshToken]);
    }
    res.json({ message: 'Signed out' });
  } catch (error) {
    res.status(500).json({ error: 'Signout failed' });
  }
});

// ── Verify password ────────────────────────────────────────────────────────
// Invalidate every existing session for this account (all devices).
router.post('/signout-all', authLimiter, async (req, res) => {
  try {
    const authHeader = req.headers.authorization || '';
    if (!authHeader.startsWith('Bearer ')) return res.status(401).json({ error: 'No token provided' });
    const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
    await query('UPDATE users SET token_version = token_version + 1 WHERE id = $1', [decoded.userId]);
    await query('UPDATE refresh_tokens SET revoked = true WHERE user_id = $1', [decoded.userId]);
    res.json({ ok: true });
  } catch (e) {
    res.status(401).json({ error: 'Invalid token' });
  }
});

router.post('/verify-password', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith('Bearer ')) return res.status(401).json({ error: 'Unauthorized' });

    const decoded = jwt.verify(authHeader.split(' ')[1], process.env.JWT_SECRET);
    const { password } = req.body;
    if (!password) return res.status(400).json({ error: 'Password required' });

    const result = await query('SELECT password_hash FROM users WHERE id = $1', [decoded.userId]);
    if (result.rows.length === 0) return res.status(404).json({ error: 'User not found' });

    const valid = await bcrypt.compare(password, result.rows[0].password_hash);
    if (!valid) return res.status(401).json({ error: 'Incorrect password' });

    res.json({ verified: true });
  } catch (error) {
    res.status(401).json({ error: 'Verification failed' });
  }
});


// ── Verify recovery key (for PIN reset) ──────────────────────────────────
router.post('/verify-recovery-key', authLimiter, sensitiveLimiter, async (req, res) => {
  try {
    const { email, recoveryKey } = req.body;
    if (!email || !recoveryKey) {
      return res.status(400).json({ error: 'Email and recovery key are required' });
    }
    const result = await query(
      'SELECT * FROM users WHERE email = $1 OR obi_email = $1',
      [email.toLowerCase().trim()]
    );
    if (result.rows.length === 0) {
      return res.status(401).json({ error: 'Recovery key does not match' });
    }
    const user = result.rows[0];
    if (!user.recovery_key_hash) {
      return res.status(400).json({ error: 'No recovery key set for this account' });
    }
    const normalizedKey = recoveryKey.trim().toUpperCase().replace(/\s+/g, '-');
    const valid = await bcrypt.compare(normalizedKey, user.recovery_key_hash);
    if (!valid) {
      return res.status(401).json({ error: 'Recovery key does not match' });
    }
    res.json({ valid: true });
  } catch (error) {
    console.error('Verify recovery key error:', error);
    res.status(500).json({ error: 'Something went wrong' });
  }
});

module.exports = router;
