// Ad-hoc API test harness for Obi backend. Not part of the app.
const BASE = 'http://localhost:3000';
const results = [];
let pass = 0, fail = 0;

function log(name, ok, detail) {
  results.push({ name, ok, detail });
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} :: ${detail}`); }
}

async function req(method, path, { token, body, raw } = {}) {
  const headers = {};
  if (token) headers.Authorization = `Bearer ${token}`;
  if (body && !raw) headers['Content-Type'] = 'application/json';
  const res = await fetch(BASE + path, {
    method,
    headers,
    body: raw ? body : (body ? JSON.stringify(body) : undefined),
  });
  let data = null;
  const ct = res.headers.get('content-type') || '';
  try { data = ct.includes('json') ? await res.json() : await res.text(); }
  catch { data = null; }
  return { status: res.status, data };
}

const rnd = Math.random().toString(36).slice(2, 8);
const userA = { username: `tua_${rnd}`, password: 'TestPass123!', email: `tua_${rnd}@example.com` };
const userB = { username: `tub_${rnd}`, password: 'TestPass123!', email: `tub_${rnd}@example.com` };

(async () => {
  const ctx = {};

  // ---------- AUTH ----------
  let r = await req('POST', '/api/auth/signup', { body: { username: userA.username, password: userA.password, email: userA.email } });
  log('auth/signup A', r.status === 201 && !!r.data?.accessToken, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);
  ctx.aTok = r.data?.accessToken; ctx.aRefresh = r.data?.refreshToken; ctx.aRecovery = r.data?.recoveryWords;

  r = await req('POST', '/api/auth/signup', { body: { username: userB.username, password: userB.password, email: userB.email } });
  log('auth/signup B', r.status === 201 && !!r.data?.accessToken, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);
  ctx.bTok = r.data?.accessToken; ctx.bRefresh = r.data?.refreshToken;

  r = await req('POST', '/api/auth/signin', { body: { email: userA.email, password: userA.password } });
  log('auth/signin A', r.status === 200 && !!r.data?.accessToken, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);

  r = await req('POST', '/api/auth/signin', { body: { email: userA.email, password: 'wrongpass' } });
  log('auth/signin wrong pw rejected', r.status === 401, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('POST', '/api/auth/refresh', { body: { refreshToken: ctx.aRefresh } });
  log('auth/refresh', r.status === 200 && !!r.data?.accessToken, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  if (r.data?.accessToken) { ctx.aTok = r.data.accessToken; ctx.aRefresh = r.data.refreshToken; }

  r = await req('POST', '/api/auth/verify-password', { token: ctx.aTok, body: { password: userA.password } });
  log('auth/verify-password', r.status === 200 && r.data?.verified === true, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/me', { token: ctx.aTok });
  log('users/me (auth middleware)', r.status === 200 && !!r.data?.user?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  ctx.aId = r.data?.user?.id;
  r = await req('GET', '/api/users/me', { token: ctx.bTok });
  ctx.bId = r.data?.user?.id;

  // ---------- POSTS ----------
  // Original certificate flow needs media OR 500+ words on text-only.
  // Use image-mediaType to keep the test focused on the certificate
  // issuance path, not the word-count rule.
  r = await req('POST', '/api/posts', { token: ctx.aTok, body: { caption: 'Hello world test post', mediaType: 'image', mediaUrl: '/api/media/x.webp', ownershipType: 'original', perjuryAgreed: true, visibility: 'obi_only' } });
  log('posts/create (original)', r.status === 201 && !!r.data?.post?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);
  ctx.postId = r.data?.post?.id;

  // New rule: text-only original under 500 words → 400.
  r = await req('POST', '/api/posts', { token: ctx.aTok, body: { caption: 'short text', mediaType: 'text', ownershipType: 'original', perjuryAgreed: true, visibility: 'obi_only' } });
  log('text-only original <500 words rejected', r.status === 400, `status=${r.status} ${JSON.stringify(r.data).slice(0,160)}`);

  // New rule: text-only original with 500+ words → 201.
  const longBody = Array.from({ length: 550 }, (_, i) => 'word' + (i % 10)).join(' ');
  r = await req('POST', '/api/posts', { token: ctx.aTok, body: { caption: longBody, mediaType: 'text', ownershipType: 'original', perjuryAgreed: true, visibility: 'obi_only' } });
  log('text-only original 500+ words accepted', r.status === 201 && !!r.data?.post?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,160)}`);

  r = await req('POST', '/api/posts', { token: ctx.bTok, body: { caption: 'Public post from B', mediaType: 'text', ownershipType: 'free_use', visibility: 'public' } });
  log('posts/create (free_use, B)', r.status === 201 && !!r.data?.post?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);
  ctx.postB = r.data?.post?.id;

  r = await req('POST', '/api/posts', { token: ctx.aTok, body: { caption: '', mediaType: 'text', ownershipType: 'original', perjuryAgreed: true } });
  log('posts/create empty rejected', r.status === 400, `status=${r.status}`);

  r = await req('GET', '/api/posts/feed', { token: ctx.aTok });
  log('posts/feed', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/posts/${ctx.postId}/single`, { token: ctx.aTok });
  log('posts/:id/single', r.status === 200 && r.data?.post?.id === ctx.postId, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/posts/${ctx.postB}/view`, { token: ctx.aTok });
  log('posts/:id/view', r.status === 200 && (!!r.data?.post || r.data?.gated), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/posts/user/${userA.username}`, { token: ctx.aTok });
  log('posts/user/:username', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/posts/public-feed');
  log('posts/public-feed', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/posts/channels/guide', { token: ctx.aTok });
  log('posts/channels/guide', r.status === 200 && Array.isArray(r.data?.channels), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/posts/videos', { token: ctx.aTok });
  log('posts/videos', r.status === 200 && Array.isArray(r.data?.videos), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/posts/public-channels');
  log('posts/public-channels', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // repost (B reposts A's? A's is obi_only - allowed). Use B reposting A post
  r = await req('POST', `/api/posts/${ctx.postId}/repost`, { token: ctx.bTok });
  log('posts/:id/repost', r.status === 200 && !!r.data?.repost, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('DELETE', `/api/posts/${ctx.postId}/repost`, { token: ctx.bTok });
  log('posts/:id/repost DELETE', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('POST', `/api/posts/${ctx.postId}/pin`, { token: ctx.aTok });
  log('posts/:id/pin', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  r = await req('DELETE', `/api/posts/${ctx.postId}/pin`, { token: ctx.aTok });
  log('posts/:id/pin DELETE', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // album
  r = await req('POST', '/api/posts/album', { token: ctx.aTok, body: { caption: 'My album', albumTitle: 'Album1', artworkUrl: '/api/media/fake.webp', tracks: [{ title: 'Track 1', audioUrl: '/api/media/fake.mp3', ownershipType: 'free_use' }] } });
  log('posts/album', r.status === 201 && !!r.data?.post?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);
  ctx.albumId = r.data?.post?.id;
  if (ctx.albumId) {
    r = await req('GET', `/api/posts/${ctx.albumId}/tracks`, { token: ctx.aTok });
    log('posts/:id/tracks', r.status === 200 && Array.isArray(r.data?.tracks), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  }

  // ---------- INTERACTIONS ----------
  r = await req('POST', `/api/posts/${ctx.postId}/like`, { token: ctx.bTok });
  log('like (toggle on)', r.status === 200 && r.data?.liked === true, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  r = await req('POST', `/api/posts/${ctx.postId}/like`, { token: ctx.bTok });
  log('like (toggle off)', r.status === 200 && r.data?.liked === false, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('POST', `/api/posts/${ctx.postId}/comments`, { token: ctx.bTok, body: { content: 'Nice post!' } });
  log('comment create', r.status === 201 && !!r.data?.comment?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  ctx.commentId = r.data?.comment?.id;

  r = await req('POST', `/api/posts/${ctx.postId}/comments`, { token: ctx.aTok, body: { content: 'Thanks!', parentId: ctx.commentId } });
  log('comment reply', r.status === 201 && !!r.data?.comment?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/posts/${ctx.postId}/comments`, { token: ctx.aTok });
  log('comments list (threaded)', r.status === 200 && Array.isArray(r.data?.comments) && r.data.comments.length >= 1, `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);

  r = await req('DELETE', `/api/comments/${ctx.commentId}`, { token: ctx.bTok });
  log('comment delete', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- FOLLOWS ----------
  r = await req('POST', `/api/follows/${userB.username}`, { token: ctx.aTok });
  log('follows/:username POST', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/follows/counts/${userB.username}`, { token: ctx.aTok });
  log('follows/counts', r.status === 200 && r.data?.followers >= 1, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/users/${userB.username}/followers`, { token: ctx.aTok });
  log('users/:username/followers', r.status === 200 && Array.isArray(r.data?.users), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/users/${userA.username}/following`, { token: ctx.aTok });
  log('users/:username/following', r.status === 200 && Array.isArray(r.data?.users), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('DELETE', `/api/follows/${userB.username}`, { token: ctx.aTok });
  log('follows/:username DELETE', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- USERS / SETTINGS ----------
  r = await req('GET', `/api/users/search?q=${userB.username.slice(0,5)}`, { token: ctx.aTok });
  log('users/search', r.status === 200 && Array.isArray(r.data?.users), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/suggested', { token: ctx.aTok });
  log('users/suggested', r.status === 200 && Array.isArray(r.data?.users), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/users/${userB.username}`, { token: ctx.aTok });
  log('users/:username profile', r.status === 200 && !!r.data?.user?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('PUT', '/api/users/me', { token: ctx.aTok, body: { displayName: 'Test A', bio: 'hi' } });
  log('users/me PUT', r.status === 200 && r.data?.user?.display_name === 'Test A', `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/me/settings', { token: ctx.aTok });
  log('users/me/settings GET', r.status === 200 && !!r.data?.settings, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('PUT', '/api/users/me/settings', { token: ctx.aTok, body: { profilePublic: true, defaultVisibility: 'public', contentFilter: false } });
  log('users/me/settings PUT', r.status === 200 && !!r.data?.settings, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/me/posts', { token: ctx.aTok });
  log('users/me/posts (data card)', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/explore/channels', { token: ctx.aTok });
  log('users/explore/channels', r.status === 200 && Array.isArray(r.data?.creators), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/users/public-explore', {});
  log('users/public-explore', r.status === 200 && Array.isArray(r.data?.users), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- MESSAGES ----------
  r = await req('POST', '/api/messages/conversations', { token: ctx.aTok, body: { username: userB.username } });
  log('messages/conversations create', (r.status === 201 || r.status === 200) && !!r.data?.conversationId, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  ctx.convId = r.data?.conversationId;

  r = await req('POST', `/api/messages/conversations/${ctx.convId}/messages`, { token: ctx.aTok, body: { content: 'Hey there' } });
  log('messages send', r.status === 201 && !!r.data?.message?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/messages/conversations/${ctx.convId}/messages`, { token: ctx.bTok });
  log('messages list', r.status === 200 && Array.isArray(r.data?.messages) && r.data.messages.length >= 1, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/messages/conversations', { token: ctx.aTok });
  log('messages/conversations list', r.status === 200 && Array.isArray(r.data?.conversations), `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);

  r = await req('GET', '/api/messages/unread-count', { token: ctx.bTok });
  log('messages/unread-count', r.status === 200 && typeof r.data?.count === 'number', `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- NOTIFICATIONS ----------
  r = await req('GET', '/api/notifications', { token: ctx.bTok });
  log('notifications list', r.status === 200 && Array.isArray(r.data?.notifications), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', '/api/notifications/unread-count', { token: ctx.bTok });
  log('notifications/unread-count', r.status === 200 && typeof r.data?.count === 'number', `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('PUT', '/api/notifications/read-all', { token: ctx.bTok });
  log('notifications/read-all', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- LINKED ACCOUNTS ----------
  r = await req('POST', '/api/linked-accounts', { token: ctx.aTok, body: { platform: 'instagram', username: 'myig', url: 'https://instagram.com/myig' } });
  log('linked-accounts add', r.status === 201 && !!r.data?.account?.id, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  ctx.linkedId = r.data?.account?.id;

  r = await req('GET', '/api/linked-accounts', { token: ctx.aTok });
  log('linked-accounts list', r.status === 200 && Array.isArray(r.data?.accounts), `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  if (ctx.linkedId) {
    r = await req('DELETE', `/api/linked-accounts/${ctx.linkedId}`, { token: ctx.aTok });
    log('linked-accounts delete', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);
  }

  // ---------- BULLETIN ----------
  r = await req('POST', `/api/bulletin/${ctx.postId}`, { token: ctx.aTok });
  log('bulletin pin', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('GET', `/api/bulletin/${userA.username}`, { token: ctx.aTok });
  log('bulletin get', r.status === 200 && Array.isArray(r.data?.posts), `status=${r.status} ${JSON.stringify(r.data).slice(0,200)}`);

  r = await req('DELETE', `/api/bulletin/${ctx.postId}`, { token: ctx.aTok });
  log('bulletin unpin', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  // ---------- MEDIA UPLOAD ----------
  // 1x1 PNG
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const fd = new FormData();
  fd.append('file', new Blob([png], { type: 'image/png' }), 'test.png');
  let upRes = await fetch(BASE + '/api/upload', { method: 'POST', headers: { Authorization: `Bearer ${ctx.aTok}` }, body: fd });
  let upData = await upRes.json().catch(() => null);
  log('upload image', upRes.status === 200 && !!upData?.url, `status=${upRes.status} ${JSON.stringify(upData).slice(0,150)}`);
  if (upData?.url) {
    const mres = await fetch(BASE + upData.url);
    log('media serve', mres.status === 200, `status=${mres.status}`);
  }

  // ---------- POST DELETE (cleanup last) ----------
  r = await req('DELETE', `/api/posts/${ctx.postId}`, { token: ctx.aTok });
  log('posts/:id DELETE', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  r = await req('POST', '/api/auth/signout', { body: { refreshToken: ctx.bRefresh } });
  log('auth/signout', r.status === 200, `status=${r.status} ${JSON.stringify(r.data).slice(0,150)}`);

  console.log(`\n==== RESULT: ${pass} passed, ${fail} failed ====`);
  if (fail) {
    console.log('FAILURES:');
    results.filter(x => !x.ok).forEach(x => console.log(` - ${x.name} :: ${x.detail}`));
  }
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS CRASH', e); process.exit(2); });
