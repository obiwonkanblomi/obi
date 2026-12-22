// Custom model-logo store — a module-level cache so any <ModelLogo> shows the
// uploaded brand logos (and can trigger an upload) without a provider wrapping the
// tree. Backed by /api/lab/model-logos + /api/lab/model-logo (admin-only).
import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { API_URL } from '@/config';
import { api } from '@/services/api';

let logos: Record<string, string> = {};
let aliases: Record<string, string> = {};   // custom display names, keyed by exact model name
let loaded = false, loading = false;
let busyKey: string | null = null;
let lastError: { key: string; msg: string } | null = null;
let version = 0;
const subs = new Set<() => void>();
const emit = () => { version++; subs.forEach((f) => f()); };

export const subscribe = (fn: () => void) => { subs.add(fn); return () => { subs.delete(fn); }; };
export const getVersion = () => version;
export const getLogos = () => logos;
export const getAliases = () => aliases;
export const displayName = (name: string) => aliases[(name || '').toLowerCase()] || name;
export const getBusy = () => busyKey;
export const getError = () => lastError;
function setError(key: string, msg: string) {
  lastError = { key, msg };
  try { if (Platform.OS === 'web' && typeof window !== 'undefined') (window as any).alert('Logo upload failed:\n' + msg); } catch { /* ignore */ }
  emit();
}

async function fetchLogos(token: string) {
  // cache:'no-store' → never serve a stale (e.g. pre-upload, empty) cached response.
  const opts = { headers: { Authorization: `Bearer ${token}` }, cache: 'no-store' as RequestCache };
  const [lj, aj] = await Promise.all([
    fetch(`${API_URL}/api/lab/model-logos`, opts).then((r) => r.json()),
    fetch(`${API_URL}/api/lab/model-aliases`, opts).then((r) => r.json()).catch(() => ({})),
  ]);
  logos = lj.logos || {}; aliases = aj.aliases || {}; loaded = true; emit();
}

// Load once (on the first ModelLogo mount that has a token).
export async function ensureLoaded(token?: string | null) {
  if (loaded || loading || !token) return;
  loading = true;
  try { await fetchLogos(token); } catch { /* keep badges */ } finally { loading = false; }
}
export async function refresh(token?: string | null) {
  if (!token) return;
  try { await fetchLogos(token); } catch { /* ignore */ }
}

// Pick from device → square crop → resize → upload to R2 → save keyed by brand.
export async function uploadLogo(key: string, token?: string | null) {
  if (!token) { setError(key, 'not signed in'); return; }
  let result: ImagePicker.ImagePickerResult;
  try {
    result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: Platform.OS !== 'web',   // native crop UI; web has none (we center-crop below)
      aspect: [1, 1], quality: 0.9,
    });
  } catch (e: any) { setError(key, 'picker: ' + (e?.message || e)); return; }
  if (result.canceled || !result.assets?.[0]) return;   // user cancelled — not an error

  const a = result.assets[0];
  busyKey = key; lastError = null; emit();
  try {
    // Center-crop to a square, then resize — guarantees a square logo on web too
    // (where the picker can't crop). Falls back to a plain resize if dims unknown.
    const actions: ImageManipulator.Action[] = [];
    const w = a.width || 0, h = a.height || 0;
    if (w && h && w !== h) {
      const s = Math.min(w, h);
      actions.push({ crop: { originX: Math.round((w - s) / 2), originY: Math.round((h - s) / 2), width: s, height: s } });
    }
    actions.push({ resize: { width: 256 } });
    const sq = await ImageManipulator.manipulateAsync(a.uri, actions, { format: ImageManipulator.SaveFormat.PNG });
    const up = await api.uploadMedia(sq.uri, token);
    if (!up?.url) throw new Error('upload returned no url');
    const r = await fetch(`${API_URL}/api/lab/model-logo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ key, url: up.url }) });
    if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `save failed (${r.status})`); }
    logos = { ...logos, [key]: up.url };   // optimistic → the new logo shows instantly (no GET round-trip)
    refresh(token).catch(() => {});        // reconcile with the server in the background
  } catch (e: any) { setError(key, String(e?.message || e)); } finally { busyKey = null; emit(); }
}

// Set (or clear, name=null) a model's Lab display name — optimistic + persisted.
export async function setAlias(key: string, name: string | null, token?: string | null) {
  if (!token) return;
  const k = (key || '').toLowerCase();
  const clean = name && name.trim() ? name.trim() : null;
  if (clean) aliases = { ...aliases, [k]: clean };
  else { const n = { ...aliases }; delete n[k]; aliases = n; }
  emit();   // optimistic → instant everywhere
  fetch(`${API_URL}/api/lab/model-alias`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ key: k, name: clean }) }).catch(() => {});
}

export async function resetLogo(key: string, token?: string | null) {
  if (!token) return;
  busyKey = key; emit();
  try {
    await fetch(`${API_URL}/api/lab/model-logo`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ key, url: null }) });
    const next = { ...logos }; delete next[key]; logos = next;   // optimistic → the badge returns instantly
    refresh(token).catch(() => {});
  } catch { /* ignore */ } finally { busyKey = null; emit(); }
}
