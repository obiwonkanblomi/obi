import { View, TouchableOpacity } from 'react-native';
import { router } from 'expo-router';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { LOGO_URI } from '@/assets/logoData';
import { useAccent } from '@/contexts/accent-context';

// Header for publicly-viewable detail screens (post / broadcast) shown when
// the viewer is LOGGED OUT. Replaces the authenticated ObiHeader so a visitor
// never sees signed-in chrome (notification bell, profile menu) — and, more
// importantly, is paired with hiding the authed BottomTabBar, whose channels
// icon routes into /(tabs)/* and crashed the app for logged-out users.
// Matches the header on the public profile (u/[username]) and public-feed.
export function PublicDetailHeader() {
  const { accent } = useAccent();
  return (
    <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
      <Image source={{ uri: LOGO_URI }} style={{ width: 64, height: 26 }} resizeMode="contain" />
      <View style={{ flexDirection: 'row', gap: 8 }}>
        <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1, borderColor: '#2A2A2A' }} onPress={() => router.push('/(auth)/signin' as any)}>
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Sign In</Text>
        </TouchableOpacity>
        <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: accent }} onPress={() => router.push('/(auth)/signup' as any)}>
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Join</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}
