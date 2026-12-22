import { useState, useCallback, useRef, useEffect } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Animated } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, router } from 'expo-router';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { useAuthStore } from '@/stores/auth';
import { ObiHeader } from '@/components/obi-header';
import { Container } from '@/components/container';
import { PostCard, closeAllMenus } from '@/components/PostCard';
import { BroadcastCard } from '@/components/BroadcastCard';
import { BroadcastSwipeViewer } from '@/components/BroadcastSwipeViewer';
import { BulletinSheet, BulletinIcon } from '@/components/BulletinSheet';
import { ChannelsIcon } from '@/components/nav-icons';
import { LivePill } from '@/components/LivePill';
import { useLiveStore } from '@/stores/live';
import type { Post } from '@/components/PostCard';
import { api } from '@/services/api';
import { API_URL, mediaUri } from '@/config';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';
import { useVideoStore } from '@/stores/videoStore';
import { getCached, setCached } from '@/lib/data-cache';
import { useAccent } from '@/contexts/accent-context';
import { useTheme } from '@/contexts/theme-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';


function FollowListSheet({ username, type, token, onClose }: {
  username: string; type: 'followers' | 'following';
  token: string; onClose: () => void;
}) {
  const [users, setUsers]       = useState<any[]>([]);
  const [loading, setLoading]   = useState(true);
  const [following, setFollowing] = useState<Set<string>>(new Set());
  const { accent } = useAccent();
  const slideAnim = useRef(new Animated.Value(700)).current;
  const { API_URL } = require('@/config');

  useEffect(() => {
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    fetch(API_URL + '/api/users/' + username + '/' + type, {
      headers: { Authorization: 'Bearer ' + token },
    })
      .then(r => r.json())
      .then(d => { setUsers(d.users || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  const handleFollow = async (userId: string, uname: string) => {
    const isF = following.has(userId) || users.find(u => u.id === userId)?.is_following;
    try {
      await fetch(API_URL + '/api/users/' + uname + '/follow', {
        method: isF ? 'DELETE' : 'POST',
        headers: { Authorization: 'Bearer ' + token },
      });
      setFollowing(prev => {
        const next = new Set(prev);
        isF ? next.delete(userId) : next.add(userId);
        return next;
      });
      setUsers(prev => prev.map(u => u.id === userId ? { ...u, is_following: !isF } : u));
    } catch {}
  };

  const close = () => {
    Animated.timing(slideAnim, { toValue: 700, duration: 200, useNativeDriver: true }).start(onClose);
  };

  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 999 }}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
        onPress={close} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, height: '75%',
        backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
      }}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 12 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>
            {type === 'followers' ? 'Followers' : 'Following'}
          </Text>
          <TouchableOpacity onPress={close}>
            <Text style={{ color: '#666666', fontSize: 22 }}>✕</Text>
          </TouchableOpacity>
        </View>
        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#555555', fontSize: 14 }}>Loading...</Text>
          </View>
        ) : users.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#555555', fontSize: 14 }}>
              {type === 'followers' ? 'No followers yet' : 'Not following anyone yet'}
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            {users.map(u => {
              const isF = following.has(u.id) || u.is_following;
              const isSelf = u.username === username;
              const openProfile = () => {
                close();
                setTimeout(() => router.push(`/user/${u.username}` as any), 220);
              };
              return (
                <TouchableOpacity
                  key={u.id}
                  activeOpacity={0.7}
                  onPress={openProfile}
                  style={{
                    flexDirection: 'row', alignItems: 'center',
                    paddingHorizontal: 16, paddingVertical: 12,
                    borderBottomWidth: 1, borderBottomColor: '#141414',
                  }}
                >
                  <View style={{
                    width: 40, height: 40, backgroundColor: '#1A1A1A',
                    borderWidth: 1, borderColor: '#2A2A2A',
                    alignItems: 'center', justifyContent: 'center', marginRight: 12,
                    overflow: 'hidden',
                  }}>
                    {u.avatar_url ? (
                      <Image source={{ uri: mediaUri(u.avatar_url, { w: 96 }) }} style={{ width: 40, height: 40 }} />
                    ) : (
                      <Text style={{ color: '#555555', fontSize: 14 }}>◉</Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{u.username}</Text>
                    {u.display_name ? <Text style={{ color: '#555555', fontSize: 12 }}>{u.display_name}</Text> : null}
                  </View>
                  {!isSelf && (
                    <TouchableOpacity
                      style={{
                        paddingHorizontal: 14, paddingVertical: 6,
                        borderWidth: 1,
                        borderColor: isF ? '#2A2A2A' : accent,
                        backgroundColor: isF ? 'transparent' : accent,
                      }}
                      onPress={(e) => { (e as any).stopPropagation?.(); handleFollow(u.id, u.username); }}
                    >
                      <Text style={{ color: isF ? '#555555' : '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
                        {isF ? 'Following' : 'Follow'}
                      </Text>
                    </TouchableOpacity>
                  )}
                </TouchableOpacity>
              );
            })}
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Animated.View>
    </View>
  );
}

export default function Profile() {
  useUiLanguage();
  const { accent } = useAccent();
  const { circleRadius } = useTheme();
  const { isFiltered } = useFilter();
  const { user, token, updateUser } = useAuthStore();
  const liveStreamPostId = useLiveStore((s) => (user?.username ? s.liveByUsername[user.username] : undefined));
  const { setTargetVideoId } = useVideoStore();
  const [posts, setPosts]             = useState<Post[]>([]);
  const [loading, setLoading]         = useState(true);
  const [editOpen, setEditOpen]       = useState(false);
  const [displayName, setDisplayName] = useState(user?.displayName || '');
  const [bio, setBio]                 = useState(user?.bio || '');
  const [saving, setSaving]           = useState(false);
  const [saveSuccess, setSaveSuccess] = useState(false);
  const [uploadingAvatar, setUploadingAvatar] = useState(false);
  // The auth-store user.avatarUrl isn't reliably populated at load (it
  // IS on posts via the API), which left the profile-card avatar empty.
  // We pull it from the /api/users/:username fetch and sync the store so
  // it's correct everywhere (e.g. the channels guide "Your Channel").
  const [profileAvatarUrl, setProfileAvatarUrl] = useState<string | null>(null);
  const [followerCount, setFollowerCount]   = useState(0);
  const [followingCount, setFollowingCount]   = useState(0);
  const [followListType, setFollowListType]   = useState<'followers'|'following'|null>(null);
  const [showPrivate, setShowPrivate]     = useState(false);
  const [showBulletin, setShowBulletin]   = useState(false);
  // Privacy controls shown inline under the Bio field in edit mode.
  // Fetched lazily when the edit form opens; saved via the same
  // /me/settings PUT the dedicated Settings screen uses.
  const [privacy, setPrivacy] = useState<{
    profilePublic: boolean;
    requiresFollowApproval: boolean;
    profilePublicLocked: boolean;
  } | null>(null);
  const [privacyToggling, setPrivacyToggling] = useState<'profilePublic' | 'requiresFollowApproval' | null>(null);

  // Warm start: hydrate street posts + stats from the local cache so a
  // reopened PWA paints the profile instantly; the network revalidates
  // underneath and replaces state when fresh data lands. The channels
  // tab is loaded lazily on first activation (it was previously fetched
  // eagerly on every focus even though Street opens by default).
  const cacheKey = `profile3_${user?.username}`;
  const hydratedRef = useRef(false);
  useEffect(() => {
    let cancelled = false;
    getCached<{ posts: Post[]; followers: number; following: number; avatarUrl: string | null }>(cacheKey)
      .then(hit => {
        if (cancelled || !hit || hydratedRef.current) return;
        setPosts(hit.posts || []);
        setFollowerCount(hit.followers || 0);
        setFollowingCount(hit.following || 0);
        if (hit.avatarUrl) setProfileAvatarUrl(hit.avatarUrl);
        if (hit.posts?.length) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [cacheKey]);

  // Everything the cache needs, mirrored into a ref so any loader can
  // persist a coherent snapshot without racing state updates.
  const snapRef = useRef<{ posts: Post[]; followers: number; following: number; avatarUrl: string | null }>({
    posts: [], followers: 0, following: 0, avatarUrl: null,
  });
  const persistSnap = () => setCached(cacheKey, snapRef.current);

  const loadData = useCallback(async () => {
    try {
      const [postsRes, statsRes] = await Promise.all([
        fetch(`${API_URL}/api/posts/user/${user?.username}?tab=all`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API_URL}/api/users/${user?.username}`, { headers: { Authorization: `Bearer ${token}` } }),
      ]);
      const postsData = await postsRes.json();
      if (postsRes.ok) {
        hydratedRef.current = true;
        setPosts(postsData.posts || []);
        snapRef.current.posts = postsData.posts || [];
      }
      const statsData = await statsRes.json();
      if (statsRes.ok && statsData.user) {
        setFollowerCount(Number(statsData.user.follower_count) || 0);
        setFollowingCount(Number(statsData.user.following_count) || 0);
        snapRef.current.followers = Number(statsData.user.follower_count) || 0;
        snapRef.current.following = Number(statsData.user.following_count) || 0;
        if (statsData.user.avatar_url) {
          setProfileAvatarUrl(statsData.user.avatar_url);
          snapRef.current.avatarUrl = statsData.user.avatar_url;
          if (statsData.user.avatar_url !== user?.avatarUrl) {
            updateUser({ avatarUrl: statsData.user.avatar_url });
          }
        }
      }
      if (postsRes.ok) persistSnap();
    } catch (e) { console.error('Profile load error:', e); }
    finally { setLoading(false); }
  }, [token, user?.username]);

  useFocusEffect(
    useCallback(() => {
      setDisplayName(user?.displayName || '');
      setBio(user?.bio || '');
      setEditOpen(false);
      // No setLoading(true) here: refocusing keeps the previous list on
      // screen (or the cache-hydrated one) and revalidates silently —
      // the screen only shows a spinner on a truly-empty first load.
      loadData();
    }, [loadData])
  );

  // Lazy-fetch the user's privacy settings on first edit-form open
  // so a redundant /me/settings call isn't paid on every profile load.
  const loadPrivacy = useCallback(async () => {
    if (privacy !== null) return;
    try {
      const r = await fetch(`${API_URL}/api/users/me/settings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok && d.settings) {
        setPrivacy({
          profilePublic: !!d.settings.profile_public,
          requiresFollowApproval: !!d.settings.requires_follow_approval,
          profilePublicLocked: !!d.settings.profile_public_locked,
        });
      }
    } catch {}
  }, [privacy, token]);

  const togglePrivacy = async (key: 'profilePublic' | 'requiresFollowApproval') => {
    if (!privacy) return;
    if (key === 'profilePublic' && privacy.profilePublicLocked) return;
    const newVal = !privacy[key];
    setPrivacyToggling(key);
    setPrivacy(prev => prev ? { ...prev, [key]: newVal } : prev);
    try {
      const res = await fetch(`${API_URL}/api/users/me/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ [key]: newVal }),
      });
      if (!res.ok) {
        setPrivacy(prev => prev ? { ...prev, [key]: !newVal } : prev);
      }
    } catch {
      setPrivacy(prev => prev ? { ...prev, [key]: !newVal } : prev);
    } finally {
      setPrivacyToggling(null);
    }
  };

  const handleSaveProfile = async () => {
    setSaving(true);
    try {
      const r = await fetch(`${API_URL}/api/users/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ displayName, bio }),
      });
      const d = await r.json();
      if (r.ok) {
        await updateUser({ displayName: d.user.display_name, bio: d.user.bio });
        setSaveSuccess(true);
        setTimeout(() => { setSaveSuccess(false); setEditOpen(false); }, 1500);
      }
    } catch {}
    finally { setSaving(false); }
  };

  const handleAvatarPick = async () => {
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsEditing: true, aspect: [1, 1], quality: 0.8,
    });
    if (!result.canceled && result.assets[0]) {
      setUploadingAvatar(true);
      try {
        // Bake EXIF orientation into the pixels before upload, so
        // selfies and other portrait-camera shots don't display
        // sideways after the backend strips the EXIF metadata.
        const normalized = await ImageManipulator.manipulateAsync(
          result.assets[0].uri, [],
          { format: ImageManipulator.SaveFormat.JPEG, compress: 0.9 },
        );
        const uploaded = await api.uploadMedia(normalized.uri, token!);
        const r = await fetch(`${API_URL}/api/users/me/avatar`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ avatarUrl: uploaded.url }),
        });
        const d = await r.json();
        if (r.ok) await updateUser({ avatarUrl: d.user.avatar_url });
      } catch {}
      finally { setUploadingAvatar(false); }
    }
  };

  const handleDelete = (id: string) => {
    setPosts(prev => prev.filter(p => p.id !== id));
  };

  // Fullscreen swipe viewer over this profile's broadcasts, in the same
  // upload-date order the page lists them.
  const broadcasts = posts.filter(p => p.is_channels && p.visibility !== 'private');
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

  const handlePin = (id: string, pinned: boolean) => {
    setPosts(prev => {
      const updated = prev.map(p => ({ ...p, pinned: p.id === id ? pinned : (pinned ? false : p.pinned) }));
      return [...updated.filter(p => p.pinned), ...updated.filter(p => !p.pinned)];
    });
  };

  const avatarUrl = mediaUri(profileAvatarUrl || user?.avatarUrl, { w: 160 }) ?? null;
  const activePosts = posts.filter(p => p.visibility !== 'private');
  const privatePosts = posts.filter(p => p.visibility === 'private');
  // Plain element, NOT an inline component. Defining it as `() => (...)`
  // and rendering <ProfileHeader/> made it a fresh component type every
  // render, so each keystroke in the edit form remounted the subtree and
  // the TextInput lost focus after one character. As an element value it
  // reconciles in place and inputs keep focus.
  const profileHeader = (
    <View style={{ paddingHorizontal: 16, paddingTop: 24, paddingBottom: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
      <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 16, marginBottom: 16 }}>
        <TouchableOpacity onPress={handleAvatarPick} disabled={uploadingAvatar}>
          <View style={{ width: 80, height: 80, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: circleRadius }}>
            {uploadingAvatar ? <ActivityIndicator color={accent} /> : avatarUrl ? (
              <Image source={{ uri: avatarUrl }} style={{ width: 80, height: 80 }} resizeMode="cover" />
            ) : (
              <Text style={{ color: '#FFFFFF', fontSize: 32, fontWeight: '700' }}>{user?.username?.[0]?.toUpperCase()}</Text>
            )}
          </View>
          <View style={{ position: 'absolute', bottom: 0, right: 0, width: 24, height: 24, backgroundColor: '#FFFFFF', alignItems: 'center', justifyContent: 'center', borderWidth: 2, borderColor: '#0A0A0A' }}>
            <Text style={{ fontSize: 10 }}>📷</Text>
          </View>
        </TouchableOpacity>
        <View style={{ flex: 1 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{user?.displayName || `@${user?.username}`}</Text>
            <LivePill username={user?.username} />
          </View>
          {user?.displayName && <Text style={{ color: '#666666', fontSize: 14 }}>@{user?.username}</Text>}
          <Text style={{ color: accent, fontSize: 12, marginTop: 2 }}>{user?.obiEmail}</Text>
          <View style={{ flexDirection: 'row', gap: 20, marginTop: 12 }}>
            <View><Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{activePosts.length}</Text><Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Posts')}</Text></View>
            <TouchableOpacity onPress={() => setFollowListType('followers')}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{followerCount}</Text>
              <Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Followers')}</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => setFollowListType('following')}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{followingCount}</Text>
              <Text style={{ color: '#444444', fontSize: 12 }}>{autoTranslateEn('Following')}</Text>
            </TouchableOpacity>
          </View>
        </View>
      </View>
      {user?.bio ? (
        <Text style={{ color: '#888888', fontSize: 14, lineHeight: 20, marginBottom: 8 }}>
          {isFiltered ? filterText(user.bio) : user.bio}
        </Text>
      ) : !editOpen ? (
        <Text style={{ color: '#444444', fontSize: 14, marginBottom: 8, fontStyle: 'italic' }}>{autoTranslateEn('No bio yet')}</Text>
      ) : null}
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
        <TouchableOpacity onPress={() => { if (!editOpen) loadPrivacy(); setEditOpen(!editOpen); }}>
          <Text style={{ color: '#666666', fontSize: 12 }}>{editOpen ? autoTranslateEn('Cancel') + ' ▲' : autoTranslateEn('Edit profile') + ' ▾'}</Text>
        </TouchableOpacity>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          {/* Jump straight to the broadcast-playlist editor — same destination
              as the channel guide's "MY BROADCAST", so creators can curate
              their channel from their profile without hunting for it. */}
          <TouchableOpacity
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 10, paddingVertical: 6 }}
            onPress={() => router.push('/broadcast-playlist' as any)}
          >
            <ChannelsIcon size={16} color={accent} />
            <Text style={{ color: '#FFFFFF', fontSize: 12 }}>{autoTranslateEn('My Broadcast')}</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 10, paddingVertical: 6 }}
            onPress={() => setShowBulletin(true)}
          >
            <BulletinIcon color="#FFFFFF" size={14} />
            <Text style={{ color: '#FFFFFF', fontSize: 12 }}>{autoTranslateEn('Bulletin')}</Text>
          </TouchableOpacity>
        </View>
      </View>
      {editOpen && (
        <View style={{ marginTop: 16, gap: 12 }}>
          <View style={{ gap: 6 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Display Name</Text>
            <TextInput style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 16, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }} placeholder="Your name" placeholderTextColor="#333333" value={displayName} onChangeText={setDisplayName} />
          </View>
          <View style={{ gap: 6 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Bio</Text>
            <TextInput style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 16, paddingVertical: 12, color: '#FFFFFF', fontSize: 14, minHeight: 80, textAlignVertical: 'top' }} placeholder="Tell people about yourself..." placeholderTextColor="#333333" value={bio} onChangeText={setBio} multiline maxLength={160} />
            <Text style={{ color: '#444444', fontSize: 11, textAlign: 'right' }}>{bio.length}/160</Text>
          </View>

          {/* ── Privacy ──
              Two account-level toggles surfaced directly under the
              bio so the user can flip privacy in the same form they
              use to edit their identity. Mirrored from the dedicated
              Settings → Privacy section; both write to /me/settings. */}
          <View style={{ gap: 6 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Privacy</Text>
            <View style={{
              backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
              padding: 14, gap: 16,
              opacity: privacy ? 1 : 0.6,
            }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <View style={{ flex: 1, marginRight: 12 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '500' }}>Profile Visibility</Text>
                  <Text style={{ color: '#666666', fontSize: 11, marginTop: 2 }}>
                    {privacy?.profilePublicLocked
                      ? 'Locked by an administrator — followers-only.'
                      : privacy?.profilePublic
                        ? 'Public — anyone can find your profile.'
                        : 'Followers-only — only approved followers see your posts.'}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => togglePrivacy('profilePublic')}
                  disabled={!privacy || !!privacy.profilePublicLocked || privacyToggling === 'profilePublic'}
                  style={{
                    width: 44, height: 24, borderWidth: 1,
                    borderColor: privacy?.profilePublic ? accent : '#2A2A2A',
                    backgroundColor: privacy?.profilePublic ? accent : '#141414',
                    paddingHorizontal: 3, justifyContent: 'center',
                    alignItems: privacy?.profilePublic ? 'flex-end' : 'flex-start',
                    opacity: (!privacy || privacy.profilePublicLocked) ? 0.5 : 1,
                  }}
                >
                  <View style={{ width: 16, height: 16, backgroundColor: '#FFFFFF' }} />
                </TouchableOpacity>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                <View style={{ flex: 1, marginRight: 12 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '500' }}>Require approval to follow</Text>
                  <Text style={{ color: '#666666', fontSize: 11, marginTop: 2 }}>
                    {privacy?.requiresFollowApproval
                      ? 'New followers wait until you accept.'
                      : 'Anyone can follow you without asking.'}
                  </Text>
                </View>
                <TouchableOpacity
                  onPress={() => togglePrivacy('requiresFollowApproval')}
                  disabled={!privacy || privacyToggling === 'requiresFollowApproval'}
                  style={{
                    width: 44, height: 24, borderWidth: 1,
                    borderColor: privacy?.requiresFollowApproval ? accent : '#2A2A2A',
                    backgroundColor: privacy?.requiresFollowApproval ? accent : '#141414',
                    paddingHorizontal: 3, justifyContent: 'center',
                    alignItems: privacy?.requiresFollowApproval ? 'flex-end' : 'flex-start',
                    opacity: !privacy ? 0.5 : 1,
                  }}
                >
                  <View style={{ width: 16, height: 16, backgroundColor: '#FFFFFF' }} />
                </TouchableOpacity>
              </View>
            </View>
          </View>

          <TouchableOpacity style={{ paddingVertical: 12, alignItems: 'center', backgroundColor: saveSuccess ? '#141414' : accent, borderWidth: saveSuccess ? 1 : 0, borderColor: '#2A2A2A' }} onPress={handleSaveProfile} disabled={saving || saveSuccess}>
            {saving ? <ActivityIndicator color="#FFFFFF" size="small" /> : saveSuccess ? <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>✓ Saved</Text> : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Save Changes</Text>}
          </TouchableOpacity>
        </View>
      )}
    </View>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ObiHeader />
        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} onScroll={() => closeAllMenus()} scrollEventThrottle={16}>
          {profileHeader}
          {loading ? (
            <View style={{ paddingVertical: 80, alignItems: 'center' }}>
              <ActivityIndicator color="#FFFFFF" />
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
                    <Text style={{ color: accent, fontSize: 12 }}>Tap to watch your live broadcast</Text>
                  </View>
                </TouchableOpacity>
              ) : null}
              {privatePosts.length > 0 && (
                <>
                  <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }} onPress={() => setShowPrivate(!showPrivate)}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                      <Text style={{ color: '#FFFFFF', fontSize: 16 }}>▣</Text>
                      <View>
                        <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Private</Text>
                        <Text style={{ color: '#444444', fontSize: 12 }}>{privatePosts.length} post{privatePosts.length !== 1 ? 's' : ''} — only visible to you</Text>
                      </View>
                    </View>
                    <Text style={{ color: '#444444', fontSize: 14 }}>{showPrivate ? '↑' : '↓'}</Text>
                  </TouchableOpacity>
                  {showPrivate && privatePosts.map(post => (
                    post.is_channels ? (
                      <BroadcastCard key={post.id} post={post} isOwner onDelete={handleDelete} onExpand={() => openViewer(post)} onOpenChannels={() => tuneToChannels(post)} />
                    ) : (
                      <PostCard key={post.id} post={post} currentUsername={user?.username || ''} onDelete={handleDelete} onPin={handlePin} />
                    )
                  ))}
                </>
              )}
              {/* ONE list, upload-date order: street posts and channel
                  broadcasts together — broadcasts render the same
                  street-style card the feed uses and open the same
                  fullscreen swipe viewer. */}
              {activePosts.length === 0 ? (
                <View style={{ paddingVertical: 80, alignItems: 'center', paddingHorizontal: 32 }}>
                  <Text style={{ color: '#FFFFFF', fontWeight: '600' }}>No posts yet</Text>
                  <Text style={{ color: '#444444', fontSize: 14, marginTop: 8, textAlign: 'center' }}>Everything you post — Street or Channels — will appear here.</Text>
                </View>
              ) : (
                activePosts.map(post => (
                  post.is_channels ? (
                    <BroadcastCard key={post.id} post={post} isOwner onDelete={handleDelete} onExpand={() => openViewer(post)} onOpenChannels={() => tuneToChannels(post)} />
                  ) : (
                    <PostCard key={post.id} post={post} currentUsername={user?.username || ''} onDelete={handleDelete} onPin={handlePin} />
                  )
                ))
              )}
            </View>
          )}
        </ScrollView>
      </Container>
      {showBulletin && (
        <BulletinSheet
          visible={showBulletin}
          onClose={() => setShowBulletin(false)}
          username={user?.username || ''}
          currentUsername={user?.username || ''}
          token={token!}
        />
      )}
      {followListType && (
        <FollowListSheet
          username={user?.username || ''}
          type={followListType}
          token={token || ''}
          onClose={() => setFollowListType(null)}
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
    </SafeAreaView>
  );
}
