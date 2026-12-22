import { useEffect } from 'react';
import { View, Text, TouchableOpacity } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { AdamMind } from '@/components/AdamMind';

// Adam's mission control also lives inside the Lab (Lab → "🌱 Mind"). This
// standalone /mind route is kept for direct/bookmarked access (it was /adam until
// 2026-09-05, when /adam became his chat app); it renders the
// same shared component.
export default function AdamControl() {
  const { user } = useAuthStore();
  useEffect(() => { if (user && !user.is_admin) router.replace('/' as any); }, [user]);
  if (!user) return <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }} />;
  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#242424' }}>
        <TouchableOpacity onPress={() => router.back()}><Text style={{ color: '#8A8A8A', fontSize: 22 }}>‹</Text></TouchableOpacity>
        <Text style={{ fontSize: 20 }}>🌱</Text>
        <Text style={{ color: '#F2F2F2', fontSize: 17, fontWeight: '800' }}>Adam · Mission Control</Text>
      </View>
      <AdamMind />
    </SafeAreaView>
  );
}
