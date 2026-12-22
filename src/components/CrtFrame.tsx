import React, { useEffect, useState } from 'react';
import { Platform, View } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

// CrtFrame — drop a video (or any media) inside this and it gains a
// subtle CRT-television look on web: scanlines + edge vignette +
// gentle color/contrast boost so the picture reads as "that's
// playing on a screen, not a window pane". No-op on native — RN's
// View doesn't accept mix-blend-mode or CSS filters the same way.
//
// The user can toggle the look off in Settings → "CRT Screen Effect".
// We read the flag once at mount; flipping the toggle requires
// re-entering the screen. That matches the "set once, forget"
// pattern used elsewhere.

// The CRT look is reserved for long-form (cinematic) video — it shouldn't sit
// on short clips. Videos longer than this get the frame; shorter ones don't.
export const CRT_MIN_SECONDS = 600; // 10 minutes

// Duration-based gate for plain <video> sites (feed/profile/public cards) whose
// post duration isn't known up front. Seed it with any known duration; it also
// learns from the element's loadedmetadata. Returns { disabled, onLoadedMetadata }
// to spread onto a <video> + pass to <CrtFrame disabled={...}>. Unknown = CRT on.
export function useCrtDurationGate(knownSeconds?: number | null) {
  const [secs, setSecs] = useState<number | null>(
    typeof knownSeconds === 'number' && knownSeconds > 0 ? knownSeconds : null
  );
  const onLoadedMetadata = (e: any) => {
    const d = e?.currentTarget?.duration ?? e?.target?.duration;
    if (typeof d === 'number' && isFinite(d) && d > 0) setSecs(d);
  };
  const disabled = secs != null && secs > 0 && secs <= CRT_MIN_SECONDS;
  return { disabled, onLoadedMetadata };
}

export function useCrtEnabled() {
  // Default is ON — the brand identity is the CRT look. Users can
  // opt out via the Settings toggle.
  const [enabled, setEnabled] = useState(true);
  useEffect(() => {
    AsyncStorage.getItem('obi_crt_filter')
      .then(v => { if (v === 'false') setEnabled(false); })
      .catch(() => {});
  }, []);
  return enabled;
}

export interface CrtFrameProps {
  children: React.ReactNode;
  // Force-disable the effect for callers that absolutely don't want
  // it (e.g. previews inside the post composer). Off by default.
  disabled?: boolean;
  // Override the wrapper's own positioning. By default the frame
  // occupies the full size of its parent container (absoluteFillObject
  // when used inside a positioned ancestor, or block-level otherwise).
  style?: any;
}

export function CrtFrame({ children, disabled, style }: CrtFrameProps) {
  const enabled = useCrtEnabled();
  const active = !disabled && enabled && Platform.OS === 'web';

  if (!active) {
    // On web, mirror the active path's full-bleed sizing so turning the effect
    // OFF (e.g. on short videos) doesn't collapse the wrapper and leave the
    // container showing beneath the video. Native keeps its intrinsic sizing.
    const fill = Platform.OS === 'web' ? ({ width: '100%', height: '100%' } as any) : null;
    return <View style={[fill, style]}>{children}</View>;
  }

  // Web-only render path uses a real <div> so mix-blend-mode works.
  return (
    <div style={{ position: 'relative', width: '100%', height: '100%', ...(style || {}) } as any}>
      {/* The actual media — slightly punchier color so it reads
          like a CRT phosphor instead of a flat panel. The filter
          cascades to every child <video> / <img>. */}
      <div style={{
        position: 'absolute', inset: 0,
        filter: 'contrast(1.06) saturate(1.12) brightness(1.02)',
      } as any}>
        {children}
      </div>

      {/* Scanline + vignette overlay sits ABOVE the media. pointer-
          events: none so taps still pass through to the video for
          play/pause. mix-blend-mode multiply darkens the underlying
          pixels rather than painting opaque grey on top. */}
      <div style={{
        position: 'absolute', inset: 0,
        pointerEvents: 'none',
        background: `
          repeating-linear-gradient(
            to bottom,
            rgba(0,0,0,0.0) 0px,
            rgba(0,0,0,0.0) 2px,
            rgba(0,0,0,0.28) 3px,
            rgba(0,0,0,0.0) 4px
          ),
          radial-gradient(
            ellipse at center,
            rgba(0,0,0,0) 60%,
            rgba(0,0,0,0.42) 100%
          )
        `,
        mixBlendMode: 'multiply',
      } as any} />
    </div>
  );
}
