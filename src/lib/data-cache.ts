import AsyncStorage from '@react-native-async-storage/async-storage';

// Tiny stale-while-revalidate cache for screen data (profile, feed).
// Two tiers: an in-memory Map (instant, survives tab switches within one
// JS instance) backed by AsyncStorage (survives PWA relaunches). Screens
// render the cached copy immediately — no blanking spinner — and
// revalidate from the network underneath, replacing state when fresh
// data lands. This is deliberately NOT a fetch wrapper: screens keep
// their existing fetch logic and just hydrate/persist through here.
//
// Entries are namespaced per user by the callers (include the username
// in the key) and cleared wholesale on logout via clearDataCache().

const PREFIX = 'obi_cache_';
const mem = new Map<string, any>();

// Synchronous read — memory tier only. For first-render hydration when
// the same JS instance already loaded the data once.
export function getCachedSync<T>(key: string): T | undefined {
  return mem.get(key);
}

// Async read — falls through to AsyncStorage on a cold start and
// promotes the hit into memory. Returns undefined on miss/parse error.
export async function getCached<T>(key: string): Promise<T | undefined> {
  if (mem.has(key)) return mem.get(key);
  try {
    const raw = await AsyncStorage.getItem(PREFIX + key);
    if (raw == null) return undefined;
    const val = JSON.parse(raw);
    mem.set(key, val);
    return val;
  } catch {
    return undefined;
  }
}

// Write both tiers. Persistence is fire-and-forget — a failed disk write
// only costs the next cold start its warm render.
export function setCached(key: string, value: any) {
  mem.set(key, value);
  AsyncStorage.setItem(PREFIX + key, JSON.stringify(value)).catch(() => {});
}

// Wipe everything (logout — the next account must not see this one's
// feed/profile flash by).
export async function clearDataCache() {
  mem.clear();
  try {
    const keys = await AsyncStorage.getAllKeys();
    const mine = keys.filter(k => k.startsWith(PREFIX));
    if (mine.length) await AsyncStorage.multiRemove(mine);
  } catch {}
}
