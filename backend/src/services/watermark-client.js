// Thin Node client for services/watermark-service (Layer 2 content
// protection). Embeds the viewer's user_id into a per-request copy
// of an image before it's streamed to the client.
//
// Failure mode: if the watermark service is down or chokes, we return
// the original buffer unchanged so users still see their media. This
// IS a security degradation (leaked image is no longer attributable),
// so the warning is logged loudly. An ops alert on this log line is
// a sensible follow-up.

const WATERMARK_URL = process.env.WATERMARK_SERVICE_URL || 'http://localhost:5002';
const TIMEOUT_MS = 20000;

async function watermarkImage(buffer, userId, contentType) {
  if (!userId) return { buffer, contentType, watermarked: false };

  const form = new FormData();
  form.append('file', new Blob([buffer], { type: contentType || 'image/jpeg' }), 'image');
  form.append('user_id', String(userId));

  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(`${WATERMARK_URL}/embed`, {
      method: 'POST',
      body: form,
      signal: ctrl.signal,
    });
    if (!res.ok) {
      console.warn(`[watermark] non-200 (${res.status}) — serving original`);
      return { buffer, contentType, watermarked: false };
    }
    const status = res.headers.get('x-watermark') || 'unknown';
    const ab = await res.arrayBuffer();
    return {
      buffer: Buffer.from(ab),
      contentType: 'image/png',
      watermarked: status === 'embedded',
      status,
    };
  } catch (e) {
    console.warn(`[watermark] ${e.name}: ${e.message} — serving original`);
    return { buffer, contentType, watermarked: false };
  } finally {
    clearTimeout(t);
  }
}

module.exports = { watermarkImage };
