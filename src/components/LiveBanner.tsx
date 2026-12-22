import { useEffect } from 'react';
import { View, TouchableOpacity } from 'react-native';
import { Text } from '@/components/translatable-text';
import { router } from 'expo-router';
import { useLiveStore } from '@/stores/live';
import { useAccent } from '@/contexts/accent-context';

// A self-contained "LIVE NOW" banner for the channel/TV player. Renders nothing
// unless the given creator is currently live-streaming; when they are, it floats
// a tappable card over the player that jumps straight to their live page.
// Self-contained (subscribes to the live store + renders null off-air) so it's
// safe to drop into the heavy video-tab render without adding hooks there.
export function LiveBanner({ username, hidden }: { username?: string | null; hidden?: boolean }) {
  const liveByUsername = useLiveStore((s) => s.liveByUsername);
  const { accent } = useAccent();
  useEffect(() => { useLiveStore.getState().start(); }, []);

  const postId = username ? liveByUsername[username] : undefined;
  if (!postId || hidden) return null;

  return (
    <View
      style={{ position: 'absolute', bottom: 110, left: 0, right: 0, alignItems: 'center', zIndex: 60 } as any}
      pointerEvents="box-none"
    >
      <TouchableOpacity
        onPress={(e: any) => { e?.stopPropagation?.(); router.push(`/live/${postId}` as any); }}
        activeOpacity={0.85}
        hitSlop={{ top: 22, bottom: 22, left: 30, right: 30 }}
        style={{
          flexDirection: 'row', alignItems: 'center', gap: 8,
          backgroundColor: accent, paddingHorizontal: 12, paddingVertical: 7, borderRadius: 6,
          shadowColor: '#000', shadowOpacity: 0.4, shadowRadius: 6, shadowOffset: { width: 0, height: 2 },
        }}
      >
        <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: '#FFFFFF' }} />
        <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800', letterSpacing: 0.5 }}>LIVE NOW</Text>
        <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600', opacity: 0.9 }}>· Tap to watch ▶</Text>
      </TouchableOpacity>
    </View>
  );
}
