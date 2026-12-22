import { useState, useCallback, useEffect, useRef } from "react";
import { View, FlatList, RefreshControl, TouchableOpacity } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { useUploadStore } from '@/stores/upload';
import { t, useUiLanguage } from '@/lib/i18n';
import { ObiHeader } from '@/components/obi-header';
import { Container } from '@/components/container';
import { PostCard } from '@/components/PostCard';
import { BroadcastCard } from '@/components/BroadcastCard';
import { BroadcastSwipeViewer } from '@/components/BroadcastSwipeViewer';
import type { Post } from '@/components/PostCard';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { useVideoStore } from '@/stores/videoStore';
import { useActivityStore } from '@/stores/activity';
import { getCached, setCached } from '@/lib/data-cache';

type StreetType = 'main' | 'private';

// One shuffle seed per JS instance — hard-reloading the app (via the
// header pull-down) gets a fresh module load and therefore a brand-new
// seed, which reshuffles both Main and Private street. Tab navigation
// re-uses the same seed so going Profile → Feed doesn't scramble the
// order while you're browsing.
const SHUFFLE_SEED = Math.floor(Math.random() * 2147483647);

export default function Feed() {
  const { user, token } = useAuthStore();
  const { accent } = useAccent();
  useUiLanguage();
  const { setTargetVideoId, setTargetSlot } = useVideoStore();
  const streetMainDot = useActivityStore(s => s.streetMain);
  const streetPrivateDot = useActivityStore(s => s.streetPrivate);
  const clearStreet = useActivityStore(s => s.clearStreet);
  const [activeStreet, setActiveStreet] = useState<StreetType>('main');
  const [mainPosts, setMainPosts]       = useState<Post[]>([]);
  const [privatePosts, setPrivatePosts] = useState<Post[]>([]);
  const [loading, setLoading]           = useState(true);
  const [refreshing, setRefreshing]     = useState(false);
  // served_at from each street's last load (posted back when we leave, so only
  // posts that existed at load time get marked seen) + which streets the user
  // actually looked at this visit (Main is on screen by default).
  const servedAtRef = useRef<{ main?: string; private?: string }>({});
  const viewedRef   = useRef<Set<StreetType>>(new Set());
  const hydratedRef = useRef(false);

  // Warm start: paint the last-known feed instantly from the cache while
  // the network revalidates underneath. Keyed per user so account
  // switches never bleed.
  const cacheKey = `feed_${user?.username}`;
  useEffect(() => {
    let cancelled = false;
    getCached<{ main: Post[]; private: Post[] }>(cacheKey).then(hit => {
      if (cancelled || !hit || hydratedRef.current) return;
      if (hit.main?.length || hit.private?.length) {
        setMainPosts(hit.main || []);
        setPrivatePosts(hit.private || []);
        setLoading(false);
      }
    });
    return () => { cancelled = true; };
  }, [cacheKey]);

  const loadFeed = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const [mainRes, privateRes] = await Promise.all([
        fetch(`${API_URL}/api/posts/feed?street=main&seed=${SHUFFLE_SEED}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch(`${API_URL}/api/posts/feed?street=private&seed=${SHUFFLE_SEED}`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);
      const [mainData, privateData] = await Promise.all([mainRes.json(), privateRes.json()]);
      if (mainRes.ok)    { setMainPosts(mainData.posts || []); servedAtRef.current.main = mainData.served_at; hydratedRef.current = true; }
      if (privateRes.ok) { setPrivatePosts(privateData.posts || []); servedAtRef.current.private = privateData.served_at; }
      if (mainRes.ok && privateRes.ok) {
        setCached(cacheKey, { main: mainData.posts || [], private: privateData.posts || [] });
      }
    } catch (error) {
      console.error('Feed load error:', error);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [token, cacheKey]);

  // Tell the server which streets the user saw, advancing their "last seen"
  // marker so those posts stop being NEW next time. Called when leaving the feed.
  const markSeen = useCallback(() => {
    viewedRef.current.forEach(street => {
      const ts = servedAtRef.current[street];
      if (!ts) return;
      fetch(`${API_URL}/api/posts/feed/seen`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ street, ts }),
      }).catch(() => {});
    });
  }, [token]);

  useFocusEffect(
    useCallback(() => {
      // No spinner-blank on refocus: keep whatever is rendered (cache or
      // previous visit) and revalidate silently underneath.
      viewedRef.current = new Set(['main']);  // Main street is on screen by default
      clearStreet('main');
      loadFeed();
      // On blur (leaving the feed), mark the streets they viewed as seen.
      return () => { markSeen(); };
    }, [loadFeed, markSeen, clearStreet])
  );

  // Re-fetch the feed whenever a background upload task transitions
  // into 'done', so the user lands back on Main Street and sees their
  // freshly-posted item at the top without having to pull-to-refresh.
  // We track which task IDs we've already refreshed for in a ref so a
  // task that lingers in `done` for the auto-dismiss window doesn't
  // keep triggering loads.
  const refreshedTaskIds = useRef<Set<string>>(new Set());
  const tasks = useUploadStore(s => s.tasks);
  useEffect(() => {
    const newlyDone = tasks.filter(
      t => t.status === 'done' && !refreshedTaskIds.current.has(t.id),
    );
    if (newlyDone.length === 0) return;
    for (const t of newlyDone) refreshedTaskIds.current.add(t.id);
    // Default Main on the assumption the new post is most likely there;
    // private posts will still show after the user toggles streets.
    setActiveStreet('main');
    loadFeed(true);
  }, [tasks, loadFeed]);

  const handleDelete = (id: string) => {
    setMainPosts(prev => prev.filter(p => p.id !== id));
    setPrivatePosts(prev => prev.filter(p => p.id !== id));
  };

  // Channels broadcast card tap: tune the Channels tab straight to that
  // broadcast when the creator holds a slot in the viewer's lineup;
  // otherwise fall back to the standalone broadcast page (same viewer used
  // by shared links) so the tap always lands on the content.
  const openBroadcast = (post: Post) => {
    if (post.lineup_slot != null) {
      setTargetVideoId(post.id);
      setTargetSlot(Number(post.lineup_slot));
      router.push('/(tabs)/video' as any);
    } else {
      router.push(`/broadcast/${post.id}` as any);
    }
  };

  const posts = activeStreet === 'main' ? mainPosts : privatePosts;
  const streetDot = (street: StreetType) =>
    street === 'main' ? streetMainDot : streetPrivateDot;

  // Reels-style fullscreen viewer over THIS street's broadcasts: opened by
  // a card's ⤢, swipe up/down pages through the others in feed order.
  const broadcasts = posts.filter(p => p.is_channels);
  const [viewerIndex, setViewerIndex] = useState<number | null>(null);
  const openViewer = (post: Post) => {
    const i = broadcasts.findIndex(b => b.id === post.id);
    setViewerIndex(i >= 0 ? i : 0);
    // Real browser fullscreen on DESKTOP, requested here (inside the tap
    // gesture — an effect would be too late for the permission). On the
    // page root, NOT the <video>: root-element fullscreen keeps our layout
    // and doesn't touch the buggy native video-fullscreen path. Mobile
    // browsers that refuse (iOS) just get the fixed overlay, which already
    // covers the viewport.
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
      <Container>
        <ObiHeader showNotifications={true} />

        {/* Street tabs */}
        <View style={{ flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          {(['main', 'private'] as StreetType[]).map(street => (
            <TouchableOpacity
              key={street}
              style={{
                flex: 1, paddingVertical: 13, alignItems: 'center',
                borderBottomWidth: 2,
                borderBottomColor: activeStreet === street ? accent : 'transparent',
              }}
              onPress={() => { setActiveStreet(street); viewedRef.current.add(street); clearStreet(street); }}
            >
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text style={{
                  color: activeStreet === street ? '#FFFFFF' : '#555555',
                  fontWeight: activeStreet === street ? '700' : '400',
                  fontSize: 14,
                }}>
                  {street === 'main' ? t('street.main') : t('street.private')}
                </Text>
                {/* New-posts dot — accent-colored, no count, cleared the
                    moment the user opens that street. */}
                {streetDot(street) && activeStreet !== street && (
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: accent }} />
                )}
              </View>
            </TouchableOpacity>
          ))}
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#FFFFFF' }}>Loading...</Text>
          </View>
        ) : posts.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', gap: 16, paddingHorizontal: 32 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '600', textAlign: 'center' }}>
              {activeStreet === 'main'
                ? 'Your Main Street is empty.'
                : 'Your Private Street is empty.'}
            </Text>
            <Text style={{ color: '#666666', fontSize: 14, textAlign: 'center' }}>
              Add users to fill them with life!
            </Text>
            <TouchableOpacity
              onPress={() => router.push('/(tabs)/explore' as any)}
              style={{
                marginTop: 4,
                paddingHorizontal: 22,
                paddingVertical: 12,
                borderRadius: 0,
                borderWidth: 1,
                borderColor: accent,
                backgroundColor: accent,
              }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>
                Explore creators
              </Text>
            </TouchableOpacity>
          </View>
        ) : (
          <FlatList
            data={posts}
            keyExtractor={(item) => item.id}
            renderItem={({ item }) => (
              item.is_channels ? (
                <BroadcastCard post={item} onOpenChannels={() => openBroadcast(item)} onExpand={() => openViewer(item)} />
              ) : (
                <PostCard post={item} currentUsername={user?.username || ''} onDelete={handleDelete} />
              )
            )}
            refreshControl={
              <RefreshControl refreshing={refreshing} onRefresh={() => loadFeed(true)} tintColor="#FFFFFF" />
            }
          />
        )}
        {viewerIndex !== null && broadcasts.length > 0 && (
          <BroadcastSwipeViewer
            posts={broadcasts}
            startIndex={viewerIndex}
            onClose={closeViewer}
            onOpenChannels={(p) => { closeViewer(); openBroadcast(p); }}
          />
        )}
      </Container>
    </SafeAreaView>
  );
}
