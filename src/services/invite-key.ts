// Soft-launch invite key client. Holds the verified invite key in a
// module-scoped cache so the patched fetch (below) can attach it
// synchronously to every API request without touching AsyncStorage on
// every call. Pairs with backend/src/middleware/invite-gate.js.
//
// Lifecycle:
//   1. App boots → loadInviteKey() reads from storage and populates
//      the cache. Must be awaited before any API call fires, otherwise
//      early requests (validateSession, unread counts) hit 403.
//   2. User passes the UI gate → setInviteKey('42069') updates cache
//      AND persists to storage. From this moment every fetch goes
//      through with the header attached.
//   3. The patched fetch reads from cache (sync); if empty, the
//      request goes out without the header and the server returns 403
//      — which is fine because the gate UI is still covering the app.

import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_URL } from '@/config';

const STORAGE_KEY = 'obi_invite_key_v1';
const HEADER = 'X-Invite-Key';

let cached: string | null = null;

export function getInviteKey(): string | null {
  return cached;
}

export async function loadInviteKey(): Promise<void> {
  try {
    const v = await AsyncStorage.getItem(STORAGE_KEY);
    if (v) cached = v;
  } catch {}
}

export async function setInviteKey(key: string): Promise<void> {
  cached = key;
  try { await AsyncStorage.setItem(STORAGE_KEY, key); } catch {}
}

// Monkey-patch global fetch ONCE at module load. Every request whose
// URL targets our API gets the invite-key header injected. Non-API
// requests (image CDNs, etc.) are left alone. We tolerate every input
// shape fetch accepts: string URL, URL object, Request object.
let patched = false;
export function installInviteKeyFetchPatch() {
  if (patched) return;
  if (typeof globalThis.fetch !== 'function') return;
  patched = true;

  const originalFetch = globalThis.fetch.bind(globalThis);

  globalThis.fetch = ((input: any, init?: RequestInit) => {
    const url = typeof input === 'string'
      ? input
      : input?.url ?? String(input);

    // Only attach to requests targeted at our backend; everything else
    // (S3, DiceBear, Tenor, etc.) is untouched.
    if (!url || !url.startsWith(API_URL)) {
      return originalFetch(input, init);
    }

    const key = cached;
    if (!key) return originalFetch(input, init);

    // Headers handling — fetch accepts plain object, array of pairs, or
    // a Headers instance. Normalize to Headers so we can set without
    // clobbering anything the caller already supplied.
    if (input instanceof Request) {
      // Rebuild Request so we can mutate headers (Request.headers is
      // readonly on its own, but a copy with the new header works).
      const headers = new Headers(input.headers);
      if (!headers.has(HEADER)) headers.set(HEADER, key);
      const next = new Request(input, { headers });
      return originalFetch(next, init);
    }

    const headers = new Headers(init?.headers || {});
    if (!headers.has(HEADER)) headers.set(HEADER, key);
    return originalFetch(input, { ...(init || {}), headers });
  }) as typeof fetch;
}

// Install on module import so the patch is in place before any other
// module's top-level code runs a fetch. The cache is still empty until
// loadInviteKey() resolves, so early requests just go out unguarded
// (and get 403'd until the user passes the gate — by design).
installInviteKeyFetchPatch();
