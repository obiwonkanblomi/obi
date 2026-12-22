// Evidence-package builder for Big Three enforcement.
//
// Assembles EVERYTHING Obi holds on one account into a single ZIP, generated
// ON DEMAND and streamed to the admin — nothing decrypted is persisted to
// disk (persisting decrypted DMs would itself be a privacy hole). DMs are
// decrypted here with the server key because this only ever runs when an admin
// invokes a Big Three action on a specific, already-identified offender — it is
// NOT proactive scanning.
//
// Honest limit by design: Obi anonymizes IPs at the edge (truncated + daily
// salted hash), so the package contains full account/content/DMs but NOT real
// source IPs. That is the deliberate privacy tradeoff.

const crypto = require('crypto');
const JSZip = require('jszip');
const { query } = require('../db');
const { maybeDecrypt } = require('./crypto');
const { getObjectBuffer } = require('./r2');

// Credential fields are not evidence — strip them from the account record.
const SENSITIVE = /^(password_hash|recovery_key_hash|recovery_hash|pin_hash|pin_code_hash|two_factor_secret|totp_secret)$/i;

function scrub(row) {
  const out = {};
  for (const [k, v] of Object.entries(row)) {
    if (!SENSITIVE.test(k)) out[k] = v;
  }
  return out;
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

// media_url is stored as /api/media/<key> (or /api/media-r2/<key>). Objects
// live either as a bare <uuid>.<ext> or under the r2/ prefix depending on
// upload path, so try the obvious variants and take the first that resolves.
function keyCandidates(mediaUrl) {
  if (!mediaUrl) return [];
  const raw = String(mediaUrl).replace(/^\/api\/media(-r2)?\//, '').replace(/^\/+/, '');
  const cands = [raw];
  if (raw.startsWith('r2/')) cands.push(raw.slice(3));
  else cands.push('r2/' + raw);
  return [...new Set(cands)];
}

async function fetchMedia(mediaUrl) {
  for (const key of keyCandidates(mediaUrl)) {
    try {
      const buf = await getObjectBuffer(key);
      if (buf && buf.length) return { buf, key };
    } catch (_) { /* try next candidate */ }
  }
  return null;
}

// Build the evidence ZIP for a user id. Returns { buffer, filename, summary }.
async function buildEvidenceZip(userId) {
  const zip = new JSZip();
  const manifest = {
    generated_at: new Date().toISOString(),
    subject_user_id: userId,
    note: 'Obi evidence package. IP addresses are not retained (edge-anonymized by design). SHA-256 of every file listed under files[].',
    files: [],
  };
  const media = zip.folder('media');
  const seenMedia = new Set();

  // Add a JSON artifact + record its hash in the manifest.
  const addJson = (name, obj) => {
    const body = Buffer.from(JSON.stringify(obj, null, 2));
    zip.file(name, body);
    manifest.files.push({ name, bytes: body.length, sha256: sha256(body) });
  };

  // Pull one media object into the package (deduped by resolved key).
  const addMedia = async (mediaUrl, label) => {
    const got = await fetchMedia(mediaUrl);
    if (!got) return { media_url: mediaUrl, status: 'UNAVAILABLE' };
    const safe = got.key.replace(/[^a-z0-9._-]/gi, '_');
    if (!seenMedia.has(safe)) {
      seenMedia.add(safe);
      media.file(safe, got.buf);
      manifest.files.push({ name: `media/${safe}`, bytes: got.buf.length, sha256: sha256(got.buf) });
    }
    return { media_url: mediaUrl, stored_as: `media/${safe}`, sha256: sha256(got.buf) };
  };

  // ── Account ────────────────────────────────────────────────────────
  const u = await query('SELECT * FROM users WHERE id = $1', [userId]);
  if (u.rows.length === 0) throw new Error('user not found');
  const user = scrub(u.rows[0]);
  addJson('account.json', user);
  if (user.avatar_url) user.avatar_ref = await addMedia(user.avatar_url, 'avatar');

  // ── Posts (all, including already-taken-down) + their media ────────
  const posts = (await query('SELECT * FROM posts WHERE user_id = $1 ORDER BY created_at', [userId])).rows;
  for (const p of posts) {
    if (p.media_url) p.media_ref = await addMedia(p.media_url, 'post');
  }
  addJson('posts.json', posts);

  // ── DMs: every conversation the subject is in, decrypted ───────────
  const convs = (await query('SELECT conversation_id FROM conversation_participants WHERE user_id = $1', [userId])).rows;
  const conversations = [];
  for (const { conversation_id } of convs) {
    const participants = (await query(
      `SELECT cp.user_id, u.username FROM conversation_participants cp
       LEFT JOIN users u ON u.id = cp.user_id WHERE cp.conversation_id = $1`, [conversation_id])).rows;
    const msgs = (await query(
      'SELECT id, sender_id, content, media_url, created_at FROM messages WHERE conversation_id = $1 ORDER BY created_at', [conversation_id])).rows;
    const decoded = [];
    for (const m of msgs) {
      const rec = {
        id: m.id, sender_id: m.sender_id, created_at: m.created_at,
        content: maybeDecrypt(m.content),
      };
      if (m.media_url) {
        const url = maybeDecrypt(m.media_url);
        rec.media_ref = await addMedia(url, 'dm');
      }
      decoded.push(rec);
    }
    conversations.push({ conversation_id, participants, messages: decoded });
  }
  addJson('messages.json', conversations);

  // ── Social graph ───────────────────────────────────────────────────
  const social = {
    following: (await query('SELECT following_id FROM follows WHERE follower_id = $1', [userId])).rows,
    followers: (await query('SELECT follower_id FROM follows WHERE following_id = $1', [userId])).rows,
    comments: (await query('SELECT * FROM comments WHERE user_id = $1 ORDER BY created_at', [userId])).rows,
    likes: (await query('SELECT * FROM likes WHERE user_id = $1', [userId])).rows,
  };
  addJson('social.json', social);

  // ── Human-readable report stub for handoff ─────────────────────────
  const report = [
    'OBI — BIG THREE EVIDENCE PACKAGE',
    '================================',
    `Generated:        ${manifest.generated_at}`,
    `Subject user id:  ${userId}`,
    `Subject username: ${user.username || '(unknown)'}`,
    `Subject email:    ${user.email || '(unknown)'}`,
    `Account created:  ${user.created_at || '(unknown)'}`,
    '',
    `Posts included:   ${posts.length}`,
    `Conversations:    ${conversations.length}`,
    `Media files:      ${seenMedia.size}`,
    '',
    'NOTE: Obi does not retain source IP addresses (edge-anonymized by design),',
    'so no network/IP trail is available. All content, account data, and direct',
    'messages held by the platform are included. File integrity: see manifest.json.',
    '',
    'This package is provided to assist the proper authorities. Obi cooperates',
    'fully with lawful requests concerning Big Three violations (CSAM, terrorism,',
    'animal abuse).',
  ].join('\n');
  const reportBuf = Buffer.from(report);
  zip.file('REPORT.txt', reportBuf);
  manifest.files.push({ name: 'REPORT.txt', bytes: reportBuf.length, sha256: sha256(reportBuf) });

  // Manifest last (it indexes everything else).
  zip.file('manifest.json', Buffer.from(JSON.stringify(manifest, null, 2)));

  const buffer = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return {
    buffer,
    filename: `obi-evidence-${user.username || userId}-${stamp}.zip`,
    summary: { posts: posts.length, conversations: conversations.length, media: seenMedia.size },
  };
}

module.exports = { buildEvidenceZip };
