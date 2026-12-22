import { useEffect, useState, useCallback, useRef } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { API_URL } from '@/config';
import { ObiHeader } from '@/components/obi-header';
import { Container } from '@/components/container';

// Broadcast playlist editor. Lets the user pick up to 10 of their own
// channel-eligible posts and set the broadcast order. The selected
// list (with positions) becomes what plays on their channel for any
// follower tuned to their slot. When no playlist is set, the channels
// system falls back to "latest 10 channel posts" automatically.

const MAX = 10;

type EligiblePost = {
  id: string;
  caption: string | null;
  media_type: string;
  media_url: string | null;
  album_title: string | null;
  visibility: string;
  created_at: string;
  // Transcoded byte size, set on upload (videos = mp4 size; albums =
  // sum of track aac sizes). Used to compute the curated playlist
  // total against the 10 GB per-channel stream cap.
  media_bytes: number | null;
};

const MAX_CHANNEL_BYTES = 10 * 1024 * 1024 * 1024; // 10 GB
const fmtGb = (b: number) => (b / (1024 * 1024 * 1024)).toFixed(2);

export default function BroadcastPlaylist() {
  const { token, user } = useAuthStore();
  const { accent } = useAccent();
  const [posts, setPosts] = useState<EligiblePost[]>([]);
  const [selected, setSelected] = useState<string[]>([]); // ordered post ids
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Transient "✓ Saved" / "Cleared" indicator. The editor's local
  // state already reflects the new order before save (since the user
  // just rearranged it), so without an explicit confirmation it looks
  // like the SAVE button did nothing. This message clears itself after
  // ~2 seconds.
  const [saved, setSaved] = useState<string | null>(null);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const flashSaved = (msg: string) => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
    setSaved(msg);
    savedTimer.current = setTimeout(() => setSaved(null), 2200);
  };
  useEffect(() => () => { if (savedTimer.current) clearTimeout(savedTimer.current); }, []);

  const load = useCallback(async () => {
    if (!user?.username) return;
    try {
      // Channel-eligible posts of the current user, plus their existing playlist.
      const [postsRes, plRes] = await Promise.all([
        fetch(`${API_URL}/api/posts/user/${user.username}?tab=channels`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetch(`${API_URL}/api/channels/playlist/me`, {
          headers: { Authorization: `Bearer ${token}` },
        }),
      ]);
      const postsData = await postsRes.json();
      const plData = await plRes.json();
      // Only ORIGINAL own posts are eligible for the curated playlist.
      // Rebroadcasts air on your channel automatically for 24h and
      // don't take a playlist slot.
      const eligible: EligiblePost[] = (postsData.posts || [])
        .filter((p: any) => !p.original_post_id)
        .map((p: any) => ({
          id: p.id, caption: p.caption, media_type: p.media_type,
          media_url: p.media_url, album_title: p.album_title,
          visibility: p.visibility, created_at: p.created_at,
          media_bytes: p.media_bytes != null ? Number(p.media_bytes) : null,
        }));
      setPosts(eligible);
      setSelected((plData.playlist || []).map((row: any) => row.post_id));
    } catch (e) { console.error('playlist load:', e); }
    finally { setLoading(false); }
  }, [token, user?.username]);

  useEffect(() => { load(); }, [load]);

  // Running total of bytes in the current selection. Used for the
  // "X.X / 10 GB" indicator and to disable items that would push the
  // playlist over the channel-wide stream cap.
  const selectedBytes = selected.reduce((s, id) => {
    const p = posts.find(x => x.id === id);
    return s + Number(p?.media_bytes || 0);
  }, 0);
  const overCap = selectedBytes > MAX_CHANNEL_BYTES;

  const toggle = (id: string) => {
    setSelected(prev => {
      const idx = prev.indexOf(id);
      if (idx >= 0) {
        const copy = [...prev]; copy.splice(idx, 1); return copy;
      }
      if (prev.length >= MAX) return prev;
      // Refuse to add a post that would push the curated total over
      // the 10 GB channel cap — the backend rejects PUTs in this
      // state, so we mirror that here to keep the UX honest.
      const p = posts.find(x => x.id === id);
      const sz = Number(p?.media_bytes || 0);
      if (selectedBytes + sz > MAX_CHANNEL_BYTES) return prev;
      return [...prev, id];
    });
  };

  const move = (id: string, delta: number) => {
    setSelected(prev => {
      const i = prev.indexOf(id);
      if (i < 0) return prev;
      const j = i + delta;
      if (j < 0 || j >= prev.length) return prev;
      const copy = [...prev];
      [copy[i], copy[j]] = [copy[j], copy[i]];
      return copy;
    });
  };

  // Web drag-and-drop reordering. Tracks the in-flight drag id in a
  // ref to keep the handlers stable, and reorders `selected` on drop.
  // Up/down buttons stay as the accessible fallback (and the only
  // path on native, since RN doesn't expose HTML5 DnD).
  const draggingRef = useRef<string | null>(null);
  const moveTo = (id: string, toIndex: number) => {
    setSelected(prev => {
      const from = prev.indexOf(id);
      if (from < 0) return prev;
      const copy = [...prev];
      const [item] = copy.splice(from, 1);
      const clamped = Math.max(0, Math.min(toIndex, copy.length));
      copy.splice(clamped, 0, item);
      return copy;
    });
  };

  const save = async () => {
    setSaving(true); setError(null); setSaved(null);
    try {
      const r = await fetch(`${API_URL}/api/channels/playlist/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ post_ids: selected }),
      });
      const d = await r.json();
      if (!r.ok) {
        setError(d.error || 'Save failed');
      } else {
        flashSaved(selected.length === 0
          ? '✓ Cleared'
          : `✓ Saved · ${selected.length} broadcast${selected.length === 1 ? '' : 's'} live`);
      }
    } catch {
      setError('Network error');
    } finally { setSaving(false); }
  };

  const clear = async () => {
    setSaving(true); setError(null); setSaved(null);
    setSelected([]);
    try {
      const r = await fetch(`${API_URL}/api/channels/playlist/me`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ post_ids: [] }),
      });
      if (r.ok) flashSaved('✓ Cleared');
    } catch {} finally { setSaving(false); }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ObiHeader />
        <View style={{ paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity onPress={() => router.back()} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#888888', fontSize: 22 }}>‹</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', flex: 1 }}>My Broadcast</Text>
          <TouchableOpacity onPress={clear} disabled={saving} style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
            <Text style={{ color: '#666666', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>CLEAR</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={save}
            disabled={saving || overCap}
            style={{ paddingHorizontal: 14, paddingVertical: 6, backgroundColor: accent, opacity: (saving || overCap) ? 0.5 : 1 }}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 12, letterSpacing: 0.5 }}>
              {saving ? 'SAVING…' : 'SAVE'}
            </Text>
          </TouchableOpacity>
        </View>

        <View style={{ paddingHorizontal: 16, paddingTop: 12, paddingBottom: 6 }}>
          <Text style={{ color: '#888888', fontSize: 12 }}>
            Upload as many broadcasts as you want — pick {MAX} of them here to air on your channel in order.
          </Text>
          <Text style={{ color: '#555555', fontSize: 11, marginTop: 4 }}>
            Selected: {selected.length} / {MAX} · {posts.length} broadcast{posts.length === 1 ? '' : 's'} in your library. Clear to fall back to "latest 10 originals" automatically.
          </Text>
          <Text style={{ color: overCap ? '#FF6B6B' : '#555555', fontSize: 11, marginTop: 4 }}>
            Channel stream: {fmtGb(selectedBytes)} / 10.00 GB{overCap ? ' — over limit' : ''}
          </Text>
          <Text style={{ color: '#555555', fontSize: 11, marginTop: 6, lineHeight: 16 }}>
            Anything you <Text style={{ color: '#888888' }}>rebroadcast</Text> also airs on your channel automatically — unlimited count, but each rebroadcast resets after 24 hours, then you can rebroadcast it again if you find it.
          </Text>
          {error ? <Text style={{ color: '#FF6B6B', fontSize: 12, marginTop: 6 }}>{error}</Text> : null}
          {saved ? (
            <View style={{ marginTop: 8, alignSelf: 'flex-start', backgroundColor: 'rgba(61,220,151,0.12)', borderWidth: 1, borderColor: '#3DDC97', paddingHorizontal: 10, paddingVertical: 4 }}>
              <Text style={{ color: '#3DDC97', fontSize: 12, fontWeight: '600' }}>{saved}</Text>
            </View>
          ) : null}
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color={accent} />
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }}>
            {/* Ordered selection at the top */}
            {selected.length > 0 && (
              <View style={{ paddingTop: 6 }}>
                <Text style={{ color: '#555555', fontSize: 10, paddingHorizontal: 16, paddingBottom: 6, letterSpacing: 0.5 }}>BROADCAST ORDER</Text>
                {selected.map((id, idx) => {
                  const p = posts.find(x => x.id === id);
                  if (!p) return null;
                  const rowInner = (
                    <>
                      <Text style={{ color: '#555555', fontSize: 18, paddingHorizontal: 4 }}>≡</Text>
                      <View style={{ width: 28, height: 28, backgroundColor: accent, alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontFamily: 'ui-monospace' }}>{idx + 1}</Text>
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={1}>
                          {p.album_title || p.caption || '[' + p.media_type + ']'}
                        </Text>
                        <Text style={{ color: '#555555', fontSize: 11 }}>{p.media_type} · {p.visibility}</Text>
                      </View>
                      <TouchableOpacity onPress={() => move(id, -1)} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
                        <Text style={{ color: '#888888', fontSize: 16 }}>▲</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => move(id, 1)} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
                        <Text style={{ color: '#888888', fontSize: 16 }}>▼</Text>
                      </TouchableOpacity>
                      <TouchableOpacity onPress={() => toggle(id)} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
                        <Text style={{ color: '#666666', fontSize: 18 }}>×</Text>
                      </TouchableOpacity>
                    </>
                  );
                  if (Platform.OS === 'web') {
                    return (
                      <div
                        key={'sel-' + id}
                        draggable
                        onDragStart={(e) => {
                          draggingRef.current = id;
                          // Needed by Firefox to actually start a drag
                          try { e.dataTransfer.setData('text/plain', id); } catch {}
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; }}
                        onDrop={(e) => {
                          e.preventDefault();
                          const draggedId = draggingRef.current;
                          draggingRef.current = null;
                          if (!draggedId || draggedId === id) return;
                          moveTo(draggedId, idx);
                        }}
                        style={{
                          display: 'flex', flexDirection: 'row', alignItems: 'center',
                          padding: '10px 16px', borderBottom: '1px solid #1A1A1A', gap: 10,
                          cursor: 'grab',
                        } as any}
                      >
                        {rowInner}
                      </div>
                    );
                  }
                  return (
                    <View key={'sel-' + id} style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A', gap: 10 }}>
                      {rowInner}
                    </View>
                  );
                })}
              </View>
            )}

            {/* Available posts to add */}
            <View style={{ paddingTop: 16 }}>
              <Text style={{ color: '#555555', fontSize: 10, paddingHorizontal: 16, paddingBottom: 6, letterSpacing: 0.5 }}>YOUR CHANNEL POSTS</Text>
              {posts.length === 0 ? (
                <Text style={{ color: '#666666', fontSize: 12, padding: 16 }}>
                  You don't have any channel-eligible posts yet. Make a post with "Broadcast to Channels" enabled.
                </Text>
              ) : (
                posts.map((p) => {
                  const isSel = selected.includes(p.id);
                  const atMax = !isSel && selected.length >= MAX;
                  const sz = Number(p.media_bytes || 0);
                  // Would adding this push us over the channel-wide
                  // 10 GB stream cap? Disable the row if so.
                  const wouldOverflow = !isSel && (selectedBytes + sz > MAX_CHANNEL_BYTES);
                  const disabled = atMax || wouldOverflow;
                  return (
                    <TouchableOpacity
                      key={p.id}
                      onPress={() => toggle(p.id)}
                      disabled={disabled}
                      style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A', gap: 10, opacity: disabled ? 0.4 : 1 }}
                    >
                      <View style={{ width: 20, height: 20, borderWidth: 1, borderColor: isSel ? accent : '#2A2A2A', backgroundColor: isSel ? accent : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                        {isSel ? <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>✓</Text> : null}
                      </View>
                      <View style={{ flex: 1 }}>
                        <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={1}>
                          {p.album_title || p.caption || '[' + p.media_type + ']'}
                        </Text>
                        <Text style={{ color: '#555555', fontSize: 11 }}>
                          {p.media_type} · {p.visibility}{sz > 0 ? ' · ' + fmtGb(sz) + ' GB' : ''}
                          {wouldOverflow ? ' · would exceed 10 GB' : ''}
                        </Text>
                      </View>
                    </TouchableOpacity>
                  );
                })
              )}
            </View>
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Container>
    </SafeAreaView>
  );
}
