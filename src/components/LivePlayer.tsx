import { useEffect, useRef, useState } from 'react';
import { View, ActivityIndicator, TouchableOpacity } from 'react-native';
import { Text } from '@/components/translatable-text';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';

// Live HLS player — the in-progress sibling of BroadcastPlayer. Polls
// GET /posts/:id/stream-url, which returns { live:true, status, hlsUrl } while a
// broadcast is on air. Plays the Low-Latency HLS manifest off the Bunny pull
// zone via hls.js (or native HLS on Safari/iOS). Web-only, like the rest of
// Obi's video stack — renders nothing on native.
//
// Two timing concerns it handles:
//   • The signed manifest token has a finite TTL (≈2h). For longer streams we
//     re-fetch a fresh URL before it expires WITHOUT churning hls.js otherwise.
//   • When the broadcast ends the post becomes a normal VOD (status no longer
//     'live') — we report that via onEnded so the screen can swap to the VOD
//     player.

type Phase = 'loading' | 'starting' | 'live' | 'ended' | 'unavailable';

const STATUS_POLL_MS = 5000;      // while waiting for the encoder to connect
const LIVE_POLL_MS = 20000;       // while live: detect end + refresh token
const URL_REFRESH_MS = 90 * 60 * 1000; // re-mint the manifest URL before TTL

export function LivePlayer({
  postId, token, guestToken, onEnded, handle, fill, ownership, linkUrl, linkLabel,
}: {
  postId: string; token?: string; guestToken?: string; onEnded?: () => void; handle?: string; fill?: boolean;
  ownership?: string; linkUrl?: string | null; linkLabel?: string | null;
}) {
  const videoRef = useRef<any>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [hlsUrl, setHlsUrl] = useState<string | null>(null);
  const urlSetAt = useRef(0);
  const { accent } = useAccent();
  const [chromeOn, setChromeOn] = useState(true);

  useEffect(() => {
    if (!postId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        // Guests poll the guest-token-gated endpoint; members the normal one.
        const url = guestToken
          ? `${API_URL}/api/live/guest/${postId}/stream-url`
          : `${API_URL}/api/posts/${postId}/stream-url`;
        const authTok = guestToken || token;
        const res = await fetch(url, { headers: authTok ? { Authorization: `Bearer ${authTok}` } : {} });
        const d = await res.json().catch(() => ({} as any));
        if (cancelled) return;

        if (res.ok && d.live && d.status === 'live' && d.hlsUrl) {
          // Set the URL on first go-live, then only refresh near token expiry
          // (avoids tearing down hls.js on every poll).
          const now = Date.now();
          if (phaseRef.current !== 'live' || now - urlSetAt.current > URL_REFRESH_MS) {
            setHlsUrl(d.hlsUrl);
            urlSetAt.current = now;
          }
          setPhase('live');
          timer = setTimeout(poll, LIVE_POLL_MS);
        } else if (res.ok && d.live && d.status === 'starting') {
          setPhase('starting');
          timer = setTimeout(poll, STATUS_POLL_MS);
        } else if (res.ok && d.stream && !d.live) {
          setPhase('ended');
          onEnded?.();
        } else {
          setPhase('unavailable');
        }
      } catch {
        if (!cancelled) { setPhase('unavailable'); }
      }
    };

    setPhase('loading');
    poll();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [postId, token, guestToken]);

  // Mirror phase into a ref so the poll loop can read it without re-subscribing.
  const phaseRef = useRef<Phase>('loading');
  useEffect(() => { phaseRef.current = phase; }, [phase]);

  // Fade the on-video LIVE badge in sync with the native controls: show it on
  // interaction, then hide after a few idle seconds so it never sits on top of
  // (and blocks) the fullscreen button — notably on iOS.
  useEffect(() => {
    if (phase !== 'live') return;
    const v = videoRef.current;
    if (!v) return;
    let t: ReturnType<typeof setTimeout>;
    const show = () => {
      setChromeOn(true);
      clearTimeout(t);
      t = setTimeout(() => setChromeOn(false), 3500);
    };
    show();
    v.addEventListener('pointerdown', show);
    v.addEventListener('mousemove', show);
    return () => { clearTimeout(t); v.removeEventListener('pointerdown', show); v.removeEventListener('mousemove', show); };
  }, [phase]);

  // Attach the live manifest. lowLatencyMode keeps the player near the live edge.
  useEffect(() => {
    if (phase !== 'live' || !hlsUrl) return;
    const video = videoRef.current;
    if (!video) return;
    let hls: any = null;
    const nativeHls = !!video.canPlayType?.('application/vnd.apple.mpegurl');
    if (!nativeHls) {
      const Hls = require('hls.js').default || require('hls.js');
      if (Hls.isSupported()) {
        // Tuned for SMOOTHNESS over absolute latency: sit a few segments back
        // from the live edge and keep a deep buffer so a heavy 1080p stream
        // doesn't stall/rebuffer. (Trades ~a few seconds of latency.)
        hls = new Hls({
          enableWorker: true,
          lowLatencyMode: false,
          liveSyncDurationCount: 4,
          maxBufferLength: 30,
          maxMaxBufferLength: 60,
          backBufferLength: 30,
        });
        hls.loadSource(hlsUrl);
        hls.attachMedia(video);
      } else {
        video.src = hlsUrl;
      }
    } else {
      video.src = hlsUrl;
    }
    return () => { if (hls) { try { hls.destroy(); } catch {} } };
  }, [phase, hlsUrl]);

  if (typeof window === 'undefined') return null; // web-only stack

  // Non-live phases (loading/starting/ended/unavailable) — no <video>, so the
  // inline-component remount here is harmless.
  const Box = ({ children }: { children: React.ReactNode }) => (
    <View style={[{
      overflow: 'hidden', backgroundColor: '#0A0A0A',
      alignItems: 'center', justifyContent: 'center', position: 'relative',
    }, fill ? { width: '100%', height: '100%' } : { aspectRatio: 16 / 9 }]}>
      {children}
    </View>
  );

  if (phase === 'live') {
    return (
      // Direct (stable) View — NOT an inline component — so the <video> element
      // is reconciled, never remounted (a remount orphans hls.js → grey frame).
      <View style={[{
        overflow: 'hidden', backgroundColor: '#0A0A0A',
        alignItems: 'center', justifyContent: 'center', position: 'relative',
      }, fill ? { width: '100%', height: '100%' } : { aspectRatio: 16 / 9 }]}>
        <video
          ref={videoRef}
          autoPlay
          muted
          controls
          playsInline
          preload="auto"
          crossOrigin="anonymous"
          style={{ width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' }}
        />
        {/* LIVE badge — fades with the controls (chromeOn) and is click-through
            so it never blocks the native fullscreen button. */}
        <View pointerEvents="none" style={{
          position: 'absolute', top: 10, left: 10, flexDirection: 'row', alignItems: 'center',
          gap: 5, backgroundColor: accent, paddingHorizontal: 8, paddingVertical: 3, borderRadius: 4,
          opacity: chromeOn ? 1 : 0, transitionProperty: 'opacity', transitionDuration: '300ms',
        } as any}>
          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: '#FFFFFF' }} />
          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '800', letterSpacing: 1 }}>LIVE</Text>
        </View>
        {/* Cosmetic provenance overlay (NOT burned into pixels). Mirrors the
            channel-download chrome so the stream carries its mark on-screen. */}
        {handle ? (
          <View pointerEvents="none" style={{
            position: 'absolute', bottom: 10, left: 10, flexDirection: 'row', alignItems: 'center', gap: 7,
            backgroundColor: 'rgba(0,0,0,0.45)', paddingHorizontal: 9, paddingVertical: 4, borderRadius: 4,
          }}>
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>@{handle}</Text>
            <View style={{ width: 1, height: 11, backgroundColor: 'rgba(255,255,255,0.4)' }} />
            <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '800', letterSpacing: 0.5, opacity: 0.9 }}>
              {ownership === 'free_use' ? 'FAIR USE' : 'PROTECTED'}
            </Text>
          </View>
        ) : null}
        {/* CTA link button (e.g. a donation link) — top-right, clickable, opens
            in a new tab. Sits opposite the LIVE badge, clear of native controls. */}
        {linkUrl ? (
          <TouchableOpacity
            onPress={() => { try { window.open(linkUrl!, '_blank', 'noopener,noreferrer'); } catch {} }}
            style={{
              position: 'absolute', top: 10, right: 10, flexDirection: 'row', alignItems: 'center', gap: 6,
              backgroundColor: accent, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 20,
              shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 6, shadowOffset: { width: 0, height: 2 },
            }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '800' }} numberOfLines={1}>{linkLabel || 'Open link'}</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 12, opacity: 0.9 }}>↗</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }
  if (phase === 'starting') {
    return (
      <Box>
        <ActivityIndicator color="#FFFFFF" />
        <Text style={{ color: '#666666', marginTop: 8, fontSize: 13 }}>Waiting for the stream to start…</Text>
      </Box>
    );
  }
  if (phase === 'ended') {
    return (
      <Box>
        <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center', paddingHorizontal: 24 }}>
          This broadcast has ended.
        </Text>
      </Box>
    );
  }
  if (phase === 'unavailable') {
    return (
      <Box>
        <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center', paddingHorizontal: 24 }}>
          This stream isn't available to play.
        </Text>
      </Box>
    );
  }
  return <Box><ActivityIndicator color="#FFFFFF" /></Box>;
}
