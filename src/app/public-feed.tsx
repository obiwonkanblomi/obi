import { useEffect, useState, useCallback } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { LOGO_URI } from '@/assets/logoData';
import { Container } from '@/components/container';
import { API_URL, mediaUri } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { useAuthStore } from '@/stores/auth';
import VideoFeed from '@/app/(tabs)/video';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { VisibilityBadge, PostBadge, timeAgo } from '@/components/PostCard';
import { StreetIcon, ExploreIcon, ChannelsIcon, GamesIcon, TrophyIcon } from '@/components/nav-icons';
import { LeaderboardModal } from '@/app/games';
import { AgeGate } from '@/components/AgeGate';

type Tab = 'street' | 'explore' | 'channels' | 'games';

interface PublicPost {
  id: string; caption: string | null; media_url: string | null;
  media_type: string; fingerprint: string; crawler_enabled: boolean;
  ownership_type: string; created_at: string; visibility: string;
  username: string; display_name: string | null; avatar_url: string | null;
  like_count: number; comment_count: number;
}

interface PublicUser {
  id: string; username: string; display_name: string | null;
  avatar_url: string | null; bio: string | null;
  post_count: number; follower_count: number;
}


function SignInPrompt({ label = 'Sign in to interact' }: { label?: string }) {
  const { accent } = useAccent();
  return (
    <TouchableOpacity onPress={() => router.push('/(auth)/signin')}>
      <Text style={{ color: accent, fontSize: 12 }}>{label}</Text>
    </TouchableOpacity>
  );
}

function PublicPostCard({ post }: { post: PublicPost }) {
  const imageUrl = post.media_url ? `${API_URL}${post.media_url}` : null;
  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: '#1A1A1A', paddingVertical: 16 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, paddingHorizontal: 16 }}>
        {/* Tapping the author (avatar or handle) opens their read-only
            public profile — logged-out visitors get the /u/ route (the
            signed-in /user/ route renders "user not found" without a
            session). */}
        <TouchableOpacity
          style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}
          onPress={() => router.push(`/u/${post.username}` as any)}
          activeOpacity={0.7}
        >
          <View style={{ width: 36, height: 36, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center' }}>
            {post.avatar_url
              ? <Image source={{ uri: mediaUri(post.avatar_url) }} style={{ width: 36, height: 36 }} />
              : <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>{post.username[0].toUpperCase()}</Text>
            }
          </View>
          <View>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{post.username}</Text>
            <Text style={{ color: '#444444', fontSize: 12 }}>{timeAgo(post.created_at)}</Text>
          </View>
        </TouchableOpacity>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <VisibilityBadge visibility={post.visibility} />
          <PostBadge ownershipType={post.ownership_type} crawlerEnabled={post.crawler_enabled} />
        </View>
      </View>

      {imageUrl && post.media_type !== 'video' && (
        <View style={{ marginHorizontal: 16, marginBottom: 12, aspectRatio: 1, overflow: 'hidden', backgroundColor: '#141414' }}>
          <Image source={{ uri: imageUrl }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
        </View>
      )}
      {imageUrl && post.media_type === 'video' && typeof window !== 'undefined' && (
        <View style={{ marginHorizontal: 16, marginBottom: 12, aspectRatio: 16/9, overflow: 'hidden', backgroundColor: '#000' }}>
          <video src={imageUrl} style={{ width: '100%', height: '100%', objectFit: 'contain' }} controls playsInline preload="metadata" />
        </View>
      )}

      {post.caption ? (
        <Text style={{ color: '#FFFFFF', fontSize: 16, lineHeight: 24, paddingHorizontal: 16, marginBottom: 12 }}>{post.caption}</Text>
      ) : <View style={{ marginBottom: 12 }} />}

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 20, paddingHorizontal: 16 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={{ fontSize: 16, color: '#FFFFFF' }}>♡</Text>
          <Text style={{ color: '#666666', fontSize: 14 }}>{post.like_count}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={{ color: '#666666', fontSize: 14 }}>◻ {post.comment_count}</Text>
        </View>
        <View style={{ flex: 1 }} />
        <SignInPrompt />
      </View>
    </View>
  );
}

function PublicChannelCard({ post }: { post: PublicPost }) {
  const imageUrl = post.media_url ? `${API_URL}${post.media_url}` : null;
  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: '#1A1A1A', paddingVertical: 16 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 16, marginBottom: 10 }}>
        <View style={{ width: 28, height: 28, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>{post.username[0].toUpperCase()}</Text>
        </View>
        <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }}>@{post.username}</Text>
        <Text style={{ color: '#444444', fontSize: 12 }}>{timeAgo(post.created_at)}</Text>
      </View>
      {imageUrl && post.media_type === 'video' && typeof window !== 'undefined' && (
        <View style={{ marginHorizontal: 16, marginBottom: 10, aspectRatio: 16/9, overflow: 'hidden', backgroundColor: '#000' }}>
          <video src={imageUrl} style={{ width: '100%', height: '100%', objectFit: 'contain' }} controls playsInline preload="metadata" />
        </View>
      )}
      {imageUrl && post.media_type === 'album' && (
        <View style={{ marginHorizontal: 16, marginBottom: 10, aspectRatio: 1, overflow: 'hidden', backgroundColor: '#141414' }}>
          <Image source={{ uri: imageUrl }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
        </View>
      )}
      {post.caption && (
        <Text style={{ color: '#CCCCCC', fontSize: 14, lineHeight: 20, paddingHorizontal: 16, marginBottom: 8 }}>{post.caption}</Text>
      )}
      <View style={{ paddingHorizontal: 16 }}>
        <SignInPrompt label="Sign in to follow this channel" />
      </View>
    </View>
  );
}

function PublicUserCard({ user }: { user: PublicUser }) {
  const { isFiltered } = useFilter();
  // Tapping a user opens their read-only public profile (public posts
  // only, no follow). There's no Follow button here — a logged-out
  // visitor can't follow anyone; the profile carries the sign-up prompt.
  return (
    <TouchableOpacity
      style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
      onPress={() => router.push(`/u/${user.username}` as any)}
      activeOpacity={0.7}
    >
      <View style={{ width: 44, height: 44, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginRight: 12 }}>
        {user.avatar_url
          ? <Image source={{ uri: mediaUri(user.avatar_url) }} style={{ width: 44, height: 44 }} resizeMode="cover" />
          : <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{user.username[0].toUpperCase()}</Text>
        }
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>{user.display_name || `@${user.username}`}</Text>
        {user.display_name && <Text style={{ color: '#666666', fontSize: 12 }}>@{user.username}</Text>}
        {user.bio && <Text style={{ color: '#666666', fontSize: 12, marginTop: 2 }} numberOfLines={1}>{isFiltered ? filterText(user.bio) : user.bio}</Text>}
        <View style={{ flexDirection: 'row', gap: 12, marginTop: 4 }}>
          <Text style={{ color: '#444444', fontSize: 12 }}>{user.follower_count} followers</Text>
          <Text style={{ color: '#444444', fontSize: 12 }}>{user.post_count} posts</Text>
        </View>
      </View>
      <Text style={{ color: '#444444', fontSize: 20 }}>›</Text>
    </TouchableOpacity>
  );
}

function StreetTab() {
  const [posts, setPosts] = useState<PublicPost[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    fetch(`${API_URL}/api/posts/public-feed`)
      .then(r => r.json()).then(d => { if (d.posts) setPosts(d.posts); })
      .catch(e => console.error(e)).finally(() => setLoading(false));
  }, []);
  if (loading) return <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#FFFFFF" /></View>;
  return (
    <FlatList
      data={posts}
      keyExtractor={item => item.id}
      renderItem={({ item }) => <PublicPostCard post={item} />}
      showsVerticalScrollIndicator={false}
      ListEmptyComponent={<View style={{ padding: 40, alignItems: 'center' }}><Text style={{ color: '#444444' }}>No public posts yet</Text></View>}
      ListFooterComponent={<StreetFooter />}
    />
  );
}

// Street shows ONLY public posts (the endpoint filters to visibility=
// 'public'), so rather than block-cards we close the feed with a single
// nudge toward signing up to see everything else.
function StreetFooter() {
  const { accent } = useAccent();
  return (
    <View style={{ padding: 32, alignItems: 'center', gap: 14 }}>
      <Text style={{ color: '#888888', fontSize: 15, fontWeight: '600', textAlign: 'center' }}>
        Want to see more?
      </Text>
      <TouchableOpacity
        style={{ backgroundColor: accent, paddingVertical: 14, paddingHorizontal: 44 }}
        onPress={() => router.push('/(auth)/signup')}
        activeOpacity={0.85}
      >
        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>Sign up!</Text>
      </TouchableOpacity>
      <View style={{ height: 12 }} />
    </View>
  );
}

function ExploreTab() {
  const [users, setUsers] = useState<PublicUser[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);

  const loadSuggested = useCallback(() => {
    setLoading(true);
    fetch(`${API_URL}/api/users/public-explore`)
      .then(r => r.json()).then(d => { if (d.users) setUsers(d.users); })
      .catch(e => console.error(e)).finally(() => setLoading(false));
  }, []);

  useEffect(() => { loadSuggested(); }, [loadSuggested]);

  const handleSearch = useCallback(async (text: string) => {
    setSearch(text);
    if (text.trim().length < 2) { loadSuggested(); return; }
    setSearching(true);
    try {
      const r = await fetch(`${API_URL}/api/users/public-explore?q=${encodeURIComponent(text)}`);
      const d = await r.json();
      if (d.users) setUsers(d.users);
    } catch {} finally { setSearching(false); }
  }, [loadSuggested]);

  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
        <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8 }}>
          <Text style={{ color: '#444444' }}>🔍</Text>
          <TextInput
            style={{ flex: 1, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
            placeholder="Search people..."
            placeholderTextColor="#444444"
            value={search}
            onChangeText={handleSearch}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {search.length > 0 && (
            <TouchableOpacity onPress={() => { setSearch(''); loadSuggested(); }}>
              <Text style={{ color: '#666666' }}>✕</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>
      {loading || searching ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color="#FFFFFF" /></View>
      ) : (
        <FlatList
          data={users}
          keyExtractor={item => item.id}
          renderItem={({ item }) => <PublicUserCard user={item} />}
          showsVerticalScrollIndicator={false}
          ListEmptyComponent={<View style={{ padding: 40, alignItems: 'center' }}><Text style={{ color: '#444444' }}>No users found</Text></View>}
          ListFooterComponent={<JoinFooter />}
        />
      )}
    </View>
  );
}


// Signed-out channels — renders the EXACT same channels engine as the
// signed-in tab (VideoFeed) in publicMode: vertical = channels (one per
// creator), horizontal swipe = that creator's broadcasts, full remote +
// guide. Public broadcasts play; obi_only/followers ones show a sign-up
// teaser; every interaction routes to sign-up.
function ChannelsTab() {
  return <VideoFeed publicMode />;
}

// Signed-out Games — the Obi arcade (browser-playable Doom games). Public
// /api/arcade list; tapping a game opens the player in a new tab. Runs great
// on desktop; mobile is still being worked out (noted on the header).
function GamesTab() {
  const { accent } = useAccent();
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  const [games, setGames] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [boardGame, setBoardGame] = useState<any>(null);
  useEffect(() => {
    let alive = true;
    fetch(`${API_URL}/api/arcade`)
      .then(r => r.json())
      .then(d => { if (alive) setGames(d.games || []); })
      .catch(() => {})
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, []);
  const play = async (g: any) => {
    if (typeof window === 'undefined' || !window.open) { router.push('/games' as any); return; }
    const w = window.open('', '_blank');       // sync open so it isn't popup-blocked
    let url = g.playUrl || `https://live-origin.obi.lat/play/?g=${g.id}`;
    if (token) {                                // signed-in → attribute scores to the username
      try {
        const r = await fetch(`${API_URL}/api/arcade/${g.id}/score-token`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        const d = await r.json();
        if (d.token) { url += (url.includes('?') ? '&' : '?') + 'st=' + encodeURIComponent(d.token) + ((user as any)?.username ? '&un=' + encodeURIComponent((user as any).username) : ''); }
      } catch (_) {}
    }
    if (w) w.location.href = url; else window.open(url, '_blank');
  };
  if (loading) {
    return <View style={{ padding: 48, alignItems: 'center' }}><ActivityIndicator color={accent} /></View>;
  }
  return (
    <>
    <FlatList
      data={games}
      keyExtractor={(g) => g.id}
      numColumns={2}
      ListHeaderComponent={
        <View style={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 8 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700' }}>Obi Games</Text>
          <Text style={{ color: '#666666', fontSize: 12, marginTop: 4, lineHeight: 17 }}>
            Play Obi's games right in your browser — no install, no account. Best on desktop for now.
          </Text>
        </View>
      }
      renderItem={({ item }) => (
        <TouchableOpacity
          style={{ flex: 1, margin: 8, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A' }}
          onPress={() => play(item)}
          activeOpacity={0.85}
        >
          <View style={{ aspectRatio: 16 / 9, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center' }}>
            {item.coverUrl
              ? <Image source={{ uri: mediaUri(item.coverUrl) }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
              : <GamesIcon color="#33465e" size={40} />}
            <TouchableOpacity onPress={() => setBoardGame(item)}
              style={{ position: 'absolute', right: 8, top: 8, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 16, paddingHorizontal: 9, paddingVertical: 5, borderWidth: 1, borderColor: '#3a4658' }}>
              <TrophyIcon color={accent} size={15} />
            </TouchableOpacity>
          </View>
          <View style={{ padding: 10 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }} numberOfLines={1}>{item.title}</Text>
            <Text style={{ color: '#666666', fontSize: 11, marginTop: 2 }} numberOfLines={1}>
              @{item.creator?.username || 'obi'} · {item.playCount || 0} plays
            </Text>
          </View>
        </TouchableOpacity>
      )}
      ListEmptyComponent={<View style={{ padding: 48, alignItems: 'center' }}><Text style={{ color: '#444444', fontSize: 13 }}>No games yet.</Text></View>}
      contentContainerStyle={{ paddingBottom: 24 }}
    />
    {boardGame && <LeaderboardModal game={boardGame} accent={accent} onClose={() => setBoardGame(null)} />}
    </>
  );
}

function JoinFooter() {
  const { accent } = useAccent();
  return (
    <View style={{ padding: 32, alignItems: 'center', gap: 12 }}>
      <Text style={{ color: '#444444', fontSize: 13, textAlign: 'center' }}>
        Join Obi to like, comment, follow, and post your own content.
      </Text>
      <TouchableOpacity style={{ backgroundColor: accent, paddingVertical: 12, paddingHorizontal: 32 }} onPress={() => router.push('/(auth)/signup')}>
        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Create Account</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={() => router.push('/(auth)/signin')}>
        <Text style={{ color: '#555555', fontSize: 13 }}>Already have an account? Sign in</Text>
      </TouchableOpacity>
      <View style={{ height: 20 }} />
    </View>
  );
}

export function BrowseScreen({ initialTab = 'street' }: { initialTab?: Tab }) {
  const { accent } = useAccent();
  const [activeTab, setActiveTab] = useState<Tab>(initialTab);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <AgeGate />
      <Container>
        <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <Image source={{ uri: LOGO_URI }} style={{ width: 80, height: 32 }} resizeMode="contain" />
          <View style={{ flexDirection: 'row', gap: 8 }}>
            <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, borderWidth: 1, borderColor: '#2A2A2A' }} onPress={() => router.push('/(auth)/signin')}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Sign In</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: accent }} onPress={() => router.push('/(auth)/signup')}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Join</Text>
            </TouchableOpacity>
          </View>
        </View>

        <View style={{ flex: 1 }}>
          {activeTab === 'street' && <StreetTab />}
          {activeTab === 'explore' && <ExploreTab />}
          {activeTab === 'channels' && <ChannelsTab />}
          {activeTab === 'games' && <GamesTab />}
        </View>

        <View style={{ backgroundColor: '#0A0A0A', borderTopColor: '#2A2A2A', borderTopWidth: 1, height: 64, paddingBottom: 8, paddingTop: 8, flexDirection: 'row', alignItems: 'center' }}>
          <TouchableOpacity style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }} onPress={() => setActiveTab('street')}>
            <View style={{ alignItems: 'center' }}>
              <StreetIcon focused={activeTab === 'street'} />
              {activeTab === 'street' && <View style={{ width: 4, height: 4, backgroundColor: accent, marginTop: 3 }} />}
            </View>
          </TouchableOpacity>
          <TouchableOpacity style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }} onPress={() => setActiveTab('explore')}>
            <View style={{ alignItems: 'center' }}>
              <ExploreIcon focused={activeTab === 'explore'} />
              {activeTab === 'explore' && <View style={{ width: 4, height: 4, backgroundColor: accent, marginTop: 3 }} />}
            </View>
          </TouchableOpacity>
          <TouchableOpacity style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }} onPress={() => setActiveTab('channels')}>
            <View style={{ alignItems: 'center' }}>
              <ChannelsIcon focused={activeTab === 'channels'} />
              {activeTab === 'channels' && <View style={{ width: 4, height: 4, backgroundColor: accent, marginTop: 3 }} />}
            </View>
          </TouchableOpacity>
          <TouchableOpacity style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }} onPress={() => setActiveTab('games')}>
            <View style={{ alignItems: 'center' }}>
              <GamesIcon focused={activeTab === 'games'} />
              {activeTab === 'games' && <View style={{ width: 4, height: 4, backgroundColor: accent, marginTop: 3 }} />}
            </View>
          </TouchableOpacity>
        </View>
      </Container>
    </SafeAreaView>
  );
}

// Route default: Browse starting on the Street tab.
export default function PublicFeed() { return <BrowseScreen initialTab="street" />; }
