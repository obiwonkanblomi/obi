import React, { useCallback, useRef, useState } from 'react';
import { View, ActivityIndicator } from 'react-native';

// Pattern for "I tapped a button and now I'm waiting for something
// to happen". Many actions in the app — opening the Guide overlay,
// loading the channel-lineup editor, follow/unfollow — have a real
// delay between tap and visible result. Without an indicator users
// can't tell whether their tap registered.
//
// Two pieces:
//   * useAsyncPress(handler) — wraps any async (or sync) onPress
//     handler and returns { onPress, busy }. Re-entrant taps are
//     dropped while busy. A short minimum-busy duration (default
//     250ms) prevents flicker when the underlying action is
//     effectively instant.
//   * <BusyOverlay busy={...}> — paints a rotating spinner over its
//     children when busy, dims the children to 0.35 opacity. Pure
//     visual; doesn't intercept events.

export interface UseAsyncPressOpts {
  /** Hold the busy state at least this long even if the handler is
   *  synchronous. Prevents flicker when the action is instant.
   *  Default 250ms. Set to 0 to disable. */
  minDuration?: number;
}

export function useAsyncPress(
  handler: () => any | Promise<any>,
  opts?: UseAsyncPressOpts,
): { onPress: () => Promise<void>; busy: boolean } {
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const minDuration = opts?.minDuration ?? 250;

  const onPress = useCallback(async () => {
    if (busyRef.current) return; // drop re-entrant taps
    busyRef.current = true;
    setBusy(true);
    const start = Date.now();
    try {
      await handler();
    } finally {
      const elapsed = Date.now() - start;
      const remaining = minDuration - elapsed;
      if (remaining > 0) {
        setTimeout(() => {
          busyRef.current = false;
          setBusy(false);
        }, remaining);
      } else {
        busyRef.current = false;
        setBusy(false);
      }
    }
  }, [handler, minDuration]);

  return { onPress, busy };
}

export interface BusyOverlayProps {
  busy: boolean;
  children: React.ReactNode;
  /** Color of the spinner — match the busy button's foreground for
   *  contrast against its background. Defaults to white. */
  color?: string;
  /** Tighten the dimming if the original content is already faint
   *  (e.g. a subtle outlined button) so it doesn't disappear when
   *  the spinner overlays it. */
  dimmedOpacity?: number;
}

export function BusyOverlay({ busy, children, color = '#FFFFFF', dimmedOpacity: _dimmedOpacity = 0.35 }: BusyOverlayProps) {
  // IMPORTANT: do NOT wrap the children in an extra <View>. On RN
  // Web, wrapping a TouchableOpacity in an additional View around it
  // (especially with an opacity style) can subtly shift the touch
  // target — the user reported "I see the button activate but
  // nothing happens unless I press a specific spot", which is the
  // classic symptom of a wrapper changing the effective hit area.
  // Render children directly; overlay the spinner with
  // pointerEvents: none so taps still pass through to the button.
  return (
    <View style={{ position: 'relative' }}>
      {children}
      {busy && (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
            alignItems: 'center', justifyContent: 'center',
            backgroundColor: 'rgba(0,0,0,0.35)', // mild scrim instead of opacity dim
          }}
        >
          <ActivityIndicator size="small" color={color} />
        </View>
      )}
    </View>
  );
}
