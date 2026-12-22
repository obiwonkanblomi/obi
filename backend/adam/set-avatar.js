// Have Adam make a self-portrait and set it as his profile picture.
//   set -a; . ./.env.adam; set +a && node adam/set-avatar.js   (for prod)
require('dotenv').config();
const memory = require('./memory');
const { ensureAccount } = require('./seed');
const { selfPortrait } = require('./self-portrait');
const images = require('./images');

(async () => {
  await memory.ensureSchema();
  const adamId = await ensureAccount();
  console.log('Adam is picturing himself for his profile…');
  const r = await selfPortrait(adamId, { post: false });
  const url = await images.uploadAvatar(adamId, r.buffer);
  console.log('\nhis self-image:\n', r.prompt);
  console.log('\n✓ avatar set:', url);
  process.exit(0);
})().catch((e) => { console.error('set-avatar failed:', e.message); process.exit(1); });
