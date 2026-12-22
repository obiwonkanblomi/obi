import { useState, useEffect } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Modal, Pressable } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { PostCard } from '@/components/PostCard';
import { BroadcastCard } from '@/components/BroadcastCard';
import { BroadcastSwipeViewer } from '@/components/BroadcastSwipeViewer';
import { BulletinSheet, BulletinIcon } from '@/components/BulletinSheet';
import { ReportSheet } from '@/components/ReportSheet';
import { LivePill } from '@/components/LivePill';
import { useLiveStore } from '@/stores/live';
import type { Post } from '@/components/PostCard';
import { API_URL, mediaUri } from '@/config';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';
import { useVideoStore } from '@/stores/videoStore';
import { useAccent } from '@/contexts/accent-context';
import { useTheme } from '@/contexts/theme-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';

interface PublicUser {
  id: string; username: string; display_name: string | null;
  avatar_url: string | null; bio: string | null;
  post_count: number; follower_count: number;
  following_count: number; is_following: boolean;
  is_blocked: boolean;
  is_private: boolean;
  content_hidden: boolean;
  follow_request_pending: boolean;
  requires_follow_approval: boolean;
}

// Admin-only shadow-ban state for the viewed profile. Populated via
// /api/admin/users/:username when the viewer is an admin so the
// toggle reflects current ban status. Not part of PublicUser
// because non-admins never see it.
interface AdminUserView {
  discoverable: boolean;
  shadow_banned_at: string | null;
}

export default function UserProfile() {
  useUiLanguage();
  const { accent } = useAccent();
  const { circleRadius } = useTheme();
  const { isFiltered } = useFilter();
  const { username } = useLocalSearchParams<{ username: string }>();
  const liveStreamPostId = useLiveStore((s) => (username ? s.liveByUsername[username] : undefined));
  const { token, user: currentUser } = useAuthStore();
  const { setTargetVideoId } = useVideoStore();
  const [profile, setProfile]           = useState<PublicUser | null>(null);
  const [posts, setPosts]               = useState<Post[]>([]);
  const [loading, setLoading]           = useState(true);
  const [followLoading, setFollowLoading] = useState(false);
  const [showBulletin, setShowBulletin]   = useState(false);
  const isAdmin = !!currentUser?.is_admin;
  const [adminView, setAdminView] = useState<AdminUserView | null>(null);
  const [banLoading, setBanLoading] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [blockLoading, setBlockLoading] = useState(false);
  const [reportOpen, setReportOpen] = useState(false);

  useEffect(() => {
    const load = async () => {
      try {
        const [profileRes, postsRes] = await Promise.all([
          fetch(`${API_URL}/api/users/${username}`, { headers: { Authorization: `Bearer ${token}` } }),
          fetch(`${API_URL}/api/posts/user/${username}?tab=all`, { headers: { Authorization: `Bearer ${token}` } }),
        ]);
        const profileData = await profileRes.json();
        if (profileRes.ok) setProfile(profileData.user);
        const postsData = await postsRes.json();
        if (postsRes.ok) setPosts(postsData.posts || []);
      } catch (e) { console.error('Profile load error:', e); }
      finally { setLoading(false); }
    };
    load();
  }, [username, token]);

  // Admin-only sidecar fetch: pulls discoverable / shadow_banned_at
  // off the protected /api/admin/users/:username endpoint so the
  // toggle in the profile header reflects current ban state.
  useEffect(() => {
    if (!isAdmin || !username) { setAdminView(null); return; }
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`${API_URL}/api/admin/users/${username}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (r.ok) {
          const data = await r.json();
          if (!cancelled) setAdminView(data.user);
        }
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [isAdmin, username, token]);

  const toggleShadowBan = async () => {
    if (!username) return;
    setBanLoading(true);
    try {
      const currentlyBanned = adminView && !adminView.discoverable;
      const r = await fetch(`${API_URL}/api/admin/users/${username}/shadow-ban`, {
        method: currentlyBanned ? 'DELETE' : 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: currentlyBanned ? undefined : JSON.stringify({ reason: 'admin action' }),
      });
      if (r.ok) {
        const data = await r.json();
        setAdminView({
          discoverable: data.user.discoverable,
          shadow_banned_at: data.user.shadow_banned_at || null,
        });
      }
    } catch (e) {
      console.error('shadow-ban toggle failed:', e);
    } finally {
      setBanLoading(false);
    }
  };

  // Open or create a 1:1 conversation with this user and jump to it.
  const handleMessage = async () => {
    if (!profile || !username) return;
    try {
      const r = await fetch(`${API_URL}/api/messages/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ username }),
      });
      const data = await r.json();
      if (r.ok && data.conversationId) {
        // Pass username via query so the conversation header can render
        // the participant's identity immediately, before any messages
        // have been exchanged.
        router.push(`/conversation/${data.conversationId}?username=${encodeURIComponent(username)}` as any);
      }
    } catch (e) { console.error('Start conversation error:', e); }
  };

  const handleFollow = async () => {
    if (!profile) return;
    setFollowLoading(true);
    try {
      // Cancel a pending request the same way as an unfollow.
      const method = (profile.is_following || profile.follow_request_pending) ? 'DELETE' : 'POST';
      const r = await fetch(`${API_URL}/api/follows/${username}`, { method, headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        const data = await r.json().catch(() => ({}));
        const isRequested = data?.state === 'requested';
        setProfile(prev => {
          if (!prev) return null;
          if (method === 'DELETE') {
            return {
              ...prev,
              is_following: false,
              follow_request_pending: false,
              follower_count: prev.is_following
                ? Number(prev.follower_count) - 1
                : Number(prev.follower_count),
            };
          }
          // POST result: either "following" or "requested".
          return isRequested
            ? { ...prev, follow_request_pending: true }
            : {
                ...prev,
                is_following: true,
                follower_count: Number(prev.follower_count) + 1,
              };
        });
        const postsRes = await fetch(`${API_URL}/api/posts/user/${username}?tab=all`, { headers: { Authorization: `Bearer ${token}` } });
        const postsData = await postsRes.json();
        if (postsRes.ok) setPosts(postsData.posts || []);
      }
    } catch (e) { console.error('Follow error:', e); }
    finally { setFollowLoading(false); }
  };

  const handleToggleBlock = async () => {
    if (!profile) return;
    setMenuOpen(false);
    setBlockLoading(true);
    try {
      const method = profile.is_blocked ? 'DELETE' : 'POST';
      const r = await fetch(`${API_URL}/api/users/${username}/block`, { method, headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        // Re-fetch the profile + posts so the shell reflects the new
        // state (counts may shift if a mutual follow was broken, and
        // posts switch between visible and hidden).
        const [profileRes, postsRes] = await Promise.all([
          fetch(`${API_URL}/api/users/${username}`, { headers: { Authorization: `Bearer ${token}` } }),
          fetch(`${API_URL}/api/posts/user/${username}?tab=all`, { headers: { Authorization: `Bearer ${token}` } }),
        ]);
        const profileData = await profileRes.json();
        if (profileRes.ok) setProfile(profileData.user);
        const postsData = await postsRes.json();
        if (postsRes.ok) setPosts(postsData.posts || []);
      }
    } catch (e) { console.error('Block toggle error:', e); }
    finally { setBlockLoading(false); }
  };

  const handleDelete = (id: string) => {
    setPosts(prev => prev.filter(p => p.id !== id));
  };

  // Fullscreen swipe viewer over this creator's broadcasts, upload-date
  // order (same list the page shows).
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
  const tuneToChannels = (post: Post) => {
    closeViewer();
    setTargetVideoId(post.id);
    router.push('/(tabs)/video' as any);
  };

  const avatarUrl = mediaUri(profile?.avatar_url) ?? null;
  const isOwnProfile = currentUser?.username === username;

  if (loading) return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
      </Container>
    </SafeAreaView>
  );

  if (!profile) return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600' }}>User not found</Text>
          <TouchableOpacity style={{ marginTop: 16 }} onPress={() => router.back()}>
            <Text style={{ color: '#FFFFFF', textDecorationLine: 'underline' }}>Go back</Text>
          </TouchableOpacity>
        </View>
      </Container>
    </SafeAreaView>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{ paddingHorizontal: 16, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }} onPress={() => router.back()}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16, flex: 1 }}>@{profile.username}</Text>
          {!isOwnProfile && (
            <TouchableOpacity
              // Wrapped in a 32x32 border whose corners follow the
              // theme: 0 in monospace mode (square), 9999 in bubble
              // mode (circle). Same circleRadius the rest of the UI
              // uses for shape consistency.
              style={{
                width: 32, height: 32,
                alignItems: 'center', justifyContent: 'center',
                borderWidth: 1, borderColor: '#2A2A2A',
                borderRadius: circleRadius,
                backgroundColor: '#141414',
              }}
              onPress={() => setMenuOpen(true)}
              accessibilityLabel="More options"
            >
              <Text style={{ color: '#FFFFFF', fontSize: 18, lineHeight: 18 }}>⋯</Text>
            </TouchableOpacity>
          )}
        </View>
        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
          <View style={{ paddingHorizontal: 16, paddingTop: 24, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 16, marginBottom: 16 }}>
              <View style={{ width: 80, height: 80, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                {avatarUrl ? <Image source={{ uri: avatarUrl }} style={{ width: 80, height: 80 }} resizeMode="cover" /> : <Text style={{ color: '#FFFFFF', fontSize: 32, fontWeight: '700' }}>{profile.username[0].toUpperCase()}</Text>}
              </View>
              <View style={{ flex: 1 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{profile.display_name || `@${profile.username}`}</Text>
                  <LivePill username={profile.username} />
                </View>
                {profile.display_name && <Text style={{ color: '#666666', fontSize: 14 }}>@{profile.username}</Text>}
                <View style={{ flexDirection: 'row', gap: 20, marginTop: 12 }}>
                  <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.post_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Posts')}</Text></View>
                  <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.follower_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Followers')}</Text></View>
                  <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{profile.following_count}</Text><Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Following')}</Text></View>
                </View>
              </View>
            </View>
            {profile.bio && <Text style={{ color: '#888888', fontSize: 14, lineHeight: 20, marginBottom: 12 }}>{isFiltered ? filterText(profile.bio) : profile.bio}</Text>}
          <View style={{ flexDirection: 'row', gap: 8 }}>
              {!isOwnProfile && profile.is_blocked && (
                <TouchableOpacity
                  style={{ flex: 1, paddingVertical: 12, alignItems: 'center', backgroundColor: '#141414', borderWidth: 1, borderColor: '#FFA86B' }}
                  onPress={handleToggleBlock}
                  disabled={blockLoading}
                >
                  {blockLoading
                    ? <ActivityIndicator size="small" color="#FFA86B" />
                    : <Text style={{ fontWeight: '600', fontSize: 14, color: '#FFA86B' }}>{autoTranslateEn('Unblock')}</Text>}
                </TouchableOpacity>
              )}
              {!isOwnProfile && !profile.is_blocked && (
                <TouchableOpacity
                  style={{
                    flex: 1, paddingVertical: 12, alignItems: 'center',
                    backgroundColor: (profile.is_following || profile.follow_request_pending) ? 'transparent' : accent,
                    borderWidth: 1,
                    borderColor: (profile.is_following || profile.follow_request_pending) ? '#2A2A2A' : accent,
                  }}
                  onPress={handleFollow}
                  disabled={followLoading}
                >
                  {followLoading
                    ? <ActivityIndicator size="small" color={(profile.is_following || profile.follow_request_pending) ? '#666' : '#FFF'} />
                    : <Text style={{ fontWeight: '600', fontSize: 14, color: (profile.is_following || profile.follow_request_pending) ? '#666666' : '#FFFFFF' }}>
                        {autoTranslateEn(profile.is_following ? 'Following' : profile.follow_request_pending ? 'Requested' : 'Follow')}
                      </Text>}
                </TouchableOpacity>
              )}
              {!isOwnProfile && !profile.is_blocked && (
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12 }}
                  onPress={handleMessage}
                >
                  <Text style={{ color: '#FFFFFF', fontSize: 14 }}>✉</Text>
                  <Text style={{ color: '#FFFFFF', fontSize: 12 }}>{autoTranslateEn('Message')}</Text>
                </TouchableOpacity>
              )}
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12 }}
                onPress={() => setShowBulletin(true)}
              >
                <BulletinIcon color="#FFFFFF" size={14} />
                <Text style={{ color: '#FFFFFF', fontSize: 12 }}>{autoTranslateEn('Bulletin')}</Text>
              </TouchableOpacity>
            </View>
            {/* Admin-only shadow-ban toggle. Hidden from non-admins
                and from admins viewing their own profile. The pill
                color shifts to amber when the user is currently
                banned so the active state is obvious at a glance. */}
            {isAdmin && !isOwnProfile && (
              <TouchableOpacity
                onPress={toggleShadowBan}
                disabled={banLoading}
                style={{
                  marginTop: 10,
                  flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
                  gap: 8, paddingVertical: 10,
                  backgroundColor: adminView?.discoverable === false ? 'rgba(255,168,107,0.12)' : '#141414',
                  borderWidth: 1, borderColor: adminView?.discoverable === false ? '#FFA86B' : '#2A2A2A',
                }}
              >
                <Text style={{ color: '#FFA86B', fontSize: 11, fontWeight: '700', letterSpacing: 1 }}>ADMIN</Text>
                <Text style={{ color: adminView?.discoverable === false ? '#FFA86B' : '#888888', fontSize: 13, fontWeight: '600' }}>
                  {banLoading
                    ? '…'
                    : adminView?.discoverable === false
                      ? 'Lift shadow ban'
                      : 'Shadow-ban from search'}
                </Text>
              </TouchableOpacity>
            )}
          </View>

          {profile.content_hidden ? (
            <View style={{ paddingVertical: 80, alignItems: 'center', paddingHorizontal: 32, gap: 12 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 36 }}>{profile.is_blocked ? '🚫' : '🔒'}</Text>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', textAlign: 'center' }}>
                {profile.is_blocked
                  ? autoTranslateEn('You blocked this user')
                  : autoTranslateEn('This account is private')}
              </Text>
              <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center' }}>
                {profile.is_blocked
                  ? autoTranslateEn('Unblock to see their posts and contact them again')
                  : autoTranslateEn('Follow to see their posts')}
              </Text>
            </View>
          ) : (
            <View style={{ paddingBottom: 40 }}>
              {/* Live broadcast takes the top slot when it's on. */}
              {liveStreamPostId ? (
                <TouchableOpacity
                  style={{ flexDirection: 'row', gap: 12, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
                  onPress={() => router.push(`/live/${liveStreamPostId}` as any)}
                  activeOpacity={0.85}
                >
                  <View style={{ width: 120, aspectRatio: 16 / 9, backgroundColor: '#141414', alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: accent, position: 'relative' }}>
                    <Text style={{ fontSize: 24, color: accent }}>▶</Text>
                    <View style={{ position: 'absolute', top: 4, left: 4, flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: accent, paddingHorizontal: 5, paddingVertical: 1, borderRadius: 3 }}>
                      <View style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: '#FFFFFF' }} />
                      <Text style={{ color: '#FFFFFF', fontSize: 8, fontWeight: '800', letterSpacing: 0.5 }}>LIVE</Text>
                    </View>
                  </View>
                  <View style={{ flex: 1, gap: 4, justifyContent: 'center' }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }} numberOfLines={2}>Live now</Text>
                    <Text style={{ color: accent, fontSize: 12 }}>Tap to watch the live broadcast</Text>
                  </View>
                </TouchableOpacity>
              ) : null}
              {/* ONE list, upload-date order: street posts and channel
                  broadcasts together, exactly like the unified own-profile. */}
              {posts.length === 0 ? (
                liveStreamPostId ? null : (
                  <View style={{ paddingVertical: 80, alignItems: 'center', paddingHorizontal: 32 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600' }}>No posts yet</Text>
                  </View>
                )
              ) : (
                posts.map(post => (
                  post.is_channels ? (
                    <BroadcastCard
                      key={post.id}
                      post={post}
                      isOwner={isOwnProfile}
                      onDelete={handleDelete}
                      onExpand={() => openViewer(post)}
                      onOpenChannels={() => tuneToChannels(post)}
                    />
                  ) : (
                    <PostCard key={post.id} post={post} currentUsername={currentUser?.username || ''} onDelete={handleDelete} />
                  )
                ))
              )}
            </View>
          )}
        </ScrollView>
      {showBulletin && (
        <BulletinSheet
          visible={showBulletin}
          onClose={() => setShowBulletin(false)}
          username={username || ''}
          currentUsername={currentUser?.username || ''}
          token={token!}
        />
      )}
      <Modal visible={menuOpen} transparent animationType="fade" onRequestClose={() => setMenuOpen(false)}>
        <Pressable
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' }}
          onPress={() => setMenuOpen(false)}
        >
          <Pressable style={{ backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A', paddingBottom: 32 }}>
            <View style={{ alignItems: 'center', paddingVertical: 12 }}>
              <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A', borderRadius: 2 }} />
            </View>
            <TouchableOpacity
              onPress={() => { setMenuOpen(false); setReportOpen(true); }}
              style={{ paddingHorizontal: 20, paddingVertical: 18, borderTopWidth: 1, borderTopColor: '#1A1A1A' }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '600' }}>
                Report @{profile.username}
              </Text>
              <Text style={{ color: '#666666', fontSize: 12, marginTop: 4 }}>
                Send this profile to Obi moderators for review.
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleToggleBlock}
              disabled={blockLoading}
              style={{ paddingHorizontal: 20, paddingVertical: 18, borderTopWidth: 1, borderTopColor: '#1A1A1A' }}
            >
              <Text style={{ color: profile.is_blocked ? '#FFFFFF' : '#FF6B6B', fontSize: 16, fontWeight: '600' }}>
                {blockLoading ? '…' : (profile.is_blocked ? `Unblock @${profile.username}` : `Block @${profile.username}`)}
              </Text>
              <Text style={{ color: '#666666', fontSize: 12, marginTop: 4 }}>
                {profile.is_blocked
                  ? 'They will be able to see your profile and follow you again.'
                  : "They won't be able to see your profile, follow you, or message you."}
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={() => setMenuOpen(false)}
              style={{ paddingHorizontal: 20, paddingVertical: 18, borderTopWidth: 1, borderTopColor: '#1A1A1A' }}
            >
              <Text style={{ color: '#888888', fontSize: 15 }}>Cancel</Text>
            </TouchableOpacity>
          </Pressable>
        </Pressable>
      </Modal>
      {profile && reportOpen && (
        <ReportSheet
          visible={reportOpen}
          onClose={() => setReportOpen(false)}
          targetType="user"
          targetId={profile.id}
          targetLabel={`@${profile.username}`}
        />
      )}
      {viewerIndex !== null && broadcasts.length > 0 && (
        <BroadcastSwipeViewer
          posts={broadcasts}
          startIndex={viewerIndex}
          onClose={closeViewer}
          onOpenChannels={tuneToChannels}
        />
      )}
      </Container>
    </SafeAreaView>
  );
}
