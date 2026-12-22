import { useEffect, useState } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { LOGO_URI } from '@/assets/logoData';
import { Container } from '@/components/container';
import { PostCard } from '@/components/PostCard';
import type { Post } from '@/components/PostCard';
import { BroadcastCard } from '@/components/BroadcastCard';
import { BroadcastSwipeViewer } from '@/components/BroadcastSwipeViewer';
import { BulletinSheet, BulletinIcon } from '@/components/BulletinSheet';
import { API_URL, mediaUri } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { AgeGate } from '@/components/AgeGate';

// Read-only public profile for the logged-out "browse" experience. It renders
// the SAME as the signed-in profile (real PostCards on Street, broadcast cards
// on Channels, a viewable Bulletin), served from the public endpoints so it
// only ever shows PUBLIC content. The only things a signed-in profile has that
// this doesn't: Follow, Message (DM), and obi_only/followers-only posts.

interface PublicProfile {
  id: string; username: string; display_name: string | null;
  avatar_url: string | null; bio: string | null;
  post_count: number; follower_count: number; following_count: number;
}
interface ProfilePost {
  id: string; caption: string | null; media_url: string | null;
  media_type: string; visibility: string; created_at: string;
  pinned?: boolean; like_count?: number; comment_count?: number;
  ownership_type?: string; crawler_enabled?: boolean;
}

function timeAgo(date: string) {
  const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export default function PublicProfile() {
  const { username } = useLocalSearchParams<{ username: string }>();
  const { accent } = useAccent();
  const { isFiltered } = useFilter();
  const [profile, setProfile] = useState<PublicProfile | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [showBulletin, setShowBulletin] = useState(false);

  useEffect(() => {
    if (!username) return;
    let alive = true;
    (async () => {
      try {
        const [pRes, postsRes] = await Promise.all([
          fetch(`${API_URL}/api/users/${username}/public`),
          fetch(`${API_URL}/api/posts/public/user/${username}?tab=all`),
        ]);
        if (!alive) return;
        if (!pRes.ok) { setNotFound(true); return; }
        const pData = await pRes.json();
        setProfile(pData.user);
        const postsData = await postsRes.json();
        if (postsData.posts) setPosts(postsData.posts);
      } catch (e) {
        if (alive) setNotFound(true);
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => { alive = false; };
  }, [username]);

  const header = profile && (
    <View>
      <View style={{ paddingHorizontal: 16, paddingTop: 24, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
        <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 16, marginBottom: 16 }}>
          <View style={{ width: 80, height: 80, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
            {profile.avatar_url
              ? <Image source={{ uri: mediaUri(profile.avatar_url) }} style={{ width: 80, height: 80 }} resizeMode="cover" />
              : <Text style={{ color: '#FFFFFF', fontSize: 32, fontWeight: '700' }}>{profile.username[0].toUpperCase()}</Text>}
          </View>
          <View style={{ flex: 1 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700' }} numberOfLines={1}>{profile.display_name || `@${profile.username}`}</Text>
            {profile.display_name && <Text style={{ color: '#666666', fontSize: 14 }}>@{profile.username}</Text>}
            <View style={{ flexDirection: 'row', gap: 20, marginTop: 12 }}>
              <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.post_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>Posts</Text></View>
              <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.follower_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>Followers</Text></View>
              <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.following_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>Following</Text></View>
            </View>
          </View>
        </View>
        {profile.bio ? (
          <Text style={{ color: '#888888', fontSize: 14, lineHeight: 20, marginBottom: 12 }}>
            {isFiltered ? filterText(profile.bio) : profile.bio}
          </Text>
        ) : null}
        {/* Public viewers can't Follow or DM — those route to sign-up — but the
            Bulletin is fully viewable, matching the signed-in profile. */}
        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TouchableOpacity
            style={{ flex: 1, paddingVertical: 12, alignItems: 'center', backgroundColor: accent }}
            onPress={() => router.push('/(auth)/signup')}
            activeOpacity={0.85}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Sign up to follow</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12 }}
            onPress={() => setShowBulletin(true)}
          >
            <BulletinIcon color="#FFFFFF" size={14} />
            <Text style={{ color: '#FFFFFF', fontSize: 12 }}>Bulletin</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );

  // Fullscreen swipe viewer over this creator's public broadcasts —
  // logged-out playback works for public videos (BroadcastPlayer without a
  // token) and public album tracks (AlbumPager's public-tracks fallback).
  const broadcasts = posts.filter(p => p.is_channels);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const openViewer = (post: Post) => {
    const i = broadcasts.findIndex(b => b.id === post.id);
    setViewerIndex(i >= 0 ? i : 0);
    try {
      if (typeof document !== 'undefined' && document.documentElement.requestFullscreen && !document.fullscreenElement) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } catch {}
  };
  const closeViewer = () => {
    setViewerIndex(null);
    try {
      if (typeof document !== 'undefined' && document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      }
    } catch {}
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <AgeGate />
      <Container>
        {/* Header — back + logo + sign in / join, matching public-feed. */}
        <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <TouchableOpacity onPress={() => router.canGoBack() ? router.back() : router.replace('/public-feed')} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: '#888888', fontSize: 22 }}>‹</Text>
            </TouchableOpacity>
            <Image source={{ uri: LOGO_URI }} style={{ width: 64, height: 26 }} resizeMode="contain" />
          </View>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1, borderColor: '#2A2A2A' }} onPress={() => router.push('/(auth)/signin')}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Sign In</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: accent }} onPress={() => router.push('/(auth)/signup')}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Join</Text>
            </TouchableOpacity>
          </View>
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color={accent} /></View>
        ) : notFound || !profile ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 40, gap: 8 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Profile not available</Text>
            <Text style={{ color: '#555555', fontSize: 13, textAlign: 'center' }}>
              This account is private or doesn't exist.
            </Text>
          </View>
        ) : (
          <FlatList
            data={posts}
            keyExtractor={item => item.id}
            renderItem={({ item }) =>
              item.is_channels
                ? <BroadcastCard post={item} onExpand={() => openViewer(item)} />
                : <PostCard post={item} currentUsername="" onDelete={() => {}} />
            }
            showsVerticalScrollIndicator={false}
            ListHeaderComponent={header || null}
            ListEmptyComponent={
              <View style={{ padding: 40, alignItems: 'center' }}>
                <Text style={{ color: '#444444', fontSize: 13 }}>No public posts yet</Text>
              </View>
            }
          />
        )}
      </Container>
      {viewerIndex !== null && broadcasts.length > 0 && (
        <BroadcastSwipeViewer
          posts={broadcasts}
          startIndex={viewerIndex}
          onClose={closeViewer}
          onOpenChannels={() => { closeViewer(); router.push('/(auth)/signup' as any); }}
        />
      )}
      {showBulletin && profile && (
        <BulletinSheet
          visible={showBulletin}
          onClose={() => setShowBulletin(false)}
          username={profile.username}
          currentUsername=""
          token=""
        />
      )}
    </SafeAreaView>
  );
}
