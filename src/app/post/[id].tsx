import { useEffect, useState } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { API_URL } from '@/config';
import { PostCard, Post } from '@/components/PostCard';
import { ObiHeader } from '@/components/obi-header';
import { BottomTabBar } from '@/components/BottomTabBar';
import { PublicDetailHeader } from '@/components/PublicDetailHeader';
import { GateScreen } from '@/components/GateScreen';

export default function PostDetail() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const { token, user, isLoading: authLoading } = useAuthStore();
  const [post, setPost] = useState<Post | null>(null);
  const [loading, setLoading] = useState(true);
  const [gated, setGated] = useState(false);
  const [gateReason, setGateReason] = useState<'obi_only' | 'followers' | null>(null);
  const [gateUsername, setGateUsername] = useState('');

  useEffect(() => {
    if (!id || authLoading) return;
    setGated(false);
    setPost(null);
    setLoading(true);
    const load = async () => {
      try {
        const headers: Record<string, string> = {};
        if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(`${API_URL}/api/posts/${id}/view`, { headers });
        const data = await res.json();
        if (res.ok) {
          if (data.gated) {
            setGated(true);
            setGateReason(data.reason);
            setGateUsername(data.username);
          } else {
            setPost(data.post);
          }
        }
      } catch (e) { console.error('Post load error:', e); }
      finally { setLoading(false); }
    };
    load();
  }, [id, token, authLoading]);

  const goBack = () => router.canGoBack() ? router.back() : router.replace(token ? '/(tabs)/feed' : '/public-feed');

  if (gated && !token) {
    return <GateScreen reason={gateReason} username={gateUsername} />;
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        {/* Logged-out visitors get the public header (no notification bell /
            profile menu) and no authed BottomTabBar — the tab bar's channels
            icon routed into /(tabs)/* and crashed the app for them. */}
        {token ? <ObiHeader showNotifications={true} /> : <PublicDetailHeader />}

        <View style={{ paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity onPress={goBack} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#444444', fontSize: 13 }}>Post</Text>
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color="#FFFFFF" />
          </View>

        ) : gated ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 12 }}>
            <Text style={{ color: '#333333', fontSize: 40 }}>🔒</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', textAlign: 'center' }}>Followers Only</Text>
            <Text style={{ color: '#444444', fontSize: 14, textAlign: 'center', lineHeight: 22 }}>
              This post is only visible to @{gateUsername}'s followers.
            </Text>
          </View>

        ) : !post ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 16 }}>Post not found</Text>
            <TouchableOpacity onPress={goBack}>
              <Text style={{ color: '#444444', fontSize: 14 }}>Go back</Text>
            </TouchableOpacity>
          </View>

        ) : (
          <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            <PostCard
              post={post}
              currentUsername={user?.username || ''}
              onDelete={() => router.replace('/(tabs)/feed')}
              linkToPost={false}
            />
            <View style={{ height: 40 }} />
          </ScrollView>
        )}

        {token ? <BottomTabBar /> : null}
      </Container>
    </SafeAreaView>
  );
}
