// Floating background-upload indicator. Mounted at the root so it
// stays visible no matter what tab the user navigates to during an
// upload. Renders a small circular progress ring in the top-right
// corner; tapping the ring's "x" cancels the in-flight upload.

import { useEffect } from 'react';
import { View, TouchableOpacity, Platform, Alert } from 'react-native';
import { Text } from '@/components/translatable-text';
import Svg, { Circle } from 'react-native-svg';
import { useUploadStore } from '@/stores/upload';
import { useAccent } from '@/contexts/accent-context';

const RING_SIZE = 40;
const STROKE = 3;
const RADIUS = (RING_SIZE - STROKE) / 2;
const CIRC = 2 * Math.PI * RADIUS;

export function UploadIndicator() {
  const { accent } = useAccent();
  const tasks = useUploadStore(s => s.tasks);
  const dismiss = useUploadStore(s => s.dismissTask);
  const cancel = useUploadStore(s => s.cancelTask);

  // Block accidental reloads while an XHR upload is in flight. On
  // web, pull-to-refresh, language switches, the header's refresh
  // gesture, and F5 all call window.location.reload() — which would
  // tear down the JS context and abort the upload mid-stream.
  const hasInflight = tasks.some(t =>
    t.status === 'queued' || t.status === 'uploading' || t.status === 'posting'
  );
  useEffect(() => {
    if (Platform.OS !== 'web' || !hasInflight) return;
    const handler = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handler);
    return () => window.removeEventListener('beforeunload', handler);
  }, [hasInflight]);

  // We show the most recent in-flight task. If multiple are running
  // simultaneously (rare — usually 1) we stack them vertically.
  const visible = tasks;
  if (!visible.length) return null;

  return (
    <View
      pointerEvents="box-none"
      style={{ position: 'absolute', top: 56, right: 12, zIndex: 9999, gap: 8 }}
    >
      {visible.map(t => {
        const pct = Math.round(t.progress * 100);
        const offset = CIRC * (1 - t.progress);
        const isError = t.status === 'error';
        const isDone = t.status === 'done';
        const isPosting = t.status === 'posting';
        const color = isError ? '#FF6B35' : (isDone ? '#3DDC97' : accent);
        return (
          <TouchableOpacity
            key={t.id}
            activeOpacity={0.85}
            onPress={() => {
              if (isError) {
                // Surface the failure reason — particularly the
                // WiFighter pre-upload rejection ("This appears to be
                // a re-upload of @creator's protected work …") that
                // would otherwise vanish behind the small ring.
                const msg = t.error || 'Upload failed';
                if (Platform.OS === 'web' && typeof window !== 'undefined') {
                  window.alert(msg);
                } else {
                  Alert.alert('Upload failed', msg);
                }
                dismiss(t.id);
              } else if (isDone) {
                dismiss(t.id);
              } else {
                cancel(t.id);
              }
            }}
            style={{
              width: RING_SIZE, height: RING_SIZE,
              alignItems: 'center', justifyContent: 'center',
              backgroundColor: 'rgba(10,10,10,0.85)',
              borderRadius: RING_SIZE / 2,
            }}
          >
            <Svg width={RING_SIZE} height={RING_SIZE} style={{ position: 'absolute' }}>
              {/* Track */}
              <Circle
                cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RADIUS}
                stroke="#2A2A2A" strokeWidth={STROKE} fill="none"
              />
              {/* Progress */}
              <Circle
                cx={RING_SIZE / 2} cy={RING_SIZE / 2} r={RADIUS}
                stroke={color} strokeWidth={STROKE} fill="none"
                strokeDasharray={`${CIRC} ${CIRC}`}
                strokeDashoffset={offset}
                strokeLinecap="round"
                transform={`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`}
              />
            </Svg>
            <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '700' }}>
              {isError ? '!' : isDone ? '✓' : isPosting ? '…' : `${pct}`}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}
