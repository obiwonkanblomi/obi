import { useEffect, useRef, useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import { useAccent } from '@/contexts/accent-context';
import { useAuthStore } from '@/stores/auth';
import { API_URL, mediaUri } from '@/config';
import { BroadcastPlayer } from '@/components/BroadcastPlayer';
import { PostBadge, VisibilityBadge } from '@/components/PostCard';
import type { Post } from '@/components/PostCard';


function fmtTime(s: number) {
  if (!Number.isFinite(s) || s < 0) s = 0;
  const m = Math.floor(s / 60);
  const sec = Math.floor(s % 60);
  return `${m}:${String(sec).padStart(2, '0')}`;
}

// Album broadcast page inside the swipe viewer — mirrors the Channels
// album experience: cover art full-bleed, one track at a time, swipe
// LEFT/RIGHT (or ‹ › chevrons) to move between the songs of that upload,
// auto-advance when a track ends. One <audio> element, src swapped per
// track; the horizontal scroll-snap row only carries the artwork slides.
// Vertical swipes still page between broadcasts (different scroll axis).
function AlbumPager({ post, token, active }: { post: Post; token?: string; active: boolean }) {
  const { accent } = useAccent();
  const [tracks, setTracks] = useState<any[] | null>(null);
  const [trackIdx, setTrackIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  // Scrubber state — mirrors the <audio> element's clock. Kept as plain
  // numbers so the range input can be fully controlled.
  const [curTime, setCurTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const audioRef = useRef<any>(null);
  const rowRef = useRef<any>(null);
  const cover = post.thumb_url || mediaUri(post.media_url) || null;

  // Fetch the track list the first time this page becomes active.
  useEffect(() => {
    if (!active || tracks !== null) return;
    let cancelled = false;
    // Logged-out viewers (public profile browse) use the anonymous-safe
    // endpoint, which returns only public tracks of public posts.
    const path = token ? `/api/posts/${post.id}/tracks` : `/api/posts/${post.id}/public-tracks`;
    fetch(`${API_URL}${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    })
      .then(r => r.json())
      .then(d => { if (!cancelled) setTracks(Array.isArray(d.tracks) ? d.tracks : []); })
      .catch(() => { if (!cancelled) setTracks([]); });
    return () => { cancelled = true; };
  }, [active, tracks, post.id, token]);

  // Swap the audio source when the track changes (or on first load) and
  // try to play. Autoplay can be refused after a scroll-only transition —
  // the big play button is right there for that case.
  useEffect(() => {
    const a = audioRef.current;
    const t = tracks?.[trackIdx];
    if (!a || !t) return;
    a.src = mediaUri(t.audio_url) || '';
    setCurTime(0); setDuration(0);
    if (active) { a.play().then(() => setPlaying(true)).catch(() => setPlaying(false)); }
  }, [tracks, trackIdx, active]);

  // Leaving the page (vertical swipe away) pauses the music.
  useEffect(() => {
    if (!active) { try { audioRef.current?.pause(); } catch {} setPlaying(false); }
  }, [active]);

  const goTo = (i: number) => {
    if (!tracks) return;
    const n = Math.min(Math.max(i, 0), tracks.length - 1);
    setTrackIdx(n);
    const el = rowRef.current;
    if (el) el.scrollTo({ left: n * el.clientWidth, behavior: 'smooth' });
  };

  const onRowScroll = () => {
    const el = rowRef.current;
    if (!el || el.clientWidth === 0 || !tracks) return;
    const i = Math.min(Math.max(Math.round(el.scrollLeft / el.clientWidth), 0), tracks.length - 1);
    if (i !== trackIdx) setTrackIdx(i);
  };

  const togglePlay = () => {
    const a = audioRef.current;
    if (!a) return;
    if (a.paused) a.play().then(() => setPlaying(true)).catch(() => {});
    else { a.pause(); setPlaying(false); }
  };

  const t = tracks?.[trackIdx];
  return (
    <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: '#000' } as any}>
      <audio
        ref={audioRef}
        onEnded={() => { if (tracks && trackIdx + 1 < tracks.length) goTo(trackIdx + 1); else setPlaying(false); }}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onTimeUpdate={(e: any) => setCurTime(e.currentTarget.currentTime || 0)}
        onDurationChange={(e: any) => setDuration(Number.isFinite(e.currentTarget.duration) ? e.currentTarget.duration : 0)}
      />
      {/* Horizontal snap row — one artwork slide per track. */}
      <div
        ref={rowRef}
        onScroll={onRowScroll}
        style={{
          position: 'absolute', top: 0, left: 0, width: '100%', height: '100%',
          display: 'flex', flexDirection: 'row',
          overflowX: 'auto', overflowY: 'hidden',
          scrollSnapType: 'x mandatory', WebkitOverflowScrolling: 'touch',
        } as any}
      >
        {(tracks && tracks.length > 0 ? tracks : [null]).map((_, i) => (
          <div
            key={i}
            onClick={togglePlay}
            style={{
              minWidth: '100%', height: '100%', scrollSnapAlign: 'start', scrollSnapStop: 'always',
              display: 'flex', alignItems: 'center', justifyContent: 'center', position: 'relative',
            } as any}
          >
            {cover ? (
              // eslint-disable-next-line jsx-a11y/alt-text
              <img src={cover} style={{ maxWidth: '80%', maxHeight: '60%', objectFit: 'contain', boxShadow: '0 12px 48px rgba(0,0,0,0.8)' } as any} />
            ) : (
              <span style={{ color: '#2A2A2A', fontSize: 64 }}>♪</span>
            )}
            {!playing && (
              <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', pointerEvents: 'none' } as any}>
                <div style={{ backgroundColor: 'rgba(0,0,0,0.65)', border: '1px solid rgba(255,255,255,0.25)', padding: '12px 22px' } as any}>
                  <span style={{ color: '#FFFFFF', fontSize: 22 }}>▶</span>
                </div>
              </div>
            )}
          </div>
        ))}
      </div>

      {/* Track chrome — title + position + ‹ › on top of the bottom info bar. */}
      <View style={{ position: 'absolute', left: 0, right: 0, bottom: 96, alignItems: 'center', gap: 6 } as any} pointerEvents="box-none">
        {tracks === null ? (
          <ActivityIndicator color="#FFFFFF" />
        ) : tracks.length === 0 ? (
          <Text style={{ color: '#666666', fontSize: 13 }}>No playable tracks.</Text>
        ) : (
          <>
            <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }} numberOfLines={1}>
              {t?.title || post.album_title || 'Track'}
            </Text>
            {/* Seek scrubber — same affordance the video's native controls
                give. touchAction none so dragging the thumb never pans the
                track slides or the vertical pager. */}
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, width: '86%', maxWidth: 520 } as any}>
              <Text style={{ color: '#888888', fontSize: 11, fontFamily: 'ui-monospace', width: 40, textAlign: 'right' }}>{fmtTime(curTime)}</Text>
              <input
                type="range"
                min={0}
                max={Math.max(duration, 0.01)}
                step={0.1}
                value={Math.min(curTime, duration || curTime)}
                onChange={(e: any) => {
                  const v = Number(e.target.value) || 0;
                  setCurTime(v);
                  const a = audioRef.current;
                  if (a) { try { a.currentTime = v; } catch {} }
                }}
                style={{ flex: 1, accentColor: accent, touchAction: 'none', cursor: 'pointer', margin: 0, minWidth: 0 } as any}
              />
              <Text style={{ color: '#888888', fontSize: 11, fontFamily: 'ui-monospace', width: 40 }}>{fmtTime(duration)}</Text>
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
              <TouchableOpacity disabled={trackIdx === 0} onPress={() => goTo(trackIdx - 1)} style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', opacity: trackIdx === 0 ? 0.35 : 1 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 16 }}>‹</Text>
              </TouchableOpacity>
              <Text style={{ color: accent, fontSize: 12, fontWeight: '700' }}>♪ {trackIdx + 1} / {tracks.length}</Text>
              <TouchableOpacity disabled={trackIdx >= tracks.length - 1} onPress={() => goTo(trackIdx + 1)} style={{ width: 40, height: 40, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', opacity: trackIdx >= tracks.length - 1 ? 0.35 : 1 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 16 }}>›</Text>
              </TouchableOpacity>
            </View>
          </>
        )}
      </View>
    </div>
  );
}

// Fullscreen, reels-style viewer for the channel broadcasts riding the
// street feed: swipe up/down (or scroll) to move between videos, one per
// page, snap-aligned. This replaces the NATIVE video fullscreen — which
// crashes the iOS PWA (WebKit standalone-mode fullscreen bugs) — with a
// pseudo-fullscreen fixed overlay we fully control.
//
// Mechanics: a plain scroll-snap div (web-only, like the rest of the video
// stack) portaled to document.body above everything, one 100%-height page
// per broadcast. Only the ACTIVE page mounts a live player (stream tokens
// are minted per play, and two HLS pipelines at once would fight for
// bandwidth); its neighbors show their posters, so a swipe lands on a
// poster that starts playing the moment the snap settles.
export function BroadcastSwipeViewer({
  posts, startIndex, onClose, onOpenChannels,
}: {
  posts: Post[];
  startIndex: number;
  onClose: () => void;
  // CHANNELS chip → tune the Channels tab to this broadcast (the caller
  // closes the viewer first).
  onOpenChannels: (post: Post) => void;
}) {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const [active, setActive] = useState(Math.min(Math.max(startIndex, 0), posts.length - 1));
  const scrollerRef = useRef<any>(null);

  // Land on the tapped broadcast before first paint settles; retry once
  // because the container can measure 0 on the very first frame.
  useEffect(() => {
    const jump = () => {
      const el = scrollerRef.current;
      if (el && el.clientHeight > 0) el.scrollTop = active * el.clientHeight;
      else requestAnimationFrame(jump);
    };
    requestAnimationFrame(jump);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Lock the page behind the overlay while it's open.
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => { document.body.style.overflow = prev; };
  }, []);

  // Leaving browser fullscreen (Esc, or the browser's own UI) closes the
  // viewer with it — one gesture backs out of everything. The caller's
  // requestFullscreen() may still be resolving when we mount, so listen
  // unconditionally and only close after we've SEEN fullscreen engage
  // (the no-fullscreen path — iOS — never sets the flag, never fires).
  const wasFullscreenRef = useRef(false);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onFsChange = () => {
      if (document.fullscreenElement) wasFullscreenRef.current = true;
      else if (wasFullscreenRef.current) onClose();
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, [onClose]);

  // Esc closes, arrow keys page (desktop nicety).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onKey = (e: KeyboardEvent) => {
      const el = scrollerRef.current;
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowDown' && el) el.scrollTo({ top: (active + 1) * el.clientHeight, behavior: 'smooth' });
      else if (e.key === 'ArrowUp' && el) el.scrollTo({ top: (active - 1) * el.clientHeight, behavior: 'smooth' });
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [active, onClose]);

  const handleScroll = () => {
    const el = scrollerRef.current;
    if (!el || el.clientHeight === 0) return;
    const i = Math.min(Math.max(Math.round(el.scrollTop / el.clientHeight), 0), posts.length - 1);
    if (i !== active) setActive(i);
  };

  if (Platform.OS !== 'web' || typeof document === 'undefined') return null;

  const body = (
    <div style={{ position: 'fixed', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#000', zIndex: 999999 }}>
      <div
        ref={scrollerRef}
        onScroll={handleScroll}
        style={{
          position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
          overflowY: 'auto',
          scrollSnapType: 'y mandatory',
          WebkitOverflowScrolling: 'touch',
          overscrollBehavior: 'contain',
        } as any}
      >
        {posts.map((p, i) => (
          <div
            key={p.id}
            style={{
              height: '100%', width: '100%',
              scrollSnapAlign: 'start', scrollSnapStop: 'always',
              position: 'relative',
              display: 'flex', alignItems: 'center', justifyContent: 'center',
            } as any}
          >
            {/* Full-bleed media, Channels-style: the page IS the player. */}
            {p.media_type === 'album' ? (
              <AlbumPager post={p} token={token || undefined} active={i === active} />
            ) : i === active ? (
              <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%' } as any}>
                <BroadcastPlayer postId={p.id} token={token || undefined} poster={p.thumb_url} autoPlay fill />
              </div>
            ) : (
              <div style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', backgroundColor: '#0A0A0A', display: 'flex', alignItems: 'center', justifyContent: 'center' } as any}>
                {p.thumb_url ? (
                  // eslint-disable-next-line jsx-a11y/alt-text
                  <img src={p.thumb_url} style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', objectFit: 'contain' } as any} />
                ) : (
                  <span style={{ color: '#2A2A2A', fontSize: 34 }}>▶</span>
                )}
              </div>
            )}

            {/* Bottom overlay: who + what, and the door into the full TV. */}
            <View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, padding: 16, paddingBottom: 28, backgroundColor: 'rgba(0,0,0,0.55)' } as any}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }} numberOfLines={1}>@{p.username}</Text>
                  {p.caption ? (
                    <Text style={{ color: '#CCCCCC', fontSize: 13, marginTop: 2 }} numberOfLines={2}>{p.caption}</Text>
                  ) : null}
                </View>
                {/* Rights/visibility pills, same as the feed cards. */}
                <VisibilityBadge visibility={p.visibility} />
                <PostBadge ownershipType={p.ownership_type} crawlerEnabled={p.crawler_enabled} />
                <TouchableOpacity
                  onPress={() => onOpenChannels(p)}
                  style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: accent, borderRadius: 20, paddingHorizontal: 10, paddingVertical: 5 }}
                >
                  <Text style={{ color: accent, fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>CHANNELS</Text>
                </TouchableOpacity>
              </View>
              {posts.length > 1 && (
                <Text style={{ color: '#555555', fontSize: 11, marginTop: 8 }}>
                  {i + 1} / {posts.length} · swipe for more
                </Text>
              )}
            </View>
          </div>
        ))}
      </div>

      {/* Mouse-friendly paging — chevrons on the right edge (wheel and
          touch swipes hit the snap container directly). */}
      {posts.length > 1 && (
        <View style={{ position: 'absolute', right: 16, top: '50%', marginTop: -52, gap: 8, zIndex: 10 } as any}>
          <TouchableOpacity
            disabled={active === 0}
            onPress={() => { const el = scrollerRef.current; if (el) el.scrollTo({ top: (active - 1) * el.clientHeight, behavior: 'smooth' }); }}
            style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', opacity: active === 0 ? 0.35 : 1 }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18 }}>∧</Text>
          </TouchableOpacity>
          <TouchableOpacity
            disabled={active >= posts.length - 1}
            onPress={() => { const el = scrollerRef.current; if (el) el.scrollTo({ top: (active + 1) * el.clientHeight, behavior: 'smooth' }); }}
            style={{ width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', opacity: active >= posts.length - 1 ? 0.35 : 1 }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18 }}>∨</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Close — top-right, above the iOS status bar area. */}
      <TouchableOpacity
        onPress={onClose}
        style={{
          position: 'absolute', top: 'max(env(safe-area-inset-top), 16px)' as any, right: 16,
          width: 40, height: 40, alignItems: 'center', justifyContent: 'center',
          backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)',
          zIndex: 10,
        } as any}
      >
        <Text style={{ color: '#FFFFFF', fontSize: 18 }}>✕</Text>
      </TouchableOpacity>
    </div>
  );

  try {
    const { createPortal } = require('react-dom');
    return createPortal(body, document.body);
  } catch {
    return body as any;
  }
}
