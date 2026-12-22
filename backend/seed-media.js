// Generate small placeholder files and upload them to MinIO under the
// keys the bot seeder references. After this runs, bot-seeded videos,
// albums, and tracks actually play instead of 404ing.
//
// Usage:  node backend/seed-media.js
//
// Produces these objects in the obi-media bucket:
//   placeholder.webp  — 512×512 dark image with the OBI mark
//   placeholder.mp4   — 8s 720×1280 video, silent, black w/ centered OBI
//   placeholder.mp3   — 8s 440 Hz sine tone, low volume
//
// Keys match what seed-bots.js writes into media_url / audio_url, so
// no DB change is needed.

const Minio = require('minio');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { promisify } = require('util');
const ex = promisify(execFile);
require('dotenv').config();

const client = new Minio.Client({
  endPoint: 'localhost', port: 9000, useSSL: false,
  accessKey: process.env.MINIO_ACCESS_KEY || 'minioadmin',
  secretKey: process.env.MINIO_SECRET_KEY || 'minioadmin',
});
const BUCKET = process.env.MINIO_BUCKET || 'obi-media';

async function ensureBucket() {
  const exists = await client.bucketExists(BUCKET);
  if (!exists) await client.makeBucket(BUCKET, 'us-east-1');
}

async function main() {
  await ensureBucket();
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'obi-seed-media-'));
  // Some homebrew ffmpeg builds ship without libwebp; we emit PNG
  // bytes regardless and just upload them under the .webp key with
  // a PNG content type. Browsers sniff and render fine.
  const img = path.join(tmp, 'placeholder.png');
  const vid = path.join(tmp, 'placeholder.mp4');
  const aud = path.join(tmp, 'placeholder.mp3');

  // 1) Image — dark square with OBI text, 512x512.
  await ex('ffmpeg', [
    '-y', '-f', 'lavfi',
    '-i', 'color=#0A0A0A:s=512x512:d=1',
    '-vf', "drawtext=text='OBI':fontcolor=#FFFFFF:fontsize=120:x=(w-text_w)/2:y=(h-text_h)/2:fontfile=/System/Library/Fonts/SFNS.ttf",
    '-frames:v', '1', img,
  ]).catch(async () => {
    // Fallback: skip drawtext if the font path doesn't exist on this system.
    await ex('ffmpeg', ['-y', '-f', 'lavfi', '-i', 'color=#0A0A0A:s=512x512:d=1', '-frames:v', '1', img]);
  });

  // 2) Video — 720x1280 (portrait), 8s, silent. Sized like the
  //    channels feed so the centred content looks reasonable.
  await ex('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'color=#0A0A0A:s=720x1280:d=8',
    '-f', 'lavfi', '-i', 'anullsrc=cl=mono:r=44100',
    '-shortest',
    '-vf', "drawtext=text='OBI':fontcolor=#FFFFFF:fontsize=96:x=(w-text_w)/2:y=(h-text_h)/2:fontfile=/System/Library/Fonts/SFNS.ttf",
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k',
    '-movflags', '+faststart',
    vid,
  ]).catch(async () => {
    await ex('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'color=#0A0A0A:s=720x1280:d=8',
      '-f', 'lavfi', '-i', 'anullsrc=cl=mono:r=44100',
      '-shortest',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-b:a', '64k',
      '-movflags', '+faststart',
      vid,
    ]);
  });

  // 3) Audio — 8s 440 Hz sine, quiet (-12 dB).
  await ex('ffmpeg', [
    '-y', '-f', 'lavfi',
    '-i', 'sine=frequency=440:duration=8:sample_rate=44100',
    '-filter:a', 'volume=0.25',
    '-codec:a', 'libmp3lame', '-q:a', '4',
    aud,
  ]);

  // 4) Upload all three under their canonical keys.
  const triples = [
    ['placeholder.webp', img, 'image/png'],
    ['placeholder.mp4',  vid, 'video/mp4'],
    ['placeholder.mp3',  aud, 'audio/mpeg'],
  ];
  for (const [key, file, ct] of triples) {
    const stat = fs.statSync(file);
    await client.fPutObject(BUCKET, key, file, { 'Content-Type': ct });
    console.log('uploaded', key, '(' + (stat.size / 1024).toFixed(1) + ' KB)');
  }

  // Cleanup
  for (const f of [img, vid, aud]) { try { fs.unlinkSync(f); } catch {} }
  try { fs.rmdirSync(tmp); } catch {}
  console.log('placeholder media uploaded. Bot posts should now play.');
  process.exit(0);
}

main().catch(e => { console.error(e); process.exit(1); });
