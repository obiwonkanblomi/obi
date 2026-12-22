// Turn a generated image into a real Obi post: store the PNG in R2 (the same
// bucket/key shape uploads use, so /api/media serves it), then insert an image
// post owned by Adam.
const crypto = require('crypto');
const { query } = require('../src/db');
const r2 = require('../src/services/r2');
const { BUCKET } = require('../src/routes/upload');

async function uploadImagePost(adamId, buffer, caption) {
  const key = `r2/adam-${crypto.randomUUID()}.png`;
  await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'image/png' });
  const mediaUrl = `/api/media/${key}`;          // resolves via the /api/media → presigned R2 path
  const fp = crypto.createHash('sha256').update(buffer).digest('hex');
  const r = await query(
    `INSERT INTO posts
       (user_id, caption, media_url, media_type, fingerprint, ownership_type,
        perjury_agreed, post_to_channels, visibility, crawler_enabled, media_bytes)
     VALUES ($1,$2,$3,'image',$4,'free_use',false,false,'public',false,$5)
     RETURNING id`,
    [adamId, String(caption || '').slice(0, 2000), mediaUrl, fp, buffer.length]
  );
  return { postId: r.rows[0].id, mediaUrl };
}

// Set a generated image as Adam's profile picture. Stored in R2 like any
// media; avatar_url points at the /api/media path that serves it.
async function uploadAvatar(adamId, buffer) {
  const key = `r2/adam-avatar-${crypto.randomUUID()}.png`;
  await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'image/png' });
  const url = `/api/media/${key}`;
  await query('UPDATE users SET avatar_url = $1, updated_at = NOW() WHERE id = $2', [url, adamId]);
  return url;
}

// Store a generated image in R2 and return its /api/media path (no post, no
// avatar) — used to attach an image to a DM message.
async function storeImage(buffer) {
  const key = `r2/adam-dm-${crypto.randomUUID()}.png`;
  await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'image/png' });
  return { key, url: `/api/media/${key}` };
}

// Store a voice clip (mp3) in R2 → /api/media path, to attach to a DM message.
async function storeAudio(buffer) {
  const key = `r2/adam-voice-${crypto.randomUUID()}.mp3`;
  await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'audio/mpeg' });
  return { key, url: `/api/media/${key}` };
}

// Store a generated clip (animated WEBP) in R2 → /api/media path. Animated WEBP
// plays inline like a GIF, so it rides the same image-attachment path in a DM.
async function storeVideo(buffer) {
  const key = `r2/adam-vid-${crypto.randomUUID()}.webp`;
  await r2.objectStore.putObject(BUCKET, key, buffer, buffer.length, { 'Content-Type': 'image/webp' });
  return { key, url: `/api/media/${key}` };
}

module.exports = { uploadImagePost, uploadAvatar, storeImage, storeAudio, storeVideo };
