import { useEffect } from 'react';
import { View, TouchableOpacity, ViewStyle } from 'react-native';
import { Text } from '@/components/translatable-text';
import { router } from 'expo-router';
import { useLiveStore } from '@/stores/live';
import { useAccent } from '@/contexts/accent-context';

// A small red "LIVE" pill shown next to a username anywhere the given user is
// currently broadcasting. Tapping it jumps straight to their live page.
// Renders nothing when the user isn't live (so it's safe to drop in anywhere).
export function LivePill({ username, style }: { username?: string | null; style?: ViewStyle }) {
  const liveByUsername = useLiveStore((s) => s.liveByUsername);
  const { accent } = useAccent();
  useEffect(() => { useLiveStore.getState().start(); }, []);

  const postId = username ? liveByUsername[username] : undefined;
  if (!postId) return null;

  return (
    <TouchableOpacity
      onPress={(e: any) => { e?.stopPropagation?.(); router.push(`/live/${postId}` as any); }}
      style={[{
        flexDirection: 'row', alignItems: 'center', gap: 4,
        backgroundColor: accent, paddingHorizontal: 6, paddingVertical: 2, borderRadius: 4,
      }, style]}
      hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
    >
      <View style={{ width: 5, height: 5, borderRadius: 3, backgroundColor: '#FFFFFF' }} />
      <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>LIVE</Text>
    </TouchableOpacity>
  );
}
