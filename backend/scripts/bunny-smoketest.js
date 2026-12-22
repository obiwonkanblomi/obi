// One-off smoke test for the Bunny Stream pipeline. Exercises the real
// bunny.js service exactly the way the routes + frontend do:
//   createDirectUpload → tus POST+PATCH (signed headers) → poll getVideo
//   → playbackUrl + fetch the HLS manifest → deleteVideo.
// Run: node scripts/bunny-smoketest.js /tmp/obi-bunny-test.mp4
const fs = require('fs');
const bunny = require('../src/services/bunny');

const file = process.argv[2];
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

(async () => {
  if (!bunny.isConfigured) throw new Error('bunny not configured (check .env)');
  const bytes = fs.statSync(file).size;
  const body = fs.readFileSync(file);
  console.log(`[1] createDirectUpload (${bytes} bytes)…`);
  const c = await bunny.createDirectUpload({ uploadLength: bytes, name: 'obi-smoketest' });
  console.log('    guid:', c.uid, '| endpoint:', c.uploadURL);

  // tus creation POST (validates AuthorizationSignature) — mirrors tus-js-client.
  console.log('[2] tus POST (create upload)…');
  const meta = Object.entries({ ...c.metadata, filetype: 'video/mp4' })
    .map(([k, v]) => `${k} ${Buffer.from(String(v)).toString('base64')}`).join(',');
  const post = await fetch(c.uploadURL, {
    method: 'POST',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Length': String(bytes),
      'Upload-Metadata': meta,
      ...c.headers,
    },
  });
  console.log('    POST status:', post.status, post.statusText);
  if (post.status !== 201) throw new Error(`tus create failed: ${await post.text().catch(() => '')}`);
  // Bunny may return a relative Location (e.g. /tusupload/<id>); resolve it
  // against the tus endpoint's origin. tus-js-client does this for the app.
  const location = new URL(post.headers.get('location'), c.uploadURL).href;

  console.log('[3] tus PATCH (upload bytes)…');
  const patch = await fetch(location, {
    method: 'PATCH',
    headers: {
      'Tus-Resumable': '1.0.0',
      'Upload-Offset': '0',
      'Content-Type': 'application/offset+octet-stream',
      ...c.headers,
    },
    body,
  });
  console.log('    PATCH status:', patch.status, '| new offset:', patch.headers.get('upload-offset'));
  if (patch.status !== 204) throw new Error(`tus patch failed: ${await patch.text().catch(() => '')}`);

  console.log('[4] poll getVideo until ready…');
  let v, ready = false;
  for (let i = 0; i < 40; i++) {
    await sleep(3000);
    v = await bunny.getVideo(c.uid);
    console.log(`    t+${(i + 1) * 3}s  state=${v.status.state}  pct=${v.status.pctComplete}  dur=${v.duration}`);
    if (v.status.state === 'ready') { ready = true; break; }
    if (v.status.state === 'error') throw new Error('transcode error');
  }
  if (!ready) throw new Error('timed out waiting for ready');

  console.log('[5] playbackUrl + fetch HLS manifest…');
  const url = bunny.playbackUrl(c.uid, 3600);
  console.log('    url:', url);
  const m = await fetch(url);
  const text = await m.text();
  console.log('    manifest HTTP:', m.status, '| looks like HLS:', text.trim().startsWith('#EXTM3U'));
  console.log('    first line:', text.split('\n')[0]);

  console.log('[6] deleteVideo (cleanup)…');
  await bunny.deleteVideo(c.uid);
  const after = await bunny.getVideo(c.uid).catch(e => ({ gone: e.message }));
  console.log('    after delete:', after.gone || JSON.stringify(after.raw?.status));

  console.log('\n✅ DONE — full Bunny pipeline works end to end.');
})().catch(e => { console.error('\n❌ FAILED:', e.message); process.exit(1); });
