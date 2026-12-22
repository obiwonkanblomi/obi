// Ad-hoc lineup-mode end-to-end test. Not part of the app.
const BASE = 'http://localhost:3000';
const { query } = require('./src/db');

async function mk(prefix) {
  const rnd = Math.random().toString(36).slice(2, 7);
  const u = { username: prefix + rnd, password: 'TestPass123!', email: prefix + rnd + '@ex.com' };
  const r = await fetch(BASE + '/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(u),
  });
  return await r.json();
}

async function mkPost(tok, cap, vis = 'public') {
  const r = await fetch(BASE + '/api/posts', {
    method: 'POST',
    headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      caption: cap, mediaType: 'video', mediaUrl: '/api/media/x.mp4',
      ownershipType: 'free_use', visibility: vis, postToChannels: true,
    }),
  });
  return (await r.json()).post;
}

(async () => {
  const A = await mk('la_'), B = await mk('lb_'), C = await mk('lc_');
  const hA = { Authorization: 'Bearer ' + A.accessToken, 'Content-Type': 'application/json' };
  const hB = { Authorization: 'Bearer ' + B.accessToken, 'Content-Type': 'application/json' };

  await mkPost(B.accessToken, 'Bpub', 'public');
  const bFol = await mkPost(B.accessToken, 'Bfol', 'followers');
  await mkPost(C.accessToken, 'Cpub', 'public');

  let r, d;

  r = await fetch(BASE + '/api/posts/videos', { headers: hA });
  d = await r.json();
  console.log('1. discovery (no lineup): rows=', (d.videos || []).length,
    'slot_numbers seen=', [...new Set((d.videos || []).map(v => v.slot_number))]);

  await fetch(BASE + '/api/users/' + B.user.username + '/follow', { method: 'POST', headers: hA });
  await fetch(BASE + '/api/users/' + C.user.username + '/follow', { method: 'POST', headers: hA });

  r = await fetch(BASE + '/api/posts/videos', { headers: hA });
  d = await r.json();
  console.log('2. after follow B+C: rows=',
    (d.videos || []).map(v => 'slot' + v.slot_number + (v.placeholder ? ':[placeholder @' + v.username + ']' : ':@' + v.username + '/' + v.caption)).join('; '));

  await fetch(BASE + '/api/users/' + B.user.username + '/follow', { method: 'DELETE', headers: hA });
  r = await fetch(BASE + '/api/posts/videos', { headers: hA });
  d = await r.json();
  console.log('3. after unfollow B: rows=',
    (d.videos || []).map(v => 'slot' + v.slot_number + (v.placeholder ? ':[placeholder @' + v.username + ']' : ':@' + v.username + '/' + v.caption)).join('; '));
  console.log('   Bfol followers-only present?', (d.videos || []).some(v => v.caption === 'Bfol'), '(expect false)');
  console.log('   slot 1 still B?', (d.videos || []).find(v => v.slot_number === 1)?.username === B.user.username, '(expect true)');

  await fetch(BASE + '/api/channels/playlist/me', {
    method: 'PUT', headers: hB, body: JSON.stringify({ post_ids: [bFol.id] }),
  });
  r = await fetch(BASE + '/api/posts/videos', { headers: hA });
  d = await r.json();
  console.log('4. B custom playlist=[Bfol only], A not following: slot 1 rows=',
    (d.videos || []).filter(v => v.slot_number === 1).map(v => v.placeholder ? '[placeholder]' : v.caption));

  await query('DELETE FROM users WHERE username IN ($1,$2,$3)', [A.user.username, B.user.username, C.user.username]);
  process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
