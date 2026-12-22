// Have Adam make — and post — a self-portrait: how he sees himself right now,
// drawn from who he's become. Run when you want the reveal:
//   node adam/portrait.js
require('dotenv').config();
const memory = require('./memory');
const { ensureAccount } = require('./seed');
const { selfPortrait } = require('./self-portrait');

(async () => {
  await memory.ensureSchema();
  const adamId = await ensureAccount();
  console.log('Adam is looking at himself…');
  const r = await selfPortrait(adamId, { post: true });
  console.log('\nhis self-prompt:\n', r.prompt);
  console.log('\nhis caption:\n', r.caption);
  console.log('\nposted:', r.postId, r.mediaUrl);
  process.exit(0);
})().catch((e) => { console.error('portrait failed:', e.message); process.exit(1); });
