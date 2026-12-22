// Thin Node client for services/phash-service (Layer 1 content
// protection — see CLAUDE.md / project memory). The Python side
// already handles its own image/video routing; this file just shapes
// the request and degrades gracefully on failure.
//
// Failure mode is intentional: a phash service outage must NOT block
// post creation. Users will not tolerate "post failed" because a
// side-car was restarting. We log + return nulls; the post lands
// without a hash and can be backfilled by an ops job.

const PHASH_URL = process.env.PHASH_SERVICE_URL || 'http://localhost:5001';
const TIMEOUT_MS = 15000;

async function hashMedia(buffer, filename, mimetype) {
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: mimetype || 'application/octet-stream' }), filename || 'media.bin');

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${PHASH_URL}/hash`, {
      method: 'POST',
      body: form,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`[phash] non-200 (${res.status}) — storing null hashes`);
      return { phash_image: null, phash_video: null };
    }
    const j = await res.json();
    if (j.warning) console.warn(`[phash] ${j.warning}`);
    return {
      phash_image: j.phash_image || null,
      phash_video: j.phash_video || null,
      // Optional multi-region variants (image only for now). The
      // primary phash_image stays the full-image hash so the cert /
      // verify endpoints keep working unchanged; variants are an
      // additive index used by WiFighter matching to catch the
      // "screenshot with bars/chrome around the content" bypass.
      phash_image_variants: Array.isArray(j.phash_image_variants) ? j.phash_image_variants : null,
    };
  } catch (e) {
    console.warn(`[phash] ${e.name}: ${e.message} — storing null hashes`);
    return { phash_image: null, phash_video: null, phash_image_variants: null };
  } finally {
    clearTimeout(t);
  }
}

module.exports = { hashMedia };
