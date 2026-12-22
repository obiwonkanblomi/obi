import { useState, useRef, useCallback, useEffect, useMemo, memo } from 'react';
import { View, TouchableOpacity, FlatList, Dimensions, ActivityIndicator, Platform, ScrollView, Animated, Alert, Linking, Modal, type DimensionValue } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { useFocusEffect, router } from 'expo-router';
import Svg, { Rect, Line, Circle, Path, Polyline } from 'react-native-svg';
import { useVideoStore } from '@/stores/videoStore';
import { useActivityStore } from '@/stores/activity';
import { useAuthStore } from '@/stores/auth';
import { API_URL, mediaUri } from '@/config';
import { ReportSheet } from '@/components/ReportSheet';
import { EditPostSheet } from '@/components/EditPostSheet';
import { LivePill } from '@/components/LivePill';
import { LiveBanner } from '@/components/LiveBanner';
import { CrtFrame, CRT_MIN_SECONDS } from '@/components/CrtFrame';
import { useAsyncPress, BusyOverlay } from '@/components/BusyPress';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAccent } from '@/contexts/accent-context';
import { searchGifs as searchGiphy, giphyEnabled } from '@/services/giphy';
import { useTheme } from '@/contexts/theme-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { playClick, prewarmAudio, getSharedAudioContext, playStaticBurst } from '@/services/click-sound';
import {
  setNowPlaying, getNowPlaying, getPendingRestore, consumePendingRestore,
} from '@/services/channels-playback';

const { height: SCREEN_HEIGHT } = Dimensions.get('window');

// ── Icons ──────────────────────────────────────────────────────────────────

function ChannelsTvIcon({ color = '#FFFFFF', size = 22 }: { color?: string; size?: number }) {
  return (
    <Svg width={size} height={size * 22/26} viewBox="0 0 26 22"
      fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={1} y={5} width={24} height={16} rx={2} stroke={color} />
      <Rect x={4} y={8} width={18} height={10} rx={1} stroke={color} />
      <Line x1={9} y1={5} x2={5} y2={1} stroke={color} />
      <Line x1={17} y1={5} x2={21} y2={1} stroke={color} />
      <Circle cx={5} cy={1} r={0.8} fill={color} />
      <Circle cx={21} cy={1} r={0.8} fill={color} />
    </Svg>
  );
}

function GuideIcon({ color = '#FFFFFF' }: { color?: string }) {
  return (
    <Svg width={20} height={20} viewBox="0 0 24 24" fill="none"
      strokeWidth={1.5} strokeLinecap="round">
      <Rect x={2} y={3} width={20} height={18} rx={2} stroke={color} />
      <Line x1={2} y1={9} x2={22} y2={9} stroke={color} />
      <Line x1={8} y1={3} x2={8} y2={9} stroke={color} />
      <Line x1={7} y1={13} x2={17} y2={13} stroke={color} />
      <Line x1={7} y1={17} x2={13} y2={17} stroke={color} />
    </Svg>
  );
}

function CommentIcon({ active }: { active: boolean }) {
  const { accent } = useAccent();
  const color = active ? accent : '#FFFFFF';
  return (
    <Svg width={22} height={22} viewBox="0 0 24 24" fill="none"
      strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M21 15a2 2 0 01-2 2H7l-4 4V5a2 2 0 012-2h14a2 2 0 012 2z" stroke={color} />
    </Svg>
  );
}

// Track controller — lets remote control album tracks inside VideoCard
let _trackCtrl: {
  canNext: () => boolean;
  canPrev: () => boolean;
  next: () => void;
  prev: () => void;
} | null = null;

// ── Types ──────────────────────────────────────────────────────────────────

interface VideoPost {
  id: string;
  caption: string | null;
  media_url: string | null;
  media_type: string;
  fingerprint: string;
  ownership_type: string;
  crawler_enabled: boolean;
  created_at: string;
  visibility: string;
  album_title: string | null;
  orig_album_title: string | null;
  is_following: boolean;
  // For single-track rebroadcasts (album-track rebroadcast rows),
  // the source track id on the original creator's album.
  original_track_id?: string | null;
  // Server-driven channel-slot fields (Phase 2):
  //   slot_number  = the viewer's assigned slot for this creator (or
  //                  null when the viewer has no lineup yet and the
  //                  feed is in discovery mode).
  //   placeholder  = this row is an empty-channel sentinel — render
  //                  EmptyChannelCard instead of VideoCard.
  slot_number: number | null;
  placeholder?: boolean;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  user_id: string;
  like_count: number;
  comment_count: number;
  liked_by_me: boolean;
  repost_count: number;
  rebroadcast_by_me: boolean;
  original_post_id: string | null;
  orig_id: string | null;
  orig_caption: string | null;
  orig_media_url: string | null;
  orig_ownership_type: string | null;
  orig_crawler_enabled: boolean | null;
  orig_fingerprint: string | null;
  orig_username: string | null;
  orig_display_name: string | null;
  // Track/clip length in seconds, recorded on the post by the backend
  // (see posts.duration_seconds). Optional — older rows may lack it.
  duration_seconds?: number | null;
  // Whether the creator lets NON-owners download this broadcast (owner
  // can always). Drives the download button's visibility for viewers.
  downloads_enabled?: boolean;
  // Public-browse only: this broadcast is obi_only/followers and was
  // returned as a locked teaser (media/caption stripped server-side).
  // VideoCard renders a sign-up overlay instead of playing it.
  locked?: boolean;
  lock_visibility?: string; // 'obi_only' | 'followers' — drives the copy
}

interface GuideChannel {
  user_id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  latest_post_id: string;
  latest_title: string | null;
  latest_at: string;
  is_following: boolean;
}

// ── Comments ───────────────────────────────────────────────────────────────

function CommentsOverlay({
  postId, token, onClose,
}: {
  postId: string; token: string; onClose: () => void;
}) {
  const { accent } = useAccent();
  const { user } = useAuthStore();
  // Channels comments were rendering raw comment.content while street
  // posts (PostCard.FilteredText) pass it through filterText() — so the
  // censor toggle appeared to do nothing in channels. Subscribing to
  // the filter context here makes the overlay re-render when the user
  // flips the toggle, and we run comment bodies through filterText
  // before painting them below.
  const { isFiltered } = useFilter();
  const [comments, setComments]       = useState<any[]>([]);
  const [loading, setLoading]         = useState(true);
  const [newComment, setNewComment]   = useState('');
  const [posting, setPosting]         = useState(false);
  const [replyTo, setReplyTo]         = useState<{ id: string; username: string } | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; parentId?: string } | null>(null);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const [gifSearch, setGifSearch]     = useState('');
  const [gifs, setGifs]               = useState<any[]>([]);
  const [selectedGif, setSelectedGif] = useState<string | null>(null);
  const inputRef = useRef<any>(null);
  const slideAnim = useRef(new Animated.Value(400)).current;

  useEffect(() => {
    Animated.spring(slideAnim, {
      toValue: 0, useNativeDriver: true, tension: 65, friction: 11,
    }).start();
    loadComments();
  }, []);

  const loadComments = async () => {
    try {
      const r = await fetch(`${API_URL}/api/posts/${postId}/comments`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok) setComments(d.comments);
    } catch {}
    finally { setLoading(false); }
  };

  const handleClose = () => {
    Animated.timing(slideAnim, {
      toValue: 400, duration: 200, useNativeDriver: true,
    }).start(() => onClose());
  };

  const searchGifs = async (q: string) => {
    if (!q.trim()) { setGifs([]); return; }
    setGifs(await searchGiphy(q));
  };

  // Toggle a like on a comment/reply — optimistic, reconciled with server count.
  const toggleCommentLike = async (commentId: string, parentId?: string) => {
    const flip = (c: any) => c.id === commentId
      ? { ...c, liked_by_me: !c.liked_by_me, like_count: (Number(c.like_count) || 0) + (c.liked_by_me ? -1 : 1) }
      : c;
    const apply = (fn: (c: any) => any) => setComments(prev => prev.map(c =>
      parentId ? (c.id === parentId ? { ...c, replies: (c.replies || []).map(fn) } : c) : fn(c)));
    apply(flip);
    try {
      const r = await fetch(`${API_URL}/api/comments/${commentId}/like`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (r.ok) apply((c: any) => c.id === commentId ? { ...c, liked_by_me: d.liked, like_count: d.count } : c);
    } catch {}
  };

  const handleSubmit = async () => {
    if (!newComment.trim() && !selectedGif) return;
    setPosting(true);
    try {
      const r = await fetch(`${API_URL}/api/posts/${postId}/comments`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ content: newComment.trim() || ' ', parentId: replyTo?.id || null, gifUrl: selectedGif || null }),
      });
      const d = await r.json();
      if (r.ok) {
        if (replyTo) {
          setComments(prev => prev.map(c =>
            c.id === replyTo.id ? { ...c, replies: [...(c.replies || []), d.comment] } : c
          ));
        } else {
          setComments(prev => [...prev, { ...d.comment, replies: [] }]);
        }
        setNewComment(''); setReplyTo(null); setSelectedGif(null); setShowGifPicker(false);
      }
    } catch {}
    finally { setPosting(false); }
  };

  const handleDelete = async (commentId: string, parentId?: string) => {
    try {
      const r = await fetch(`${API_URL}/api/comments/${commentId}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) {
        if (parentId) {
          setComments(prev => prev.map(c =>
            c.id === parentId ? { ...c, replies: c.replies.filter((x: any) => x.id !== commentId) } : c
          ));
        } else {
          setComments(prev => prev.filter(c => c.id !== commentId));
        }
      }
    } catch {}
  };

  const timeAgo = (date: string) => {
    const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  };

  const CommentBubble = ({ comment, isReply = false, parentId }: { comment: any; isReply?: boolean; parentId?: string }) => (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginBottom: 10, marginLeft: isReply ? 28 : 0 }}>
      <TouchableOpacity onPress={() => router.push(`/user/${comment.username}` as any)}>
        <View style={{ width: isReply ? 20 : 24, height: isReply ? 20 : 24, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ fontSize: isReply ? 8 : 9, color: '#FFFFFF', fontWeight: '700' }}>
            {comment.username[0].toUpperCase()}
          </Text>
        </View>
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <TouchableOpacity onPress={() => router.push(`/user/${comment.username}` as any)}>
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>@{comment.username}</Text>
          </TouchableOpacity>
          <Text style={{ color: '#444444', fontSize: 11 }}>{timeAgo(comment.created_at)}</Text>
          <TouchableOpacity onPress={() => {
            setReplyTo({ id: isReply ? (parentId || comment.id) : comment.id, username: comment.username });
            setNewComment(`@${comment.username} `);
            setTimeout(() => inputRef.current?.focus(), 100);
          }}>
            <Text style={{ color: accent, fontSize: 11 }}>Reply</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => toggleCommentLike(comment.id, isReply ? parentId : undefined)} style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
            <Text style={{ fontSize: 13, color: comment.liked_by_me ? accent : '#666666' }}>{comment.liked_by_me ? '♥' : '♡'}</Text>
            {Number(comment.like_count) > 0 && <Text style={{ color: '#666666', fontSize: 11 }}>{comment.like_count}</Text>}
          </TouchableOpacity>
        </View>
        {comment.content?.trim() && (
          <Text style={{ color: '#CCCCCC', fontSize: 13, marginTop: 2, lineHeight: 18 }}>
            {isFiltered ? filterText(comment.content) : comment.content}
          </Text>
        )}
        {comment.gif_url && (
          <Image source={{ uri: comment.gif_url }} style={{ width: 140, height: 105, marginTop: 6 }} resizeMode="cover" />
        )}
      </View>
      {comment.username === user?.username && (
        <TouchableOpacity onPress={() => setPendingDelete({ id: comment.id, parentId })} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <Text style={{ color: '#444444', fontSize: 11 }}>✕</Text>
        </TouchableOpacity>
      )}
    </View>
  );

  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }}>
      {/* Backdrop */}
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.5)' }}
        onPress={handleClose}
        activeOpacity={1}
      />
      {/* Sheet */}
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0,
        height: '65%',
        backgroundColor: '#0A0A0A',
        borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
      }}>
        {/* Handle */}
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 12 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>Comments</Text>
          <TouchableOpacity onPress={handleClose}>
            <Text style={{ color: '#666666', fontSize: 20 }}>✕</Text>
          </TouchableOpacity>
        </View>

        <ScrollView style={{ flex: 1, paddingHorizontal: 16 }} keyboardShouldPersistTaps="handled">
          {loading ? (
            <ActivityIndicator color="#FFFFFF" style={{ marginTop: 20 }} />
          ) : comments.length === 0 ? (
            <Text style={{ color: '#444444', fontSize: 13, marginTop: 8 }}>No comments yet. Be the first.</Text>
          ) : (
            comments.map(comment => (
              <View key={comment.id}>
                <CommentBubble comment={comment} />
                {comment.replies?.map((reply: any) => (
                  <CommentBubble key={reply.id} comment={reply} isReply parentId={comment.id} />
                ))}
              </View>
            ))
          )}
          <View style={{ height: 20 }} />
        </ScrollView>

        {replyTo && (
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#141414', borderTopWidth: 1, borderTopColor: '#2A2A2A', paddingHorizontal: 16, paddingVertical: 8 }}>
            <Text style={{ color: accent, fontSize: 12 }}>Replying to @{replyTo.username}</Text>
            <TouchableOpacity onPress={() => { setReplyTo(null); setNewComment(''); }}>
              <Text style={{ color: '#666666' }}>✕</Text>
            </TouchableOpacity>
          </View>
        )}

        {showGifPicker && (
          <View style={{ backgroundColor: '#141414', borderTopWidth: 1, borderTopColor: '#2A2A2A', padding: 8 }}>
            <TextInput
              style={{ backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 10, paddingVertical: 8, color: '#FFFFFF', fontSize: 13, marginBottom: 8 }}
              placeholder="Search GIFs..." placeholderTextColor="#444444"
              value={gifSearch} onChangeText={t => { setGifSearch(t); searchGifs(t); }}
            />
            <ScrollView horizontal showsHorizontalScrollIndicator={false}>
              <View style={{ flexDirection: 'row', gap: 6 }}>
                {gifs.map((gif: any) => (
                  <TouchableOpacity key={gif.id} onPress={() => { setSelectedGif(gif.url); setShowGifPicker(false); }}>
                    <Image source={{ uri: gif.preview }} style={{ width: 90, height: 68 }} resizeMode="cover" />
                  </TouchableOpacity>
                ))}
                {gifs.length === 0 && gifSearch.length > 0 && (
                  <Text style={{ color: '#444444', fontSize: 12, padding: 8 }}>{giphyEnabled() ? 'No GIFs found' : 'GIF search unavailable — no Giphy key set'}</Text>
                )}
              </View>
            </ScrollView>
          </View>
        )}

        {selectedGif && (
          <View style={{ paddingHorizontal: 16, paddingBottom: 4, position: 'relative' }}>
            <Image source={{ uri: selectedGif }} style={{ width: 100, height: 75 }} resizeMode="cover" />
            <TouchableOpacity
              style={{ position: 'absolute', top: 4, right: 20, backgroundColor: 'rgba(0,0,0,0.7)', width: 20, height: 20, alignItems: 'center', justifyContent: 'center' }}
              onPress={() => setSelectedGif(null)}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 10 }}>✕</Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#1A1A1A' }}>
          <TouchableOpacity
            style={{ paddingHorizontal: 10, paddingVertical: 8, backgroundColor: showGifPicker ? accent : '#141414', borderWidth: 1, borderColor: showGifPicker ? accent : '#2A2A2A' }}
            onPress={() => setShowGifPicker(!showGifPicker)}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>GIF</Text>
          </TouchableOpacity>
          <TextInput
            ref={inputRef}
            style={{ flex: 1, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 8, color: '#FFFFFF', fontSize: 14 }}
            placeholder={replyTo ? `Reply to @${replyTo.username}...` : 'Add a comment...'}
            placeholderTextColor="#444444"
            value={newComment} onChangeText={setNewComment}
            returnKeyType="send" onSubmitEditing={handleSubmit}
          />
          <TouchableOpacity
            style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: (newComment.trim() || selectedGif) ? accent : '#141414', borderWidth: 1, borderColor: (newComment.trim() || selectedGif) ? accent : '#2A2A2A' }}
            onPress={handleSubmit} disabled={posting || (!newComment.trim() && !selectedGif)}
          >
            {posting
              ? <ActivityIndicator size="small" color="#FFFFFF" />
              : <Text style={{ fontSize: 12, fontWeight: '600', color: (newComment.trim() || selectedGif) ? '#FFFFFF' : '#444444' }}>
                  {replyTo ? 'Reply' : 'Post'}
                </Text>
            }
          </TouchableOpacity>
        </View>
      </Animated.View>

      {/* Delete confirmation — the bare ✕ was easy to hit by accident. */}
      <Modal visible={!!pendingDelete} transparent animationType="fade" onRequestClose={() => setPendingDelete(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ maxWidth: 360, width: '100%', backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 20, gap: 12 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Remove this comment?</Text>
            <Text style={{ color: '#888888', fontSize: 13, lineHeight: 19 }}>This can't be undone.</Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 4 }}>
              <TouchableOpacity style={{ flex: 1, borderWidth: 1, borderColor: '#2A2A2A', paddingVertical: 10, alignItems: 'center' }} onPress={() => setPendingDelete(null)}>
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity style={{ flex: 1, backgroundColor: 'rgba(127,29,29,0.4)', borderWidth: 1, borderColor: 'rgba(127,29,29,0.6)', paddingVertical: 10, alignItems: 'center' }}
                onPress={() => { const p = pendingDelete; setPendingDelete(null); if (p) handleDelete(p.id, p.parentId); }}>
                <Text style={{ color: '#f87171', fontSize: 13, fontWeight: '700' }}>Remove</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

// ── Guide Overlay ──────────────────────────────────────────────────────────

// Testing cap; backend MAX_SLOT matches. Raise both together later.
const GUIDE_MAX_SLOT = 100;

function GuideOverlay({
  channels, token, publicMode, onSignUp, onClose, onTuneIn, handedness, setHandedness,
  currentUsername, currentAvatarUrl, currentDisplayName, onAddToSlot, newChannelUsers,
}: {
  channels: GuideChannel[];
  // Creators with a fresh broadcast since the viewer's last Channels
  // visit — their guide rows get an accent dot (see stores/activity.ts).
  newChannelUsers?: string[];
  token: string;
  // Logged-out browse: read-only guide built from the public channels
  // (no private lineup, no add/swap, no self channel).
  publicMode?: boolean;
  onSignUp?: () => void;
  onClose: () => void;
  onTuneIn: (postId: string, slot: number) => void;
  handedness: 'right' | 'left';
  setHandedness: (h: 'right' | 'left') => void;
  currentUsername: string;
  currentAvatarUrl: string | null;
  currentDisplayName: string | null;
  onAddToSlot: (slot: number) => void;
}) {
  const { accent } = useAccent();
  // Push the header below the iOS PWA status bar. The
  // apple-mobile-web-app-status-bar-style is 'black-translucent', so
  // the WebView extends behind the iPhone clock/signal/battery icons
  // and any content at the very top of the panel gets covered. Same
  // web/native split used elsewhere in this file: env() on web
  // (useSafeAreaInsets returns 0 in PWA standalone), insets on native.
  const insets = useSafeAreaInsets();
  const headerTopPad = Platform.OS === 'web'
    ? ('calc(env(safe-area-inset-top) + 16px)' as any)
    : insets.top + 16;
  // Server-side lineup is the single source of truth for channel slots.
  // The Guide reads slot_number from the same channel_lineup table the
  // player reads, so the Guide and the player always agree.
  const [lineup, setLineup] = useState<Array<{
    slot_number: number;
    creator_id: string;
    creator_username: string;
    creator_display_name: string | null;
    creator_avatar_url: string | null;
    is_following: boolean;
  }>>([]);
  const slideAnim = useRef(new Animated.Value(300)).current;

  useEffect(() => {
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    // No private lineup in public browse — the channels prop already
    // carries the read-only public channel list with slot numbers.
    if (publicMode) return;
    fetch(`${API_URL}/api/channels/lineup`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(d => setLineup(d.lineup || []))
      .catch(() => {});
  }, [token, publicMode]);

  const handleClose = () => {
    Animated.timing(slideAnim, { toValue: 300, duration: 200, useNativeDriver: true }).start(() => onClose());
  };

  // Build the full slot list (0..GUIDE_MAX_SLOT). Channel 0 is the
  // viewer's own broadcast. Slots 1..N either show a lineup entry
  // (with latest-post content where available) or render as an EMPTY
  // slot with an ADD button that opens the explore sheet targeting
  // that slot.
  const channelByUser = new Map<string, GuideChannel>();
  for (const c of channels) channelByUser.set(c.user_id, c);
  const lineupBySlot = new Map<number, typeof lineup[number]>();
  for (const r of lineup) lineupBySlot.set(r.slot_number, r);

  type DisplayRow =
    | { kind: 'self'; slot: 0; channel: GuideChannel | null }
    | { kind: 'occupied'; slot: number; channel: GuideChannel | null; lineupRow: typeof lineup[number] }
    | { kind: 'empty'; slot: number };

  // Public browse: one occupied row per public channel, ordered by the
  // slot number that rides along on each GuideChannel. No self row, no
  // empty/ADD rows — a logged-out visitor has no lineup to manage.
  const displayChannels: DisplayRow[] = publicMode
    ? channels
        .filter(c => (c as any).slot_number != null)
        .slice()
        .sort((a, b) => ((a as any).slot_number - (b as any).slot_number))
        .map(c => ({
          kind: 'occupied' as const,
          slot: (c as any).slot_number,
          channel: c,
          lineupRow: {
            slot_number: (c as any).slot_number,
            creator_id: c.user_id,
            creator_username: c.username,
            creator_display_name: c.display_name,
            creator_avatar_url: c.avatar_url,
            is_following: false,
          },
        }))
    : [
        { kind: 'self', slot: 0, channel: channels.find(c => c.username === currentUsername) || null },
      ];
  if (!publicMode) {
    for (let i = 1; i <= GUIDE_MAX_SLOT; i++) {
      const row = lineupBySlot.get(i);
      if (row) {
        displayChannels.push({
          kind: 'occupied',
          slot: i,
          channel: channelByUser.get(row.creator_id) || null,
          lineupRow: row,
        });
      } else {
        displayChannels.push({ kind: 'empty', slot: i });
      }
    }
  }

  const timeAgo = (date: string) => {
    const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
    if (s < 60) return `${s}s`;
    if (s < 3600) return `${Math.floor(s / 60)}m`;
    if (s < 86400) return `${Math.floor(s / 3600)}h`;
    return `${Math.floor(s / 86400)}d`;
  };

  return (
    // position: fixed + very high zIndex so the overlay sits ABOVE
    // the WebVideoFeed (which uses zIndex 99999 in landscape). The
    // previous position: absolute was rendering us inside the
    // VideoFeed's parent View — i.e. BEHIND the channels feed —
    // which is why tapping Guide appeared to do nothing.
    <View style={{ position: 'fixed' as any, top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000000 } as any}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
        onPress={handleClose} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', top: 0, right: 0, bottom: 0, width: '80%',
        backgroundColor: '#0A0A0A', borderLeftWidth: 1, borderLeftColor: '#2A2A2A',
        transform: [{ translateX: slideAnim }],
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingTop: headerTopPad, paddingBottom: 16, paddingLeft: 16, paddingRight: 8, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={{ flex: 1 }}
            contentContainerStyle={{ alignItems: 'center', gap: 12, paddingRight: 12 }}
          >
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <GuideIcon />
              <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>Channel Guide</Text>
            </View>
            <TouchableOpacity
              style={{
                backgroundColor: '#1A1A1A',
                borderWidth: 1, borderColor: '#2A2A2A',
                paddingHorizontal: 10, paddingVertical: 5,
                flexDirection: 'row', alignItems: 'center', gap: 6,
              }}
              onPress={() => {
                const next = handedness === 'right' ? 'left' : 'right';
                setHandedness(next);
                try { localStorage.setItem('obi_handedness_v2', next); } catch {}
              }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 12 }}>
                {handedness === 'right' ? '◁ Left hand' : 'Right hand ▷'}
              </Text>
            </TouchableOpacity>
            {!publicMode && (
              <TouchableOpacity onPress={() => { handleClose(); setTimeout(() => router.push('/channel-lineup' as any), 200); }}>
                <Text style={{ color: '#666666', fontSize: 12, letterSpacing: 0.5 }}>LINEUP</Text>
              </TouchableOpacity>
            )}
            {!publicMode && (
              <TouchableOpacity onPress={() => { handleClose(); setTimeout(() => router.push('/broadcast-playlist' as any), 200); }}>
                <Text style={{ color: '#666666', fontSize: 12, letterSpacing: 0.5 }}>MY BROADCAST</Text>
              </TouchableOpacity>
            )}
          </ScrollView>
          <TouchableOpacity onPress={handleClose} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
            <Text style={{ color: '#666666', fontSize: 20 }}>✕</Text>
          </TouchableOpacity>
        </View>

        <ScrollView style={{ flex: 1 }}>
          {displayChannels.length === 0 ? (
            <View style={{ padding: 24, alignItems: 'center' }}>
              <Text style={{ color: '#444444', fontSize: 14, textAlign: 'center', lineHeight: 22 }}>
                No channels available yet.{'\n'}Follow creators who post to Channels to tune in.
              </Text>
            </View>
          ) : (
            displayChannels.map((row) => {
              if (row.kind === 'self') {
                const ch = row.channel;
                const canTune = !!ch?.latest_post_id;
                return (
                  <TouchableOpacity
                    key={`s-0`}
                    style={{
                      flexDirection: 'row', alignItems: 'center',
                      paddingHorizontal: 16, paddingVertical: 12,
                      borderBottomWidth: 1, borderBottomColor: '#111111',
                      backgroundColor: '#0F0F0F',
                    }}
                    disabled={!canTune}
                    onPress={() => { if (canTune && ch) { onTuneIn(ch.latest_post_id, 0); handleClose(); } }}
                  >
                    <View style={{ width: 36, alignItems: 'center' }}>
                      <Text style={{ color: accent, fontSize: 12, fontWeight: '700', fontFamily: 'ui-monospace' }}>00</Text>
                    </View>
                    <View style={{
                      width: 36, height: 36, backgroundColor: '#1A1A1A',
                      borderWidth: 1, borderColor: accent,
                      alignItems: 'center', justifyContent: 'center', marginRight: 10,
                    }}>
                      {currentAvatarUrl ? (
                        <Image source={{ uri: `${API_URL}${currentAvatarUrl}` }} style={{ width: 36, height: 36 }} />
                      ) : (
                        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>
                          {(currentUsername[0] || '?').toUpperCase()}
                        </Text>
                      )}
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }} numberOfLines={1} ellipsizeMode="tail">Your Channel</Text>
                      <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }} numberOfLines={1} ellipsizeMode="tail">
                        @{currentUsername}{ch?.latest_title ? '  ·  ' + ch.latest_title : '  ·  Set your broadcast'}
                      </Text>
                    </View>
                    <LivePill username={currentUsername} />
                  </TouchableOpacity>
                );
              }
              if (row.kind === 'empty') {
                return (
                  <View key={`s-${row.slot}`} style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#111111' }}>
                    <View style={{ width: 36, alignItems: 'center' }}>
                      <Text style={{ color: '#333333', fontSize: 12, fontWeight: '700', fontFamily: 'ui-monospace' }}>
                        {String(row.slot).padStart(2, '0')}
                      </Text>
                    </View>
                    <View style={{
                      width: 36, height: 36, backgroundColor: 'transparent',
                      borderWidth: 1, borderColor: '#1A1A1A', borderStyle: 'dashed',
                      alignItems: 'center', justifyContent: 'center', marginRight: 10,
                    }}>
                      <Text style={{ color: '#333333', fontSize: 14 }}>+</Text>
                    </View>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: '#444444', fontSize: 12 }}>Empty channel</Text>
                    </View>
                    <TouchableOpacity
                      onPress={() => { handleClose(); setTimeout(() => onAddToSlot(row.slot), 220); }}
                      style={{ paddingHorizontal: 12, paddingVertical: 6, backgroundColor: accent }}
                    >
                      <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.5 }}>ADD</Text>
                    </TouchableOpacity>
                  </View>
                );
              }
              // occupied
              const { channel, lineupRow, slot } = row;
              const info = channel
                ? { username: channel.username, display_name: channel.display_name, avatar_url: channel.avatar_url, is_following: channel.is_following }
                : { username: lineupRow.creator_username, display_name: lineupRow.creator_display_name, avatar_url: lineupRow.creator_avatar_url, is_following: lineupRow.is_following };
              const canTune = !!channel?.latest_post_id;
              return (
                <TouchableOpacity
                  key={`s-${slot}-${info.username}`}
                  style={{
                    flexDirection: 'row', alignItems: 'center',
                    paddingHorizontal: 16, paddingVertical: 12,
                    borderBottomWidth: 1, borderBottomColor: '#111111',
                    opacity: canTune ? 1 : 0.65,
                  }}
                  disabled={!canTune}
                  onPress={() => { if (canTune && channel) { onTuneIn(channel.latest_post_id, slot); handleClose(); } }}
                >
                  <View style={{ width: 36, alignItems: 'center' }}>
                    <Text style={{ color: accent, fontSize: 12, fontWeight: '700', fontFamily: 'ui-monospace' }}>
                      {String(slot).padStart(2, '0')}
                    </Text>
                  </View>
                  <View style={{ marginRight: 10 }}>
                    <View style={{
                      width: 36, height: 36, backgroundColor: '#1A1A1A',
                      borderWidth: 1, borderColor: '#2A2A2A',
                      alignItems: 'center', justifyContent: 'center',
                    }}>
                      {info.avatar_url ? (
                        <Image source={{ uri: mediaUri(info.avatar_url, { w: 96 }) }} style={{ width: 36, height: 36 }} />
                      ) : (
                        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>
                          {info.username[0].toUpperCase()}
                        </Text>
                      )}
                    </View>
                    {/* Fresh-broadcast dot — accent, no number, mirrors the
                        TV tab icon's dot down to the individual channel. */}
                    {!!newChannelUsers?.includes(info.username) && (
                      <View style={{
                        position: 'absolute', top: -4, right: -4,
                        width: 10, height: 10, borderRadius: 5,
                        backgroundColor: accent,
                        borderWidth: 2, borderColor: '#0A0A0A',
                      }} />
                    )}
                  </View>
                  <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', gap: 6, minWidth: 0 }}>
                    <View style={{ flex: 1, minWidth: 0 }}>
                      {/* Username Text takes the leftover row width and
                          ellipsizes when long, so a long handle never
                          pushes the Following pill out of the row. */}
                      <Text
                        style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13 }}
                        numberOfLines={1}
                        ellipsizeMode="tail"
                      >
                        @{info.username}
                      </Text>
                      <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }} numberOfLines={1}>
                        {channel
                          ? (channel.latest_title || 'No title') + ' · ' + timeAgo(channel.latest_at)
                          : 'No broadcast right now'}
                      </Text>
                    </View>
                    <LivePill username={info.username} />
                    {info.is_following && (
                      <View style={{ backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 10, paddingHorizontal: 6, paddingVertical: 1, flexShrink: 0 }}>
                        <Text style={{ color: '#555555', fontSize: 9 }}>Following</Text>
                      </View>
                    )}
                  </View>
                </TouchableOpacity>
              );
            })
          )}
          <View style={{ height: 40 }} />
        </ScrollView>
      </Animated.View>
    </View>
  );
}

// ── Video Card ─────────────────────────────────────────────────────────────

// Seconds → "M:SS" or "H:MM:SS" for the scrubber labels. Negative
// / NaN / Infinity render as 0:00 so a partially-loaded video
// doesn't display NaN:NaN before its metadata arrives.
function fmtTime(s: number): string {
  if (!Number.isFinite(s) || s < 0) return '0:00';
  const sec = Math.floor(s);
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const ss = sec % 60;
  const pad = (n: number) => (n < 10 ? '0' + n : '' + n);
  return h > 0 ? `${h}:${pad(m)}:${pad(ss)}` : `${m}:${pad(ss)}`;
}

// Memoized so the parent card's playback-tick re-renders (curTime /
// duration state firing 4×/sec from <video>'s timeupdate) don't cause
// the avatar Image to re-evaluate and flash on web.
//
// On web we render a plain <img> instead of expo-image. expo-image
// internally re-evaluates its source / cache state on each render
// pass on web — even when memo prevents React from re-running the
// CreatorAvatar function, the wrapping rail View above re-renders on
// every playback tick and that was still enough to trip an expo-image
// repaint and visible flicker. A bare <img> has no library hook into
// the React tree: same src ⇒ same DOM node, no flicker.
const CreatorAvatar = memo(function CreatorAvatar({
  avatarUrl, username, publicMode,
}: { avatarUrl: string | null; username: string; publicMode?: boolean }) {
  const url = avatarUrl ? mediaUri(avatarUrl) : undefined;
  // Logged-out (publicMode) viewers must land on the public profile (/u/),
  // not the authed /user/ screen — the latter renders signed-in-only chrome.
  return (
    <TouchableOpacity onPress={() => router.push((publicMode ? `/u/${username}` : `/user/${username}`) as any)}>
      <View style={{
        width: 44, height: 44,
        backgroundColor: '#141414',
        borderWidth: 2, borderColor: '#FFFFFF',
        alignItems: 'center', justifyContent: 'center',
        overflow: 'hidden',
      }}>
        {url ? (
          Platform.OS === 'web' ? (
            <img
              src={url}
              alt={username}
              draggable={false}
              style={{ width: 44, height: 44, objectFit: 'cover', display: 'block' } as any}
            />
          ) : (
            <Image source={{ uri: url }} style={{ width: 44, height: 44 }} />
          )
        ) : (
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>
            {username[0].toUpperCase()}
          </Text>
        )}
      </View>
    </TouchableOpacity>
  );
});

// onTime is fired on each `timeupdate` event with (currentTime,
// duration) in seconds. seekRef receives a function the parent can
// call to jump to an absolute timestamp. Both are optional — the
// channels card uses them to drive the scrubber; other call sites
// pass nothing and behave as before.
// Start playback WITH SOUND. Browsers refuse autoplay-with-sound until the
// page has had a user gesture — but once the viewer has tapped into
// Channels that gesture exists, so movies autoplay unmuted. We never fall
// back to muted (the user explicitly wants sound): if play() is still
// rejected, onBlocked fires so the card can show its play button, and one
// tap starts it with sound.
function attemptAutoplay(video: any, onBlocked?: () => void) {
  if (!video) return;
  const p = video.play?.();
  if (p && typeof p.catch === 'function') {
    p.catch(() => { onBlocked?.(); });
  }
}

function SmartWebVideo({
  url, isActive, paused, onEnded, loop, onTime, seekRef, muted, onAutoplayBlocked, isHls = false,
}: {
  url: string;
  isActive: boolean;
  paused: boolean;
  onEnded?: () => void;
  loop?: boolean;
  onTime?: (currentTime: number, duration: number) => void;
  seekRef?: React.MutableRefObject<((t: number) => void) | null>;
  // Muted state, owned by the channel remote so it persists across flips.
  muted?: boolean;
  // Fired when autoplay-with-sound is blocked, so the card can reflect a
  // paused state (play button) instead of starting muted.
  onAutoplayBlocked?: () => void;
  // True for Cloudflare Stream adaptive-HLS sources (.m3u8). Played via
  // hls.js on browsers without native HLS; Safari/iOS play it directly.
  isHls?: boolean;
}) {
  const videoRef = useRef<any>(null);
  // Mirror play-state into refs so the source-wiring effect can autoplay
  // an HLS stream the moment its manifest parses without re-running (and
  // tearing down hls.js) every time isActive/paused change.
  const isActiveRef = useRef(isActive); isActiveRef.current = isActive;
  const pausedRef = useRef(paused); pausedRef.current = paused;
  const [objectFit, setObjectFit] = useState<'cover' | 'contain'>('cover');
  // Show a loading spinner whenever the element is fetching/rebuffering
  // (initial load, a stall on a slow connection, or a seek) so a choppy
  // long video reads as "loading" instead of "frozen/broken".
  const [buffering, setBuffering] = useState(true);
  // Stash the loaded video's intrinsic aspect orientation so the
  // resize handler can recompute objectFit after the user rotates
  // their phone without waiting for another `loadedmetadata` event.
  const videoIsPortrait = useRef<boolean | null>(null);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (isActive && !paused) {
      attemptAutoplay(video, onAutoplayBlocked);
    } else {
      video.pause?.();
      if (!isActive) video.currentTime = 0;
    }
  }, [isActive, paused]);

  // Wire the media source. Progressive MP4 (legacy R2) and Safari/iOS HLS
  // set src directly. Other browsers (Chrome/Firefox/Edge) need hls.js to
  // play Cloudflare Stream's adaptive .m3u8 — attach it and autoplay once
  // the manifest parses if this card is active. Lazy-required so the
  // hls.js module never loads on native (where SmartWebVideo isn't used).
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !url) return;
    let hls: any = null;
    const nativeHls = !!video.canPlayType?.('application/vnd.apple.mpegurl');
    if (isHls && !nativeHls) {
      const Hls = require('hls.js').default || require('hls.js');
      if (Hls.isSupported()) {
        hls = new Hls({ enableWorker: true });
        hls.loadSource(url);
        hls.attachMedia(video);
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
          if (isActiveRef.current && !pausedRef.current) attemptAutoplay(video, onAutoplayBlocked);
        });
      } else {
        video.src = url; // no MSE + no native HLS: last-resort direct src
      }
    } else {
      video.src = url;
    }
    return () => { if (hls) { try { hls.destroy(); } catch {} } };
  }, [url, isHls]);

  // Pick objectFit for the current screen + video orientation.
  // Portrait video + portrait screen → cover (fill, crop sides).
  // Landscape video + landscape screen → cover. Mixed → contain so
  // the video stays whole (with letterboxing on the short axis).
  const computeFit = (vp: boolean) =>
    (window.innerHeight > window.innerWidth) // screen portrait
      ? (vp ? 'cover' : 'contain')
      : (vp ? 'contain' : 'cover');

  const handleMetadata = (e: any) => {
    const video = e.target;
    if (!video.videoWidth || !video.videoHeight) return;
    const vp = video.videoHeight > video.videoWidth;
    videoIsPortrait.current = vp;
    setObjectFit(computeFit(vp));
  };

  // Re-pick objectFit on orientation / resize. Without this, a video
  // that loaded in portrait keeps its portrait-screen fit when the
  // user rotates to landscape, which produces big black bars.
  useEffect(() => {
    const onResize = () => {
      if (videoIsPortrait.current == null) return;
      setObjectFit(computeFit(videoIsPortrait.current));
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('orientationchange', onResize);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('orientationchange', onResize);
    };
  }, []);

  // Wire seek + time-update for the channel scrubber. The parent
  // holds the seek function via ref; we (re)bind it whenever the
  // src changes since the underlying <video> element is stable but
  // the duration isn't known until metadata loads.
  useEffect(() => {
    if (!seekRef) return;
    seekRef.current = (t: number) => {
      const v = videoRef.current;
      if (!v || !Number.isFinite(t)) return;
      try { v.currentTime = Math.max(0, Math.min(t, v.duration || 0)); } catch {}
    };
    return () => { if (seekRef) seekRef.current = null; };
  }, [seekRef, url]);

  // Apply the remote-owned muted state to the element. Unmuting while the
  // active card is meant to be playing also kicks play() (the toggle is a
  // user gesture, so sound is allowed even if autoplay was blocked).
  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    v.muted = !!muted;
    if (!muted && isActiveRef.current && !pausedRef.current) { try { v.play?.().catch(() => {}); } catch {} }
  }, [muted, url]);

  // Debounced buffering indicator. HLS fires `waiting`/`stalled` routinely
  // at segment boundaries and quality switches even while playing fine, so
  // showing the spinner on every one made it flash over a playing movie.
  // Only show it if the stall actually lasts (~450ms); any time the
  // playhead advances (timeupdate) we know it's playing and clear it.
  const bufTimerRef = useRef<any>(null);
  const showBufferingSoon = () => {
    if (bufTimerRef.current) return;
    bufTimerRef.current = setTimeout(() => { bufTimerRef.current = null; setBuffering(true); }, 450);
  };
  const clearBuffering = () => {
    if (bufTimerRef.current) { clearTimeout(bufTimerRef.current); bufTimerRef.current = null; }
    setBuffering(false);
  };

  const handleTimeUpdate = (e: any) => {
    clearBuffering(); // playhead advanced ⇒ actually playing, not buffering
    if (!onTime) return;
    const v = e.target;
    onTime(v.currentTime || 0, v.duration || 0);
  };

  return (
    <div style={{ position: 'relative', width: '100%', height: '100%' }}>
      <video
        ref={videoRef}
        // src is set imperatively by the source-wiring effect above
        // (progressive/native-HLS via .src, hls.js via attachMedia).
        // Let the browser buffer ahead aggressively — R2 serves HTTP range
        // requests, so this fills the buffer past the playhead and smooths
        // out long-video playback on uneven connections.
        preload="auto"
        onLoadStart={() => setBuffering(true)}
        onWaiting={showBufferingSoon}
        onStalled={showBufferingSoon}
        onSeeking={showBufferingSoon}
        onPlaying={clearBuffering}
        onCanPlay={clearBuffering}
        onLoadedData={clearBuffering}
        onLoadedMetadata={(e) => {
          handleMetadata(e);
          // Push an initial 0 / duration tick so the scrubber knows
          // the total length before the user has played anything.
          if (onTime) onTime(0, (e.target as any).duration || 0);
        }}
        onTimeUpdate={handleTimeUpdate}
        style={{ width: '100%', height: '100%', objectFit, display: 'block', backgroundColor: '#000' }}
        onEnded={onEnded}
        loop={!!loop}
        playsInline controls={false}
      />
      {isActive && buffering && (
        <div style={{
          position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
          display: 'flex', alignItems: 'center', justifyContent: 'center',
          pointerEvents: 'none',
        }}>
          <div style={{
            width: 56, height: 56, borderRadius: 28,
            backgroundColor: 'rgba(0,0,0,0.45)',
            display: 'flex', alignItems: 'center', justifyContent: 'center',
          }}>
            <ActivityIndicator size="large" color="#FFFFFF" />
          </div>
        </div>
      )}
    </div>
  );
}

// Sign-up teaser shown in place of a locked (obi_only / followers)
// broadcast during logged-out browse. Fills the channel page exactly
// like a real card so vertical/horizontal navigation stays seamless —
// flipping onto a locked broadcast just lands here instead of playing.
function LockedBroadcastCard({
  item, height, accent, onSignUp,
}: { item: VideoPost; height: DimensionValue; accent: string; onSignUp?: () => void }) {
  const tier = item.lock_visibility === 'followers' ? 'Followers' : 'Obi members';
  const handle = item.orig_username || item.username;
  const avatar = item.avatar_url;
  return (
    <View style={{ height, width: '100%' as any, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
      <View style={{ width: 72, height: 72, borderRadius: 0, borderWidth: 1, borderColor: '#2A2A2A', backgroundColor: '#141414', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', marginBottom: 18 }}>
        {avatar
          ? <Image source={{ uri: mediaUri(avatar) }} style={{ width: 72, height: 72, opacity: 0.5 }} />
          : <Text style={{ color: '#FFFFFF', fontSize: 26, fontWeight: '700' }}>{(handle?.[0] || '?').toUpperCase()}</Text>}
      </View>
      <Text style={{ fontSize: 38, marginBottom: 14 }}>🔒</Text>
      <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginBottom: 6 }}>@{handle}</Text>
      <Text style={{ color: '#AAAAAA', fontSize: 14, textAlign: 'center', lineHeight: 21, marginBottom: 22 }}>
        This broadcast is for{' '}
        <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{tier} only</Text>.
        {'\n'}Sign up to watch.
      </Text>
      <TouchableOpacity
        style={{ backgroundColor: accent, paddingVertical: 14, paddingHorizontal: 44 }}
        onPress={() => onSignUp?.()}
        activeOpacity={0.85}
      >
        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>Sign Up</Text>
      </TouchableOpacity>
    </View>
  );
}

function VideoCard({
  item, isActive, token, height, handedness, hideUI = false,
  publicMode = false, onSignUp,
  onRebroadcastChange, onCommentCountChange,
  onPostDelete,
  isFullscreen = false,
  isLandscape = false,
  recentlyTapped = true,
  onContentEnd,
  loopPost = false,
  loopTrack = false,
  muted = false,
}: {
  item: VideoPost;
  isActive: boolean;
  token: string;
  // Logged-out browse: a `locked` item renders the sign-up teaser
  // instead of media, and every interaction calls onSignUp().
  publicMode?: boolean;
  onSignUp?: () => void;
  height: DimensionValue;
  muted?: boolean;
  handedness: 'right' | 'left';
  hideUI?: boolean;
  isFullscreen?: boolean;
  // True when phone is rotated to landscape. Triggers immersive
  // chrome auto-hide (Actions + bottom-info text gated on
  // recentlyTapped). Badges stay visible either way.
  isLandscape?: boolean;
  // True for ~3s after any screen tap. Drives scrubber auto-hide in
  // portrait + full chrome auto-hide in landscape.
  recentlyTapped?: boolean;
  onRebroadcastChange?: (postId: string, value: boolean) => void;
  onCommentCountChange?: (postId: string, delta: number) => void;
  // Parent removes the post from the videos list when the owner
  // deletes from the in-broadcast hamburger.
  onPostDelete?: (postId: string) => void;
  onContentEnd?: () => void;
  loopPost?: boolean;   // loop the entire post (video or album)
  loopTrack?: boolean;  // album only: loop just the current track
}) {
  const { accent } = useAccent();
  const { user } = useAuthStore();
  // Same story as CommentsOverlay — the channel-card caption was
  // rendering raw text, bypassing the censor. Subscribe here so the
  // card re-renders when the toggle flips, and run displayCaption
  // through filterText below.
  const { isFiltered } = useFilter();
  const [liked, setLiked]             = useState(item.liked_by_me);
  const [likes, setLikes]             = useState(Number(item.like_count));
  const [rebroadcast, setRebroadcast] = useState(item.rebroadcast_by_me);
  const [rebroadcastedTracks, setRebroadcastedTracks] = useState<Set<string>>(new Set());
  const [rebroadcasts, setRebroadcasts] = useState(Number(item.repost_count));
  const [broadcasting, setBroadcasting] = useState(false);
  const [paused, setPaused]           = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [commentCount, setCommentCount] = useState(Number(item.comment_count));
  const [showReport, setShowReport] = useState(false);
  const [downloading, setDownloading] = useState(false);
  // Owner-only edit / delete state for the in-broadcast hamburger
  // menu. liveCaption shadows item.caption so an edit reflects in the
  // bottom info stack immediately without a feed refetch.
  const [showOwnerMenu, setShowOwnerMenu] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [liveCaption, setLiveCaption] = useState<string | null>(item.caption);
  // Scrubber state — current playhead + total duration in seconds.
  // Powered by SmartWebVideo's onTime callback (timeupdate events).
  // seekRef is filled by SmartWebVideo with a function that jumps
  // the underlying <video> element to a specific timestamp.
  const [curTime, setCurTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const seekRef = useRef<((t: number) => void) | null>(null);
  const scrubBarRef = useRef<any>(null);
  // Local "preview" time during an active drag — keeps the bar's
  // visual fill responsive even though the underlying video element
  // is also being seeked in real time.
  const [scrubPreview, setScrubPreview] = useState<number | null>(null);
  // Playback-restore (after an iOS reopen-reload). Set when the browser
  // blocks the auto-resume so we can surface a one-tap overlay. The ref
  // guards so we only apply a given restore once per card activation.
  const [needsResumeTap, setNeedsResumeTap] = useState(false);
  const restoreAppliedRef = useRef(false);

  const isAlbum = item.media_type === 'album';
  const [albumTracks, setAlbumTracks] = useState<any[]>([]);
  const [currentTrackIdx, setCurrentTrackIdx] = useState(0);
  // Spinner over the album art while a track is fetching/rebuffering, so
  // music loading on a slow connection reads as "loading", not stalled.
  const [musicBuffering, setMusicBuffering] = useState(false);
  const trackIdxRef        = useRef(0);
  const albumTotalRef      = useRef(0);
  // Live duration mirror — the restore seek's retry loop reads this so
  // it doesn't close over a stale duration of 0 before metadata loads.
  const durationRef        = useRef(0);
  useEffect(() => { trackIdxRef.current   = currentTrackIdx; },  [currentTrackIdx]);
  useEffect(() => { albumTotalRef.current = albumTracks.length; }, [albumTracks]);
  useEffect(() => { durationRef.current   = duration; }, [duration]);

  useEffect(() => {
    // Only the active card owns the shared track controller, so
    // inactive cards no longer null it out and clobber the active
    // album's left/right track navigation.
    if (!isActive) return;
    if (!isAlbum) { _trackCtrl = null; return; }
    // Track navigation is NON-wrapping at the album boundary so the
    // remote / swipe can fall through to the next broadcast on the
    // channel. goRight/goLeft handle the wrap themselves when the
    // album is the only broadcast on the channel (preserves the
    // "single-album channel cycles forever" behavior). Previously
    // canNext/canPrev returned true unconditionally, which trapped
    // the user inside the first album on every multi-broadcast
    // channel — they could never reach broadcasts 2..N.
    _trackCtrl = {
      canNext: () => trackIdxRef.current + 1 < albumTotalRef.current,
      canPrev: () => trackIdxRef.current > 0,
      next: () => setCurrentTrackIdx(i => (i + 1) % albumTotalRef.current),
      prev: () => setCurrentTrackIdx(i => (i - 1 + albumTotalRef.current) % albumTotalRef.current),
    };
    return () => { _trackCtrl = null; };
  }, [isActive, isAlbum]);

  const [artworkFit, setArtworkFit] = useState<'contain' | 'cover'>('contain');
  const audioRef = useRef<any>(null);
  const lastAlbumTap = useRef<number>(0);

  const handleAlbumTap = () => {
    const now = Date.now();
    // Toggle paused IMMEDIATELY so audio + visual stay in sync with
    // the tap. The previous version waited 350ms to disambiguate from
    // a double-tap, which made play/pause feel laggy and inconsistent
    // when rapid-tapping. Now a double-tap simply toggles twice (net
    // no change in pause state) AND flips artwork fit — costs a brief
    // ~200ms audio gap during the double-tap, which is acceptable
    // since artwork-fit toggling is a rare interaction and pause is
    // the common one.
    setPaused(prev => !prev);
    if (now - lastAlbumTap.current < 350) {
      setArtworkFit(f => f === 'contain' ? 'cover' : 'contain');
      lastAlbumTap.current = 0;
    } else {
      lastAlbumTap.current = now;
    }
  };

  useEffect(() => {
    if (!isAlbum) return;
    // Locked teasers carry no playable media — don't fetch tracks.
    if (publicMode && item.locked) return;
    // Public browse reads tracks from the unauthenticated /public-tracks
    // endpoint (only public tracks); the signed-in path uses /tracks.
    const url = publicMode
      ? API_URL + '/api/posts/' + item.id + '/public-tracks'
      : API_URL + '/api/posts/' + item.id + '/tracks';
    fetch(url, publicMode ? {} : { headers: { Authorization: 'Bearer ' + token } })
      .then(r => r.json())
      .then(d => { if (d.tracks) setAlbumTracks(d.tracks); })
      .catch(() => {});
    // Include is_following so unfollowing re-fetches and drops any
    // followers-only tracks that the backend now refuses to return.
    // Without this the per-album tracks state stays cached from the
    // followed-state fetch and the locked tracks keep playing.
  }, [item.id, isAlbum, item.is_following, publicMode]);

  // If the active track index falls off the end of the list (e.g.
  // we were on a followers-only track that just got revoked), snap
  // back to track 0 so the UI keeps a valid pointer.
  useEffect(() => {
    if (currentTrackIdx >= albumTracks.length && albumTracks.length > 0) {
      setCurrentTrackIdx(0);
    }
  }, [albumTracks.length, currentTrackIdx]);

  // Snap the scrubber to 0 on track change so we don't briefly show
  // the prior track's playhead at the wrong duration before the new
  // <audio> element fires onLoadedMetadata. Video posts never hit
  // this (they have no albumTracks); gated on isAlbum to avoid
  // clobbering video scrubber state.
  useEffect(() => {
    if (isAlbum) { setCurTime(0); setDuration(0); }
  }, [currentTrackIdx, isAlbum]);

  // ── Album audio (web): ONE persistent <audio> element ─────────────
  // We swap its `src` imperatively instead of remounting per track (the
  // old `key={currentTrackIdx}`). A freshly-mounted element has no
  // active media session, so once the phone locked iOS blocked its
  // play() and the next track never started. Reusing one element keeps
  // the background audio session alive — playback rolls into the next
  // track AND powers the MediaSession lock-screen controls.
  const loadedSrcRef = useRef<string | null>(null);

  // Push now-playing metadata + state to the OS (lock screen / hardware
  // media keys). No-op where MediaSession is unsupported. Music only.
  const setMediaSession = useCallback((idx: number, playing: boolean) => {
    if (Platform.OS !== 'web' || typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const t = albumTracks[idx];
    const MM = (typeof window !== 'undefined' && (window as any).MediaMetadata) || null;
    const ms: any = (navigator as any).mediaSession;
    if (t && MM) {
      const title = t.title || item.album_title || 'Track';
      const artist = item.display_name || ('@' + item.username);
      const album = item.album_title || item.orig_album_title || '';
      const cover = mediaUri(item.media_url || item.orig_media_url || '') || '';
      // Multiple size hints (same URL, no `type` so iOS sniffs it) — more
      // robust than a single 512 entry with a possibly-wrong mime.
      const artwork = cover ? [
        { src: cover, sizes: '96x96' },
        { src: cover, sizes: '256x256' },
        { src: cover, sizes: '512x512' },
      ] : [];
      // Build WITH artwork, but fall back to text-only metadata if the
      // artwork entry makes iOS reject the whole MediaMetadata — a bad
      // cover must not nuke the entire lock-screen card.
      try { ms.metadata = new MM({ title, artist, album, artwork }); }
      catch { try { ms.metadata = new MM({ title, artist, album }); } catch {} }
    }
    try { ms.playbackState = playing ? 'playing' : 'paused'; } catch {}
  }, [albumTracks, item.media_url, item.orig_media_url, item.album_title, item.orig_album_title, item.display_name, item.username]);

  // Load + (optionally) play a track on the persistent element. Sets src
  // imperatively so the swap stays inside the same element/audio session
  // — the key to iOS background continuation.
  const playTrackAt = useCallback((idx: number, autoplay: boolean) => {
    const a = audioRef.current;
    const t = albumTracks[idx];
    if (!a || !t) return;
    const url = mediaUri(t.audio_url);
    if (url) {
      a.src = url;
      loadedSrcRef.current = url;
      try { a.currentTime = 0; } catch {}
      if (autoplay) a.play?.().catch(() => {});
    }
    setCurrentTrackIdx(idx);
    setMediaSession(idx, autoplay);
  }, [albumTracks, setMediaSession]);

  // Non-wrapping at the album boundary: next past the last track hands
  // off to the channel (loopPost restarts the album; otherwise the
  // parent advances to the next broadcast). Drives onEnded + the
  // lock-screen next button.
  const goNextTrack = useCallback(() => {
    const next = trackIdxRef.current + 1;
    if (next < albumTotalRef.current) playTrackAt(next, true);
    else if (loopPost) playTrackAt(0, true);
    else onContentEnd?.();
  }, [playTrackAt, loopPost, onContentEnd]);

  const goPrevTrack = useCallback(() => {
    const prev = trackIdxRef.current - 1;
    if (prev >= 0) playTrackAt(prev, true);
    else { const a = audioRef.current; if (a) { try { a.currentTime = 0; } catch {} a.play?.().catch(() => {}); } }
  }, [playTrackAt]);

  // Keep the element's src synced to the active track + honor play/pause
  // + activation. Replaces the old per-track key remount.
  useEffect(() => {
    if (!isAlbum || Platform.OS !== 'web') return;
    const audio = audioRef.current;
    if (!audio) return;
    const t = albumTracks[currentTrackIdx];
    if (t) {
      const url = mediaUri(t.audio_url);
      if (url && loadedSrcRef.current !== url) { audio.src = url; loadedSrcRef.current = url; }
    }
    // Play UNCONDITIONALLY: calling play() on an already-playing element
    // is a harmless no-op and never throws AbortError (only a pause()
    // interrupting a play() does). This redundant play() is load-bearing
    // for LOCKED auto-advance — when a track ends and we swap src, iOS
    // can reject the in-handler play(), and this is the retry that rolls
    // it into the next song. Pause STAYS guarded so a lock-screen resume
    // isn't aborted mid-play().
    if (isActive && !paused) audio.play?.().catch(() => {});
    else {
      if (!audio.paused) audio.pause?.();
      if (!isActive) { audio.currentTime = 0; setCurrentTrackIdx(0); }
    }
    if (isActive) setMediaSession(currentTrackIdx, isActive && !paused);
  }, [isActive, paused, isAlbum, currentTrackIdx, albumTracks, setMediaSession]);

  // Only the ACTIVE album card owns the singleton MediaSession action
  // handlers (play/pause/next/prev); cleared when it deactivates so the
  // next active card can claim them.
  useEffect(() => {
    if (!isAlbum || Platform.OS !== 'web' || !isActive) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const ms: any = (navigator as any).mediaSession;
    const set = (k: string, fn: any) => { try { ms.setActionHandler(k, fn); } catch {} };
    set('play', () => {
      // setPaused(false) MUST be synchronous and FIRST. The sync effect
      // keys off `paused`; if it ran while this was still true it would
      // pause() the element mid-play() → AbortError → iOS drops the whole
      // session ("Not Playing", metadata cleared). Flip state, THEN play.
      setPaused(false);
      try { ms.playbackState = 'playing'; } catch {}
      audioRef.current?.play?.().catch(() => {});
    });
    set('pause', () => { audioRef.current?.pause?.(); setPaused(true); try { ms.playbackState = 'paused'; } catch {} });
    set('nexttrack', () => goNextTrack());
    set('previoustrack', () => goPrevTrack());
    return () => { ['play', 'pause', 'nexttrack', 'previoustrack'].forEach(k => set(k, null)); };
  }, [isAlbum, isActive, goNextTrack, goPrevTrack]);

  const isRebroadcast = !!item.original_post_id;
  const videoUrl = isRebroadcast && item.orig_media_url
    ? (mediaUri(item.orig_media_url) || '')
    : item.media_url ? (mediaUri(item.media_url) || '') : '';

  // Cloudflare Stream videos carry no media_url (the bytes live on
  // Cloudflare, served as adaptive HLS). A video post with no resolvable
  // media URL is therefore a Stream broadcast — we lazily fetch a signed
  // HLS URL from the backend when the card is active and poll while
  // Cloudflare is still transcoding.
  const isStreamVideo = item.media_type === 'video' && !videoUrl;
  const [streamUrl, setStreamUrl] = useState<string | null>(null);
  const [streamPhase, setStreamPhase] = useState<'idle' | 'loading' | 'processing' | 'ready' | 'error' | 'failed'>('idle');
  const [streamPct, setStreamPct] = useState<number | null>(null);
  const [streamDuration, setStreamDuration] = useState<number | null>(null);
  useEffect(() => {
    if (Platform.OS !== 'web' || !isStreamVideo || !isActive) return;
    // Locked teasers never play — skip the stream-url fetch entirely.
    if (publicMode && item.locked) return;
    let cancelled = false;
    let timer: any = null;
    const load = async () => {
      try {
        const res = await fetch(`${API_URL}/api/posts/${item.id}/stream-url`, {
          headers: token ? { Authorization: `Bearer ${token}` } : {},
        });
        const d = await res.json().catch(() => ({}));
        if (cancelled) return;
        if (res.ok && d.stream && d.status === 'ready' && d.hlsUrl) {
          setStreamUrl(d.hlsUrl);
          if (typeof d.durationSeconds === 'number') setStreamDuration(d.durationSeconds);
          setStreamPhase('ready');
        } else if (res.ok && d.stream && d.status === 'failed') {
          // Terminal: the upload never finished / transcode errored. Stop
          // polling and tell the user to re-upload (don't spin forever).
          setStreamPhase('failed');
        } else if (res.ok && d.stream) {
          // Still transcoding — show "processing" and re-poll.
          setStreamPhase('processing');
          setStreamPct(typeof d.pct === 'number' ? d.pct : null);
          timer = setTimeout(load, 8000);
        } else {
          setStreamPhase('error');
        }
      } catch {
        if (!cancelled) setStreamPhase('error');
      }
    };
    setStreamPhase('loading');
    setStreamUrl(null);
    load();
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [isStreamVideo, isActive, item.id, token]);

  // CRT frame is brand identity for the cinematic (long-form) experience, but
  // it shouldn't sit on short clips. Enable it only for videos longer than 10
  // minutes. Duration for stream videos comes from /stream-url (streamDuration);
  // legacy R2 videos fall back to the post field or the loaded player duration.
  const crtVideoSeconds = isStreamVideo ? streamDuration : (item.duration_seconds ?? duration);
  const crtDisabled = crtVideoSeconds != null && crtVideoSeconds > 0 && crtVideoSeconds <= CRT_MIN_SECONDS;

  const displayUsername = isRebroadcast ? (item.orig_username || item.username) : item.username;
  // Owners can edit their non-rebroadcast caption inline; reflect that
  // immediately via liveCaption. Rebroadcasts always show the source
  // caption (you don't edit a rebroadcast's metadata).
  const displayCaption = isRebroadcast ? item.orig_caption : liveCaption;
  const displayOwnership = isRebroadcast ? (item.orig_ownership_type || item.ownership_type) : item.ownership_type;
  const displayCrawler = isRebroadcast ? (item.orig_crawler_enabled || false) : item.crawler_enabled;
  const targetPostId = isRebroadcast ? item.original_post_id! : item.id;

  useEffect(() => {
    if (isActive) setPaused(false);
  }, [isActive]);

  // ── Playback persistence (web) ────────────────────────────────────
  // The active card publishes what's playing so we can restore it after
  // iOS force-reloads the PWA on reopen. Cheap module-ref writes; the
  // actual localStorage snapshot happens at backgrounding (see
  // services/channels-playback). curTime in deps → updates as it plays.
  useEffect(() => {
    if (Platform.OS !== 'web' || !isActive) return;
    setNowPlaying({
      postId: item.id,
      slot: item.slot_number ?? null,
      mediaType: isAlbum ? 'music' : 'video',
      trackIdx: currentTrackIdx,
      position: curTime,
      duration,
      paused,
      savedAt: Date.now(),
    });
  }, [isActive, curTime, currentTrackIdx, paused, duration, item.id, isAlbum]);

  // When this card stops being active (scrolled away / left the tab),
  // mark our snapshot paused so a later background-from-the-feed doesn't
  // auto-resume music the user already walked away from. A new active
  // card immediately overwrites _now, so this only "sticks" when nothing
  // else is playing.
  useEffect(() => {
    if (Platform.OS !== 'web' || isActive) return;
    setNeedsResumeTap(false);
    const n = getNowPlaying();
    if (n && n.postId === item.id && !n.paused) setNowPlaying({ ...n, paused: true });
  }, [isActive, item.id]);

  // ── Playback restore ──────────────────────────────────────────────
  // When this card becomes the active one and matches the saved restore
  // intent, jump the track + playhead back to where the user left off.
  // Music tries to resume (tap-to-resume overlay if the browser blocks
  // autoplay after the reload); video restores PAUSED at the saved spot.
  // Defined after the auto-unpause effect above so our paused override
  // for video wins on the same activation.
  useEffect(() => {
    if (Platform.OS !== 'web' || !isActive || restoreAppliedRef.current) return;
    const r = getPendingRestore();
    if (!r || r.postId !== item.id) return;
    consumePendingRestore();
    restoreAppliedRef.current = true;

    const wantPlay = r.mediaType === 'music' && !r.paused;
    if (isAlbum && typeof r.trackIdx === 'number' && r.trackIdx > 0) {
      setCurrentTrackIdx(r.trackIdx);
    }
    if (!isAlbum) setPaused(true);  // video: land paused at the saved spot

    // Seek once the media element reports a duration. Retry briefly:
    // metadata (and, for albums, the <audio> remounted by the track set
    // above) isn't ready synchronously.
    let tries = 0;
    const seekWhenReady = () => {
      tries++;
      if (isAlbum) {
        const a = audioRef.current;
        if (a && (a.duration || 0) > 0) {
          try { a.currentTime = Math.min(r.position, Math.max(0, a.duration - 0.3)); } catch {}
          if (wantPlay) {
            const p = a.play?.();
            if (p && typeof p.then === 'function') {
              p.then(() => setPaused(false)).catch(() => setNeedsResumeTap(true));
            }
          }
          return;
        }
      } else if (seekRef.current && durationRef.current > 0) {
        seekRef.current(r.position);
        return;
      }
      if (tries < 16) setTimeout(seekWhenReady, 250);
    };
    setTimeout(seekWhenReady, 120);
  }, [isActive, item.id, isAlbum, duration]);

  const handleLike = async () => {
    if (publicMode) { onSignUp?.(); return; }
    playClick();
    setLiked(!liked);
    setLikes(liked ? likes - 1 : likes + 1);
    try {
      await fetch(`${API_URL}/api/posts/${item.id}/like`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` },
      });
    } catch {}
  };

  // Download this broadcast as an MP4 with the channel chrome (handle +
  // visibility + Protected/Fair Use) burned in — like a screen-grab of
  // the broadcast, minus the screen-recording. The backend encodes once
  // and caches in R2, then hands back a short-lived presigned URL whose
  // Content-Disposition makes the browser save it. accent is passed so the
  // burned-in marks match the viewer's in-app accent. Only shown on
  // non-rebroadcast videos the viewer is allowed to download (owner always;
  // others only when the creator enabled it — backend re-checks regardless).
  const handleDownload = async () => {
    if (publicMode) { onSignUp?.(); return; }
    if (downloading) return;
    playClick();
    setDownloading(true);
    try {
      const r = await fetch(
        `${API_URL}/api/posts/${item.id}/download?accent=${encodeURIComponent(accent)}`,
        { headers: { Authorization: `Bearer ${token}` } },
      );
      const d = await r.json().catch(() => ({} as any));
      if (!r.ok || !d?.url) {
        const msg = d?.error || 'Download is not available for this video';
        if (Platform.OS === 'web') window.alert(msg); else Alert.alert('Download', msg);
        return;
      }
      if (Platform.OS === 'web') {
        const a = document.createElement('a');
        a.href = d.url;
        a.download = d.filename || 'obi-video.mp4';
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        // Native: hand the signed URL to the OS browser, which honors the
        // attachment disposition and saves the file.
        Linking.openURL(d.url);
      }
    } catch {
      const msg = 'Download failed — please try again';
      if (Platform.OS === 'web') window.alert(msg); else Alert.alert('Download', msg);
    } finally {
      setDownloading(false);
    }
  };

  const handleRebroadcast = async () => {
    if (publicMode) { onSignUp?.(); return; }
    if (broadcasting) return;
    const trackId = isAlbum && albumTracks[currentTrackIdx]?.id ? albumTracks[currentTrackIdx].id : null;
    if (item.username === user?.username && !isRebroadcast) return;
    setBroadcasting(true);
    try {
      // For albums the icon's color reads from rebroadcastedTracks
      // (a per-track Set) so we mirror the toggle there alongside the
      // post-level rebroadcast boolean. Without this the number flips
      // but the icon stays white because the Set never updates.
      if (rebroadcast) {
        const r = await fetch(`${API_URL}/api/posts/${targetPostId}/rebroadcast`, {
          method: 'DELETE',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ trackId }),
        });
        if (r.ok) {
          setRebroadcast(false);
          setRebroadcasts(v => Math.max(v - 1, 0));
          if (trackId) {
            setRebroadcastedTracks(prev => {
              const n = new Set(prev); n.delete(trackId); return n;
            });
          }
          onRebroadcastChange?.(item.id, false);
        }
      } else {
        const r = await fetch(`${API_URL}/api/posts/${targetPostId}/rebroadcast`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ trackId }),
        });
        if (r.ok) {
          setRebroadcast(true);
          setRebroadcasts(v => v + 1);
          if (trackId) {
            setRebroadcastedTracks(prev => {
              const n = new Set(prev); n.add(trackId); return n;
            });
          }
          onRebroadcastChange?.(item.id, true);
        }
      }
    } catch {}
    finally { setBroadcasting(false); }
  };

  const canRebroadcast = item.username !== user?.username || isRebroadcast;

  // Right-handed users get the remote on the right edge (where their
  // thumb naturally reaches) and the like/comment/share actions
  // mirrored to the left. Left-handed mode swaps both. Defaults to
  // right-handed; persisted via 'obi_handedness_v2' in localStorage.
  const actionsLeft = handedness === 'right';

  // Effective chrome visibility. The Show/Hide pill controls hideUI
  // explicitly; landscape additionally hides chrome whenever the
  // user is idle for >3s so the smaller (wider) video isn't covered
  // by the action rail / text stack. Tap anywhere to reveal again.
  const effectiveHideUI = hideUI || (isLandscape && !recentlyTapped);

  const Actions = () => (
    <View style={{
      position: 'absolute',
      left: actionsLeft ? 12 : undefined,
      right: actionsLeft ? undefined : 12,
      // Landscape: the viewport is short, so 120px-from-bottom puts
      // the rail mid-screen over the video. Anchor flush near the
      // tab bar instead, and tighten the icon gap for vertical fit.
      bottom: isLandscape ? 16 : 120,
      alignItems: 'center', gap: isLandscape ? 12 : 20,
      // hideUI: tapping the on-screen Show/Hide pill (or the legacy
      // double-tap gesture) collapses the action rail along with the
      // rest of the channel chrome. pointerEvents:'none' so taps
      // pass through to the video for play/pause. In landscape, the
      // rail also fades after 3s of no contact for an immersive view.
      opacity: effectiveHideUI ? 0 : 1,
      pointerEvents: effectiveHideUI ? 'none' : 'auto',
    } as any}>
      {/* Avatar */}
      {!isFullscreen && (
        <CreatorAvatar avatarUrl={item.avatar_url} username={displayUsername} publicMode={publicMode} />
      )}

      {!isFullscreen && <View style={{ alignItems: 'center', gap: 4 }}>
        <TouchableOpacity onPress={handleLike}>
          <Text style={{ fontSize: 26, color: liked ? accent : '#FFFFFF' }}>{liked ? '♥' : '♡'}</Text>
        </TouchableOpacity>
        <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600' }}>{likes}</Text>
      </View>}

      {!isFullscreen && <View style={{ alignItems: 'center', gap: 4 }}>
        <TouchableOpacity onPress={() => publicMode ? onSignUp?.() : setShowComments(true)}>
          <CommentIcon active={showComments} />
        </TouchableOpacity>
        <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600' }}>{commentCount}</Text>
      </View>}

      {/* Rebroadcast */}
      {!isFullscreen && canRebroadcast && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <TouchableOpacity onPress={handleRebroadcast} style={{ opacity: broadcasting ? 0.5 : 1 }}>
            <ChannelsTvIcon
              color={(() => {
                if (isAlbum && albumTracks[currentTrackIdx]?.id) {
                  const tid = albumTracks[currentTrackIdx].id;
                  // Highlight if the user has toggled-rebroadcast this
                  // track in-session, OR if the row itself IS the
                  // user's rebroadcast of that track (own-channel
                  // view).
                  const ownTrackReb =
                    isRebroadcast &&
                    item.original_track_id === tid &&
                    item.username === user?.username;
                  return (rebroadcastedTracks.has(tid) || ownTrackReb)
                    ? accent : '#FFFFFF';
                }
                return rebroadcast ? accent : '#FFFFFF';
              })()}
              size={24}
            />
          </TouchableOpacity>
          <Text style={{ color: rebroadcast ? accent : '#FFFFFF', fontSize: 11, fontWeight: '600' }}>
            {rebroadcasts > 0 ? rebroadcasts : ''}
          </Text>
        </View>
      )}

      {/* Download — saves an MP4 with the channel chrome burned in.
          Shown on non-rebroadcast videos: always for the owner, and for
          others only when the creator enabled downloads. The backend
          re-enforces the gate. */}
      {!isFullscreen && !isRebroadcast && (item.username === user?.username || item.downloads_enabled) && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <TouchableOpacity onPress={handleDownload} disabled={downloading} style={{ opacity: downloading ? 0.5 : 1 }}>
            {downloading
              ? <ActivityIndicator size="small" color="#FFFFFF" />
              : <Text style={{ fontSize: 24, color: '#FFFFFF', lineHeight: 26 }}>⤓</Text>}
          </TouchableOpacity>
        </View>
      )}

      {/* Report (broadcasts are posts at the DB level). Hidden on
          your own content and in fullscreen mode so the report icon
          doesn't clutter immersive viewing. */}
      {!isFullscreen && item.username !== user?.username && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <TouchableOpacity onPress={() => publicMode ? onSignUp?.() : setShowReport(true)}>
            <Text style={{ fontSize: 22, color: '#FFFFFF' }}>⚐</Text>
          </TouchableOpacity>
        </View>
      )}

      {/* Owner hamburger — only on your own broadcasts, hidden in
          fullscreen. Opens Edit (when editable) + Delete. Rebroadcasts
          show Delete only — you can't edit a rebroadcast's metadata,
          the source owner does that. */}
      {!isFullscreen && item.username === user?.username && (
        <View style={{ alignItems: 'center', gap: 4 }}>
          <TouchableOpacity
            onPress={() => setShowOwnerMenu(o => !o)}
            style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center', backgroundColor: showOwnerMenu ? 'rgba(255,255,255,0.12)' : 'transparent', borderWidth: 1, borderColor: showOwnerMenu ? '#FFFFFF' : 'rgba(255,255,255,0.25)' }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', letterSpacing: 1 }}>···</Text>
          </TouchableOpacity>
        </View>
      )}

    </View>
  );

  // Public browse: a locked (obi_only / followers) broadcast shows the
  // sign-up teaser in place of the media. Placed after every hook so
  // hook order is identical for locked and unlocked cards.
  if (publicMode && item.locked) {
    return <LockedBroadcastCard item={item} height={height} accent={accent} onSignUp={onSignUp} />;
  }

  return (
    <View style={{ height, width: '100%' as any, backgroundColor: '#0A0A0A' }}>
      <TouchableOpacity style={{ flex: 1 }} onPress={() => { isAlbum ? handleAlbumTap() : setPaused(p => !p); }} activeOpacity={1}>
        {isAlbum ? (
          <View style={{ flex: 1, backgroundColor: '#000' }}>
            <View style={{ flex: 1 }}>
              {/* Rebroadcast rows don't carry their own media_url —
                  the artwork lives on the original. Fall through to
                  orig_media_url so an album rebroadcast still shows
                  the right cover art. */}
              <Image
                source={{ uri: mediaUri(item.media_url || item.orig_media_url || '') }}
                style={{ width: '100%', height: '100%' } as any}
                resizeMode={artworkFit}
              />
              {isActive && !paused && musicBuffering && !needsResumeTap && (
                <View style={{
                  position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
                  alignItems: 'center', justifyContent: 'center',
                }} pointerEvents="none">
                  <View style={{ width: 56, height: 56, borderRadius: 28, backgroundColor: 'rgba(0,0,0,0.45)', alignItems: 'center', justifyContent: 'center' }}>
                    <ActivityIndicator size="large" color="#FFFFFF" />
                  </View>
                </View>
              )}
            </View>

            {/* Tap-to-resume: shown when the browser blocked auto-resume
                after an iOS reopen-reload. One tap is a user gesture, so
                play() is allowed. */}
            {needsResumeTap && (
              <TouchableOpacity
                onPress={(e: any) => {
                  e?.stopPropagation?.();
                  const a = audioRef.current;
                  const p = a?.play?.();
                  if (p && typeof p.then === 'function') {
                    p.then(() => { setPaused(false); setNeedsResumeTap(false); }).catch(() => {});
                  } else { setNeedsResumeTap(false); }
                }}
                activeOpacity={0.9}
                style={{
                  position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
                  alignItems: 'center', justifyContent: 'center',
                  backgroundColor: 'rgba(0,0,0,0.55)', zIndex: 50,
                }}
              >
                <View style={{ alignItems: 'center', gap: 10 }}>
                  <View style={{ width: 64, height: 64, borderWidth: 2, borderColor: accent, alignItems: 'center', justifyContent: 'center' }}>
                    <Svg width={26} height={26} viewBox="0 0 24 24"><Path d="M8 5v14l11-7z" fill={accent} /></Svg>
                  </View>
                  <Text style={{ color: '#FFFFFF', fontWeight: '800', fontSize: 14, letterSpacing: 1 }}>TAP TO RESUME</Text>
                  {albumTracks[currentTrackIdx]?.title ? (
                    <Text style={{ color: '#999999', fontSize: 12 }} numberOfLines={1}>{albumTracks[currentTrackIdx].title}</Text>
                  ) : null}
                </View>
              </TouchableOpacity>
            )}

            {Platform.OS === 'web' && albumTracks.length > 0 && albumTracks[currentTrackIdx] && (
              <audio
                // Intentionally NO `key`, `src`, or `autoPlay`: this is a
                // SINGLE persistent element whose source is swapped
                // imperatively by the album-audio effects above, so iOS
                // keeps the background audio session alive (rolls into
                // the next track when the phone is locked) and the
                // MediaSession lock-screen controls stay wired. The src
                // still goes through mediaUri() in those effects (an
                // <audio> tag can't send X-Invite-Key, so it needs the
                // ?invite= query; R2 keys 302 to a presigned URL).
                ref={audioRef}
                // Track ended (won't fire under loop-1, where the `loop`
                // attr repeats): advance / restart album / hand off.
                onEnded={() => goNextTrack()}
                onLoadStart={() => setMusicBuffering(true)}
                onWaiting={() => setMusicBuffering(true)}
                onStalled={() => setMusicBuffering(true)}
                onCanPlay={() => setMusicBuffering(false)}
                onPlaying={() => setMusicBuffering(false)}
                onLoadedMetadata={(e) => setDuration(e.currentTarget.duration || 0)}
                onTimeUpdate={(e) => {
                  const a = e.currentTarget;
                  setCurTime(a.currentTime || 0);
                  // timeupdate only fires while ACTUALLY playing, so it's
                  // the reliable signal to keep BOTH the lock-screen
                  // scrubber and the play/pause button state correct
                  // (fixes the button showing "play" while audio plays).
                  if (isActive && typeof navigator !== 'undefined' && 'mediaSession' in navigator
                      && a.duration && Number.isFinite(a.duration)) {
                    const ms: any = (navigator as any).mediaSession;
                    try {
                      ms.setPositionState({
                        duration: a.duration,
                        position: Math.min(a.currentTime || 0, a.duration),
                        playbackRate: a.playbackRate || 1,
                      });
                      if (!a.paused) ms.playbackState = 'playing';
                    } catch {}
                  }
                }}
                // Re-assert metadata + playback state at the exact moment
                // iOS activates the audio session — setting it only from a
                // React effect can land a beat too early for the lock
                // screen to latch onto it.
                // When the element ACTUALLY starts playing, force React
                // out of paused — otherwise a lock-screen resume whose
                // state update got throttled while locked would let the
                // sync effect immediately re-pause it (the "plays, pauses,
                // but won't resume" bug). onPause only nudges the OS state
                // (NOT React paused) so a programmatic src-swap during
                // auto-advance can't be mistaken for a user pause.
                onPlay={() => {
                  setPaused(false);
                  if (isActive) {
                    setMediaSession(trackIdxRef.current, true);
                    try { if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) (navigator as any).mediaSession.playbackState = 'playing'; } catch {}
                  }
                }}
                onPause={() => {
                  if (isActive) {
                    try { if (typeof navigator !== 'undefined' && 'mediaSession' in navigator) (navigator as any).mediaSession.playbackState = 'paused'; } catch {}
                  }
                }}
                loop={loopTrack}
                // NOT display:none — iOS won't populate the lock-screen Now
                // Playing card for a display:none media element. Keep it
                // rendered but visually gone (0×0, transparent).
                style={{ position: 'absolute', width: 0, height: 0, opacity: 0, pointerEvents: 'none' } as any}
              />
            )}
          </View>
        ) : Platform.OS === 'web' ? (
          isStreamVideo && streamPhase !== 'ready' ? (
            // Stream video not yet playable: loading the signed URL,
            // still transcoding on Cloudflare, or unavailable.
            <View style={{ flex: 1, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center', gap: 12 }}>
              {streamPhase === 'failed' ? (
                <>
                  <Text style={{ color: '#999999', fontSize: 28 }}>⚠</Text>
                  <Text style={{ color: '#888888', fontSize: 14, fontWeight: '600' }}>This video couldn't be processed</Text>
                  <Text style={{ color: '#555555', fontSize: 12, textAlign: 'center', paddingHorizontal: 32 }}>
                    The upload didn't finish. Please delete this post and upload it again.
                  </Text>
                </>
              ) : streamPhase === 'error' ? (
                <Text style={{ color: '#666666', fontSize: 13 }}>Video unavailable</Text>
              ) : (
                <>
                  <ActivityIndicator size="large" color="#FFFFFF" />
                  <Text style={{ color: '#666666', fontSize: 13 }}>
                    {streamPhase === 'processing'
                      ? `Processing video…${streamPct != null ? ` ${streamPct}%` : ''}`
                      : 'Loading…'}
                  </Text>
                  {streamPhase === 'processing' && (
                    <Text style={{ color: '#444444', fontSize: 11, textAlign: 'center', paddingHorizontal: 32 }}>
                      Longer videos take a few minutes to prepare for smooth streaming.
                    </Text>
                  )}
                </>
              )}
            </View>
          ) : (
            <CrtFrame disabled={crtDisabled}>
              <SmartWebVideo
                url={isStreamVideo ? (streamUrl as string) : videoUrl}
                isHls={isStreamVideo}
                isActive={isActive}
                paused={paused}
                onEnded={onContentEnd}
                loop={loopPost}
                onTime={(c, d) => {
                  if (!isActive) return;
                  setCurTime(c);
                  if (d && Number.isFinite(d)) setDuration(d);
                }}
                seekRef={seekRef}
                muted={muted}
                onAutoplayBlocked={() => setPaused(true)}
              />
            </CrtFrame>
          )
        ) : (
          <View style={{ flex: 1, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#666666', fontSize: 13 }}>Native broadcast coming soon</Text>
          </View>
        )}

        {paused && (
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
            <View style={{ width: 56, height: 56, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 28, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ fontSize: 22, color: '#FFFFFF', marginLeft: 4 }}>▶</Text>
            </View>
          </View>
        )}

      </TouchableOpacity>

      <Actions />

      {/* LIVE banner — floats over the player when this channel's creator is
          live-streaming; taps jump to their live page. Self-contained: renders
          nothing off-air. */}
      <LiveBanner username={displayUsername} hidden={effectiveHideUI} />

      {/* Bottom info — text stack (hidden under hideUI) above
          always-visible badge stack. The outer container has no
          opacity styling so its children control visibility
          independently. Badges always stay on per the brief:
          visibility/protection indicators are never hidden. */}
      <View style={{
        position: 'absolute',
        left: actionsLeft ? 70 : 12,
        right: actionsLeft ? 12 : 70,
        // Landscape: pull the text/scrubber/badge stack down close
        // to the action rail instead of floating mid-screen.
        // Portrait: sit just above the bottom tab bar (64px) with a
        // ~16px breathing gap. 80 was previously 100, which left a
        // 36px gap that felt like the info was floating mid-screen.
        bottom: isLandscape ? 12 : 80,
        gap: 4,
      }}>
        {/* Scrubber — renders for both video posts and album tracks
            (per-track scope for albums: resets at every track change
            via the useEffect on currentTrackIdx). Tap or drag anywhere
            on the bar to seek; for video the seek goes through
            SmartWebVideo's seekRef, for audio it sets the audio
            element's currentTime directly. Auto-hides after 3s of no
            screen contact (recentlyTapped) regardless of orientation;
            also hidden when the user collapses the chrome with the
            Show/Hide pill (hideUI). */}
        {isActive && Platform.OS === 'web' && duration > 0 && (
          <View style={{
            opacity: (hideUI || !recentlyTapped) ? 0 : 1,
            pointerEvents: (hideUI || !recentlyTapped) ? 'none' : 'auto',
            transitionProperty: 'opacity',
            transitionDuration: '300ms',
            paddingVertical: 4,
            marginBottom: 6,
          } as any}>
            <View
              ref={scrubBarRef}
              // Hit-area bar: 14px tall so touches land easily on
              // mobile, but the visible track inside is thinner so
              // it doesn't feel chunky. touchAction:'none' (web) tells
              // the browser this element handles its own touch
              // gestures — without it, vertical finger movement on the
              // scrubber bubbled up to the parent video FlatList as a
              // scroll, so dragging the playhead also paged between
              // videos. Same pattern used on the bottom tab background.
              onStartShouldSetResponder={() => true}
              onMoveShouldSetResponder={() => true}
              onResponderGrant={(e: any) => {
                const r = scrubBarRef.current?.getBoundingClientRect?.();
                if (!r) return;
                const x = e.nativeEvent.pageX - r.left;
                const frac = Math.max(0, Math.min(1, x / r.width));
                const t = frac * duration;
                setScrubPreview(t);
                if (isAlbum) {
                  const a = audioRef.current;
                  if (a) { try { a.currentTime = Math.max(0, Math.min(t, a.duration || 0)); } catch {} }
                } else {
                  seekRef.current?.(t);
                }
              }}
              onResponderMove={(e: any) => {
                const r = scrubBarRef.current?.getBoundingClientRect?.();
                if (!r) return;
                const x = e.nativeEvent.pageX - r.left;
                const frac = Math.max(0, Math.min(1, x / r.width));
                const t = frac * duration;
                setScrubPreview(t);
                if (isAlbum) {
                  const a = audioRef.current;
                  if (a) { try { a.currentTime = Math.max(0, Math.min(t, a.duration || 0)); } catch {} }
                } else {
                  seekRef.current?.(t);
                }
              }}
              onResponderRelease={() => setScrubPreview(null)}
              onResponderTerminate={() => setScrubPreview(null)}
              style={{
                height: 14, width: '100%', justifyContent: 'center',
                touchAction: 'none',
              } as any}
            >
              {/* Track */}
              <View style={{ height: 3, backgroundColor: 'rgba(255,255,255,0.25)' }}>
                {/* Filled portion */}
                <View style={{
                  height: '100%',
                  width: `${Math.max(0, Math.min(100, ((scrubPreview ?? curTime) / duration) * 100))}%`,
                  backgroundColor: accent,
                } as any} />
              </View>
              {/* Draggable thumb. Purely visual — the parent's 14px
                  hit area already catches touches; pointerEvents:none
                  here prevents the ball from stealing them and breaking
                  the existing seek responder. Same progress source as
                  the fill so the two stay in lockstep while scrubbing.
                  Centered in the 14px container with marginTop:-7;
                  marginLeft:-7 centers the ball horizontally on the
                  exact progress point so its midpoint aligns with the
                  fill's right edge, not its left. */}
              <View style={{
                position: 'absolute',
                left: `${Math.max(0, Math.min(100, ((scrubPreview ?? curTime) / duration) * 100))}%`,
                top: '50%',
                marginLeft: -7,
                marginTop: -7,
                width: 14, height: 14,
                borderRadius: 7,
                backgroundColor: accent,
                borderWidth: 1.5,
                borderColor: '#FFFFFF',
                shadowColor: '#000',
                shadowOffset: { width: 0, height: 1 },
                shadowOpacity: 0.45,
                shadowRadius: 2,
                pointerEvents: 'none',
              } as any} />
            </View>
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginTop: 3 }}>
              <Text style={{ color: '#AAAAAA', fontSize: 10, fontVariant: ['tabular-nums'] }}>
                {fmtTime(scrubPreview ?? curTime)}
              </Text>
              <Text style={{ color: '#666666', fontSize: 10, fontVariant: ['tabular-nums'] }}>
                {fmtTime(duration)}
              </Text>
            </View>
          </View>
        )}

        {/* Fadeable text stack — album title, rebroadcast tag,
            username, caption. Honors effectiveHideUI so it also
            fades in landscape after 3s idle. */}
        <View style={{
          gap: 4,
          opacity: effectiveHideUI ? 0 : 1,
          pointerEvents: effectiveHideUI ? 'none' : 'auto',
        } as any}>
          {isAlbum && albumTracks.length > 0 && (
            <View style={{ marginBottom: 6 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700', textShadowColor: 'rgba(0,0,0,0.9)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 6 }} numberOfLines={1}>
                {albumTracks[currentTrackIdx]?.title || ''}
              </Text>
              <Text style={{ color: '#AAAAAA', fontSize: 11, marginTop: 2 }}>
                Track {currentTrackIdx + 1} of {albumTracks.length}{(item.album_title || item.orig_album_title) ? '  ·  ' + (item.album_title || item.orig_album_title) : ''}
              </Text>
            </View>
          )}
          {isRebroadcast && (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: 2 }}>
              <ChannelsTvIcon color="#555555" size={12} />
              <Text style={{ color: '#555555', fontSize: 11 }}>
                Rebroadcast by {item.username === user?.username ? 'You' : '@' + item.username}
              </Text>
            </View>
          )}
          {/* Logged-out (publicMode) viewers must land on the public /u/
              profile — the authed /user/ route renders "user not found"
              without a session. Mirrors CreatorAvatar above. */}
          <TouchableOpacity onPress={() => router.push((publicMode ? `/u/${displayUsername}` : `/user/${displayUsername}`) as any)}>
            <Text style={{
              color: '#FFFFFF', fontWeight: '700', fontSize: 14,
              textShadowColor: 'rgba(0,0,0,0.9)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 6,
            }}>
              {displayUsername === user?.username ? 'You' : '@' + displayUsername}
            </Text>
          </TouchableOpacity>
          {displayCaption && (
            <Text style={{
              color: '#DDDDDD', fontSize: 13, lineHeight: 18,
              textShadowColor: 'rgba(0,0,0,0.9)', textShadowOffset: { width: 0, height: 1 }, textShadowRadius: 6,
            }} numberOfLines={3}>
              {isFiltered ? filterText(displayCaption) : displayCaption}
            </Text>
          )}
        </View>

        {/* Always-on indicators — visibility + Protected. These stay
            visible even when the rest of the chrome is hidden. */}
        <View style={{ gap: 4 }}>
          {(() => {
            // Visibility badge. For albums the visibility is per-track
            // — each track in album_tracks has its own visibility — so
            // the badge tracks whatever track is currently playing.
            // For non-album posts it falls back to the post's
            // visibility.
            const visibility =
              (isAlbum && albumTracks[currentTrackIdx]?.visibility) ||
              item.visibility;
            const meta: Record<string, { label: string; color: string }> = {
              public:    { label: 'Public',         color: '#FFFFFF' },
              obi_only:  { label: 'Obi Only',       color: accent },
              followers: { label: 'Followers Only', color: '#888888' },
              private:   { label: 'Private',         color: '#FF8A8A' },
            };
            const m = meta[visibility];
            if (!m) return null;
            const isPrivate = visibility === 'private';
            return (
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                {isPrivate
                  ? <Text style={{ fontSize: 10 }}>🔒</Text>
                  : <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: m.color }} />}
                <Text style={{ color: m.color, fontSize: 10, fontWeight: isPrivate ? '700' : '400' }}>{m.label}</Text>
              </View>
            );
          })()}
          {(() => {
            // Ownership is per-track for albums (each row in
            // album_tracks carries its own ownership_type), so the
            // badge tracks the currently-playing track. Non-album
            // posts fall back to the post-level ownership (which
            // already handles rebroadcasts via orig_ownership_type).
            //
            // Two ownership variants surface their own indicator dot:
            //   original  → filled accent dot + "Protected"
            //   free_use  → empty grey ring + "Fair Use"
            // Anything else (legacy/unknown) renders nothing.
            const ownership =
              (isAlbum && albumTracks[currentTrackIdx]?.ownership_type) ||
              displayOwnership;
            if (ownership === 'original') {
              return (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  <View style={{ width: 5, height: 5, borderRadius: 2.5, backgroundColor: accent }} />
                  <Text style={{ color: accent, fontSize: 10 }}>Protected</Text>
                </View>
              );
            }
            if (ownership === 'free_use') {
              return (
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                  {/* Empty grey ring — same diameter as the Protected
                      dot, no fill so it visually reads as "open" /
                      not-claimed content. */}
                  <View style={{
                    width: 5, height: 5, borderRadius: 2.5,
                    borderWidth: 1, borderColor: '#888888',
                    backgroundColor: 'transparent',
                  }} />
                  <Text style={{ color: '#888888', fontSize: 10 }}>Fair Use</Text>
                </View>
              );
            }
            return null;
          })()}
        </View>
      </View>

      {showComments && (
        <CommentsOverlay
          postId={targetPostId}
          token={token}
          onClose={() => setShowComments(false)}
        />
      )}
      {showReport && (
        <ReportSheet
          visible={showReport}
          onClose={() => setShowReport(false)}
          targetType="post"
          targetId={targetPostId}
          targetLabel="this broadcast"
        />
      )}

      {/* Owner menu — anchored under the hamburger on the Actions
          rail. position:fixed on web so the dropdown isn't clipped by
          the broadcast container's overflow:hidden or by Edge's lower
          chrome. Backdrop closes on tap-out. */}
      {showOwnerMenu && !isFullscreen && item.username === user?.username && (
        <>
          <TouchableOpacity
            onPress={() => setShowOwnerMenu(false)}
            activeOpacity={1}
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 50 } as any}
          />
          <View style={{
            position: 'absolute',
            bottom: isLandscape ? 56 : 168,
            left: actionsLeft ? 48 : undefined,
            right: actionsLeft ? undefined : 48,
            backgroundColor: '#141414',
            borderWidth: 1, borderColor: '#2A2A2A',
            minWidth: 150, zIndex: 51,
          } as any}>
            {!isRebroadcast && (
              <TouchableOpacity
                onPress={() => { setShowOwnerMenu(false); setShowEdit(true); }}
                style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Edit</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={() => { setShowOwnerMenu(false); setConfirmDelete(true); }}
              style={{ paddingHorizontal: 16, paddingVertical: 12 }}
            >
              <Text style={{ color: '#f87171', fontSize: 14 }}>Delete</Text>
            </TouchableOpacity>
          </View>
        </>
      )}

      {/* Delete confirm — full-screen modal so it can't get hidden
          behind the bottom chrome. */}
      {confirmDelete && (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.8)', alignItems: 'center', justifyContent: 'center', padding: 24, zIndex: 100 } as any}>
          <View style={{ width: '100%', maxWidth: 340, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 20 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 16, marginBottom: 6 }}>Remove this broadcast?</Text>
            <Text style={{ color: '#666666', fontSize: 12, lineHeight: 20, marginBottom: 16 }}>
              The broadcast will be removed from your channel but your ownership certificate and fingerprint are kept permanently on your Digital Data Card.
            </Text>
            <View style={{ flexDirection: 'row', gap: 12 }}>
              <TouchableOpacity
                style={{ flex: 1, borderWidth: 1, borderColor: '#2A2A2A', paddingVertical: 10, alignItems: 'center' }}
                onPress={() => setConfirmDelete(false)}
                disabled={deleting}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Cancel</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ flex: 1, backgroundColor: 'rgba(127,29,29,0.4)', borderWidth: 1, borderColor: 'rgba(127,29,29,0.6)', paddingVertical: 10, alignItems: 'center' }}
                onPress={async () => {
                  if (deleting) return;
                  setDeleting(true);
                  try {
                    const r = await fetch(`${API_URL}/api/posts/${item.id}`, {
                      method: 'DELETE',
                      headers: { Authorization: `Bearer ${token}` },
                    });
                    if (r.ok) onPostDelete?.(item.id);
                  } catch {}
                  finally { setDeleting(false); setConfirmDelete(false); }
                }}
                disabled={deleting}
              >
                {deleting
                  ? <ActivityIndicator size="small" color="#f87171" />
                  : <Text style={{ color: '#f87171', fontSize: 14, fontWeight: '600' }}>Remove</Text>}
              </TouchableOpacity>
            </View>
          </View>
        </View>
      )}

      {showEdit && (
        <EditPostSheet
          visible={showEdit}
          onClose={() => setShowEdit(false)}
          postId={item.id}
          mediaType={item.media_type}
          initial={{ caption: liveCaption, visibility: item.visibility as any }}
          onSaved={(updated) => {
            if (updated.caption !== undefined) setLiveCaption(updated.caption ?? null);
          }}
        />
      )}
    </View>
  );
}

// ── Web Feed ───────────────────────────────────────────────────────────────

// Placeholder shown in a channel slot when the assigned creator no
// longer has any content visible to the viewer (typical case: you
// unfollowed and all their channel posts were followers-only). Keeps
// the slot at its assigned channel number with a clear path back.
function EmptyChannelCard({
  username, displayName, avatarUrl, accent, isFollowing, onToggleFollow, isSelf, height,
}: {
  username: string;
  displayName: string | null;
  avatarUrl: string | null;
  accent: string;
  isFollowing: boolean;
  onToggleFollow: () => void;
  // When true this is the viewer's own channel 0 — the CTA routes to
  // the broadcast playlist editor instead of showing a Follow button.
  isSelf?: boolean;
  // Explicit height of the card area (parent <div> in WebVideoFeed
  // is not a flex container, so flex:1 doesn't stretch us). We need
  // a known height to centre the content reliably.
  height: number;
}) {
  return (
    <View style={{ height, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 }}>
      <View style={{
        width: 96, height: 96, borderRadius: 0,
        backgroundColor: '#141414',
        borderWidth: 2, borderColor: isSelf ? accent : '#2A2A2A',
        alignItems: 'center', justifyContent: 'center',
        overflow: 'hidden',
      }}>
        {avatarUrl ? (
          <Image source={{ uri: mediaUri(avatarUrl) }} style={{ width: 96, height: 96 }} />
        ) : (
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 36 }}>
            {username[0]?.toUpperCase()}
          </Text>
        )}
      </View>
      <View style={{ alignItems: 'center', gap: 4, marginTop: 16 }}>
        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>
          {isSelf ? 'Your Channel' : '@' + username}
        </Text>
        {!isSelf && displayName ? (
          <Text style={{ color: '#888888', fontSize: 13 }}>{displayName}</Text>
        ) : null}
        <Text style={{ color: '#555555', fontSize: 12, marginTop: 6, textAlign: 'center', maxWidth: 320 }}>
          {isSelf
            ? 'Pick up to 10 of your posts to broadcast. Rebroadcasts you make automatically air here for 24 hours.'
            : (isFollowing ? 'Channel idle' : 'Not following — follow to view broadcasts')}
        </Text>
      </View>
      <TouchableOpacity
        onPress={isSelf ? (() => router.push('/broadcast-playlist' as any)) : onToggleFollow}
        style={{
          backgroundColor: isSelf || !isFollowing ? accent : 'transparent',
          borderWidth: 1,
          borderColor: isSelf || !isFollowing ? accent : '#2A2A2A',
          paddingHorizontal: 22, paddingVertical: 10,
          marginTop: 20,
        }}
      >
        <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', letterSpacing: 0.5 }}>
          {isSelf ? 'SET BROADCAST' : (isFollowing ? 'FOLLOWING' : 'FOLLOW')}
        </Text>
      </TouchableOpacity>
      {/* Secondary CTA always present on empty cards so the user
          can jump to the channel-lineup editor (browse + add new
          creators to slots) without having to find the Guide first.
          Wrapped in useAsyncPress so the spinner appears while the
          route transition is in flight. */}
      <FindCreatorsButton />
    </View>
  );
}

function FindCreatorsButton() {
  // Plain TouchableOpacity — no BusyOverlay wrapper (same fix as
  // the Guide button: the wrapper introduced intermittent press
  // failures on iOS PWA web).
  return (
    <TouchableOpacity
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      onPress={() => router.push('/channel-lineup' as any)}
      style={{
        marginTop: 10,
        paddingHorizontal: 18, paddingVertical: 8,
        borderWidth: 1, borderColor: '#2A2A2A',
        backgroundColor: 'transparent',
      }}
    >
      <Text style={{ color: '#888888', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>
        FIND CREATORS
      </Text>
    </TouchableOpacity>
  );
}

// Full-viewport CRT static overlay that renders via createPortal at
// document.body so it sits above EVERY in-page element — including
// the bottom tab bar (which has its own stacking context, so an
// inline overlay inside WebVideoFeed can't cover it). Used on each
// channels-screen entry to mask the React Navigation white-bar
// first-paint flicker and the WebVideoFeed remount underneath it.
function FullscreenCrtStatic({ trigger, durationMs = 1000 }: { trigger: number; durationMs?: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const visibleUntil = useRef<number>(0);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (trigger === 0) return;
    visibleUntil.current = Date.now() + durationMs;
    setVisible(true);
    const tick = () => {
      const cv = canvasRef.current;
      if (cv) {
        const w = cv.width = cv.clientWidth;
        const h = cv.height = cv.clientHeight;
        const ctx = cv.getContext('2d');
        if (ctx) {
          const img = ctx.createImageData(w, h);
          const buf = img.data;
          for (let i = 0; i < buf.length; i += 4) {
            const v = (Math.random() * 255) | 0;
            buf[i] = buf[i + 1] = buf[i + 2] = v;
            buf[i + 3] = 255;
          }
          ctx.putImageData(img, 0, 0);
          ctx.fillStyle = 'rgba(255,255,255,0.65)';
          const lineY = Math.floor(Math.random() * h);
          ctx.fillRect(0, lineY, w, 1 + Math.floor(Math.random() * 2));
        }
      }
      if (Date.now() < visibleUntil.current) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        setVisible(false);
        rafRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [trigger, durationMs]);

  if (Platform.OS !== 'web' || typeof document === 'undefined') return null;
  const node = (
    <div style={{
      position: 'fixed',
      top: 0, left: 0, right: 0, bottom: 0,
      pointerEvents: 'none',
      opacity: visible ? 1 : 0,
      transitionProperty: 'opacity',
      transitionDuration: '220ms',
      zIndex: 999999,
      backgroundColor: '#000',
    } as any}>
      <canvas
        ref={canvasRef as any}
        style={{ width: '100%', height: '100%', display: 'block' } as any}
      />
    </div>
  );
  try {
    const { createPortal } = require('react-dom');
    return createPortal(node, document.body);
  } catch {
    return node;
  }
}

// CRT "tuning" static overlay. Renders monochrome canvas noise plus
// a brief burst of band-pass-filtered white-noise audio whenever the
// active channel changes, masking the initial-scroll bounce + lazy-
// hydration content swap during the settle. Always on (not user-
// configurable). The optional permanent CRT screen filter is
// separate (settings toggle in Settings → Sound & Feedback).
function CrtTuningOverlay({ trigger }: { trigger: number }) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const visibleUntil = useRef<number>(0);
  const [visible, setVisible] = useState(false);

  // Plays ~600ms of band-pass-filtered white noise with a short fade
  // in and out, so it sounds like real TV static rather than a hard
  // buzz. Web Audio only — native (RN) doesn't run the channels web
  // feed yet. Respects click_sound_enabled so a user who muted UI
  // sound stays muted. Lazy-init AudioContext on first use because
  // browsers require a user gesture to unlock playback.
  // Sync, instant — uses the pre-generated static buffer + shared
  // AudioContext from click-sound.ts. Both are created at app boot
  // via initClickSound() → getWebCtx(), so by the time the user
  // hits Channels the first time, this is just a connect+start.
  const playStaticNoise = () => { playStaticBurst(); };

  useEffect(() => {
    if (trigger === 0) return; // initial mount — no static
    visibleUntil.current = Date.now() + 600;
    setVisible(true);
    playStaticNoise();
    const tick = () => {
      const cv = canvasRef.current;
      if (cv) {
        const w = cv.width = cv.clientWidth;
        const h = cv.height = cv.clientHeight;
        const ctx = cv.getContext('2d');
        if (ctx) {
          const img = ctx.createImageData(w, h);
          const buf = img.data;
          for (let i = 0; i < buf.length; i += 4) {
            const v = (Math.random() * 255) | 0;
            buf[i] = buf[i + 1] = buf[i + 2] = v;
            buf[i + 3] = 255;
          }
          ctx.putImageData(img, 0, 0);
          // A couple of horizontal "tear" lines for the TV-tuning feel.
          ctx.fillStyle = 'rgba(255,255,255,0.65)';
          const lineY = Math.floor(Math.random() * h);
          ctx.fillRect(0, lineY, w, 1 + Math.floor(Math.random() * 2));
        }
      }
      if (Date.now() < visibleUntil.current) {
        rafRef.current = requestAnimationFrame(tick);
      } else {
        setVisible(false);
        rafRef.current = null;
      }
    };
    rafRef.current = requestAnimationFrame(tick);
    return () => { if (rafRef.current) cancelAnimationFrame(rafRef.current); };
  }, [trigger]);

  if (Platform.OS !== 'web') return null;
  return (
    <div style={{
      position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
      pointerEvents: 'none',
      opacity: visible ? 1 : 0,
      transitionProperty: 'opacity',
      transitionDuration: '180ms',
      zIndex: 150,
      backgroundColor: '#000',
    } as any}>
      <canvas
        ref={canvasRef as any}
        style={{ width: '100%', height: '100%', display: 'block' } as any}
      />
    </div>
  );
}

// Plain Guide button — no BusyOverlay wrapper. The wrapper was
// added to give tap-feedback during the overlay render, but it
// introduced intermittent failures (visual press feedback fired
// but onPress sometimes didn't). The Guide overlay opens quickly
// enough without a spinner that the trade-off isn't worth it.
function GuideButton({ onShowGuide, remoteFade }: { onShowGuide: () => void; remoteFade: any }) {
  return (
    <TouchableOpacity
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      style={[{
        backgroundColor: 'rgba(0,0,0,0.6)',
        borderWidth: 1, borderColor: '#2A2A2A',
        paddingHorizontal: 10, paddingVertical: 6,
        flexDirection: 'row', alignItems: 'center', gap: 6,
      }, remoteFade]}
      onPress={onShowGuide}
    >
      <GuideIcon />
      <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Guide</Text>
    </TouchableOpacity>
  );
}

function WebVideoFeed({
  videos, token, publicMode, onSignUp, screenVisible, targetVideoId, targetSlot, handedness, onShowGuide, onSwapSlot, currentUsername, onFollowChange, onHydrateSlot, onPostDelete,
}: {
  videos: VideoPost[];
  token: string;
  // Logged-out browse: read-only, locked teasers, interactions → sign-up.
  publicMode?: boolean;
  onSignUp?: () => void;
  screenVisible: boolean;
  targetVideoId?: string | null;
  // Set with targetVideoId when tuning from the Guide. Lets us find the
  // target channel by slot when its row is still a lazy placeholder
  // (synthetic id ≠ the guide's real latest_post_id).
  targetSlot?: number | null;
  handedness: 'right' | 'left';
  onShowGuide: () => void;
  // Open the channel-explore sheet targeting the given slot so the
  // viewer can swap in a different creator. Powered from the remote.
  onSwapSlot?: (slot: number) => void;
  currentUsername: string;
  // Callback after a successful follow/unfollow. When a slot is passed,
  // the parent should refetch and land on the first video at that slot.
  onFollowChange?: (preserveSlot?: number) => void;
  // Called when navigation lands on a lazy-placeholder slot so the
  // parent can pull the real content for it via /videos/slot/:n.
  onHydrateSlot?: (slot: number) => void;
  // The `videos` list is owned by the parent, so deletes are reported
  // up instead of mutated here (this component has no setter).
  onPostDelete?: (postId: string) => void;
}) {
  const { accent } = useAccent();
  const { circleRadius } = useTheme();
  // Safe-area insets via the dedicated hook — works across native +
  // web (PWA standalone reads env(safe-area-inset-*) into JS values).
  // We apply them only in landscape so portrait stays pixel-perfect.
  const insets = useSafeAreaInsets();
  const [activeIndex, setActiveIndex] = useState(0);
  // Mirror of activeIndex for closures that need the latest value
  // without re-subscribing — used by the rotation re-snap effect below.
  const activeIndexRef = useRef(0);
  useEffect(() => { activeIndexRef.current = activeIndex; }, [activeIndex]);
  // The CRT screen effect (scanlines + vignette + tint) is applied
  // per-video via <CrtFrame> now, shared across the channels view
  // and every other video render site. The Settings toggle still
  // controls it via obi_crt_filter; CrtFrame reads the flag itself.

  // Landscape detection. Phone tilted to its side → we drop the
  // bottom tab-bar reservation so the video fills the whole viewport
  // (kills the white gap below it), and the per-card chrome (Actions
  // rail, bottom-info text) auto-hides unless the user just tapped.
  // Always-on badges stay visible in either orientation.
  //
  // CRITICAL: gate on `(pointer: coarse)` so desktop browsers (which
  // are almost always wider than tall by aspect ratio) are NOT
  // treated as landscape mobile. Without that gate, Edge / Chrome /
  // Safari desktop would land in the "landscape" branch, the
  // BottomTabBar got covered (zIndex 99999 + scroll-div bottom: 0),
  // the Actions rail collapsed to bottom:16, AND the whole chrome
  // auto-hid after 3s — making comments / hamburger unreachable on
  // desktop. Same pattern as useShouldHideTabBar in (tabs)/_layout.tsx.
  const computeLandscape = () => {
    if (typeof window === 'undefined') return false;
    const isWider = window.innerWidth > window.innerHeight;
    if (!isWider) return false;
    const isMobileTouch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    return isMobileTouch;
  };
  const [isLandscape, setIsLandscape] = useState(computeLandscape());
  useEffect(() => {
    const onOrient = () => setIsLandscape(computeLandscape());
    window.addEventListener('resize', onOrient);
    window.addEventListener('orientationchange', onOrient);
    return () => {
      window.removeEventListener('resize', onOrient);
      window.removeEventListener('orientationchange', onOrient);
    };
  }, []);

  // "User tapped the channels surface within the last 3 seconds."
  // Drives:
  //   * scrubber auto-hide in portrait (scrubber hidden once idle)
  //   * full chrome auto-hide in landscape (Actions + bottom-info
  //     text hidden once idle so the smaller video isn't covered)
  // Refreshed on every tap by wakePill (capture phase) below.
  const [recentlyTapped, setRecentlyTapped] = useState(true);
  const tapIdleTimer = useRef<any>(null);
  // Reserve room at the bottom of the screen for the persistent
  // bottom tab bar so it stays visible (especially in landscape,
  // where the previous full-viewport overlay hid it). When the user
  // enters HTML5 fullscreen mode (isFullscreen) the browser takes
  // over the whole screen and the tab bar isn't relevant.
  const TAB_BAR_RESERVED = 64;
  // Initial viewH guess — overwritten by the ResizeObserver below
  // as soon as the container mounts. Plain visualViewport-aware
  // value so the first paint isn't wildly off.
  const computeViewH = () => {
    if (typeof window === 'undefined') return 800;
    const isFs = !!document.fullscreenElement;
    const isLand = window.innerWidth > window.innerHeight;
    const vv = (window as any).visualViewport;
    const h = Math.floor(vv?.height || window.innerHeight);
    return h - (isFs || isLand ? 0 : TAB_BAR_RESERVED);
  };
  const [viewH, setViewH] = useState(computeViewH());
  const [hideUI, setHideUI] = useState(false);
  // When the overlay is hidden, the Show/Hide pill itself is still
  // visible at first, but fades to 0 after 3s of no on-screen touch.
  // Any tap brings it back. Independent of hideUI so the pill can
  // come/go without affecting the overlay state itself.
  const [pillVisible, setPillVisible] = useState(true);
  const pillFadeTimer = useRef<any>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  // Optimistic per-creator follow override that bridges the gap
  // between the moment we toggle and the parent's /videos refetch
  // landing. Keyed by username.
  const [followOverride, setFollowOverride] = useState<Map<string, boolean>>(new Map());
  // Channel playback mode. Persists across post changes within a
  // session. 'loop-1' only applies when the active post is an album.
  type PlayMode = 'order' | 'shuffle' | 'loop' | 'loop-1';
  const [playMode, setPlayMode] = useState<PlayMode>('order');
  // Sound on/off for channel videos, toggled from the remote's speaker
  // button. Lives here so it persists as the viewer flips channels.
  const [channelMuted, setChannelMuted] = useState(false);
  // Pull-up sheet listing every broadcast on the current channel.
  // Triggered by the ≡ button in the remote cluster; lets the user
  // jump directly past long albums instead of d-pad-stepping through.
  const [showChannelSheet, setShowChannelSheet] = useState(false);

  // Channel order is now server-driven: /videos returns rows tagged
  // with slot_number from the viewer's channel_lineup (lineup mode)
  // or null (discovery mode, brand-new viewer with no follows yet).
  // Empty slots arrive as placeholder=true sentinel rows so the UI
  // keeps the slot in place after an unfollow.

  // Drag-to-reposition for the d-pad / channel-number cluster. The
  // CH tile doubles as the drag handle: a press-and-hold moves the
  // whole remote; a quick tap (no movement) still summons the remote
  // as before. Position is { top, left } in viewport pixels and
  // persists to localStorage on web. When null the layout falls back
  // to the handedness-based default.
  const [remotePos, setRemotePos] = useState<{ top: number; left: number } | null>(null);
  const remotePosRef = useRef<typeof remotePos>(null);
  useEffect(() => { remotePosRef.current = remotePos; }, [remotePos]);
  const remoteRootRef = useRef<any>(null);
  const chDragRef = useRef<any>(null);
  // Tap-vs-drag is disambiguated by a HOLD timer instead of by
  // movement. A quick tap (release within HOLD_MS) fires the click
  // → revealRemote. A press-and-hold past HOLD_MS enters drag mode
  // (pointer captured, click suppressed, subsequent movement
  // repositions the cluster). This keeps tap-only interactions
  // 100% click-eligible — the click event isn't suppressed by
  // setPointerCapture unless the user explicitly held long enough.
  const HOLD_MS = 350;
  const dragState = useRef<{
    startX: number; startY: number;
    baseTop: number; baseLeft: number;
    holdTimer: any;
    dragMode: boolean;
    lastPos: { top: number; left: number } | null;
    pointerId: number;
  } | null>(null);
  const justDragged = useRef(false);

  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el: HTMLElement | null = chDragRef.current;
    if (!el) return;

    const onDown = (e: PointerEvent) => {
      let baseTop: number, baseLeft: number;
      const pos = remotePosRef.current;
      if (pos) { baseTop = pos.top; baseLeft = pos.left; }
      else {
        const root = remoteRootRef.current as HTMLElement | null;
        const r = root?.getBoundingClientRect();
        baseTop = r?.top ?? 52;
        baseLeft = r?.left ?? 8;
      }
      // Start the hold timer. If it fires before pointerup, we
      // enter drag mode AND capture the pointer AND mark
      // justDragged to suppress the trailing click.
      const holdTimer = setTimeout(() => {
        const st = dragState.current;
        if (!st) return;
        st.dragMode = true;
        try { el.setPointerCapture(st.pointerId); } catch {}
        justDragged.current = true;
      }, HOLD_MS);
      dragState.current = {
        startX: e.clientX, startY: e.clientY,
        baseTop, baseLeft,
        holdTimer,
        dragMode: false,
        lastPos: null,
        pointerId: e.pointerId,
      };
    };

    const onMove = (e: PointerEvent) => {
      const st = dragState.current;
      if (!st) return;
      const dx = e.clientX - st.startX;
      const dy = e.clientY - st.startY;
      const dist = Math.hypot(dx, dy);

      // Engage drag mode on EITHER signal:
      //   a) the hold timer already fired (st.dragMode is true),
      //   b) movement exceeds 15px — clearly intentional drag, not
      //      a wobbly tap. The 15px threshold is loose enough that
      //      accidental finger jitter during a tap (typically <10px)
      //      stays a tap and the click fires normally.
      if (!st.dragMode && dist > 15) {
        st.dragMode = true;
        clearTimeout(st.holdTimer);
        try { el.setPointerCapture(st.pointerId); } catch {}
        justDragged.current = true;
      }
      if (!st.dragMode) return;

      // Drag mode is engaged — follow the pointer.
      const np = {
        top: Math.max(0, Math.min(window.innerHeight - 60, st.baseTop + dy)),
        left: Math.max(0, Math.min(window.innerWidth - 60, st.baseLeft + dx)),
      };
      st.lastPos = np;
      setRemotePos(np);
    };

    const onUp = () => {
      const st = dragState.current;
      dragState.current = null;
      if (!st) return;
      clearTimeout(st.holdTimer);
      if (st.dragMode) {
        // Drag ended — suppress the trailing click for ~250ms so
        // the onPress (revealRemote) doesn't fire after we let go.
        justDragged.current = true;
        setTimeout(() => { justDragged.current = false; }, 250);
      }
      // Quick taps (released before HOLD_MS, no drag engaged): we
      // do NOTHING here. The browser will synthesize the click
      // event for the touch on its own → TouchableOpacity.onPress
      // fires → revealRemote runs. No suppression needed because
      // setPointerCapture was never called.
    };

    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
    };
  }, []);

  // Auto-fading remote: the channel number (always-on tap target) is
  // the only way to summon the remote. Pressing it reveals the guide
  // button + directional pad, which then fades back out after 3s of
  // no interaction. Tapping anywhere else on the screen does nothing
  // to it.
  const [remoteOn, setRemoteOn] = useState(false);
  const fadeTimer = useRef<any>(null);
  const revealRemote = useCallback(() => {
    setRemoteOn(true);
    if (fadeTimer.current) clearTimeout(fadeTimer.current);
    fadeTimer.current = setTimeout(() => setRemoteOn(false), 3000);
  }, []);
  useEffect(() => {
    return () => { if (fadeTimer.current) clearTimeout(fadeTimer.current); };
  }, []);

  useEffect(() => {
    const onFSChange = () => {
      const fs = !!document.fullscreenElement;
      setIsFullscreen(fs);
      // Strip the native controls back off when we leave fullscreen
      // so the channel UI takes over again. We added them in
      // handleFullscreen only for the active video element.
      if (!fs && scrollRef.current) {
        scrollRef.current.querySelectorAll('video').forEach((v: Element) => {
          (v as HTMLVideoElement).removeAttribute('controls');
        });
      }
    };
    document.addEventListener('fullscreenchange', onFSChange);
    return () => document.removeEventListener('fullscreenchange', onFSChange);
  }, []);
  const lastTap = useRef<number>(0);
  const scrollRef = useRef<any>(null);
  const containerRef = useRef<any>(null);
  // viewH must equal the inner scroll div's REAL clientHeight so
  // each video card's height + the scroll-snap interval match the
  // visible scrollable area exactly. The scroll div is flex:1 inside
  // the safe-area-padded container, so its actual height varies
  // across PWA/browser, iOS/Android, portrait/landscape. Observing
  // it directly with ResizeObserver is the only reliable source.
  useEffect(() => {
    if (typeof window === 'undefined' || typeof ResizeObserver === 'undefined') return;
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => {
      const h = el.clientHeight;
      if (h > 0) setViewH(prev => prev !== h ? h : prev);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Touch swipe tracking for horizontal within-channel navigation.
  // Populated on touchstart, consumed on touchend. The scroll-snap
  // remains the source of truth for vertical navigation; we only
  // intercept clearly-horizontal swipes.
  const swipeStart = useRef<{ x: number; y: number; t: number } | null>(null);

  useEffect(() => {
    const updateH = () => {
      // Use the scroll div's REAL clientHeight (same source the
      // ResizeObserver uses) so the snap interval matches the rendered
      // card height exactly — an estimate here could drift the active
      // channel on rotation. The active-card re-snap is handled
      // centrally by the [viewH] effect below.
      const el = scrollRef.current;
      const next = el && el.clientHeight > 0 ? el.clientHeight : computeViewH();
      setViewH(prev => prev !== next ? next : prev);
    };
    window.addEventListener('resize', updateH);
    window.addEventListener('orientationchange', updateH);
    // Fullscreen enter/exit changes the reserved area (we drop the
    // tab-bar reservation while fullscreen since the browser owns
    // the whole screen). Recompute so the snap interval matches.
    document.addEventListener('fullscreenchange', updateH);
    // The Visual Viewport API fires resize when the Safari URL bar
    // collapses or the keyboard appears. Wire it as an additional
    // trigger so viewH refreshes promptly on iOS chrome changes.
    const vv = (window as any).visualViewport;
    if (vv) vv.addEventListener('resize', updateH);
    setTimeout(updateH, 100);
    return () => {
      window.removeEventListener('resize', updateH);
      window.removeEventListener('orientationchange', updateH);
      document.removeEventListener('fullscreenchange', updateH);
      if (vv) vv.removeEventListener('resize', updateH);
    };
  }, []);

  // Single source of truth for "stay on the active channel when the card
  // height changes". Whenever viewH changes (rotation, Safari URL-bar
  // collapse, fullscreen enter/exit) we re-snap scrollTop to the active
  // card so the channel never drifts to a neighbor. Reads the latest
  // activeIndex via ref; gates handleScroll so the programmatic scroll
  // doesn't bounce the index back. This replaces the old per-listener
  // re-snap that raced the ResizeObserver and caused the rotation reset.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !viewH) return;
    programmaticScrollUntil.current = Date.now() + 400;
    requestAnimationFrame(() => {
      if (scrollRef.current) scrollRef.current.scrollTop = activeIndexRef.current * viewH;
    });
  }, [viewH]);

  // Group consecutive rows that share a channel slot together — in
  // lineup mode each group is one channel (slot_number); in discovery
  // mode (no slot_number) we group by creator like before. Order
  // follows the server's row order, so refetches never reshuffle.
  // Hoisted above the deep-link useEffect because that effect's
  // dependency array reads `channelGroups.length` — evaluating a
  // const ref before its initializer fires TDZ on Hermes (RN).
  const channelGroups = useMemo<number[][]>(() => {
    const lineupMode = videos.some(v => v.slot_number != null);
    const groups: { key: string; indices: number[] }[] = [];
    const seen = new Map<string, number>();
    videos.forEach((v, idx) => {
      const key = lineupMode ? `slot:${v.slot_number}` : `u:${v.username}`;
      if (!seen.has(key)) { seen.set(key, groups.length); groups.push({ key, indices: [] }); }
      groups[seen.get(key)!].indices.push(idx);
    });
    return groups.map(g => g.indices);
  }, [videos]);

  // Per-channel cursor — which position WITHIN the channel group is
  // currently showing. Vertical scroll / up-down move between
  // channels (channelGroups index); left-right swipe / remote rotate
  // this cursor inside the current channel without touching scrollTop.
  // Map key is the channel-group index, value is the position inside
  // channelGroups[g]. Missing key implies position 0 (group's first
  // video).
  const [groupItemIdx, setGroupItemIdx] = useState<Record<number, number>>({});

  // activeIndex IS the active channel-group index now. The displayed
  // video for the active channel is groupItem(activeIndex).
  const groupItem = (gi: number) => {
    const grp = channelGroups[gi];
    if (!grp || grp.length === 0) return -1;
    const pos = Math.min(groupItemIdx[gi] ?? 0, grp.length - 1);
    return grp[pos];
  };
  const currentGroupIdx = activeIndex;
  const currentGroup = channelGroups[currentGroupIdx] || [];
  const posInGroup = Math.min(groupItemIdx[currentGroupIdx] ?? 0, Math.max(currentGroup.length - 1, 0));
  const currentVideoIdx = groupItem(currentGroupIdx);

  // One row per channel — the row's content is the currently-selected
  // video for that channel. The vertical scroll list iterates this so
  // the user's vertical gesture only ever steps between channels.
  const displayedVideos = useMemo(() => {
    return channelGroups.map((_, gi) => {
      const vi = groupItem(gi);
      return vi >= 0 ? videos[vi] : null;
    }).filter(Boolean) as VideoPost[];
  }, [channelGroups, groupItemIdx, videos]);

  // Two distinct trigger modes:
  //   * Deep link / Guide tap (targetVideoId set): always scroll there.
  //   * First time videos arrive: default-land on channel 01 (skip the
  //     self slot at index 0).
  //
  // The default-land must NOT fire on every subsequent change to
  // `videos` — lazy hydration grows the array and used to bounce the
  // user back to slot 1 mid-scroll. Track first-load with a ref so
  // default scroll only fires once per fresh feed load.
  const didInitialScroll = useRef(false);
  // Timestamp until which handleScroll's setActiveIndex is gated.
  // We write scrollTop programmatically at 100/300/600ms while the
  // initial channel land settles, and the scroll event for each
  // write fires handleScroll. Without this gate, intermediate scroll
  // positions (briefly 0 between writes, or during lazy-hydration
  // layout shifts) snapped activeIndex back to 0 — producing the
  // "rapid swap between Ch 0 and the target channel" flicker.
  const programmaticScrollUntil = useRef<number>(0);
  const scrollProgrammaticallyTo = (channelIdx: number) => {
    programmaticScrollUntil.current = Date.now() + 900;
    [100, 300, 600].forEach(delay => {
      setTimeout(() => {
        if (scrollRef.current) scrollRef.current.scrollTop = channelIdx * viewH;
      }, delay);
    });
  };

  useEffect(() => {
    if (!videos.length || !viewH || !channelGroups.length) return;
    if (targetVideoId || targetSlot != null) {
      // Deep-link / Guide path: find which channel + within-channel
      // position contains the targeted video, then land on that channel
      // with the cursor pointed at that video.
      //
      // The video id only matches eagerly-hydrated slots — a far channel
      // is still a lazy placeholder whose row id is synthetic, so id
      // lookup misses and the feed used to stay put. Fall back to
      // matching the channel by slot_number (always present), which lands
      // on the placeholder row; scroll-driven hydration then pulls the
      // real content in. Without this, tuning to any non-adjacent channel
      // from the Guide did nothing.
      let targetVideoIndex = targetVideoId
        ? videos.findIndex(v => v.id === targetVideoId)
        : -1;
      if (targetVideoIndex < 0 && targetSlot != null) {
        targetVideoIndex = videos.findIndex(v => v.slot_number === targetSlot);
      }
      if (targetVideoIndex >= 0) {
        const groupIdx = channelGroups.findIndex(g => g.includes(targetVideoIndex));
        if (groupIdx >= 0) {
          const posInGroup = channelGroups[groupIdx].indexOf(targetVideoIndex);
          setActiveIndex(groupIdx);
          setGroupItemIdx(prev => ({ ...prev, [groupIdx]: posInGroup }));
          scrollProgrammaticallyTo(groupIdx);
          // Pull real content if we landed on a placeholder slot.
          const landed = videos[targetVideoIndex];
          if (landed?.placeholder && landed.slot_number != null) {
            onHydrateSlot?.(landed.slot_number);
          }
        }
      }
      return;
    }
    if (didInitialScroll.current) return;
    didInitialScroll.current = true;
    // Initial-load default: skip the viewer's own channel (slot 0)
    // and land on channel 01. Group indices, not video indices.
    const groupIdx = channelGroups.findIndex(g => {
      const v = videos[g[0]];
      return v && v.slot_number !== 0;
    });
    if (groupIdx > 0) {
      setActiveIndex(groupIdx);
      scrollProgrammaticallyTo(groupIdx);
    }
  }, [targetVideoId, targetSlot, videos.length, viewH, channelGroups.length]);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    // Ignore scroll events fired by our own programmatic scrollTop
    // writes. The window is short (~900ms) so user-driven scrolls
    // are still picked up immediately after.
    if (Date.now() < programmaticScrollUntil.current) return;
    const idx = Math.round(el.scrollTop / viewH);
    setActiveIndex(prev => prev !== idx ? idx : prev);
  }, [viewH]);

  // True video-element fullscreen: find the active slide's <video> and
  // request fullscreen on IT, so the browser renders just the video
  // (with its own controls) filling the screen — instead of the whole
  // scroll container which still showed the chrome stacked above/below.
  // Falls back to scroller fullscreen if no video is mounted (album /
  // placeholder slot).
  const handleFullscreen = () => {
    const sc = scrollRef.current;
    if (!sc || !document.fullscreenEnabled) return;
    if (document.fullscreenElement) {
      document.exitFullscreen().catch(() => {});
      setIsFullscreen(false);
      return;
    }
    const slide = sc.children[activeIndex] as HTMLElement | undefined;
    const videoEl = slide?.querySelector('video') as HTMLVideoElement | null;
    // Show the native HTML5 controls only while fullscreen is active;
    // they're hidden again on exit. Without this the player has no
    // play/pause/scrubber once it goes fullscreen.
    if (videoEl) videoEl.setAttribute('controls', '');
    // iOS Safari only supports fullscreen on video elements via the
    // legacy webkit method, not the standard Fullscreen API.
    const iosFs = videoEl && typeof (videoEl as any).webkitEnterFullscreen === 'function'
      && !videoEl.requestFullscreen;
    if (iosFs) {
      (videoEl as any).webkitEnterFullscreen();
      setIsFullscreen(true);
      return;
    }
    const target = videoEl || sc;
    target.requestFullscreen()
      .then(() => setIsFullscreen(true))
      .catch(() => {});
  };

  const isMobile = typeof navigator !== 'undefined' && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent);

  const handleDoubleTap = () => {
    const now = Date.now();
    if (now - lastTap.current < 400) {
      setHideUI(prev => !prev);
    }
    lastTap.current = now;
  };

  // Up/Down step between CHANNELS only. activeIndex is the channel-
  // group index, and the displayed list has one row per channel, so
  // a single step is scrollTop = activeIndex * viewH.
  const goUp = () => {
    revealRemote();
    playClick();
    if (activeIndex > 0) {
      const newIdx = activeIndex - 1;
      setActiveIndex(newIdx);
      if (scrollRef.current) scrollRef.current.scrollTop = newIdx * viewH;
    }
  };

  const goDown = () => {
    revealRemote();
    playClick();
    if (activeIndex < channelGroups.length - 1) {
      const newIdx = activeIndex + 1;
      setActiveIndex(newIdx);
      if (scrollRef.current) scrollRef.current.scrollTop = newIdx * viewH;
    }
  };

  // Remote uses the shared obiclick sound (same as liking a post),
  // via the imported playClick from @/services/click-sound.

  // Set the within-channel cursor without affecting vertical scroll.
  // The displayedVideos memo picks up the new cursor and re-renders
  // the active channel's row with the new video.
  const setPosInGroup = (newPos: number) => {
    setGroupItemIdx(prev => ({ ...prev, [currentGroupIdx]: newPos }));
  };

  // Navigation precedence:
  //   1. Album track nav (non-wrapping — _trackCtrl.canNext/canPrev
  //      return false at the album boundary).
  //   2. Channel-broadcast cursor (wraps within the channel).
  //   3. Single-broadcast channel fallback: if the channel only has
  //      this one album, wrap track-back-to-0 so the album still
  //      cycles. Without this, the user would just stop dead at the
  //      last track when the channel has no other broadcasts.
  const goLeft = () => {
    revealRemote();
    playClick();
    if (_trackCtrl && _trackCtrl.canPrev()) { _trackCtrl.prev(); return; }
    if (currentGroup.length > 1) {
      const newPos = posInGroup > 0 ? posInGroup - 1 : currentGroup.length - 1;
      setPosInGroup(newPos);
      return;
    }
    if (_trackCtrl) _trackCtrl.prev();
  };

  const goRight = (silent = false) => {
    if (!silent) revealRemote();
    if (!silent) playClick();
    if (_trackCtrl && _trackCtrl.canNext()) { _trackCtrl.next(); return; }
    if (currentGroup.length > 1) {
      const newPos = posInGroup < currentGroup.length - 1 ? posInGroup + 1 : 0;
      setPosInGroup(newPos);
      return;
    }
    if (_trackCtrl) _trackCtrl.next();
  };

  const remoteRight = handedness === 'right';

  // Playback-mode bookkeeping. loop-1 only applies to albums; if the
  // active post isn't one, fall back to 'loop' so the loop indicator
  // stays consistent.
  const activeIsAlbum = displayedVideos[activeIndex]?.media_type === 'album';
  useEffect(() => {
    if (playMode === 'loop-1' && !activeIsAlbum) setPlayMode('loop');
  }, [activeIsAlbum, playMode]);

  // Whether the active post (entire video or entire album) should
  // loop on its own. True in explicit Loop mode, and also when the
  // channel only has one post in Order/Shuffle mode (otherwise the
  // post would just stop dead at the end).
  const loopActivePost =
    playMode === 'loop' ||
    ((playMode === 'order' || playMode === 'shuffle') && currentGroup.length === 1);

  const loopActiveTrack = playMode === 'loop-1';

  // Single cycle through all playback modes: Play (order) → Shuffle →
  // Loop post → (album only) Loop track → back to Play.
  const cyclePlayMode = () => {
    revealRemote();
    playClick();
    setPlayMode(prev => {
      if (prev === 'order') return 'shuffle';
      if (prev === 'shuffle') return 'loop';
      if (prev === 'loop' && activeIsAlbum) return 'loop-1';
      return 'order';
    });
  };

  // End-of-post handler. Loop/loop-1 are handled by the media element's
  // native `loop` attribute, so this only fires in order/shuffle modes.
  // Just advances the within-channel cursor — no vertical scroll, the
  // user stays on the same channel row.
  const handleContentEnd = () => {
    if (currentGroup.length <= 1) return; // loop attribute already on
    if (playMode === 'shuffle') {
      let newPos = posInGroup;
      while (newPos === posInGroup) {
        newPos = Math.floor(Math.random() * currentGroup.length);
      }
      setPosInGroup(newPos);
      return;
    }
    // order mode: advance, wrapping at end of channel.
    setPosInGroup((posInGroup + 1) % currentGroup.length);
  };

  // Active broadcast / placeholder → effective creator (original
  // author for rebroadcasts, post author otherwise; placeholder
  // sentinel's username for empty channels). Drives the Follow button.
  const activeVideo = displayedVideos[activeIndex];

  // Lazy hydration: any time the active row is a lazy placeholder,
  // ask the parent to fetch the slot's real content. Also prefetch
  // the immediate neighbours so the next up/down navigation feels
  // instant (the slot is already hydrated by the time the user
  // scrolls there).
  useEffect(() => {
    if (!onHydrateSlot) return;
    const wanted = new Set<number>();
    const consider = (v?: VideoPost) => {
      if (v && (v as any).lazy && typeof v.slot_number === 'number') {
        wanted.add(v.slot_number);
      }
    };
    consider(activeVideo);
    consider(displayedVideos[activeIndex + 1]);
    consider(displayedVideos[activeIndex - 1]);
    for (const s of wanted) onHydrateSlot(s);
  }, [activeIndex, videos, onHydrateSlot]);
  const activeCreator = activeVideo
    ? (activeVideo.placeholder
        ? activeVideo.username
        : (activeVideo.orig_username || activeVideo.username))
    : undefined;
  const isOwnChannel = !!activeCreator && activeCreator === currentUsername;
  const isFollowingActive = !!activeCreator && (
    followOverride.has(activeCreator)
      ? !!followOverride.get(activeCreator)
      : !!activeVideo?.is_following
  );

  const toggleFollow = async (username: string) => {
    if (publicMode) { onSignUp?.(); return; }
    if (!username || username === currentUsername) return;
    playClick();
    const currentlyFollowing = followOverride.has(username)
      ? !!followOverride.get(username)
      : !!videos.find(v => (v.orig_username || v.username) === username)?.is_following;
    const next = !currentlyFollowing;
    setFollowOverride(prev => {
      const m = new Map(prev); m.set(username, next); return m;
    });
    // When following from Channels, pin the creator to the slot they
    // were already filling (auto or manual) instead of letting the
    // server place them at the next free DB slot. Only applies when:
    //   * we're following (not unfollowing)
    //   * the active row owns its slot (not a rebroadcast — Follow on a
    //     rebroadcast targets the orig creator, who isn't the slot owner)
    //   * we have a valid slot >= 1 (slot 0 is the viewer's own channel)
    const activeRow = displayedVideos[activeIndex];
    const slotOwnerHere =
      activeRow &&
      !activeRow.original_post_id &&
      (activeRow.orig_username || activeRow.username) === username;
    const pinSlot =
      next && slotOwnerHere && activeRow.slot_number != null && activeRow.slot_number >= 1
        ? activeRow.slot_number
        : null;
    try {
      let res: Response;
      if (pinSlot != null && activeRow.user_id) {
        // Atomically follow + place at the current slot.
        res = await fetch(`${API_URL}/api/channels/lineup/${pinSlot}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ creator_id: activeRow.user_id }),
        });
      } else {
        res = await fetch(`${API_URL}/api/users/${username}/follow`, {
          method: next ? 'POST' : 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
      }
      if (!res.ok) {
        setFollowOverride(prev => {
          const m = new Map(prev); m.set(username, !next); return m;
        });
        return;
      }
      // Refetch parent /videos. Pass the pinned slot so the parent can
      // land us back on that channel instead of resetting to slot 01.
      onFollowChange?.(pinSlot ?? undefined);
    } catch {
      setFollowOverride(prev => {
        const m = new Map(prev); m.set(username, !next); return m;
      });
    }
  };

  const toggleFollowActive = () => { if (activeCreator) toggleFollow(activeCreator); };

  // Fade applied to the guide button + directional pad only.
  // pointerEvents:'none' while faded so a tap falls through to the
  // screen and just reveals the remote instead of pressing a button.
  const remoteFade = {
    opacity: (hideUI || !remoteOn) ? 0 : 1,
    transitionProperty: 'opacity',
    transitionDuration: '400ms',
    pointerEvents: (hideUI || !remoteOn) ? 'none' : 'auto',
  } as any;

  // ─── Show/Hide pill ──────────────────────────────────────────────────────
  // When the overlay is hidden, the pill itself fades after 3s of no
  // contact. Any screen touch brings it back. `wakePill` is wired to
  // the root container's onMouseDown/onTouchStart, and also called
  // explicitly from the toggle handler.
  const wakePill = useCallback(() => {
    setPillVisible(true);
    if (pillFadeTimer.current) clearTimeout(pillFadeTimer.current);
    if (hideUI) {
      // Only auto-fade while the overlay is HIDDEN — when the overlay
      // is showing we want the Hide pill to stay put.
      pillFadeTimer.current = setTimeout(() => setPillVisible(false), 3000);
    }
    // Also bump the "tapped recently" window — scrubber auto-hide in
    // portrait + full chrome auto-hide in landscape both ride on this.
    setRecentlyTapped(true);
    if (tapIdleTimer.current) clearTimeout(tapIdleTimer.current);
    tapIdleTimer.current = setTimeout(() => setRecentlyTapped(false), 3000);
  }, [hideUI]);
  // Kick off / cancel the fade whenever hideUI flips.
  useEffect(() => {
    wakePill();
    return () => { if (pillFadeTimer.current) clearTimeout(pillFadeTimer.current); };
  }, [hideUI, wakePill]);

  const toggleOverlay = () => {
    // Flip and immediately wake the pill (so the new label is visible)
    // before the next fade timer is queued by the useEffect above.
    setHideUI(prev => !prev);
    setPillVisible(true);
    if (pillFadeTimer.current) clearTimeout(pillFadeTimer.current);
  };

  // Pill sits opposite the action rail. actionsLeft (per VideoCard) =
  // handedness==='right'; mirror it here.
  const pillOnRight = handedness === 'right';

  return (
    <div
      // Any touch on the channels surface wakes the Show/Hide pill
      // — capture phase so a tap on a child also counts even if the
      // child stops propagation.
      onMouseDownCapture={wakePill}
      onTouchStartCapture={wakePill}
      ref={containerRef}
      style={{
        position: 'fixed',
        top: 0, left: 0, right: 0,
        // 100dvh = dynamic viewport height — recalculates on iOS
        // orientation change and accounts for browser chrome
        // appearing/disappearing. Using 100vh would freeze at the
        // initial-orientation value and leave a gap on rotation.
        height: '100dvh' as any,
        minHeight: '100dvh' as any,
        // Safe-area insets in landscape so the iPhone Dynamic Island /
        // front camera island (which moves to the SIDE in landscape)
        // never overlaps the action rail or scrubber.
        //
        // On web we read CSS env() directly because useSafeAreaInsets
        // is unreliable in PWA standalone — the JS-side context can
        // return 0 even when the env vars are correctly populated.
        // CSS env() is read by the browser itself and always reflects
        // the real safe-area-inset values. On native we still use the
        // JS hook (no env() there).
        paddingTop: isLandscape
          ? (Platform.OS === 'web' ? ('env(safe-area-inset-top)' as any) : insets.top)
          : 0,
        paddingBottom: isLandscape
          ? (Platform.OS === 'web' ? ('env(safe-area-inset-bottom)' as any) : insets.bottom)
          : 0,
        paddingLeft: isLandscape
          ? (Platform.OS === 'web' ? ('env(safe-area-inset-left)' as any) : insets.left)
          : 0,
        paddingRight: isLandscape
          ? (Platform.OS === 'web' ? ('env(safe-area-inset-right)' as any) : insets.right)
          : 0,
        // Flex column so the inner scroll div can flex:1.
        display: 'flex' as any,
        flexDirection: 'column' as any,
        backgroundColor: '#0A0A0A',
        // Always sit above the bottom tab bar (zIndex 50). In
        // landscape we go higher (99999) to cover any inactive-tab
        // chrome that React Navigation may keep mounted.
        zIndex: isLandscape ? 99999 : 1,
      } as any}
    >
      <div
        ref={scrollRef}
        onScroll={handleScroll}
        style={{
          // Back to explicit absolute positioning inside the
          // container. flex:1 + marginBottom was causing PWA-side
          // height drift where cards ended up shorter than the
          // scroll viewport, leaving a grey container-bg strip
          // below the video. Absolute sizing has no flex math —
          // the scroll div is exactly (containerH - reservation)
          // tall, no rounding/subpixel surprises.
          position: 'absolute',
          top: 0, left: 0, right: 0,
          bottom: (isFullscreen || isLandscape) ? 0 : TAB_BAR_RESERVED,
          overflowY: 'scroll',
          scrollSnapType: 'y mandatory',
          backgroundColor: '#0A0A0A',
          WebkitOverflowScrolling: 'touch',
          overscrollBehavior: 'contain',
        } as any}
      >
        {displayedVideos.map((video, channelIdx) => (
          <div
            // Key includes the within-channel video id so React swaps
            // the card cleanly when the user swipes left/right inside
            // the same channel (the row position stays the same).
            key={`ch-${channelIdx}-${video.id}`}
            // Horizontal swipe rotates the within-channel cursor for
            // the ACTIVE channel only. Listeners attach to every row
            // but no-op unless the row is active. The vertical scroll-
            // snap remains untouched, so a vertical swipe still moves
            // between channels naturally.
            onTouchStart={(e) => {
              if (channelIdx !== activeIndex) return;
              swipeStart.current = {
                x: e.touches[0].clientX,
                y: e.touches[0].clientY,
                t: Date.now(),
              };
            }}
            onTouchEnd={(e) => {
              if (channelIdx !== activeIndex) return;
              const start = swipeStart.current;
              swipeStart.current = null;
              if (!start) return;
              const touch = e.changedTouches[0];
              const dx = touch.clientX - start.x;
              const dy = touch.clientY - start.y;
              const dt = Date.now() - start.t;
              // Horizontal dominant + meaningful distance + reasonable
              // speed → rotate within the channel. Otherwise let the
              // native vertical scroll-snap handle it.
              if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.4 && dt < 600) {
                if (dx < 0) goRight();
                else        goLeft();
              }
            }}
            // CSS-driven height: each card fills 100% of the scroll
            // viewport. Replaces the JS-measured `viewH` for sizing
            // (we still use viewH for the scroll-to-channel math
            // since CSS can't tell us its current px value). This
            // way the card can't end up shorter than the visible
            // scroll area — eliminating the grey strip the user
            // reported in PWA portrait.
            style={{ height: '100%', scrollSnapAlign: 'start', scrollSnapStop: 'always', overflow: 'hidden', position: 'relative' } as any}
          >
            {video.placeholder ? (
              <EmptyChannelCard
                username={video.username}
                displayName={video.display_name}
                avatarUrl={video.avatar_url}
                accent={accent}
                isFollowing={
                  followOverride.has(video.username)
                    ? !!followOverride.get(video.username)
                    : !!video.is_following
                }
                onToggleFollow={() => toggleFollow(video.username)}
                isSelf={video.slot_number === 0}
                height={viewH}
              />
            ) : (
              <VideoCard
                item={video}
                isActive={screenVisible && channelIdx === activeIndex}
                token={token}
                publicMode={publicMode}
                onSignUp={onSignUp}
                // CSS-driven: match the wrapper's height:'100%' so
                // the card always exactly fills the scroll viewport,
                // no JS-measured-px drift between them.
                height={'100%' as any}
                handedness={handedness}
                hideUI={hideUI}
                isFullscreen={isFullscreen}
                isLandscape={isLandscape}
                recentlyTapped={recentlyTapped}
                onContentEnd={handleContentEnd}
                onPostDelete={onPostDelete}
                loopPost={channelIdx === activeIndex && loopActivePost}
                loopTrack={channelIdx === activeIndex && loopActiveTrack}
                muted={channelMuted}
              />
            )}
          </div>
        ))}
      </div>

      {/* Unified channel control cluster — Guide + Fullscreen + play
          mode + Follow stack ABOVE the d-pad inside the same draggable
          container, so moving the CH tile carries every channel control
          with it. */}
      <View ref={remoteRootRef} style={{
        position: 'absolute',
        // Default position: SAME side as the Show/Hide pill, offset
        // horizontally so the remote sits immediately next to the
        // pill at the same top — they read as a visually-paired
        // top-corner cluster. pillOnRight=true → pill on right at
        // right:8, remote on right at right:70 (8 + ~50 pill width
        // + small gap). pillOnRight=false → mirrored to the left.
        // In-session drags update remotePos (state); nothing
        // persists across channels reloads.
        ...(remotePos
          ? { top: remotePos.top, left: remotePos.left, right: undefined }
          : {
              top: 52,
              left: pillOnRight ? undefined : 70,
              right: pillOnRight ? 70 : undefined,
            }
        ),
        alignItems: 'center', gap: 6, zIndex: 300,
        opacity: hideUI ? 0 : 1,
      }}>
        {/* === D-PAD ON TOP === (per the user's request — the arrows
            and channel number stay anchored at the top, the aux
            buttons drop DOWN below when the remote is revealed) */}

        {/* D-pad: up arrow */}
        <TouchableOpacity
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={[{ backgroundColor: 'rgba(0,0,0,0.7)', borderWidth: 1, borderColor: '#2A2A2A', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }, remoteFade]}
          onPress={goUp}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 18 }}>▲</Text>
        </TouchableOpacity>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
          <TouchableOpacity
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={[{ backgroundColor: 'rgba(0,0,0,0.7)', borderWidth: 1, borderColor: '#2A2A2A', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }, remoteFade]}
            onPress={goLeft}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18 }}>◀</Text>
          </TouchableOpacity>

          {/* Channel number — tap to reveal the remote, drag to
              reposition the cluster. */}
          <TouchableOpacity
            ref={chDragRef}
            activeOpacity={0.7}
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            onPress={() => { if (justDragged.current) return; revealRemote(); }}
            style={{
              backgroundColor: 'rgba(0,0,0,0.8)', borderWidth: 1, borderColor: '#2A2A2A',
              paddingHorizontal: 8, paddingVertical: 5, alignItems: 'center', minWidth: 40,
              // web-only cursor/touch affordances for the draggable cluster
              ...(Platform.OS === 'web' ? { cursor: 'grab', touchAction: 'none', userSelect: 'none' } : {}),
            } as any}
          >
            <Text style={{ color: accent, fontSize: 10, fontFamily: 'ui-monospace' }}>CH</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700', fontFamily: 'ui-monospace' }}>
              {String(activeVideo?.slot_number ?? (currentGroupIdx + 1)).padStart(activeVideo?.slot_number != null && activeVideo.slot_number >= 100 ? 3 : 2, '0')}
            </Text>
            {currentGroup.length > 1 && (
              <Text style={{ color: '#444444', fontSize: 9, fontFamily: 'ui-monospace' }}>
                {posInGroup + 1}/{currentGroup.length}
              </Text>
            )}
          </TouchableOpacity>

          <TouchableOpacity
            hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={[{ backgroundColor: 'rgba(0,0,0,0.7)', borderWidth: 1, borderColor: '#2A2A2A', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }, remoteFade]}
            onPress={() => goRight()}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18 }}>▶</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity
          hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}
          style={[{ backgroundColor: 'rgba(0,0,0,0.7)', borderWidth: 1, borderColor: '#2A2A2A', width: 40, height: 40, alignItems: 'center', justifyContent: 'center' }, remoteFade]}
          onPress={goDown}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 18 }}>▼</Text>
        </TouchableOpacity>

        {/* === AUX DROP-DOWN === — Guide / Fullscreen / Play mode /
            Follow / Swap appear BELOW the d-pad now (formerly above).
            They share the same remoteFade as the arrows so they all
            collapse together when the remote idles. */}

        {/* Guide button. Fullscreen button removed per the user's
            request — the browser-level requestFullscreen API isn't
            reliable across mobile browsers / iOS PWA, and an
            always-broken button is worse than no button.
            Wrapped in useAsyncPress + BusyOverlay so the tap shows
            a rotating spinner while the Guide overlay is opening —
            gives the user visual feedback that the press registered
            during the brief render delay. */}
        <GuideButton onShowGuide={onShowGuide} remoteFade={remoteFade} />

        {/* Playback mode (Play → Shuffle → Loop → Loop-1) */}
        <TouchableOpacity
          onPress={cyclePlayMode}
          style={[{
            backgroundColor: playMode === 'order' ? 'rgba(0,0,0,0.6)' : accent,
            borderWidth: 1,
            borderColor: playMode === 'order' ? '#2A2A2A' : accent,
            paddingHorizontal: 10, paddingVertical: 6,
            flexDirection: 'row', alignItems: 'center', gap: 4,
            minWidth: 56, justifyContent: 'center',
          }, remoteFade]}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>
            {playMode === 'order' ? '▶' : playMode === 'shuffle' ? '⇄' : '↻'}
          </Text>
          {playMode === 'loop-1' && (
            <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '700' }}>1</Text>
          )}
        </TouchableOpacity>

        {/* Sound on/off — speaker lives in the remote so the channel UI
            stays clean. Only shown on video channels (music has its own
            playback). Accent fill when muted so the state is obvious. */}
        {activeVideo?.media_type === 'video' && (
          <TouchableOpacity
            onPress={() => { revealRemote(); playClick(); setChannelMuted(m => !m); }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            accessibilityLabel={channelMuted ? 'Unmute' : 'Mute'}
            style={[{
              backgroundColor: channelMuted ? accent : 'rgba(0,0,0,0.6)',
              borderWidth: 1, borderColor: channelMuted ? accent : '#2A2A2A',
              paddingHorizontal: 10, paddingVertical: 6,
              minWidth: 56, alignItems: 'center', justifyContent: 'center',
            }, remoteFade]}
          >
            <Text style={{ fontSize: 16 }}>{channelMuted ? '🔇' : '🔊'}</Text>
          </TouchableOpacity>
        )}

        {/* Channel content list — opens the pull-up sheet showing
            every broadcast on the current channel so the user can
            jump directly to any of them without rotating through
            the d-pad. Hidden when the channel has only one
            broadcast (nothing to pick from). */}
        {currentGroup.length > 1 && (
          <TouchableOpacity
            onPress={() => { revealRemote(); playClick(); setShowChannelSheet(true); }}
            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
            style={[{
              backgroundColor: 'rgba(0,0,0,0.6)',
              borderWidth: 1, borderColor: '#2A2A2A',
              paddingHorizontal: 10, paddingVertical: 6,
              minWidth: 56, alignItems: 'center', justifyContent: 'center',
            }, remoteFade]}
            accessibilityLabel="Open channel content list"
          >
            <Text style={{ color: '#FFFFFF', fontSize: 14, letterSpacing: 2 }}>≡</Text>
          </TouchableOpacity>
        )}

        {/* Follow / Following — targets the active broadcast's
            creator (original author for rebroadcasts). Hidden on
            your own channel. */}
        {!!activeCreator && !isOwnChannel && (
          <TouchableOpacity
            onPress={toggleFollowActive}
            style={[{
              backgroundColor: isFollowingActive ? 'rgba(0,0,0,0.6)' : accent,
              borderWidth: 1,
              borderColor: isFollowingActive ? '#2A2A2A' : accent,
              paddingHorizontal: 12, paddingVertical: 6,
              alignItems: 'center', justifyContent: 'center',
            }, remoteFade]}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
              {isFollowingActive ? 'Following' : 'Follow'}
            </Text>
          </TouchableOpacity>
        )}

        {/* Swap — opens the channel-explore sheet for the current slot
            so the viewer can replace whoever's on this channel. Hidden
            on slot 0 (the viewer's own broadcast). */}
        {!publicMode && !!activeVideo && activeVideo.slot_number != null && activeVideo.slot_number >= 1 && (
          <TouchableOpacity
            hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
            style={[{ backgroundColor: 'rgba(0,0,0,0.7)', borderWidth: 1, borderColor: '#2A2A2A', width: 40, height: 28, alignItems: 'center', justifyContent: 'center', marginTop: 4 }, remoteFade]}
            onPress={() => { revealRemote(); playClick(); onSwapSlot?.(activeVideo.slot_number as number); }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 9, fontWeight: '700', letterSpacing: 0.5 }}>SWAP</Text>
          </TouchableOpacity>
        )}
      </View>

      {/* CRT tuning static — flashes briefly on every channel change
          to mask the brief content swap during lazy hydration + the
          initial-scroll settle. Always on. */}
      <CrtTuningOverlay trigger={activeIndex} />

      {/* The persistent CRT scanline + vignette + color tint now
          lives in <CrtFrame>, which wraps every video render site
          (channels SmartWebVideo, PostCard videos, public feed). The
          Settings toggle still controls it via the shared
          obi_crt_filter AsyncStorage key — no per-screen overlay is
          needed here any more. */}

      {/* Show / Hide overlay pill — pinned to the side OPPOSITE the
          action rail. While the overlay is HIDDEN, the pill itself
          fades out after 3s of no screen contact (handled by
          wakePill); any tap restores it. While the overlay is
          SHOWING, the pill stays visible so the user can always
          collapse the chrome. zIndex is the highest in the tree so
          it overlays even the remote. */}
      <View
        style={{
          position: 'absolute',
          top: 52,
          left: pillOnRight ? undefined : 8,
          right: pillOnRight ? 8 : undefined,
          opacity: pillVisible ? 1 : 0,
          // CSS transition for the fade — works on web (RN web)
          // because the underlying element is a div.
          transitionProperty: 'opacity',
          transitionDuration: '400ms',
          zIndex: 200,
          pointerEvents: pillVisible ? 'auto' : 'none',
        } as any}
      >
        <TouchableOpacity
          onPress={toggleOverlay}
          style={{
            backgroundColor: 'rgba(0,0,0,0.7)',
            borderWidth: 1,
            borderColor: hideUI ? accent : '#2A2A2A',
            paddingHorizontal: 12, paddingVertical: 6,
            borderRadius: circleRadius,
          }}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.6 }}>
            {hideUI ? 'SHOW' : 'HIDE'}
          </Text>
        </TouchableOpacity>
      </View>
      <ChannelContentSheet
        visible={showChannelSheet}
        onClose={() => setShowChannelSheet(false)}
        channelLabel={`CH ${String(activeVideo?.slot_number ?? (currentGroupIdx + 1)).padStart(2, '0')}`}
        creatorUsername={activeVideo?.username || null}
        items={currentGroup.map(i => videos[i]).filter(Boolean) as VideoPost[]}
        activeIndex={posInGroup}
        onPick={(idx) => setPosInGroup(idx)}
        accent={accent}
      />
    </div>
  );
}


function ChannelExplore({ token, onClose, onFollow, targetSlot }: {
  token: string;
  onClose: () => void;
  onFollow: () => void;
  // When set, picking a creator drops them onto this slot via PUT
  // /api/channels/lineup/:slot (auto-follows in the same request)
  // instead of using the default next-free placement.
  targetSlot?: number | null;
}) {
  const { accent } = useAccent();
  const [creators, setCreators]     = useState<any[]>([]);
  const [loading, setLoading]       = useState(true);
  const [following, setFollowing]   = useState<Set<string>>(new Set());
  const slideAnim = useRef(new Animated.Value(700)).current;

  useEffect(() => {
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    fetch(API_URL + '/api/users/explore/channels', {
      headers: { Authorization: 'Bearer ' + token },
    })
      .then(r => r.json())
      .then(d => { setCreators(d.creators || []); setLoading(false); })
      .catch(() => setLoading(false));
  }, []);

  const handleFollow = async (userId: string, username: string) => {
    const isFollowing = following.has(userId);

    // Empty-slot flow: place the chosen creator directly on the
    // target slot (also auto-follows on the server). Picking is a
    // one-way action here — we close the sheet right after so the
    // viewer pops back to the player with the slot now filled.
    if (targetSlot && !isFollowing) {
      try {
        const r = await fetch(`${API_URL}/api/channels/lineup/${targetSlot}`, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ creator_id: userId }),
        });
        if (!r.ok) return;
        onFollow?.();
        onClose?.();
      } catch {}
      return;
    }

    try {
      const r = await fetch(API_URL + '/api/users/' + username + '/follow', {
        method: isFollowing ? 'DELETE' : 'POST',
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!r.ok) return;
      setFollowing(prev => {
        const next = new Set(prev);
        isFollowing ? next.delete(userId) : next.add(userId);
        return next;
      });
      setCreators(prev => prev.map(c =>
        c.id === userId ? { ...c, is_following: !isFollowing } : c
      ));
      // Refetch the parent's channel feed so newly-accessible
      // followers-only content appears (or unfollowed creators'
      // followers-only content disappears) immediately, without
      // waiting for the user to navigate away and back.
      onFollow?.();
    } catch {}
  };

  const close = () => {
    Animated.timing(slideAnim, { toValue: 700, duration: 200, useNativeDriver: true }).start(onClose);
  };

  const anyFollowed = creators.some(c => c.is_following || following.has(c.id));

  return (
    <View style={{ position: 'fixed' as any, top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000000 } as any}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.7)' }}
        onPress={close} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, height: '80%',
        backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
      }}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 4 }}>
          <View>
            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>Explore Channels</Text>
            <Text style={{ color: '#555555', fontSize: 12, marginTop: 2 }}>Sorted by most active broadcasters</Text>
          </View>
          <TouchableOpacity onPress={close}>
            <Text style={{ color: '#666666', fontSize: 22 }}>✕</Text>
          </TouchableOpacity>
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#555555', fontSize: 14 }}>Loading creators...</Text>
          </View>
        ) : creators.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
            <Text style={{ color: '#555555', fontSize: 14, textAlign: 'center' }}>
              No channel creators yet. Be the first to broadcast!
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            {creators.map(creator => {
              const isFollowing = following.has(creator.id) || creator.is_following;
              return (
                <View key={creator.id} style={{
                  flexDirection: 'row', alignItems: 'center',
                  paddingHorizontal: 16, paddingVertical: 12,
                  borderBottomWidth: 1, borderBottomColor: '#141414',
                }}>
                  <View style={{
                    width: 42, height: 42, backgroundColor: '#1A1A1A',
                    borderWidth: 1, borderColor: '#2A2A2A',
                    alignItems: 'center', justifyContent: 'center', marginRight: 12,
                  }}>
                    {creator.avatar_url ? (
                      <Image source={{ uri: creator.avatar_url }} style={{ width: 42, height: 42 }} />
                    ) : (
                      <Text style={{ color: '#555555', fontSize: 16 }}>▶</Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{creator.username}</Text>
                    <Text style={{ color: '#555555', fontSize: 12, marginTop: 2 }}>
                      {creator.broadcast_count} broadcast{creator.broadcast_count !== 1 ? 's' : ''}
                      {creator.total_rebroadcasts > 0 ? '  ·  ' + creator.total_rebroadcasts + ' rebroadcasts' : ''}
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={{
                      paddingHorizontal: 16, paddingVertical: 7,
                      borderWidth: 1,
                      borderColor: isFollowing ? '#2A2A2A' : accent,
                      backgroundColor: isFollowing ? 'transparent' : accent,
                    }}
                    onPress={() => handleFollow(creator.id, creator.username)}
                  >
                    <Text style={{ color: isFollowing ? '#555555' : '#FFFFFF', fontSize: 12, fontWeight: '600' }}>
                      {isFollowing ? 'Following' : 'Follow'}
                    </Text>
                  </TouchableOpacity>
                </View>
              );
            })}
            {anyFollowed && (
              <TouchableOpacity
                style={{ margin: 16, backgroundColor: '#FFFFFF', paddingVertical: 14, alignItems: 'center' }}
                onPress={() => { close(); setTimeout(onFollow, 250); }}
              >
                <Text style={{ color: '#000000', fontWeight: '700', fontSize: 14 }}>Go to Channels</Text>
              </TouchableOpacity>
            )}
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Animated.View>
    </View>
  );
}

// ── Channel Content Sheet ─────────────────────────────────────────────────

// Pull-up listing every broadcast on the current channel so the user
// can jump straight to one instead of having to swipe/remote-step
// through. Especially useful when the active broadcast is an album
// with many tracks — the swipe/remote keeps you inside the album
// until the boundary, this lets you skip past it entirely.
function ChannelContentSheet({
  visible, onClose, channelLabel, creatorUsername, items, activeIndex, onPick, accent,
}: {
  visible: boolean;
  onClose: () => void;
  channelLabel: string;
  creatorUsername: string | null;
  items: VideoPost[];
  activeIndex: number;
  onPick: (idx: number) => void;
  accent: string;
}) {
  const slideAnim = useRef(new Animated.Value(800)).current;
  const insets = useSafeAreaInsets();
  const bottomPad =
    Platform.OS === 'web'
      ? ('env(safe-area-inset-bottom)' as any)
      : insets.bottom;
  useEffect(() => {
    if (visible) {
      Animated.spring(slideAnim, {
        toValue: 0, useNativeDriver: true, tension: 65, friction: 11,
      }).start();
    } else {
      slideAnim.setValue(800);
    }
  }, [visible]);
  if (!visible) return null;
  const close = () => {
    Animated.timing(slideAnim, { toValue: 800, duration: 180, useNativeDriver: true }).start(onClose);
  };
  return (
    <View style={{ position: 'fixed' as any, top: 0, left: 0, right: 0, bottom: 0, zIndex: 1000000 } as any}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
        onPress={close} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, maxHeight: '88%',
        backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
        paddingBottom: bottomPad,
      } as any}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A', borderRadius: 2 }} />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 20, paddingBottom: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <View>
            <Text style={{ color: accent, fontSize: 10, fontFamily: 'ui-monospace', letterSpacing: 1 }}>{channelLabel}</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginTop: 2 }}>
              {creatorUsername ? `@${creatorUsername}` : 'Channel'}
            </Text>
            <Text style={{ color: '#555555', fontSize: 12, marginTop: 2 }}>
              {items.length} broadcast{items.length !== 1 ? 's' : ''}
            </Text>
          </View>
          <TouchableOpacity onPress={close} hitSlop={{ top: 12, bottom: 12, left: 12, right: 12 }}>
            <Text style={{ color: '#666666', fontSize: 22 }}>✕</Text>
          </TouchableOpacity>
        </View>
        {/* Plain <div> scroller with real CSS — the reliable mobile
            scroll container. This sheet only ever renders on web (it
            lives inside WebVideoFeed), so we don't need RNW <ScrollView>,
            whose flex/overflow handling + a Dimensions-based px cap (that
            could exceed the visual viewport) kept this list from
            scrolling in the PWA. maxHeight:60vh is always under the
            viewport, so a list longer than that overflows → scrolls;
            touch-action:pan-y claims the vertical drag from the channels
            feed; overscroll-behavior:contain stops the gesture chaining
            to the channel scroll-snap behind it. */}
        <div
          style={{
            maxHeight: '60vh',
            overflowY: 'auto',
            WebkitOverflowScrolling: 'touch',
            touchAction: 'pan-y',
            overscrollBehavior: 'contain',
            paddingBottom: 8,
          } as any}
        >
          {items.map((it, idx) => {
            const isActive = idx === activeIndex;
            const isReb = !!it.original_post_id;
            const title = isReb ? (it.orig_caption || 'Untitled') : (it.caption || 'Untitled');
            const albumTitle = it.album_title || it.orig_album_title;
            const typeIcon = it.media_type === 'album' ? '♫' : it.media_type === 'video' ? '▶' : '•';
            const durMin = it.duration_seconds ? Math.floor(it.duration_seconds / 60) : 0;
            const durSec = it.duration_seconds ? Math.floor(it.duration_seconds % 60) : 0;
            const durStr = it.duration_seconds
              ? `${durMin}:${String(durSec).padStart(2, '0')}`
              : null;
            return (
              <TouchableOpacity
                key={`${it.id}-${idx}`}
                onPress={() => { onPick(idx); close(); }}
                style={{
                  flexDirection: 'row', alignItems: 'center', gap: 12,
                  paddingHorizontal: 20, paddingVertical: 14,
                  borderBottomWidth: 1, borderBottomColor: '#141414',
                  backgroundColor: isActive ? '#141414' : 'transparent',
                }}
              >
                <View style={{
                  width: 36, height: 36, borderWidth: 1,
                  borderColor: isActive ? accent : '#2A2A2A',
                  backgroundColor: '#0F0F0F',
                  alignItems: 'center', justifyContent: 'center',
                }}>
                  <Text style={{ color: isActive ? accent : '#666666', fontSize: 18 }}>{typeIcon}</Text>
                </View>
                <View style={{ flex: 1, minWidth: 0 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }} numberOfLines={1}>
                    {albumTitle || title}
                  </Text>
                  <Text style={{ color: '#555555', fontSize: 12, marginTop: 2 }} numberOfLines={1}>
                    {isReb ? `↻ @${it.orig_username || 'unknown'}` : null}
                    {isReb && durStr ? '  ·  ' : null}
                    {durStr}
                  </Text>
                </View>
                {isActive && (
                  <Text style={{ color: accent, fontSize: 10, fontFamily: 'ui-monospace', letterSpacing: 1 }}>
                    NOW
                  </Text>
                )}
              </TouchableOpacity>
            );
          })}
          {/* Bottom clearance so the last row rises above the home
              indicator / Safari toolbar (the sheet is flush at bottom:0,
              which was hiding the last item — that's the "I see 5 of 6").
              Also guarantees the content exceeds short viewports so the
              list scrolls there. */}
          <div style={{ height: 96 } as any} />
        </div>
      </Animated.View>
    </View>
  );
}

// ── Main Screen ────────────────────────────────────────────────────────────

// `publicMode` renders the exact same channels engine for a LOGGED-OUT
// browse visitor: it loads from the public videos endpoint (no auth),
// the guide is read-only, locked broadcasts show a sign-up teaser, and
// every interaction routes to sign-up. Default false → the normal
// signed-in tab is completely unchanged.
export default function VideoFeed({ publicMode = false }: { publicMode?: boolean } = {}) {
  const { accent } = useAccent();
  const { targetVideoId: videoId, setTargetVideoId, targetSlot, setTargetSlot } = useVideoStore();
  // Fresh-broadcast dots for the guide rows + the seen-marker plumbing
  // that clears them (mirrors the street feed's served_at/seen pattern).
  const newChannelUsers = useActivityStore(s => s.channelUsers);
  const clearChannelDots = useActivityStore(s => s.clearChannels);
  const guideServedAtRef = useRef<string | null>(null);
  const auth = useAuthStore() as any;
  // In public mode there is no session — feed the engine an empty token
  // and no user so its auth-gated paths stay dormant.
  const token = publicMode ? '' : auth.token;
  const user = publicMode ? null : auth.user;
  const onSignUp = useCallback(() => router.push('/(auth)/signup'), []);
  const [videos, setVideos]         = useState<VideoPost[]>([]);
  const [showExplore, setShowExplore] = useState(false);
  // When opening explore from a specific empty channel slot in the
  // Guide, this carries the target slot so picking a creator places
  // them at exactly that slot instead of next-free.
  const [exploreTargetSlot, setExploreTargetSlot] = useState<number | null>(null);
  const [loading, setLoading]       = useState(true);
  const [activeIndex, setActiveIndex] = useState(0);
  const [screenVisible, setScreenVisible] = useState(false);
  // Increments on every channels-screen entry. Used to:
  //   * key WebVideoFeed so it fully remounts (forces a clean
  //     paint, avoids any stale layout / orientation state).
  //   * trigger the full-viewport FullscreenCrtStatic mask that
  //     covers the entire viewport (tab bar included) for ~1s so
  //     the React Navigation white-bar first-paint flicker plus
  //     the remount itself are invisible to the user.
  const [channelsEntryToken, setChannelsEntryToken] = useState(0);
  const [showGuide, setShowGuide]   = useState(false);
  const [guideChannels, setGuideChannels] = useState<GuideChannel[]>([]);
  const [handedness, setHandedness] = useState<'right' | 'left'>('right');
  const listRef = useRef<FlatList<VideoPost>>(null);

  // First index that isn't the viewer's own channel (slot 0). Used as
  // the default landing position so opening the Channels tab lands on
  // channel 01 instead of the self-broadcast slot.
  const firstNonSelfIndex = (vs: VideoPost[]) => {
    const i = vs.findIndex(v => v.slot_number !== 0);
    return i >= 0 ? i : 0;
  };

  // Load handedness from localStorage
  useEffect(() => {
    if (typeof window !== 'undefined') {
      try {
        const saved = localStorage.getItem('obi_handedness_v2');
        if (saved === 'left' || saved === 'right') setHandedness(saved);
      } catch {}
    }
  }, []);

  // Fetch content for a single lazy slot and merge it into the videos
  // array. Replaces the lazy placeholder row(s) for that slot_number
  // with the real content rows. Idempotent — if the slot is already
  // hydrated, the row signature won't match and nothing changes.
  const hydratingSlots = useRef<Set<number>>(new Set());
  const hydrateSlot = useCallback(async (slot: number) => {
    // Public mode preloads every channel — nothing to hydrate.
    if (publicMode) return;
    if (hydratingSlots.current.has(slot)) return;
    hydratingSlots.current.add(slot);
    try {
      const r = await fetch(`${API_URL}/api/posts/videos/slot/${slot}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (!r.ok || !Array.isArray(d.videos)) return;
      setVideos(prev => {
        const out: VideoPost[] = [];
        let inserted = false;
        for (const row of prev) {
          if (row.slot_number !== slot) { out.push(row); continue; }
          // Drop any lazy/placeholder row for this slot — we're about
          // to insert the freshly-loaded content. Insert once at the
          // first encounter so the slot's ordering position is kept.
          if (!inserted) {
            for (const r2 of d.videos) out.push(r2);
            inserted = true;
          }
        }
        if (!inserted) out.push(...d.videos);
        return out;
      });
    } catch (e) {
      console.error('Slot hydrate error:', e);
    } finally {
      hydratingSlots.current.delete(slot);
    }
  }, [token]);

  const loadVideos = async (targetId?: string | null, preserveSlot?: number | null) => {
    // Public browse: everything comes back up front from the public
    // endpoint (no lazy slot hydration, no auth). Land on the first
    // channel and build the read-only guide straight from the rows.
    if (publicMode) {
      try {
        const r = await fetch(`${API_URL}/api/posts/public/videos`);
        const d = await r.json();
        if (r.ok && Array.isArray(d.videos)) {
          setVideos(d.videos);
          const seen = new Set<number>();
          const g: GuideChannel[] = [];
          for (const v of d.videos as VideoPost[]) {
            if (v.slot_number == null || seen.has(v.slot_number)) continue;
            seen.add(v.slot_number);
            g.push({
              user_id: v.user_id,
              username: v.username,
              display_name: v.display_name,
              avatar_url: v.avatar_url,
              latest_post_id: v.id,
              latest_title: v.caption ?? null,
              latest_at: v.created_at,
              is_following: false,
              // slot rides along (consumed by GuideOverlay's public path).
              slot_number: v.slot_number,
            } as any);
          }
          setGuideChannels(g);
          setActiveIndex(0);
        }
      } catch (e) { console.error('Public videos load error:', e); }
      finally { setLoading(false); }
      return;
    }
    try {
      // Hint the backend which slot we're landing on so it can eagerly
      // bundle that slot's content. Everything else comes back as a
      // lazy placeholder and gets hydrated on demand from
      // /api/posts/videos/slot/:n as the user navigates.
      const initialSlot = preserveSlot ?? 1;
      const r = await fetch(`${API_URL}/api/posts/videos?activeSlot=${initialSlot}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok) {
        setVideos(d.videos);
        if (targetId && d.videos) {
          const idx = d.videos.findIndex((v: VideoPost) => v.id === targetId);
          if (idx >= 0) {
            setActiveIndex(idx);
            [50, 200, 500].forEach(delay => setTimeout(() => {
              try { listRef.current?.scrollToIndex({ index: idx, animated: false }); } catch {}
            }, delay));
          }
        } else if (preserveSlot != null && d.videos) {
          // After a Channels-initiated follow, land on the first video
          // for the slot we pinned the creator to. Push the chosen
          // post's id through the videoStore so WebVideoFeed's existing
          // targetVideoId effect also scrolls to it.
          const post =
            d.videos.find((v: VideoPost) => v.slot_number === preserveSlot && !v.placeholder) ||
            d.videos.find((v: VideoPost) => v.slot_number === preserveSlot);
          if (post) {
            const idx = d.videos.indexOf(post);
            setActiveIndex(idx);
            setTargetVideoId(post.id);
            [50, 200, 500].forEach(delay => setTimeout(() => {
              try { listRef.current?.scrollToIndex({ index: idx, animated: false }); } catch {}
            }, delay));
            setTimeout(() => setTargetVideoId(null), 1000);
          }
        } else if (d.videos && d.videos.length > 0) {
          const idx = firstNonSelfIndex(d.videos);
          setActiveIndex(idx);
          if (idx > 0) {
            // FlatList may not have measured yet — retry briefly so the
            // initial position lands on channel 01 instead of slot 0.
            [50, 200, 500].forEach(delay => setTimeout(() => {
              try { listRef.current?.scrollToIndex({ index: idx, animated: false }); } catch {}
            }, delay));
          }
        }
      }
    } catch (e) { console.error('Load videos error:', e); }
    finally { setLoading(false); }
  };

  const loadGuide = async () => {
    // Public mode builds the guide inside loadVideos (no private lineup).
    if (publicMode) return;
    try {
      const r = await fetch(`${API_URL}/api/posts/channels/guide`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok) {
        setGuideChannels(d.channels);
        // Anchor for the channels seen-marker: only broadcasts that
        // existed when the guide was served get marked seen on leave.
        guideServedAtRef.current = new Date().toISOString();
      }
    } catch {}
  };

  useFocusEffect(
    useCallback(() => {
      setScreenVisible(true);
      // Bump the entry token so WebVideoFeed remounts and the
      // FullscreenCrtStatic mask fires.
      setChannelsEntryToken(t => t + 1);
      if (!videoId) setActiveIndex(0);
      // Pass targetSlot so a restore/guide target slot is eagerly
      // bundled (not a lazy placeholder), so the matching card mounts
      // and can apply any pending playback restore. Null in the normal
      // case → same behavior as before.
      loadVideos(videoId, targetSlot);
      loadGuide();
      if (videoId) setTimeout(() => { setTargetVideoId(null); setTargetSlot(null); }, 1000);

      // Nudge the mobile browser's URL bar into its collapsed /
      // minimal state. Chrome + Safari auto-shrink their toolbar
      // when the page has scrollable content and the user scrolls
      // down — by temporarily extending the document height and
      // scrolling 1px, we simulate that gesture and the URL bar
      // collapses to just the domain. No-op in PWA standalone mode
      // (there's no URL bar to begin with) and on native.
      let cleanupTimers: any[] = [];
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        try {
          const html = document.documentElement;
          const prevHeight = html.style.height;
          // Make the document taller than the viewport so the
          // browser knows it CAN scroll.
          html.style.height = 'calc(100vh + 1px)';
          // Multiple attempts because the timing of when the
          // browser is "ready" to honor a scroll varies. Each just
          // scrolls 1px and immediately back to 0 — invisible
          // to the user but enough to trigger the collapse.
          const nudge = () => { try { window.scrollTo(0, 1); } catch {} };
          [50, 200, 500, 1000].forEach(d => {
            cleanupTimers.push(setTimeout(nudge, d));
          });
          // Restore document height after the nudges complete so
          // we don't leave any stale layout overhead behind.
          cleanupTimers.push(setTimeout(() => {
            html.style.height = prevHeight;
          }, 1200));
        } catch {}
      }

      return () => {
        setScreenVisible(false);
        cleanupTimers.forEach(t => clearTimeout(t));
        // Leaving Channels = the visit is over: advance the server-side
        // channels seen-marker (GREATEST — never rewinds) and clear the
        // TV-icon / guide dots locally.
        const ts = guideServedAtRef.current;
        if (!publicMode && token && ts) {
          fetch(`${API_URL}/api/posts/channels/seen`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ ts }),
          }).catch(() => {});
          clearChannelDots();
        }
      };
    }, [token])
  );

  const handleTuneIn = (postId: string, slot: number) => {
    // The guide's latest_post_id only matches eagerly-hydrated slots; a
    // far channel is a lazy placeholder with a synthetic id, so fall back
    // to locating the row by slot_number (always present). Hydrate it if
    // it's still a placeholder so the real content loads.
    let idx = videos.findIndex(v => v.id === postId);
    if (idx < 0) idx = videos.findIndex(v => v.slot_number === slot);
    if (idx >= 0) {
      setActiveIndex(idx);
      // Native FlatList: scroll programmatically to the tapped channel
      // (web variant handles scroll via its own targetVideoId/targetSlot
      // effect).
      [50, 200, 500].forEach(delay => setTimeout(() => {
        try { listRef.current?.scrollToIndex({ index: idx, animated: false }); } catch {}
      }, delay));
      const landed = videos[idx];
      if (landed?.placeholder && landed.slot_number != null) hydrateSlot(landed.slot_number);
    }
    setTargetSlot(slot);
    setTargetVideoId(postId);
    // Clear once the scroll + lazy hydration have settled, so a later
    // hydration-driven change to `videos` doesn't re-fire the tune effect
    // and yank the user back to this channel after they've moved on.
    setTimeout(() => { setTargetVideoId(null); setTargetSlot(null); }, 1200);
  };

  const onViewableItemsChanged = useRef(({ viewableItems }: any) => {
    if (viewableItems.length > 0) {
      const idx = viewableItems[0].index ?? 0;
      setActiveIndex(idx);
      // Hydrate any lazy row that's just entered the viewport — same
      // pattern as the web variant, so native FlatList scroll behaves
      // identically.
      const v = viewableItems[0].item;
      if (v && v.lazy && typeof v.slot_number === 'number') {
        hydrateSlot(v.slot_number);
      }
    }
  }).current;

  const viewabilityConfig = useRef({ itemVisiblePercentThreshold: 80 }).current;

  if (loading) {
    return (
      <View style={{ flex: 1, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center' }}>
        <ActivityIndicator color="#FFFFFF" />
      </View>
    );
  }

  // Note: the legacy "no channels" empty state is intentionally gone —
  // with the daily auto-fill plus the viewer's own slot 0, every user
  // always has channels and this screen could no longer be reached.

  if (Platform.OS === 'web') {
    return (
      <View style={{ flex: 1 }}>
        {/* key forces a fresh mount on every channels entry — the
            cleanest way to wipe any stale orientation/layout state
            from the previous visit. Paired with FullscreenCrtStatic
            below, the remount is invisible to the user. */}
        <WebVideoFeed
          key={`webfeed-${channelsEntryToken}`}
          videos={videos}
          token={token!}
          publicMode={publicMode}
          onSignUp={onSignUp}
          screenVisible={screenVisible}
          targetVideoId={videoId}
          targetSlot={targetSlot}
          handedness={handedness}
          onShowGuide={() => setShowGuide(true)}
          onSwapSlot={publicMode ? undefined : (slot) => { setExploreTargetSlot(slot); setShowExplore(true); }}
          currentUsername={user?.username || ''}
          onFollowChange={publicMode ? undefined : (slot) => loadVideos(null, slot ?? null)}
          onHydrateSlot={hydrateSlot}
          onPostDelete={(id) => setVideos(prev => prev.filter(v => v.id !== id))}
        />
        {/* Full-viewport CRT static — portal-rendered above
            everything (incl. the bottom tab bar) for ~1s on every
            entry, masking the React Navigation white-bar first-
            paint flash and the WebVideoFeed remount that's
            happening underneath. */}
        <FullscreenCrtStatic trigger={channelsEntryToken} durationMs={1000} />
        {showGuide && (
          <GuideOverlay
            newChannelUsers={newChannelUsers}
            channels={guideChannels}
            token={token!}
            publicMode={publicMode}
            onSignUp={onSignUp}
            handedness={handedness}
            setHandedness={setHandedness}
            onClose={() => setShowGuide(false)}
            onTuneIn={handleTuneIn}
            currentUsername={user?.username || ''}
            currentAvatarUrl={user?.avatarUrl || null}
            currentDisplayName={user?.displayName || null}
            onAddToSlot={(slot) => { setShowGuide(false); setExploreTargetSlot(slot); setShowExplore(true); }}
          />
        )}
        {!publicMode && showExplore && (
          <ChannelExplore
            token={token!}
            targetSlot={exploreTargetSlot}
            onClose={() => { setShowExplore(false); setExploreTargetSlot(null); loadVideos(); }}
            onFollow={() => loadVideos()}
          />
        )}
      </View>
    );
  }

  return (
    <View style={{ flex: 1 }}>
      <FlatList
        ref={listRef}
        data={videos}
        keyExtractor={item => item.id}
        renderItem={({ item, index }) => (
          <VideoCard
            item={item}
            isActive={index === activeIndex}
            token={token!}
            publicMode={publicMode}
            onSignUp={onSignUp}
            height={SCREEN_HEIGHT}
            handedness={handedness}
            onPostDelete={(id) => setVideos(prev => prev.filter(v => v.id !== id))}
          />
        )}
        getItemLayout={(_, index) => ({ length: SCREEN_HEIGHT, offset: SCREEN_HEIGHT * index, index })}
        onScrollToIndexFailed={({ index }) => {
          setTimeout(() => {
            try { listRef.current?.scrollToOffset({ offset: index * SCREEN_HEIGHT, animated: false }); } catch {}
          }, 100);
        }}
        pagingEnabled
        showsVerticalScrollIndicator={false}
        onViewableItemsChanged={onViewableItemsChanged}
        viewabilityConfig={viewabilityConfig}
        snapToInterval={SCREEN_HEIGHT}
        snapToAlignment="start"
        decelerationRate="fast"
        style={{ backgroundColor: '#0A0A0A' }}
      />
      {showGuide && (
        <GuideOverlay
          newChannelUsers={newChannelUsers}
          channels={guideChannels}
          token={token!}
          publicMode={publicMode}
          onSignUp={onSignUp}
          handedness={handedness}
          setHandedness={setHandedness}
          onClose={() => setShowGuide(false)}
          onTuneIn={handleTuneIn}
          currentUsername={user?.username || ''}
          currentAvatarUrl={user?.avatarUrl || null}
          currentDisplayName={user?.displayName || null}
          onAddToSlot={(slot) => { setShowGuide(false); setExploreTargetSlot(slot); setShowExplore(true); }}
        />
      )}
      {!publicMode && showExplore && (
        <ChannelExplore
          token={token!}
          targetSlot={exploreTargetSlot}
          onClose={() => { setShowExplore(false); setExploreTargetSlot(null); loadVideos(); }}
          onFollow={() => loadVideos()}
        />
      )}
    </View>
  );
}