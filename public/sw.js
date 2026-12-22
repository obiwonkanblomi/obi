// Service worker: install-prompt gatekeeper + static-asset cache.
//
// We still do NOT cache the HTML app shell — the entry HTML must stay
// no-cache so a deploy is picked up on the next launch. But the built
// JS/CSS under /_expo/static/ carries a content hash in its filename
// (a new build = a new URL), so those files are immutable and safe to
// cache forever. That's the 2.9 MB bundle a reopened PWA was previously
// re-downloading whenever the browser had evicted its HTTP cache (iOS
// does this aggressively) — cache-first here makes reopen parse-only.

const STATIC_CACHE = 'obi-static-v1';

self.addEventListener('install', (event) => {
  // Take over immediately on first install so the install prompt
  // becomes available without requiring a second page load.
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    // Drop caches from older SW versions (bump STATIC_CACHE to invalidate).
    const names = await caches.keys();
    await Promise.all(names.filter(n => n !== STATIC_CACHE).map(n => caches.delete(n)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return; // passthrough
  let url;
  try { url = new URL(req.url); } catch { return; }
  // Cache-first for same-origin hashed build assets only. Everything
  // else (HTML shell, API, media) passes through untouched — media
  // caching is handled by HTTP headers on /api/media, and the shell
  // must stay fresh.
  if (url.origin === self.location.origin && url.pathname.startsWith('/_expo/static/')) {
    event.respondWith((async () => {
      const cache = await caches.open(STATIC_CACHE);
      const hit = await cache.match(req);
      if (hit) return hit;
      const resp = await fetch(req);
      if (resp && resp.ok) cache.put(req, resp.clone());
      return resp;
    })());
  }
});

// Web Push — PWA-only notifications (see src/services/push.js on the
// backend). The payload is plain JSON: { title, body, url }. On iOS this
// only fires for an installed, home-screen PWA — Safari does not deliver
// push to a page open in a plain browser tab.
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch { /* non-JSON payload, ignore */ }
  const title = data.title || 'Obi';
  event.waitUntil(self.registration.showNotification(title, {
    body: data.body || '',
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    data: { url: data.url || '/' },
  }));
});

// Clicking the notification: if Obi is already open (even backgrounded), just
// focus it and hand the target URL to the PAGE via postMessage — the app does
// a client-side route change (an in-memory JS state update, no network
// request), which is instant and can't hit a network hiccup. client.navigate()
// was tried first before, but that's a real browser-level page reload even on
// an already-open tab — slow, and exactly what was flashing "Load failed" on
// a spotty connection right after the phone woke up. Only a genuinely closed
// app (no client at all) falls back to a real navigation, since there's
// nothing running to message.
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil((async () => {
    const clientsList = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clientsList) {
      if ('focus' in client) {
        await client.focus();
        client.postMessage({ type: 'obi-notification-click', url });
        return;
      }
    }
    if (self.clients.openWindow) await self.clients.openWindow(url);
  })());
});
