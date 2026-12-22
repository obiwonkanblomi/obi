import { useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { useTheme } from '@/contexts/theme-context';
import { playClick } from '@/services/click-sound';
import { API_URL, mediaUri } from '@/config';
import { PostBadge, VisibilityBadge, CommentsSection, timeAgo } from '@/components/PostCard';
import type { Post } from '@/components/PostCard';
import { EditPostSheet } from '@/components/EditPostSheet';

// Channel broadcast rendered street-style — the full-width card used on the
// Main/Private streets AND the unified profile pages. Instagram-style: the
// poster (Bunny thumbnail for video, cover art for albums) sits between the
// header and the action row; pressing play opens the fullscreen swipe viewer
// via onExpand (stream tokens are only minted for videos actually played).
//
// Optional affordances per surface:
//   onOpenChannels — CHANNELS chip that tunes the Channels tab to this
//     broadcast (feed); omitted → no chip (public page).
//   isOwner + onDelete/onEdit — ··· menu with Edit/Delete, replacing what
//     the old profile ChannelVideoCard offered.
//   Logged-out viewers (no token) get a read-only card: counts shown,
//   like/comment actions hidden.
export function BroadcastCard({
  post, onExpand, onOpenChannels, isOwner, onDelete, onEdit,
}: {
  post: Post;
  onExpand: () => void;
  onOpenChannels?: () => void;
  isOwner?: boolean;
  onDelete?: (id: string) => void;
  onEdit?: (id: string, fields: { caption?: string | null; visibility?: string }) => void;
}) {
  const { accent } = useAccent();
  const { circleRadius } = useTheme();
  const { token } = useAuthStore();
  const authed = !!token;
  const isAlbum = post.media_type === 'album';
  // Video broadcasts carry a signed Bunny poster; albums use their cover
  // art (media_url) through the normal media pipeline.
  const posterUri = post.thumb_url || (isAlbum ? mediaUri(post.media_url) : undefined) || null;
  const [liked, setLiked] = useState(!!post.liked_by_me);
  const [likes, setLikes] = useState(Number(post.like_count));
  const [liking, setLiking] = useState(false);
  const [showComments, setShowComments] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [showEdit, setShowEdit] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [liveCaption, setLiveCaption] = useState<string | null>(post.caption);
  const [liveVisibility, setLiveVisibility] = useState<string>(post.visibility);

  const handleLike = async () => {
    if (liking || !authed) return;
    setLiking(true);
    setLiked(!liked); setLikes(liked ? likes - 1 : likes + 1);
    playClick();
    try {
      const r = await fetch(`${API_URL}/api/posts/${post.id}/like`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (r.ok) { setLiked(d.liked); setLikes(d.count); }
    } catch { setLiked(liked); setLikes(likes); } finally { setLiking(false); }
  };

  const doDelete = async () => {
    if (!token || deleting) return;
    setDeleting(true);
    try {
      const r = await fetch(`${API_URL}/api/posts/${post.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) onDelete?.(post.id);
    } catch {}
    finally { setDeleting(false); setConfirmDelete(false); }
  };

  const showOwnerMenu = !!isOwner && authed;

  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: '#1A1A1A', paddingVertical: 16 }}>
      {/* Header — mirrors PostCard's so broadcasts sit naturally in a list */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 16, marginBottom: 12 }}>
        <View style={{ width: 36, height: 36, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: circleRadius, flexShrink: 0 }}>
          {post.avatar_url ? (
            <Image source={{ uri: mediaUri(post.avatar_url, { w: 96 }) }} style={{ width: 36, height: 36 }} />
          ) : (
            <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>{post.username[0].toUpperCase()}</Text>
          )}
        </View>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }} numberOfLines={1}>@{post.username}</Text>
          <Text style={{ color: '#444444', fontSize: 12 }}>{post.pinned ? '⌖ ' : ''}{timeAgo(post.created_at)}</Text>
        </View>
        {post.is_new && (
          <View style={{ backgroundColor: accent, borderRadius: 20, paddingHorizontal: 7, paddingVertical: 3 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>NEW</Text>
          </View>
        )}
        {/* Same rights/visibility pills every street post carries. */}
        <VisibilityBadge visibility={liveVisibility} />
        <PostBadge ownershipType={post.ownership_type} crawlerEnabled={post.crawler_enabled} />
        {onOpenChannels && (
          <TouchableOpacity
            onPress={onOpenChannels}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#141414', borderWidth: 1, borderColor: accent, borderRadius: 20, paddingHorizontal: 8, paddingVertical: 3 }}
          >
            <Text style={{ color: accent, fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>CHANNELS</Text>
          </TouchableOpacity>
        )}
        {showOwnerMenu && (
          <View style={{ position: 'relative', zIndex: 10 }}>
            <TouchableOpacity
              onPress={() => setMenuOpen(o => !o)}
              style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center', backgroundColor: menuOpen ? '#1A1A1A' : '#141414', borderWidth: 1, borderColor: menuOpen ? accent : '#2A2A2A', borderRadius: circleRadius }}
            >
              <Text style={{ color: '#666666', fontSize: 14, letterSpacing: 1 }}>···</Text>
            </TouchableOpacity>
            {menuOpen && (
              <View style={{ position: 'absolute', top: 32, right: 0, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', minWidth: 130, zIndex: 999, elevation: 10 }}>
                <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => { setMenuOpen(false); setShowEdit(true); }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Edit</Text>
                </TouchableOpacity>
                <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12 }} onPress={() => { setMenuOpen(false); setConfirmDelete(true); }}>
                  <Text style={{ color: '#f87171', fontSize: 14 }}>Delete</Text>
                </TouchableOpacity>
              </View>
            )}
          </View>
        )}
      </View>

      {confirmDelete && (
        <View style={{ marginHorizontal: 16, marginBottom: 12, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 16 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', marginBottom: 4 }}>Remove this broadcast?</Text>
          <Text style={{ color: '#666666', fontSize: 12, lineHeight: 20, marginBottom: 12 }}>The broadcast will be removed from your channel but your ownership certificate and fingerprint are kept permanently on your Digital Data Card.</Text>
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <TouchableOpacity style={{ flex: 1, borderWidth: 1, borderColor: '#2A2A2A', paddingVertical: 8, alignItems: 'center' }} onPress={() => setConfirmDelete(false)}>
              <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ flex: 1, backgroundColor: 'rgba(127,29,29,0.4)', borderWidth: 1, borderColor: 'rgba(127,29,29,0.6)', paddingVertical: 8, alignItems: 'center' }} onPress={doDelete} disabled={deleting}>
              {deleting ? <ActivityIndicator size="small" color="#f87171" /> : <Text style={{ color: '#f87171', fontSize: 14, fontWeight: '600' }}>Remove</Text>}
            </TouchableOpacity>
          </View>
        </View>
      )}

      {/* Media — full width. Pressing play opens the fullscreen swipe viewer
          at this broadcast; the caller decides the swipe list. */}
      <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
        <TouchableOpacity
          activeOpacity={0.9}
          onPress={onExpand}
          style={{ aspectRatio: 16 / 9, backgroundColor: '#0D0D0D', overflow: 'hidden', position: 'relative', borderWidth: 1, borderColor: '#1A1A1A' }}
        >
          {posterUri ? (
            <Image source={{ uri: posterUri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
          ) : (
            <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ fontSize: 34, color: '#2A2A2A' }}>{isAlbum ? '♪' : '▶'}</Text>
            </View>
          )}
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
            <View style={{ backgroundColor: 'rgba(0,0,0,0.65)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)', paddingHorizontal: 20, paddingVertical: 11 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 20 }}>▶</Text>
            </View>
          </View>
          {isAlbum && (
            <View style={{ position: 'absolute', bottom: 8, left: 8, flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(0,0,0,0.65)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', paddingHorizontal: 8, paddingVertical: 3 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>♪ {post.album_title || 'ALBUM'}</Text>
            </View>
          )}
        </TouchableOpacity>
      </View>

      {liveCaption ? (
        <Text style={{ color: '#FFFFFF', fontSize: 16, lineHeight: 24, paddingHorizontal: 16, marginBottom: 12 }} numberOfLines={3}>
          {liveCaption}
        </Text>
      ) : null}

      {/* Action row — like + comments, same endpoints as street posts.
          Logged-out: counts only. */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 20, paddingHorizontal: 16, marginBottom: 8 }}>
        {authed ? (
          <>
            <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} onPress={handleLike}>
              <Text style={{ fontSize: 16, color: liked ? accent : '#FFFFFF' }}>{liked ? '♥' : '♡'}</Text>
              <Text style={{ color: '#666666', fontSize: 14 }}>{likes}</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} onPress={() => setShowComments(!showComments)}>
              <Text style={{ fontSize: 14, color: showComments ? accent : '#FFFFFF' }}>◻</Text>
              <Text style={{ color: '#666666', fontSize: 14 }}>{post.comment_count}</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <Text style={{ color: '#666666', fontSize: 14 }}>♡ {likes}</Text>
            <Text style={{ color: '#666666', fontSize: 14 }}>◻ {post.comment_count}</Text>
          </>
        )}
        <View style={{ flex: 1 }} />
      </View>

      {showComments && authed && <CommentsSection postId={post.id} token={token!} />}

      {showEdit && (
        <EditPostSheet
          visible={showEdit}
          onClose={() => setShowEdit(false)}
          postId={post.id}
          mediaType={post.media_type}
          initial={{ caption: liveCaption, visibility: liveVisibility as any }}
          onSaved={(updated) => {
            if (updated.caption !== undefined) setLiveCaption(updated.caption ?? null);
            if (updated.visibility !== undefined) setLiveVisibility(updated.visibility);
            onEdit?.(post.id, { caption: updated.caption, visibility: updated.visibility });
          }}
        />
      )}
    </View>
  );
}
