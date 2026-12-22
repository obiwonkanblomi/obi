// Channels playback persistence.
//
// On iOS a backgrounded PWA is evicted from memory and FORCE-RELOADS
// when reopened — we can't prevent that. Instead we make it seamless:
// the active channel card continuously publishes what's playing here,
// we snapshot it to localStorage at backgrounding time, and on the next
// boot we restore it.
//
//   • Music: if a track was playing and we're reopening soon after, the
//     app jumps straight back to Channels on that song and resumes
//     (a single "tap to resume" is needed when the browser blocks
//     autoplay after the reload — expected on iOS).
//   • Video: we don't auto-navigate; when the user next opens Channels
//     we drop them back on the same broadcast at the same spot, PAUSED.
//
// Web-only — native keeps its process across backgrounding so there's
// nothing to restore. All entry points no-op off web.

import { Platform } from 'react-native';

export type PlaybackMediaType = 'music' | 'video';

export interface PlaybackSnapshot {
  postId: string;
  slot: number | null;
  mediaType: PlaybackMediaType;
  trackIdx: number;     // album track index (0 for video)
  position: number;     // playhead, seconds
  duration: number;
  paused: boolean;
  savedAt: number;      // epoch ms — stamped at persist (backgrounding) time
}

const KEY = 'obi_channels_playback_v1';

// Auto-resume music only if reopened within this window — a locked-phone
// listening session. Beyond it, Obi boots normally to the feed.
const MUSIC_RESUME_WINDOW_MS = 30 * 60 * 1000;
// A paused video position is worth restoring for longer (come back to a
// show later), but not forever.
const RESTORE_WINDOW_MS = 6 * 60 * 60 * 1000;

const isWeb = Platform.OS === 'web';
const hasStorage = () => isWeb && typeof localStorage !== 'undefined';

// Live snapshot written by the active card every tick. Cheap ref writes;
// we only touch localStorage at backgrounding.
let _now: PlaybackSnapshot | null = null;
export function setNowPlaying(s: PlaybackSnapshot | null) { _now = s; }
export function getNowPlaying() { return _now; }

// Boot-time restore intent, loaded once from storage and consumed by the
// channels screen / the matching card.
let _pendingRestore: PlaybackSnapshot | null = null;

function readStorage(): PlaybackSnapshot | null {
  if (!hasStorage()) return null;
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return null;
    const s = JSON.parse(raw) as PlaybackSnapshot;
    if (!s || !s.postId || typeof s.savedAt !== 'number') return null;
    return s;
  } catch { return null; }
}

// Write the current snapshot. Stamps savedAt now so the freshness window
// measures from when the user left, not when the track started.
export function persistNowPlaying() {
  if (!hasStorage() || !_now || !_now.postId) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ ..._now, savedAt: Date.now() }));
  } catch {}
}

export function clearPersisted() {
  _pendingRestore = null;
  _now = null;
  if (hasStorage()) { try { localStorage.removeItem(KEY); } catch {} }
}

// Called once at boot, BEFORE the post-login redirect. Loads the saved
// snapshot if it's still fresh and reports whether music should
// auto-jump + resume (vs. a paused-video restore that waits for the user
// to open Channels). Returns null when there's nothing fresh to restore.
export function loadPendingRestore(): { snapshot: PlaybackSnapshot; autoResumeMusic: boolean } | null {
  const s = readStorage();
  if (!s) return null;
  const age = Date.now() - s.savedAt;
  if (age > RESTORE_WINDOW_MS) { clearPersisted(); return null; }
  _pendingRestore = s;
  const autoResumeMusic =
    s.mediaType === 'music' && !s.paused && age <= MUSIC_RESUME_WINDOW_MS;
  return { snapshot: s, autoResumeMusic };
}

export function getPendingRestore() { return _pendingRestore; }
export function consumePendingRestore() {
  const p = _pendingRestore;
  _pendingRestore = null;
  return p;
}

// Persist on backgrounding. iOS may evict + reload from here, so
// pagehide / visibilitychange→hidden are the last reliable hooks.
let _installed = false;
export function installPlaybackPersistence() {
  if (_installed || !isWeb || typeof document === 'undefined') return;
  _installed = true;
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') persistNowPlaying();
  });
  window.addEventListener('pagehide', persistNowPlaying);
}
