import { useEffect, useRef, useState } from 'react';
import { View, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { API_URL } from '@/config';

// Standalone HLS player for a single channel broadcast — used on the
// broadcast detail page so a viewer can watch any creator's video right
// there, even if that creator isn't in their channel lineup.
//
// Why this exists separately from the channels feed's SmartWebVideo: channel
// broadcasts live on Bunny/Cloudflare Stream and have a NULL posts.media_url —
// their only playable source is the signed adaptive-HLS manifest returned by
// GET /api/posts/:id/stream-url. PostCard renders a raw <video src=media_url>
// with no hls.js, so it shows nothing for a broadcast. This component fetches
// the manifest (polling while Bunny is still transcoding) and plays it via
// hls.js (Chrome/Firefox/Android) or native HLS (Safari/iOS).
//
// Web-only, like the rest of Obi's video stack (the app is a PWA; SmartWebVideo
// is web-only too). Renders nothing on native.
//
// Gating is the backend's job: /stream-url enforces visibility/follow (private,
// obi_only, followers) but NOT lineup — so off-lineup public/obi_only videos
// are watchable, while gated ones come back as a non-stream response and we
// show an "unavailable" state.

type Phase = 'loading' | 'processing' | 'ready' | 'failed' | 'unavailable';

const POLL_MS = 4000; // re-check transcode progress while processing

export function BroadcastPlayer({ postId, token, autoPlay = false, poster, fill = false }: { postId: string; token?: string;
  // The swipe viewer mounts this when a page becomes active — start
  // playing as soon as the manifest attaches instead of demanding a
  // second tap. If the browser refuses un-muted autoplay (gesture context
  // lost during the manifest fetch), the controls are right there.
  autoPlay?: boolean;
  // Signed thumbnail shown behind the loading spinner AND as the video's
  // poster frame, so the tap→play transition never flashes a black box.
  poster?: string | null;
  // Fullscreen-viewer mode: fill the parent (100% × 100%, contain-fit on
  // black — the same full-bleed look as the Channels page) instead of the
  // in-card 16:9 box.
  fill?: boolean }) {
  const videoRef = useRef<any>(null);
  const [phase, setPhase] = useState<Phase>('loading');
  const [hlsUrl, setHlsUrl] = useState<string | null>(null);
  const [pct, setPct] = useState<number | null>(null);

  // Poll /stream-url until the manifest is ready (or terminal). The patched
  // global fetch attaches the soft-launch invite key; we add the auth token so
  // the backend can apply per-viewer visibility gates.
  useEffect(() => {
    if (!postId) return;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      try {
        const res = await fetch(`${API_URL}/api/posts/${postId}/stream-url`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const d = await res.json().catch(() => ({} as any));
        if (cancelled) return;

        if (res.ok && d.stream && d.status === 'ready' && d.hlsUrl) {
          setHlsUrl(d.hlsUrl);
          setPhase('ready');
        } else if (res.ok && d.stream && d.status === 'failed') {
          setPhase('failed');
        } else if (res.ok && d.stream) {
          setPct(typeof d.pct === 'number' ? d.pct : null);
          setPhase('processing');
          timer = setTimeout(poll, POLL_MS); // still transcoding — check again
        } else {
          // Not a stream video, or gated by visibility/follow.
          setPhase('unavailable');
        }
      } catch {
        if (!cancelled) setPhase('unavailable');
      }
    };

    setPhase('loading');
    poll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
    };
  }, [postId, token]);

  // Attach the manifest once ready. hls.js for browsers without native HLS
  // (Chrome/Firefox/Edge/Android); Safari/iOS play the .m3u8 directly. Lazy-
  // required so hls.js never loads on native. Mirrors SmartWebVideo's wiring.
  useEffect(() => {
    if (phase !== 'ready' || !hlsUrl) return;
    const video = videoRef.current;
    if (!video) return;
    let hls: any = null;
    const nativeHls = !!video.canPlayType?.('application/vnd.apple.mpegurl');
    if (!nativeHls) {
      const Hls = require('hls.js').default || require('hls.js');
      if (Hls.isSupported()) {
        hls = new Hls({ enableWorker: true });
        hls.loadSource(hlsUrl);
        hls.attachMedia(video);
      } else {
        video.src = hlsUrl; // no MSE + no native HLS: last-resort direct src
      }
    } else {
      video.src = hlsUrl;
    }
    return () => { if (hls) { try { hls.destroy(); } catch {} } };
  }, [phase, hlsUrl]);

  if (typeof window === 'undefined') return null; // web-only stack

  const frame = fill
    ? { width: '100%' as any, height: '100%' as any }
    : { aspectRatio: 16 / 9 };
  const Box = ({ children }: { children: React.ReactNode }) => (
    <View style={{
      overflow: 'hidden', backgroundColor: '#0A0A0A',
      alignItems: 'center', justifyContent: 'center', position: 'relative',
      ...frame,
    }}>
      {poster ? (
        // eslint-disable-next-line jsx-a11y/alt-text
        <img src={poster} style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', objectFit: 'cover', opacity: 0.45 } as any} />
      ) : null}
      {children}
    </View>
  );

  if (phase === 'ready') {
    return (
      <View style={{ overflow: 'hidden', backgroundColor: '#000', position: 'relative', ...frame }}>
        <video
          ref={videoRef}
          controls
          playsInline
          autoPlay={autoPlay}
          preload="auto"
          crossOrigin="anonymous"
          poster={poster || undefined}
          {...({ controlsList: 'nofullscreen' } as any)}
          style={{ width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' }}
        />
      </View>
    );
  }
  if (phase === 'processing') {
    return (
      <Box>
        <ActivityIndicator color="#FFFFFF" />
        <Text style={{ color: '#666666', marginTop: 8, fontSize: 13 }}>
          {pct != null ? `Processing ${pct}%…` : 'Processing…'}
        </Text>
      </Box>
    );
  }
  if (phase === 'failed') {
    return (
      <Box>
        <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center', paddingHorizontal: 24 }}>
          This broadcast failed to process.
        </Text>
      </Box>
    );
  }
  if (phase === 'unavailable') {
    return (
      <Box>
        <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center', paddingHorizontal: 24 }}>
          This video isn't available to play.
        </Text>
      </Box>
    );
  }
  return <Box><ActivityIndicator color="#FFFFFF" /></Box>;
}
