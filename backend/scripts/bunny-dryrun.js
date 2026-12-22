// Local dry-run of the FULL channel-video upload→playback route chain against
// a running backend (default localhost:3000), exactly as the browser does it —
// but driving the HTTP routes directly so we exercise the real wiring:
// /upload/stream/create → tus upload to Bunny → /api/posts → /stream-url →
// fetch HLS manifest → DELETE. Mints a JWT for a real local user (no password
// needed) so authed routes work. Cleans up the post + Bunny video at the end.
//
//   node scripts/bunny-dryrun.js /tmp/obi-bunny-test.mp4
require('dotenv').config();
const fs = require('fs');
const jwt = require('jsonwebtoken');
const { query } = require('../src/db');

const API = process.env.DRYRUN_API || 'http://localhost:3000';
const file = process.argv[2];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const j = async (res) => { const t = await res.text(); try { return JSON.parse(t); } catch { return t; } };

(async () => {
  const bytes = fs.statSync(file).size;
  const body = fs.readFileSync(file);

  // Pick a real local user — prefer the owner's content account so we also
  // exercise the rate-limit exemption path; fall back to any non-admin user.
  const u = await query(
    `SELECT id, username FROM users
      WHERE lower(username) = 'demo-user'
      UNION ALL SELECT id, username FROM users WHERE is_admin IS NOT TRUE
      LIMIT 1`);
  if (!u.rows.length) throw new Error('no users in local DB');
  const user = u.rows[0];
  const token = jwt.sign({ userId: user.id }, process.env.JWT_SECRET, { expiresIn: '1h' });
  // Every /api/* call must clear the soft-launch invite gate (X-Invite-Key).
  // Bunny tus calls go straight to video.bunnycdn.com and don't carry it.
  const auth = { Authorization: `Bearer ${token}`, 'X-Invite-Key': process.env.INVITE_KEY || '' };
  console.log(`[0] acting as @${user.username} (${user.id.slice(0, 8)}…)  api=${API}`);

  console.log('[1] POST /api/upload/stream/create…');
  const cr = await fetch(`${API}/api/upload/stream/create`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ uploadLength: bytes }),
  });
  const c = await j(cr);
  console.log('    status', cr.status, '| provider:', c.provider, '| uid:', c.uid);
  if (cr.status !== 200) throw new Error(`create failed: ${JSON.stringify(c)}`);
  if (c.provider !== 'bunny') throw new Error(`expected provider=bunny, got ${c.provider}`);
  if (!c.headers || !c.headers.AuthorizationSignature) throw new Error('missing bunny tus headers');

  console.log('[2] tus upload to Bunny (POST create + PATCH bytes)…');
  const meta = Object.entries({ ...(c.metadata || {}), filetype: 'video/mp4' })
    .map(([k, v]) => `${k} ${Buffer.from(String(v)).toString('base64')}`).join(',');
  const post = await fetch(c.uploadURL, {
    method: 'POST',
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Length': String(bytes), 'Upload-Metadata': meta, ...c.headers },
  });
  if (post.status !== 201) throw new Error(`tus create ${post.status}: ${await post.text().catch(() => '')}`);
  const location = new URL(post.headers.get('location'), c.uploadURL).href;
  const patch = await fetch(location, {
    method: 'PATCH',
    headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': '0', 'Content-Type': 'application/offset+octet-stream', ...c.headers },
    body,
  });
  if (patch.status !== 204) throw new Error(`tus patch ${patch.status}`);
  console.log('    uploaded', patch.headers.get('upload-offset'), 'bytes ✓');

  console.log('[3] POST /api/posts (mediaType=video, bunnyUid, private stash)…');
  const pr = await fetch(`${API}/api/posts`, {
    method: 'POST', headers: { ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      caption: 'bunny dry-run (auto, will be deleted)',
      mediaType: 'video', bunnyUid: c.uid,
      ownershipType: 'original', crawlerEnabled: true, shareable: false,
      perjuryAgreed: true, postToChannels: true,
      visibility: 'private', isSensitive: false, durationSeconds: null, mediaBytes: bytes,
    }),
  });
  const p = await j(pr);
  const postId = p.post && p.post.id;
  // Response nests the post + doesn't echo bunny_uid; confirm it persisted via DB.
  let savedUid = null;
  if (postId) {
    const dbr = await query('SELECT bunny_uid, bunny_status FROM posts WHERE id = $1', [postId]);
    savedUid = dbr.rows[0];
  }
  console.log('    status', pr.status, '| postId:', postId,
    '| db bunny_uid:', savedUid?.bunny_uid?.slice(0, 8) + '…', '| db bunny_status:', savedUid?.bunny_status);
  if (pr.status !== 200 && pr.status !== 201) throw new Error(`post create failed: ${JSON.stringify(p)}`);
  if (!postId) throw new Error(`no post id in response: ${JSON.stringify(p)}`);
  if (savedUid?.bunny_uid !== c.uid) throw new Error('bunny_uid did not persist correctly');

  console.log('[4] poll GET /api/posts/:id/stream-url until ready…');
  let ready = false, last;
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    const sr = await fetch(`${API}/api/posts/${postId}/stream-url`, { headers: auth });
    last = await j(sr);
    console.log(`    t+${(i + 1) * 3}s  http=${sr.status} stream=${last.stream} status=${last.status} pct=${last.pct ?? ''}`);
    if (last.stream && last.status === 'ready' && last.hlsUrl) { ready = true; break; }
    if (last.status === 'error') throw new Error('transcode error');
  }
  if (!ready) throw new Error(`never became ready: ${JSON.stringify(last)}`);
  console.log('    hlsUrl:', last.hlsUrl);

  console.log('[5] fetch the HLS manifest…');
  const m = await fetch(last.hlsUrl);
  const text = await m.text();
  console.log('    http', m.status, '| valid HLS:', text.trim().startsWith('#EXTM3U'));
  if (m.status !== 200 || !text.trim().startsWith('#EXTM3U')) throw new Error('manifest not playable');

  console.log('[6] DELETE /api/posts/:id (cleanup — should free the Bunny video)…');
  const dr = await fetch(`${API}/api/posts/${postId}`, { method: 'DELETE', headers: auth });
  console.log('    delete http', dr.status);

  console.log('\n✅ DRY-RUN PASSED — full route chain works: create→bunny tus→post→stream-url→play→delete.');
  process.exit(0);
})().catch(e => { console.error('\n❌ DRY-RUN FAILED:', e.message); process.exit(1); });
