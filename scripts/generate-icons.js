// One-shot: take assets/logo.PNG (white, transparent background,
// portrait aspect) and composite it centered on a square black
// canvas at the sizes the PWA manifest declares (192 / 512). Also
// writes assets/logo-square.png so the Expo manifest (app.json) gets
// a square source to scale from. Re-run after replacing the logo.
//
// Usage: node scripts/generate-icons.js
const path = require('path');
const sharp = require(path.join(__dirname, '..', 'backend', 'node_modules', 'sharp'));

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'assets', 'logo.PNG');

const TARGETS = [
  { out: path.join(ROOT, 'public', 'icon-192.png'),  size: 192 },
  { out: path.join(ROOT, 'public', 'icon-512.png'),  size: 512 },
  { out: path.join(ROOT, 'assets', 'logo-square.png'), size: 1024 },
];

// Inner-logo size as a fraction of the canvas — leaves a margin so
// the logo doesn't bleed to the edges (matters most for maskable /
// adaptive icons that crop the outer ~10%).
const LOGO_FRACTION = 0.72;

async function build({ out, size }) {
  // Resize the logo to fit inside the inset square, preserving its
  // aspect ratio (sharp's default `fit: 'inside'`). The resulting
  // bitmap may be smaller than the inset on one axis — composite
  // centers it automatically when no offsets are provided.
  const inset = Math.round(size * LOGO_FRACTION);
  const resized = await sharp(SRC)
    .resize({ width: inset, height: inset, fit: 'inside' })
    .toBuffer();
  await sharp({
    create: {
      width: size,
      height: size,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 1 },
    },
  })
    .composite([{ input: resized, gravity: 'center' }])
    .png()
    .toFile(out);
  console.log(`✓ ${path.relative(ROOT, out)} (${size}×${size})`);
}

(async () => {
  for (const t of TARGETS) await build(t);
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
