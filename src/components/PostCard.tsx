import { useState, useEffect, useRef, useMemo, useCallback } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView, Platform, Share as RNShare, Animated, Modal } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { router } from 'expo-router';
import Svg, { Path, Polyline } from 'react-native-svg';
import { useAuthStore } from '@/stores/auth';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CommentIcon } from '@/components/icons';
import { API_URL, mediaUri } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { useFilter } from '@/contexts/filter-context';
import { useTheme } from '@/contexts/theme-context';
import { playClick } from '@/services/click-sound';
import { filterText } from '@/hooks/use-filtered-text';
import { ReportSheet } from '@/components/ReportSheet';
import { EditPostSheet } from '@/components/EditPostSheet';
import { CrtFrame, useCrtDurationGate } from '@/components/CrtFrame';
import { LivePill } from '@/components/LivePill';
import { t, useUiLanguage } from '@/lib/i18n';
import { searchGifs as searchGiphy, giphyEnabled } from '@/services/giphy';

// A username tap must land on a profile the viewer can actually see. Logged-in
// viewers get the full /user/ profile; logged-out viewers get the read-only
// public /u/ profile — the /user/ route renders "user not found" without a
// session. Reads the token at tap time via getState() so it works from any
// scope (post header, rebroadcast credit, comment authors).
function profilePath(username: string | null | undefined) {
  return (useAuthStore.getState().token ? `/user/${username}` : `/u/${username}`);
}

export interface Post {
  id: string;
  caption: string | null;
  caption_lang?: string | null;
  caption_translated?: string | null;
  media_url: string | null;
  media_type: string;
  fingerprint: string;
  crawler_enabled: boolean;
  ownership_type: string;
  created_at: string;
  username: string;
  display_name: string | null;
  like_count: number;
  comment_count: number;
  liked_by_me: boolean;
  repost_count: number;
  reposted_by_me: boolean;
  original_post_id: string | null;
  visibility: string;
  pinned?: boolean;
  pinned_to_bulletin?: boolean;
  orig_id: string | null;
  orig_caption: string | null;
  orig_media_url: string | null;
  orig_media_type: string | null;
  orig_ownership_type: string | null;
  orig_created_at: string | null;
  orig_fingerprint: string | null;
  orig_crawler_enabled: boolean | null;
  orig_username: string | null;
  orig_display_name: string | null;
  orig_avatar_url: string | null;
  // Set when an admin has forced visibility = 'followers' via
  // /api/admin/posts/:id/restrict. Drives the "Lift restriction"
  // toggle in the 3-dot menu when viewer.is_admin.
  admin_restricted_at?: string | null;
  // Only set by the Street feed endpoint: true = created since the viewer last
  // left this street → renders a NEW pill + floats to the top. Absent on
  // profile/channel posts, so the pill never shows there.
  is_new?: boolean;
  avatar_url?: string | null;
  // Street feed payload fold-ins (absent on older endpoints → the card
  // falls back to its lazy per-post fetches):
  //   media_count — rows in post_media; >1 means a carousel exists and
  //     the /media fetch is worth making. 0/1 skips it entirely.
  //   has_files   — post_files rows exist; gates the /files fetch.
  media_count?: number | string;
  has_files?: boolean;
  // Channels broadcast riding the street feed (feed endpoint only):
  // rendered as a tune-in card instead of a PostCard. lineup_slot is the
  // creator's slot in the VIEWER's channel lineup (null if not slotted).
  is_channels?: boolean;
  lineup_slot?: number | null;
  // Signed Bunny poster frame for a channels broadcast (feed / profile
  // channel payloads). Absent → placeholder frame.
  thumb_url?: string | null;
  // Album broadcasts (media_type 'album'): the upload's album name; the
  // cover art is media_url.
  album_title?: string | null;
}

export function timeAgo(date: string) {
  const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export function RepostIcon({ active }: { active: boolean }) {
  // Active state follows the user's accent setting — this was one of the
  // last hardcoded-blue holdouts after the accent system shipped.
  const { accent } = useAccent();
  const color = active ? accent : '#FFFFFF';
  return (
    <Svg width={16} height={16} viewBox="0 0 24 24" fill="none"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round">
      <Polyline points="17 1 21 5 17 9" stroke={color} />
      <Path d="M3 11V9a4 4 0 014-4h14" stroke={color} />
      <Polyline points="7 23 3 19 7 15" stroke={color} />
      <Path d="M21 13v2a4 4 0 01-4 4H3" stroke={color} />
    </Svg>
  );
}

export function VisibilityBadge({ visibility }: { visibility: string }) {
  const { accent } = useAccent();
  // Private = only the owner can see it. Give it a distinct lock pill so
  // it's unmistakable at a glance (the rest are muted by comparison).
  if (visibility === 'private') {
    return (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: 'rgba(127,29,29,0.35)', borderWidth: 1, borderColor: 'rgba(220,90,90,0.7)', borderRadius: 20, paddingHorizontal: 8, paddingVertical: 3 }}>
        <Text style={{ fontSize: 10 }}>🔒</Text>
        <Text style={{ color: '#FF8A8A', fontSize: 10, fontWeight: '700' }}>Private</Text>
      </View>
    );
  }
  const config = {
    public:    { label: 'Public',    color: '#FFFFFF' },
    obi_only:  { label: 'Obi',        color: accent },
    followers: { label: 'Followers',  color: '#555555' },
  }[visibility] ?? { label: 'Obi Only', color: '#555555' };
  return (
    <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 20, paddingHorizontal: 7, paddingVertical: 3 }}>
      <Text style={{ color: config.color, fontSize: 10 }}>{config.label}</Text>
    </View>
  );
}

export function PostBadge({ ownershipType, crawlerEnabled }: { ownershipType: string; crawlerEnabled: boolean }) {
  const { accent } = useAccent();
  if (crawlerEnabled && ownershipType === 'original') {
    return (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 20, paddingHorizontal: 8, paddingVertical: 4 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
        <Text style={{ color: '#666666', fontSize: 11 }}>Protected</Text>
      </View>
    );
  }
  if (ownershipType === 'free_use') {
    return (
      <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 20, paddingHorizontal: 8, paddingVertical: 4 }}>
        <Text style={{ color: '#666666', fontSize: 11 }}>Fair Use</Text>
      </View>
    );
  }
  return null;
}

function FilteredText({ text, style }: { text: string; style?: any }) {
  const { isFiltered } = useFilter();
  const display = useMemo(() => isFiltered ? filterText(text) : text, [text, isFiltered]);
  return <Text style={style || { color: '#CCCCCC', fontSize: 13, marginTop: 2, lineHeight: 18 }}>{display}</Text>;
}

// How much caption text we render inline on the street feed before
// collapsing into a "Read more" affordance. Tuned to roughly a short
// paragraph; anything beyond gets the slide-up reader.
const INLINE_CAPTION_CHARS = 320;

// Slide-up reader modal for the full body of long-form posts. Uses
// the same Animated translateY pattern as the other slide-ups in
// this file so the feel matches.
function ReaderModal({
  visible, onClose, title, body,
}: { visible: boolean; onClose: () => void; title: string; body: string }) {
  const { accent } = useAccent();
  const { isFiltered } = useFilter();
  const slideAnim = useRef(new Animated.Value(700)).current;
  useEffect(() => {
    if (visible) {
      Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    } else {
      Animated.timing(slideAnim, { toValue: 700, duration: 200, useNativeDriver: true }).start();
    }
  }, [visible, slideAnim]);
  if (!visible) return null;
  const display = isFiltered ? filterText(body) : body;
  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 999 }}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
        onPress={onClose} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0, height: '88%',
        backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
      }}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 12 }}>
          <Text style={{ color: accent, fontSize: 11, fontWeight: '700', letterSpacing: 1 }}>
            {title || 'POST'}
          </Text>
          <TouchableOpacity onPress={onClose}>
            <Text style={{ color: '#666666', fontSize: 22 }}>✕</Text>
          </TouchableOpacity>
        </View>
        <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 40 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 24 }}>{display}</Text>
        </ScrollView>
      </Animated.View>
    </View>
  );
}

// File attachments on a street post. Fetched lazily per post so we
// don't bloat the feed payload. Tapping a file opens a warning modal
// every time — Obi can't vouch for the contents of arbitrary uploads,
// so the user has to actively acknowledge before the download runs.
type ObiEntry = { name: string; size: number; compressed_size: number; is_dir: boolean };

function PostFiles({ postId, token, accent }: { postId: string; token: string; accent: string }) {
  const [files, setFiles] = useState<Array<{ id: string; file_name: string; file_url: string; mime_type: string | null; size_bytes: number }>>([]);
  const [warnFor, setWarnFor] = useState<null | { url: string; name: string }>(null);
  // When set, opens a modal showing the file tree of a .obi container.
  const [obiPreview, setObiPreview] = useState<null | { name: string; entries: ObiEntry[] | null; loading: boolean; error?: string }>(null);

  const openObiPreview = async (fileUrl: string, fileName: string) => {
    setObiPreview({ name: fileName, entries: null, loading: true });
    try {
      // file_url is e.g. /api/media/file_<uuid>.obi — strip the prefix.
      const key = fileUrl.replace(/^\/api\/media\//, '');
      const r = await fetch(`${API_URL}/api/upload/file/${encodeURIComponent(key)}/manifest`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (!r.ok) {
        setObiPreview({ name: fileName, entries: null, loading: false, error: d.error || 'Failed to load manifest' });
        return;
      }
      setObiPreview({ name: fileName, entries: d.entries || [], loading: false });
    } catch (e: any) {
      setObiPreview({ name: fileName, entries: null, loading: false, error: e?.message || 'Failed to load manifest' });
    }
  };
  useEffect(() => {
    let cancelled = false;
    // Logged-out viewers omit the auth header; the endpoint returns files for
    // PUBLIC posts without a session so the public can download attachments.
    fetch(`${API_URL}/api/posts/${postId}/files`, token ? {
      headers: { Authorization: `Bearer ${token}` },
    } : {})
      .then(r => r.json())
      .then(d => { if (!cancelled && Array.isArray(d.files)) setFiles(d.files); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, [postId, token]);

  const startDownload = (url: string, name: string) => {
    // mediaUri() (not raw API_URL concat) so the download carries the
    // ?invite= gate param + ?t= token — an <a download> / Linking.openURL
    // navigation can't set the X-Invite-Key header, so a raw URL 403s
    // under the soft-launch gate. Resolves R2 keys via the 302 too.
    const href = mediaUri(url);
    if (!href) return;
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      const a = document.createElement('a');
      a.href = href; a.download = name; a.target = '_blank';
      document.body.appendChild(a); a.click(); a.remove();
    } else {
      // Native: open in browser so the user can save it via the OS.
      // Avoids bundling expo-file-system for a fallback we may not need yet.
      // eslint-disable-next-line global-require
      const { Linking } = require('react-native');
      Linking.openURL(href).catch(() => {});
    }
  };

  if (files.length === 0) return null;
  return (
    <View style={{ paddingHorizontal: 16, marginBottom: 12, gap: 6 }}>
      {files.map(f => {
        const isContainer = /\.(zip|obi)$/i.test(f.file_name) || /\.(zip|obi)$/i.test(f.file_url) || f.mime_type === 'application/x-obi-container';
        return (
          <View key={f.id} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 10 }}>
            <Text style={{ color: '#666666', fontSize: 14 }}>{isContainer ? '📦' : '📎'}</Text>
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={1}>{f.file_name}</Text>
              <Text style={{ color: '#555555', fontSize: 11 }}>
                {(f.size_bytes / (1024 * 1024)).toFixed(2)} MB{isContainer ? ' · zip container' : (f.mime_type ? ' · ' + f.mime_type : '')}
              </Text>
            </View>
            {isContainer && (
              <TouchableOpacity
                onPress={() => openObiPreview(f.file_url, f.file_name)}
                style={{ paddingHorizontal: 10, paddingVertical: 6, borderWidth: 1, borderColor: '#2A2A2A', marginRight: 6 }}
              >
                <Text style={{ color: '#888888', fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>VIEW</Text>
              </TouchableOpacity>
            )}
            <TouchableOpacity
              onPress={() => setWarnFor({ url: f.file_url, name: f.file_name })}
              style={{ paddingHorizontal: 12, paddingVertical: 6, borderWidth: 1, borderColor: '#2A2A2A' }}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700', letterSpacing: 0.5 }}>DOWNLOAD</Text>
            </TouchableOpacity>
          </View>
        );
      })}
      {/* .obi manifest preview — shown when the user taps VIEW on a
          container. Lists the entries (path, size, dir-or-file) so they
          can see what's inside before deciding to download. */}
      <Modal visible={!!obiPreview} transparent animationType="fade" onRequestClose={() => setObiPreview(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ maxWidth: 520, width: '100%', maxHeight: '85%', backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A' }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
              <View style={{ flex: 1 }}>
                <Text style={{ color: accent, fontSize: 10, fontWeight: '700', letterSpacing: 2 }}>ZIP CONTENTS</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700', marginTop: 4 }} numberOfLines={1}>
                  {obiPreview?.name}
                </Text>
                {obiPreview?.entries && (
                  <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }}>
                    {obiPreview.entries.filter(e => !e.is_dir).length} files
                  </Text>
                )}
              </View>
              <TouchableOpacity onPress={() => setObiPreview(null)}>
                <Text style={{ color: '#666666', fontSize: 22 }}>✕</Text>
              </TouchableOpacity>
            </View>
            <ScrollView style={{ maxHeight: 400 }} contentContainerStyle={{ paddingVertical: 4 }}>
              {obiPreview?.loading && (
                <View style={{ paddingVertical: 32, alignItems: 'center' }}>
                  <ActivityIndicator color="#666666" />
                </View>
              )}
              {obiPreview?.error && (
                <Text style={{ color: '#FF6B35', fontSize: 12, padding: 16 }}>{obiPreview.error}</Text>
              )}
              {obiPreview?.entries?.filter(e => !e.is_dir).map((e, i) => (
                <View key={i} style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: '#141414', gap: 10 }}>
                  <Text style={{ color: '#555555', fontSize: 12 }}>📄</Text>
                  <Text style={{ color: '#CCCCCC', fontSize: 12, flex: 1, fontFamily: 'ui-monospace' }} numberOfLines={1}>
                    {e.name}
                  </Text>
                  <Text style={{ color: '#555555', fontSize: 11 }}>
                    {(e.size / 1024).toFixed(1)} KB
                  </Text>
                </View>
              ))}
              {obiPreview?.entries?.length === 0 && (
                <Text style={{ color: '#555555', fontSize: 12, padding: 16 }}>Container is empty.</Text>
              )}
            </ScrollView>
          </View>
        </View>
      </Modal>
      <Modal visible={!!warnFor} transparent animationType="fade" onRequestClose={() => setWarnFor(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ maxWidth: 440, width: '100%', backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 24, gap: 12 }}>
            <Text style={{ color: '#FF6B35', fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>HEADS UP</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', lineHeight: 24 }}>
              Obi cannot protect you from malicious files
            </Text>
            <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
              Obi cannot inspect the contents of arbitrary file uploads. Only download files from sources you trust. If you proceed, you accept full responsibility for what you do with the file you receive.
            </Text>
            <Text style={{ color: '#555555', fontSize: 12, lineHeight: 18 }} numberOfLines={1}>
              File: {warnFor?.name}
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
              <TouchableOpacity onPress={() => setWarnFor(null)} style={{ flex: 1, paddingVertical: 12, alignItems: 'center', borderWidth: 1, borderColor: '#2A2A2A' }}>
                <Text style={{ color: '#888888', fontSize: 13, fontWeight: '600', letterSpacing: 0.5 }}>CANCEL</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => { const w = warnFor; setWarnFor(null); if (w) startDownload(w.url, w.name); }}
                style={{ flex: 1, paddingVertical: 12, alignItems: 'center', backgroundColor: accent }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', letterSpacing: 0.5 }}>DOWNLOAD ANYWAY</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </View>
  );
}

// Inline caption renderer. If the text is short, behaves identically
// to FilteredText. If long, truncates with a "Read more" affordance
// that opens the ReaderModal with the full body.
//
// When the server has cached a translation (textTranslated is set),
// renders the translated version by default with a "See original"
// toggle to fall back to the source-language text. Pressing it flips
// to the original; pressing again flips back. Both versions go through
// the long-form modal independently.
function ExpandableCaption({
  text, textTranslated, style, title, onPressBody, expandedInline,
}: { text: string | null | undefined; textTranslated?: string | null; style?: any; title?: string;
  // Twitter-style: tapping the caption body opens the post's own page.
  // Text.onPress keeps layout identical and beats any wrapping touchable.
  onPressBody?: () => void;
  // Post-detail page: render the full body inline (no truncation, no
  // "Read more") — the page IS the reader.
  expandedInline?: boolean }) {
  const { accent } = useAccent();
  const { isFiltered } = useFilter();
  const [open, setOpen] = useState(false);
  const [showOriginal, setShowOriginal] = useState(false);
  useUiLanguage();  // re-render on UI-language flip
  if (!text) return null;
  const hasTranslation = !!textTranslated && textTranslated !== text;
  const active = hasTranslation && !showOriginal ? textTranslated! : text;
  const isLong = !expandedInline && active.length > INLINE_CAPTION_CHARS;
  const shown = isLong ? active.slice(0, INLINE_CAPTION_CHARS).trimEnd() + '…' : active;
  const display = isFiltered ? filterText(shown) : shown;
  return (
    <>
      <Text style={style} onPress={onPressBody} suppressHighlighting>{display}</Text>
      <View style={{ flexDirection: 'row', gap: 12, paddingHorizontal: (style?.paddingHorizontal ?? 0), marginTop: 4, marginBottom: 8 }}>
        {isLong && (
          <TouchableOpacity onPress={() => setOpen(true)}>
            <Text style={{ color: accent, fontSize: 12, fontWeight: '700', letterSpacing: 0.3 }}>
              {t('action.readMore')}
            </Text>
          </TouchableOpacity>
        )}
        {hasTranslation && (
          <TouchableOpacity onPress={() => setShowOriginal(s => !s)}>
            <Text style={{ color: '#666666', fontSize: 11, fontStyle: 'italic' }}>
              {showOriginal ? t('action.seeTranslation') : t('action.seeOriginal')}
            </Text>
          </TouchableOpacity>
        )}
      </View>
      <ReaderModal visible={open} onClose={() => setOpen(false)} title={title || ''} body={active} />
    </>
  );
}

// A YouTube link pasted into a caption renders as inert text (captions are
// plain <Text>, no linkification), so give it a tappable thumbnail card
// instead. YouTube serves per-video thumbnails at a predictable URL with no
// API key; tapping opens the video itself. First link in the caption wins.
const YT_LINK_RE = /(?:https?:\/\/)?(?:www\.|m\.)?(?:youtube\.com\/(?:watch\?[^\s]*?v=|shorts\/|live\/|embed\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/;

function VideoLinkCard({ caption, horizontalMargin = 16 }: { caption: string | null | undefined; horizontalMargin?: number }) {
  const videoId = useMemo(() => caption?.match(YT_LINK_RE)?.[1] ?? null, [caption]);
  if (!videoId) return null;
  const open = () => {
    const { Linking } = require('react-native');
    Linking.openURL(`https://www.youtube.com/watch?v=${videoId}`).catch(() => {});
  };
  return (
    <TouchableOpacity activeOpacity={0.85} onPress={open} style={{ marginHorizontal: horizontalMargin, marginBottom: 12, overflow: 'hidden', backgroundColor: '#141414' }}>
      {/* hqdefault is 4:3 with letterbox bars on 16:9 videos; cover-cropping
          into a 16:9 frame hides the bars. It exists for every video, unlike
          maxresdefault. */}
      <Image source={{ uri: `https://img.youtube.com/vi/${videoId}/hqdefault.jpg` }} style={{ width: '100%', aspectRatio: 16 / 9 }} resizeMode="cover" />
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
        <View style={{ backgroundColor: 'rgba(0,0,0,0.65)', paddingHorizontal: 18, paddingVertical: 10 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 18 }}>▶</Text>
        </View>
      </View>
      <View style={{ position: 'absolute', left: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.65)', paddingHorizontal: 8, paddingVertical: 3 }}>
        <Text style={{ color: '#CCCCCC', fontSize: 10, letterSpacing: 0.5 }}>YOUTUBE</Text>
      </View>
    </TouchableOpacity>
  );
}

function ObiShareModal({ visible, onClose, postId, visibility }: { visible: boolean; onClose: () => void; postId: string; visibility: string; creatorUsername: string }) {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const [recipients, setRecipients] = useState<any[]>([]);
  const [filtered, setFiltered]     = useState<any[]>([]);
  const [search, setSearch]         = useState('');
  const [loading, setLoading]       = useState(true);
  const [sent, setSent]             = useState<string[]>([]);
  const [sending, setSending]       = useState<string | null>(null);
  const slideAnim = useRef(new Animated.Value(600)).current;

  useEffect(() => {
    if (!visible) return;
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    setLoading(true); setSearch(''); setSent([]);
    fetch(`${API_URL}/api/posts/${postId}/share-recipients`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json())
      .then(d => { setRecipients(d.recipients || []); setFiltered(d.recipients || []); })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [visible, postId]);

  useEffect(() => {
    if (!search.trim()) { setFiltered(recipients); return; }
    setFiltered(recipients.filter(r => r.username.toLowerCase().includes(search.toLowerCase()) || (r.display_name || '').toLowerCase().includes(search.toLowerCase())));
  }, [search, recipients]);

  const handleClose = () => {
    Animated.timing(slideAnim, { toValue: 600, duration: 200, useNativeDriver: true }).start(() => onClose());
  };

  const handleSend = async (recipientId: string) => {
    setSending(recipientId);
    try {
      const r = await fetch(`${API_URL}/api/posts/${postId}/share`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ recipientId }),
      });
      if (r.ok) { setSent(prev => [...prev, recipientId]); playClick(); }
    } catch {} finally { setSending(null); }
  };

  if (!visible) return null;
  const fixedStyle = Platform.OS === 'web' ? { position: 'fixed' as any } : { position: 'absolute' as any };
  return (
    <View style={[fixedStyle, { top: 0, left: 0, right: 0, bottom: 0, zIndex: 9999 }]}>
      <TouchableOpacity style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }} onPress={handleClose} activeOpacity={1} />
      <Animated.View style={{ position: 'absolute', left: 0, right: 0, bottom: 0, height: '70%', backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A', transform: [{ translateY: slideAnim }] }}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 12 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>{visibility === 'followers' ? 'Share within circle' : 'ObiShare'}</Text>
          <TouchableOpacity onPress={handleClose}><Text style={{ color: '#666666', fontSize: 20 }}>✕</Text></TouchableOpacity>
        </View>
        {visibility === 'followers' && (
          <View style={{ marginHorizontal: 16, marginBottom: 12, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 10 }}>
            <Text style={{ color: '#555555', fontSize: 12, lineHeight: 18 }}>Followers-only content stays within the creator's circle. Only their followers appear here.</Text>
          </View>
        )}
        <View style={{ paddingHorizontal: 16, marginBottom: 12 }}>
          <TextInput style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 10, color: '#FFFFFF', fontSize: 14 }} placeholder="Search users..." placeholderTextColor="#444444" value={search} onChangeText={setSearch} />
        </View>
        {loading ? <ActivityIndicator color="#FFFFFF" style={{ marginTop: 20 }} /> : filtered.length === 0 ? (
          <Text style={{ color: '#444444', fontSize: 13, textAlign: 'center', marginTop: 20 }}>{search ? 'No users found' : 'No eligible recipients'}</Text>
        ) : (
          <ScrollView style={{ flex: 1, paddingHorizontal: 16 }}>
            {filtered.map(recipient => (
              <View key={recipient.id} style={{ flexDirection: 'row', alignItems: 'center', paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#111111' }}>
                <View style={{ width: 36, height: 36, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', marginRight: 10 }}>
                  {recipient.avatar_url ? <Image source={{ uri: mediaUri(recipient.avatar_url, { w: 96 }) }} style={{ width: 36, height: 36 }} /> : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>{recipient.username[0].toUpperCase()}</Text>}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }}>@{recipient.username}</Text>
                  {recipient.display_name && <Text style={{ color: '#555555', fontSize: 11 }}>{recipient.display_name}</Text>}
                </View>
                <TouchableOpacity
                  style={{ paddingHorizontal: 14, paddingVertical: 7, backgroundColor: sent.includes(recipient.id) ? '#141414' : accent, borderWidth: sent.includes(recipient.id) ? 1 : 0, borderColor: '#2A2A2A', opacity: sending === recipient.id ? 0.5 : 1 }}
                  onPress={() => !sent.includes(recipient.id) && handleSend(recipient.id)}
                  disabled={sending === recipient.id || sent.includes(recipient.id)}
                >
                  {sending === recipient.id ? <ActivityIndicator size="small" color="#FFFFFF" /> : <Text style={{ color: sent.includes(recipient.id) ? '#555555' : '#FFFFFF', fontSize: 12, fontWeight: '600' }}>{sent.includes(recipient.id) ? 'Sent' : 'Send'}</Text>}
                </TouchableOpacity>
              </View>
            ))}
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Animated.View>
    </View>
  );
}

function SharePromptModal({ visible, onClose, postId, onObiShare }: { visible: boolean; onClose: () => void; postId: string; onObiShare: () => void }) {
  const { accent } = useAccent();
  if (!visible) return null;
  const shareUrl = `https://obi.lat/post/${postId}`;
  const fixedStyle = Platform.OS === 'web' ? { position: 'fixed' as any } : { position: 'absolute' as any };
  const handleNativeShare = async () => {
    onClose();
    if (Platform.OS === 'web' && typeof navigator !== 'undefined') {
      if (navigator.share) { try { await navigator.share({ title: 'Check this out on Obi', url: shareUrl }); } catch {} }
      else if (navigator.clipboard) { await navigator.clipboard.writeText(shareUrl); }
    } else { try { await RNShare.share({ message: shareUrl }); } catch {} }
  };
  return (
    <View style={[fixedStyle, { top: 0, left: 0, right: 0, bottom: 0, zIndex: 9999, alignItems: 'center', justifyContent: 'center' }]}>
      <TouchableOpacity style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.7)' }} onPress={onClose} activeOpacity={1} />
      <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', marginHorizontal: 24, padding: 20, zIndex: 201 }}>
        <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15, marginBottom: 8 }}>Sharing Obi Only content</Text>
        <Text style={{ color: '#666666', fontSize: 13, lineHeight: 20, marginBottom: 20 }}>You can share this link outside of Obi, but the recipient won't be able to view it unless they have an Obi account.</Text>
        <TouchableOpacity style={{ backgroundColor: accent, paddingVertical: 12, alignItems: 'center', marginBottom: 8 }} onPress={handleNativeShare}>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Share Link</Text>
        </TouchableOpacity>
        <TouchableOpacity style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingVertical: 12, alignItems: 'center', marginBottom: 8 }} onPress={() => { onClose(); onObiShare(); }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>ObiShare</Text>
        </TouchableOpacity>
        <TouchableOpacity style={{ paddingVertical: 8, alignItems: 'center' }} onPress={onClose}>
          <Text style={{ color: '#555555', fontSize: 13 }}>Cancel</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

function OriginalPostPreview({ post, onOpenPost }: { post: Post; onOpenPost?: () => void }) {
  const { circleRadius } = useTheme();
  const imageUrl = post.orig_media_url ? (mediaUri(post.orig_media_url) || null) : null;
  // Local lightbox so tapping the embedded media inside a repost
  // expands the same way street posts do. Stored separately from the
  // parent PostCard's lightbox to keep the components decoupled.
  const [previewLightbox, setPreviewLightbox] = useState(false);
  // CRT frame only on long-form (>10 min) video; learn duration from the element.
  const crtGate = useCrtDurationGate();
  if (!post.orig_id) {
    return (
      <View style={{ marginHorizontal: 16, marginBottom: 12, borderWidth: 1, borderColor: '#2A2A2A', padding: 12 }}>
        <Text style={{ color: '#444444', fontSize: 12 }}>Original post unavailable</Text>
      </View>
    );
  }
  return (
    <TouchableOpacity activeOpacity={0.85} onPress={() => router.push(profilePath(post.orig_username) as any)} style={{ marginHorizontal: 16, marginBottom: 12, borderWidth: 1, borderColor: '#2A2A2A', backgroundColor: '#0F0F0F' }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, padding: 10, paddingBottom: 8 }}>
        <View style={{ width: 24, height: 24, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: circleRadius, flexShrink: 0 }}>
          {post.orig_avatar_url ? (
            <Image source={{ uri: mediaUri(post.orig_avatar_url, { w: 96 }) }} style={{ width: 24, height: 24 }} />
          ) : (
            <Text style={{ color: '#FFFFFF', fontSize: 9, fontWeight: '700' }}>{post.orig_username?.[0].toUpperCase()}</Text>
          )}
        </View>
        {/* Username + timeAgo share the row's elastic width so the
            badges on the right keep their seat when handles are long. */}
        <View style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600', flexShrink: 1, minWidth: 0 }} numberOfLines={1} ellipsizeMode="tail">@{post.orig_username}</Text>
          <Text style={{ color: '#444444', fontSize: 11, flexShrink: 0 }} numberOfLines={1}>{post.orig_created_at ? timeAgo(post.orig_created_at) : ''}</Text>
        </View>
        <VisibilityBadge visibility={post.visibility} />
        <PostBadge ownershipType={post.orig_ownership_type || ''} crawlerEnabled={post.orig_crawler_enabled || false} />
      </View>
      {imageUrl && (
        <View style={{ marginHorizontal: 10, marginBottom: 8 }}>
          {post.orig_media_type === 'video' ? (
            <View style={{ aspectRatio: 16 / 9, backgroundColor: '#000', overflow: 'hidden', position: 'relative' }}>
              {typeof window !== 'undefined' ? (
                <CrtFrame disabled={crtGate.disabled}>
                  <video src={imageUrl} style={{ width: '100%', height: '100%', objectFit: 'contain' }} controls playsInline preload="metadata" onLoadedMetadata={crtGate.onLoadedMetadata} />
                </CrtFrame>
              ) : null}
              <TouchableOpacity onPress={() => setPreviewLightbox(true)} style={{ position: 'absolute', top: 6, left: 6, backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', width: 26, height: 26, alignItems: 'center', justifyContent: 'center', zIndex: 5 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 12 }}>⤢</Text>
              </TouchableOpacity>
            </View>
          ) : (
            <TouchableOpacity activeOpacity={0.9} onPress={() => setPreviewLightbox(true)} style={{ aspectRatio: 1, overflow: 'hidden', backgroundColor: '#141414' }}>
              <Image source={{ uri: imageUrl }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
            </TouchableOpacity>
          )}
        </View>
      )}
      {post.orig_caption
        ? <ExpandableCaption text={post.orig_caption} title={'@' + (post.orig_username || '')} onPressBody={onOpenPost} style={{ color: '#CCCCCC', fontSize: 14, lineHeight: 20, paddingHorizontal: 10, paddingBottom: 10 }} />
        : <View style={{ paddingBottom: 6 }} />}
      <VideoLinkCard caption={post.orig_caption} horizontalMargin={10} />
      {previewLightbox && post.orig_media_url && (
        <MediaLightbox
          items={[{ media_url: post.orig_media_url, media_type: post.orig_media_type || 'image' }]}
          startIndex={0}
          onClose={() => setPreviewLightbox(false)}
        />
      )}
    </TouchableOpacity>
  );
}

export function CommentsSection({ postId, token }: { postId: string; token: string }) {
  const { circleRadius } = useTheme();
  const { accent } = useAccent();
  const { user } = useAuthStore();
  const { isFiltered } = useFilter();
  const [comments, setComments]     = useState<any[]>([]);
  const [loading, setLoading]       = useState(true);
  const [newComment, setNewComment] = useState('');
  const [posting, setPosting]       = useState(false);
  const [replyTo, setReplyTo]       = useState<{ id: string; username: string } | null>(null);
  const [showGifPicker, setShowGifPicker] = useState(false);
  const [gifSearch, setGifSearch]   = useState('');
  const [gifs, setGifs]             = useState<any[]>([]);
  const [selectedGif, setSelectedGif] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{ id: string; parentId?: string } | null>(null);
  const inputRef = useRef<any>(null);

  const loadComments = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/posts/${postId}/comments`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (r.ok) setComments(d.comments);
    } catch {} finally { setLoading(false); }
  }, [postId, token]);

  useState(() => { loadComments(); });

  const searchGifs = async (q: string) => {
    if (!q.trim()) { setGifs([]); return; }
    setGifs(await searchGiphy(q));
  };

  // Toggle a like on a comment/reply — optimistic, then reconciled with the
  // server's authoritative count. Updates the matching node in `comments`
  // (parentId set → it's a reply nested under that parent).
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
        if (replyTo) { setComments(prev => prev.map(c => c.id === replyTo.id ? { ...c, replies: [...(c.replies || []), d.comment] } : c)); }
        else { setComments(prev => [...prev, { ...d.comment, replies: [] }]); }
        setNewComment(''); setReplyTo(null); setSelectedGif(null); setShowGifPicker(false);
      }
    } catch {} finally { setPosting(false); }
  };

  const handleDelete = async (commentId: string, parentId?: string) => {
    try {
      const r = await fetch(`${API_URL}/api/comments/${commentId}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) {
        if (parentId) setComments(prev => prev.map(c => c.id === parentId ? { ...c, replies: c.replies.filter((x: any) => x.id !== commentId) } : c));
        else setComments(prev => prev.filter(c => c.id !== commentId));
      }
    } catch {}
  };

  const filterKey = isFiltered ? 'f' : 'u';

  const CommentBubble = ({ comment, isReply = false, parentId }: { comment: any; isReply?: boolean; parentId?: string }) => (
    <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginBottom: 10, marginLeft: isReply ? 32 : 0 }}>
      <TouchableOpacity onPress={() => router.push(profilePath(comment.username) as any)}>
        <View style={{ width: isReply ? 20 : 24, height: isReply ? 20 : 24, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: circleRadius }}>
          {comment.avatar_url ? (
            <Image source={{ uri: mediaUri(comment.avatar_url, { w: 96 }) }} style={{ width: isReply ? 20 : 24, height: isReply ? 20 : 24 }} />
          ) : (
            <Text style={{ fontSize: isReply ? 8 : 9, color: '#FFFFFF', fontWeight: '700' }}>{comment.username[0].toUpperCase()}</Text>
          )}
        </View>
      </TouchableOpacity>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <TouchableOpacity onPress={() => router.push(profilePath(comment.username) as any)}>
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>@{comment.username}</Text>
          </TouchableOpacity>
          <Text style={{ color: '#444444', fontSize: 11 }}>{timeAgo(comment.created_at)}</Text>
          <TouchableOpacity onPress={() => { setReplyTo({ id: isReply ? (parentId || comment.id) : comment.id, username: comment.username }); setNewComment(`@${comment.username} `); setTimeout(() => inputRef.current?.focus(), 100); }}>
            <Text style={{ color: accent, fontSize: 11 }}>Reply</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => toggleCommentLike(comment.id, isReply ? parentId : undefined)} style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
            <Text style={{ fontSize: 13, color: comment.liked_by_me ? accent : '#666666' }}>{comment.liked_by_me ? '♥' : '♡'}</Text>
            {Number(comment.like_count) > 0 && <Text style={{ color: '#666666', fontSize: 11 }}>{comment.like_count}</Text>}
          </TouchableOpacity>
        </View>
        {comment.content?.trim() && <FilteredText text={comment.content} />}
        {comment.gif_url && <Image source={{ uri: comment.gif_url }} style={{ width: 160, height: 120, marginTop: 6 }} resizeMode="cover" />}
      </View>
      {comment.username === user?.username && (
        <TouchableOpacity onPress={() => setPendingDelete({ id: comment.id, parentId })} hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}>
          <Text style={{ color: '#444444', fontSize: 11 }}>✕</Text>
        </TouchableOpacity>
      )}
    </View>
  );

  return (
    <View style={{ borderTopWidth: 1, borderTopColor: '#1A1A1A', paddingHorizontal: 16, paddingTop: 12, paddingBottom: 8 }}>
      {loading ? <ActivityIndicator size="small" color="#FFFFFF" /> : (
        <>
          {comments.length === 0 && <Text style={{ color: '#444444', fontSize: 12, marginBottom: 12 }}>No comments yet. Be the first.</Text>}
          {comments.map(comment => (
            <View key={comment.id + filterKey}>
              <CommentBubble comment={comment} />
              {comment.replies?.map((reply: any) => <CommentBubble key={reply.id + filterKey} comment={reply} isReply parentId={comment.id} />)}
            </View>
          ))}
        </>
      )}
      {replyTo && (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 6, marginBottom: 6 }}>
          <Text style={{ color: accent, fontSize: 12 }}>Replying to @{replyTo.username}</Text>
          <TouchableOpacity onPress={() => { setReplyTo(null); setNewComment(''); }}><Text style={{ color: '#666666', fontSize: 12 }}>✕</Text></TouchableOpacity>
        </View>
      )}
      {selectedGif && (
        <View style={{ marginBottom: 8, position: 'relative' }}>
          <Image source={{ uri: selectedGif }} style={{ width: 120, height: 90 }} resizeMode="cover" />
          <TouchableOpacity style={{ position: 'absolute', top: 4, right: 4, backgroundColor: 'rgba(0,0,0,0.7)', width: 20, height: 20, alignItems: 'center', justifyContent: 'center' }} onPress={() => setSelectedGif(null)}>
            <Text style={{ color: '#FFFFFF', fontSize: 10 }}>✕</Text>
          </TouchableOpacity>
        </View>
      )}
      {showGifPicker && (
        <View style={{ marginBottom: 8, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 8 }}>
          <TextInput style={{ backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 10, paddingVertical: 8, color: '#FFFFFF', fontSize: 13, marginBottom: 8 }} placeholder="Search GIFs..." placeholderTextColor="#444444" value={gifSearch} onChangeText={t => { setGifSearch(t); searchGifs(t); }} />
          <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              {gifs.map((gif: any) => (
                <TouchableOpacity key={gif.id} onPress={() => { setSelectedGif(gif.url); setShowGifPicker(false); }}>
                  <Image source={{ uri: gif.preview }} style={{ width: 100, height: 75 }} resizeMode="cover" />
                </TouchableOpacity>
              ))}
              {gifs.length === 0 && gifSearch.length > 0 && <Text style={{ color: '#444444', fontSize: 12, padding: 8 }}>{giphyEnabled() ? 'No GIFs found' : 'GIF search unavailable — no Giphy key set'}</Text>}
            </View>
          </ScrollView>
        </View>
      )}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 4 }}>
        <TouchableOpacity style={{ paddingHorizontal: 10, paddingVertical: 8, backgroundColor: showGifPicker ? accent : '#141414', borderWidth: 1, borderColor: showGifPicker ? accent : '#2A2A2A' }} onPress={() => setShowGifPicker(!showGifPicker)}>
          <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700' }}>GIF</Text>
        </TouchableOpacity>
        <TextInput ref={inputRef} style={{ flex: 1, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 8, color: '#FFFFFF', fontSize: 14 }} placeholder={replyTo ? `Reply to @${replyTo.username}...` : 'Add a comment...'} placeholderTextColor="#444444" value={newComment} onChangeText={setNewComment} returnKeyType="send" onSubmitEditing={handleSubmit} />
        <TouchableOpacity style={{ paddingHorizontal: 12, paddingVertical: 8, backgroundColor: (newComment.trim() || selectedGif) ? accent : '#141414', borderWidth: 1, borderColor: (newComment.trim() || selectedGif) ? accent : '#2A2A2A' }} onPress={handleSubmit} disabled={posting || (!newComment.trim() && !selectedGif)}>
          {posting ? <ActivityIndicator size="small" color="#FFFFFF" /> : <Text style={{ fontSize: 12, fontWeight: '600', color: (newComment.trim() || selectedGif) ? '#FFFFFF' : '#444444' }}>{replyTo ? 'Reply' : 'Post'}</Text>}
        </TouchableOpacity>
      </View>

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


const _menuSetters: Map<string, (v: boolean) => void> = new Map();
export function closeAllMenus() { _menuSetters.forEach(fn => fn(false)); }

// Full-screen image / video viewer mounted via createPortal on web so
// it overlays everything (modals, headers, fixed nav). Click outside
// the media (or hit ✕ / Esc) to close. For galleries the chevrons
// step through items while keeping the same modal mounted.
export function MediaLightbox({
  items, startIndex, onClose,
}: {
  items: Array<{ media_url: string; media_type: string }>;
  startIndex: number;
  onClose: () => void;
}) {
  const [idx, setIdx] = useState(startIndex);
  // iOS PWA in standalone mode overlays content beneath the status
  // bar — without this offset the ✕ button sits behind the battery
  // icon. Same pattern as LanguageToggle on the welcome screen.
  // Math.max keeps the existing 20px floor on mobile web / native
  // where insets.top is 0.
  const insets = useSafeAreaInsets();
  const topOffset = Math.max(insets.top, 20);
  useEffect(() => { setIdx(startIndex); }, [startIndex]);
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      else if (e.key === 'ArrowRight') setIdx(i => (i + 1) % items.length);
      else if (e.key === 'ArrowLeft')  setIdx(i => (i - 1 + items.length) % items.length);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [items.length, onClose]);

  const current = items[idx];
  if (!current) return null;
  // mediaUri appends the auth token as ?t= so the backend's
  // /api/media handler can identify the viewer and embed a forensic
  // watermark before serving (Layer 2 content protection).
  const url = mediaUri(current.media_url)!;
  const hasMany = items.length > 1;

  const body = (
    <View
      // @ts-ignore — web cursor
      style={{ position: 'fixed' as any, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.95)', zIndex: 999999, alignItems: 'center', justifyContent: 'center' }}
    >
      {/* Click-anywhere backdrop. Wrapped behind the media so taps
          on the image/video itself don't dismiss accidentally. */}
      <TouchableOpacity activeOpacity={1} onPress={onClose} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0 }} />
      <View style={{ width: '92%', height: '88%', alignItems: 'center', justifyContent: 'center' }}>
        {current.media_type === 'video' && typeof window !== 'undefined' ? (
          <video
            src={url}
            controls
            autoPlay
            playsInline
            style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', backgroundColor: '#000' } as any}
          />
        ) : (
          <Image source={{ uri: url }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
        )}
      </View>
      {/* Close (top-right). */}
      <TouchableOpacity onPress={onClose} style={{ position: 'absolute', top: topOffset, right: 20, width: 40, height: 40, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' }}>
        <Text style={{ color: '#FFFFFF', fontSize: 18 }}>✕</Text>
      </TouchableOpacity>
      {hasMany && (
        <>
          <TouchableOpacity onPress={() => setIdx(i => (i - 1 + items.length) % items.length)} style={{ position: 'absolute', left: 20, top: '50%', marginTop: -22, width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '300' }}>‹</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setIdx(i => (i + 1) % items.length)} style={{ position: 'absolute', right: 20, top: '50%', marginTop: -22, width: 44, height: 44, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.25)' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '300' }}>›</Text>
          </TouchableOpacity>
          <View style={{ position: 'absolute', bottom: 24, paddingHorizontal: 10, paddingVertical: 4, backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>{idx + 1} / {items.length}</Text>
          </View>
        </>
      )}
    </View>
  );

  if (Platform.OS === 'web' && typeof document !== 'undefined') {
    try {
      const { createPortal } = require('react-dom');
      return createPortal(body, document.body);
    } catch {}
  }
  return body;
}


export function PostCard({ post, currentUsername, onDelete, onPin, onEdit, linkToPost = true }: { post: Post; currentUsername: string; onDelete: (id: string) => void; onPin?: (id: string, pinned: boolean) => void; onEdit?: (id: string, fields: { caption?: string | null; visibility?: string }) => void;
  // Tapping the caption / timestamp / action-row gap opens the post's own
  // page (/post/:id). The post-detail screen itself passes false so a
  // rendered post never links to itself.
  linkToPost?: boolean }) {
  const { token, user } = useAuthStore();
  const isAdmin = !!user?.is_admin;
  const { accent } = useAccent();
  const { circleRadius, radius } = useTheme();
  const [liked, setLiked]               = useState(post.liked_by_me);
  const [likes, setLikes]               = useState(Number(post.like_count));
  const [reposted, setReposted]         = useState(post.reposted_by_me);
  const [reposts, setReposts]           = useState(Number(post.repost_count));
  const [reposting, setReposting]       = useState(false);
  const [mediaItems, setMediaItems]     = useState<any[]>([]);
  const [carouselIndex, setCarouselIndex] = useState(0);
  // CRT frame only on long-form (>10 min) video; learn duration from the element.
  const crtGate = useCrtDurationGate();
  // Lightbox state — null when closed. When set, renders a
  // fullscreen overlay (portal-mounted on web) over the entire page.
  // index is preserved so reopening from a carousel snaps back to
  // the same slide, and next/prev navigation stays in sync.
  const [lightbox, setLightbox] = useState<{
    items: Array<{ media_url: string; media_type: string }>;
    index: number;
  } | null>(null);
  const openLightbox = (items: Array<{ media_url: string; media_type: string }>, index: number) =>
    setLightbox({ items, index });
  const closeLightbox = () => setLightbox(null);
  const [commentCount]                  = useState(Number(post.comment_count));
  const [showComments, setShowComments] = useState(false);
  const [isMenuOpen, setIsMenuOpen]     = useState(false);
  const btnRef = useRef<any>(null);
  const menuContainerRef = useRef<any>(null);
  const [menuPos, setMenuPos]           = useState({ top: 0, right: 0 });

  const instanceId = useRef('inst_' + Math.random().toString(36).slice(2));

  useEffect(() => {
    const id = instanceId.current;
    _menuSetters.set(id, setIsMenuOpen);
    return () => { _menuSetters.delete(id); };
  }, []);

  useEffect(() => {
    if (!isMenuOpen || Platform.OS !== 'web') return;
    const handler = (e: any) => {
      const inBtn  = btnRef.current && btnRef.current.contains(e.target);
      const inMenu = menuContainerRef.current && menuContainerRef.current.contains(e.target);
      if (!inBtn && !inMenu) closeAllMenus();
    };
    const scrollHandler = () => closeAllMenus();
    document.addEventListener('mousedown', handler);
    window.addEventListener('scroll', scrollHandler, true);
    return () => {
      document.removeEventListener('mousedown', handler);
      window.removeEventListener('scroll', scrollHandler, true);
    };
  }, [isMenuOpen]);
  const [showConfirm, setShowConfirm]   = useState(false);
  const [deleting, setDeleting]         = useState(false);
  const [likingInProgress, setLikingInProgress] = useState(false);
  const [showSharePrompt, setShowSharePrompt] = useState(false);
  const [showObiShare, setShowObiShare]       = useState(false);
  const [bulletinPinned, setBulletinPinned]   = useState(post.pinned_to_bulletin || false);
  const [bulletinPinning, setBulletinPinning] = useState(false);
  const [showEdit, setShowEdit]               = useState(false);
  // Shadow copies so an edit reflects in the card immediately without
  // waiting on a parent refresh. Falls back to post.* on mount.
  const [liveCaption, setLiveCaption]         = useState<string | null>(post.caption);
  const [liveVisibility, setLiveVisibility]   = useState<string>(post.visibility);

  const isOwner  = post.username === currentUsername;
  const isRepost = !!post.original_post_id;
  // Reposts open the ORIGINAL post's page (the repost row is just framing).
  const goToPost = linkToPost
    ? () => router.push(`/post/${isRepost && post.original_post_id ? post.original_post_id : post.id}` as any)
    : undefined;
  const canRepost = post.username !== currentUsername || isRepost;
  // Admins always get the 3-dot menu so they can reach the takedown
  // / restrict / shadow-ban actions even on followers-only posts.
  // Non-owners always get it too so they can reach Report.
  const show3Dot      = true;
  const canShare      = post.visibility !== 'followers';
  const canBulletin   = isOwner || post.visibility !== 'followers';
  const canReport     = !isOwner;
  const [showReport, setShowReport] = useState(false);
  // Big Three emergency response (admin-only): ban the author + remove all
  // their content in one action, then offer the evidence-package download.
  const [showBigThree, setShowBigThree] = useState(false);
  const [bigThreeBusy, setBigThreeBusy] = useState(false);
  const [bigThreeDone, setBigThreeDone] = useState<null | { username: string; posts_removed: number }>(null);
  const [evidenceBusy, setEvidenceBusy] = useState(false);

  const handleBigThree = async (reason: string) => {
    setBigThreeBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/admin/users/${post.username}/big-three`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason }),
      });
      const d = await r.json();
      if (r.ok) {
        setBigThreeDone({ username: d.username || post.username, posts_removed: d.posts_removed ?? 0 });
        onDelete(post.id); // remove this card from the current list immediately
      } else if (typeof window !== 'undefined') {
        window.alert(d.error || 'Big Three action failed');
      }
    } catch {
      if (typeof window !== 'undefined') window.alert('Big Three action failed');
    } finally { setBigThreeBusy(false); }
  };

  // Authenticated ZIP download — the browser can't set an auth header on a
  // plain <a download>, so fetch it as a blob and save it client-side.
  const downloadEvidence = async () => {
    const un = bigThreeDone?.username || post.username;
    setEvidenceBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/admin/users/${un}/evidence`, { headers: { Authorization: `Bearer ${token}` } });
      if (!r.ok) throw new Error('export failed');
      const blob = await r.blob();
      if (Platform.OS === 'web' && typeof document !== 'undefined') {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url; a.download = `obi-evidence-${un}.zip`;
        document.body.appendChild(a); a.click(); a.remove();
        URL.revokeObjectURL(url);
      }
    } catch {
      if (typeof window !== 'undefined') window.alert('Evidence export failed');
    } finally { setEvidenceBusy(false); }
  };

  useEffect(() => {
    if (isRepost) return;
    // Feed rows now carry media_count, so a single-image post (the vast
    // majority) skips this request entirely — it only runs when a
    // carousel actually exists, or when the payload predates the fold-in
    // (media_count undefined → legacy behavior). The old artificial
    // 400 ms delay before this fetch is gone.
    if (post.media_count !== undefined && Number(post.media_count) <= 1) return;
    fetch(`${API_URL}/api/posts/${post.id}/media`, { headers: { Authorization: `Bearer ${token}` } })
      .then(r => r.json()).then(d => { if (d.media?.length > 0) setMediaItems(d.media); }).catch(() => {});
  }, [post.id, isRepost]);

  const handleLike = async () => {
    if (likingInProgress) return;
    setLikingInProgress(true);
    setLiked(!liked); setLikes(liked ? likes - 1 : likes + 1);
    playClick();
    try {
      const r = await fetch(`${API_URL}/api/posts/${post.id}/like`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (r.ok) { setLiked(d.liked); setLikes(d.count); }
    } catch { setLiked(liked); setLikes(likes); } finally { setLikingInProgress(false); }
  };

  const handleRepost = async () => {
    if (reposting || !canRepost) return;
    const targetId = isRepost ? post.original_post_id! : post.id;
    setReposting(true);
    try {
      if (reposted) {
        const r = await fetch(`${API_URL}/api/posts/${targetId}/repost`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
        if (r.ok) { setReposted(false); setReposts(v => Math.max(v - 1, 0)); playClick(); }
      } else {
        const r = await fetch(`${API_URL}/api/posts/${targetId}/repost`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        if (r.ok) { setReposted(true); setReposts(v => v + 1); playClick(); }
      }
    } catch {} finally { setReposting(false); }
  };

  const handlePin = async () => {
    if (!onPin) return;
    try {
      if (post.pinned) {
        await fetch(API_URL + '/api/posts/' + post.id + '/pin', { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
        onPin(post.id, false);
      } else {
        await fetch(API_URL + '/api/posts/' + post.id + '/pin', { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
        onPin(post.id, true);
      }
      closeAllMenus();
    } catch {}
  };

  const handleBulletinPin = async () => {
    if (bulletinPinning) return;
    setBulletinPinning(true);
    try {
      if (bulletinPinned) {
        const r = await fetch(API_URL + '/api/bulletin/' + post.id, { method: 'DELETE', headers: { Authorization: 'Bearer ' + token } });
        if (r.ok) setBulletinPinned(false);
      } else {
        const r = await fetch(API_URL + '/api/bulletin/' + post.id, { method: 'POST', headers: { Authorization: 'Bearer ' + token } });
        const d = await r.json();
        if (r.ok) { setBulletinPinned(true); playClick(); }
        else alert(d.error || 'Could not pin');
      }
      closeAllMenus();
    } catch {}
    finally { setBulletinPinning(false); }
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      const r = await fetch(`${API_URL}/api/posts/${post.id}`, { method: 'DELETE', headers: { Authorization: `Bearer ${token}` } });
      if (r.ok) onDelete(post.id);
    } catch {} finally { setDeleting(false); setShowConfirm(false); }
  };

  // Admin moderation actions. Takedowns hard-remove the post from
  // every feed (the parent onDelete prunes it from the local list).
  // Restrict forces visibility = 'followers'; the toggle re-uses the
  // same handler with action = 'unrestrict' to lift it.
  const adminAction = async (
    action: 'takedown' | 'restrict' | 'unrestrict',
    reason?: 'csam' | 'terror' | 'animal_abuse',
  ) => {
    closeAllMenus();
    try {
      if (action === 'takedown') {
        const r = await fetch(`${API_URL}/api/admin/posts/${post.id}/takedown`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ reason }),
        });
        if (r.ok) onDelete(post.id);
      } else if (action === 'restrict') {
        await fetch(`${API_URL}/api/admin/posts/${post.id}/restrict`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}` },
        });
      } else if (action === 'unrestrict') {
        await fetch(`${API_URL}/api/admin/posts/${post.id}/restrict`, {
          method: 'DELETE',
          headers: { Authorization: `Bearer ${token}` },
        });
      }
    } catch (e) {
      console.error('admin action failed:', e);
    }
  };

  const handleSharePress = async () => {
    closeAllMenus();
    const shareUrl = `https://obi.lat/post/${post.id}`;
    if (post.visibility === 'public') {
      if (Platform.OS === 'web' && typeof navigator !== 'undefined') {
        if (navigator.share) { try { await navigator.share({ title: 'Check this out on Obi', url: shareUrl }); } catch {} }
        else if (navigator.clipboard) { await navigator.clipboard.writeText(shareUrl); }
      } else { try { await RNShare.share({ message: shareUrl }); } catch {} }
    } else if (post.visibility === 'obi_only') {
      setShowSharePrompt(true);
    }
  };


  const menuItems = (
    <>
      {canBulletin && (
        <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={handleBulletinPin} disabled={bulletinPinning}>
          <Text style={{ color: bulletinPinned ? '#f87171' : '#FFFFFF', fontSize: 14 }}>
            {bulletinPinning ? '...' : bulletinPinned ? 'Remove from Bulletin' : 'Pin to Bulletin'}
          </Text>
        </TouchableOpacity>
      )}
      {canShare && (
        <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={handleSharePress}>
          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Share</Text>
        </TouchableOpacity>
      )}
      {canShare && (
        <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: isOwner ? 1 : 0, borderBottomColor: '#2A2A2A' }} onPress={() => { closeAllMenus(); setShowObiShare(true); }}>
          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>ObiShare</Text>
        </TouchableOpacity>
      )}
      {isOwner && !isRepost && (
        <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => { closeAllMenus(); setShowEdit(true); }}>
          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Edit</Text>
        </TouchableOpacity>
      )}
      {isOwner && (
        <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: isAdmin && !isOwner ? 0 : (isAdmin ? 1 : 0), borderBottomColor: '#2A2A2A' }} onPress={() => { closeAllMenus(); setShowConfirm(true); }}>
          <Text style={{ color: '#f87171', fontSize: 14 }}>Delete</Text>
        </TouchableOpacity>
      )}
      {canReport && (
        <TouchableOpacity
          style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: isAdmin ? 1 : 0, borderBottomColor: '#2A2A2A' }}
          onPress={() => { closeAllMenus(); setShowReport(true); }}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Report</Text>
        </TouchableOpacity>
      )}
      {/* Admin actions — only render for users with is_admin = true.
          Takedown reasons are hard-coded to the three "major rules":
          CSAM, terror, animal abuse. Anything else has to go through
          Restrict (force followers-only) or a profile shadow-ban. */}
      {isAdmin && !isOwner && (
        <>
          <View style={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: 4, borderTopWidth: 1, borderTopColor: '#2A2A2A', backgroundColor: '#0F0F0F' }}>
            <Text style={{ color: '#666666', fontSize: 10, fontWeight: '700', letterSpacing: 1 }}>ADMIN</Text>
          </View>
          <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => adminAction('takedown', 'csam')}>
            <Text style={{ color: '#f87171', fontSize: 13 }}>Take down · CSAM</Text>
          </TouchableOpacity>
          <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => adminAction('takedown', 'terror')}>
            <Text style={{ color: '#f87171', fontSize: 13 }}>Take down · Terror / Cartel</Text>
          </TouchableOpacity>
          <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => adminAction('takedown', 'animal_abuse')}>
            <Text style={{ color: '#f87171', fontSize: 13 }}>Take down · Animal abuse</Text>
          </TouchableOpacity>
          <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#2A2A2A' }} onPress={() => adminAction(post.admin_restricted_at ? 'unrestrict' : 'restrict')}>
            <Text style={{ color: '#FFA86B', fontSize: 13 }}>
              {post.admin_restricted_at ? 'Lift restriction' : 'Force followers-only'}
            </Text>
          </TouchableOpacity>
          {/* Nuclear option — bans the author + removes ALL their content +
              opens the evidence package. Confirmed in a modal. */}
          <TouchableOpacity style={{ paddingHorizontal: 16, paddingVertical: 10, backgroundColor: 'rgba(127,29,29,0.2)' }} onPress={() => { closeAllMenus(); setBigThreeDone(null); setShowBigThree(true); }}>
            <Text style={{ color: '#f87171', fontSize: 13, fontWeight: '700' }}>🚨 Big Three — ban + remove all</Text>
          </TouchableOpacity>
        </>
      )}
    </>
  );


  const renderPortal = (content: React.ReactNode) => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      try {
        const { createPortal } = require('react-dom');
        return createPortal(content, document.body);
      } catch (e) {}
    }
    return content;
  };

  const renderMenu = () => {
    if (Platform.OS === 'web' && typeof document !== 'undefined') {
      try {
        const { createPortal } = require('react-dom');
        return createPortal(
          <View ref={menuContainerRef} style={{ position: 'fixed' as any, top: menuPos.top, right: menuPos.right, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', minWidth: 130, zIndex: 99999 } as any}>
            {menuItems}
          </View>,
          document.body
        );
      } catch (e) {}
    }
    return (
      <View ref={menuContainerRef} style={{ position: 'absolute', top: 32, right: 0, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', minWidth: 130, zIndex: 999, elevation: 10 }}>
        {menuItems}
      </View>
    );
  };

  const imageUrl = post.media_url ? (mediaUri(post.media_url) || null) : null;

  return (
    <View style={{ borderBottomWidth: 1, borderBottomColor: '#1A1A1A', paddingVertical: 16 }}>
      {post.pinned && !isRepost && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16, marginBottom: 8 }}>
          <Text style={{ color: '#555555', fontSize: 12 }}>⌖ Pinned</Text>
        </View>
      )}
      {isRepost && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16, marginBottom: 8 }}>
          <RepostIcon active={false} />
          <TouchableOpacity style={{ flex: 1, minWidth: 0 }} onPress={() => router.push(profilePath(post.username) as any)}>
            <Text style={{ color: '#555555', fontSize: 12 }} numberOfLines={1} ellipsizeMode="tail">
              {post.username === currentUsername ? 'You' : '@' + post.username} reposted
            </Text>
          </TouchableOpacity>
        </View>
      )}
      {!isRepost && reposted && (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 16, marginBottom: 8 }}>
          <RepostIcon active={true} />
          <Text style={{ color: accent, fontSize: 12 }}>You reposted this</Text>
        </View>
      )}
      {!isRepost && (
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 12, paddingHorizontal: 16, gap: 8 }}>
          {/* Username row shrinks first (flex: 1 + minWidth: 0) so a
              long handle truncates with an ellipsis instead of pushing
              the visibility / Protected / 3-dot cluster off the row. */}
          <TouchableOpacity style={{ flex: 1, minWidth: 0, flexDirection: 'row', alignItems: 'center', gap: 12 }} onPress={() => router.push(profilePath(post.username) as any)} activeOpacity={0.7}>
            <View style={{ width: 36, height: 36, backgroundColor: '#1A1A1A', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden', borderRadius: circleRadius, flexShrink: 0 }}>
              {post.avatar_url ? (
                <Image source={{ uri: mediaUri(post.avatar_url, { w: 96 }) }} style={{ width: 36, height: 36 }} />
              ) : (
                <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>{post.username[0].toUpperCase()}</Text>
              )}
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
                <Text
                  style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14, flexShrink: 1 }}
                  numberOfLines={1}
                  ellipsizeMode="tail"
                >
                  {post.username === currentUsername ? 'You' : '@' + post.username}
                </Text>
                <LivePill username={post.username} />
              </View>
              <Text style={{ color: '#444444', fontSize: 12 }} numberOfLines={1} onPress={goToPost} suppressHighlighting>{timeAgo(post.created_at)}</Text>
            </View>
          </TouchableOpacity>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, flexShrink: 0 }}>
            {post.is_new && (
              <View style={{ backgroundColor: accent, borderRadius: 20, paddingHorizontal: 7, paddingVertical: 3 }}>
                <Text style={{ color: '#FFFFFF', fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>NEW</Text>
              </View>
            )}
            <VisibilityBadge visibility={liveVisibility} />
            <PostBadge ownershipType={post.ownership_type} crawlerEnabled={post.crawler_enabled} />
            {isOwner && post.ownership_type === 'original' && (
              <TouchableOpacity
                onPress={() => router.push(`/wifighter?postId=${post.id}` as any)}
                accessibilityLabel="Scan with WiFighter"
                style={{
                  width: 28, height: 28,
                  alignItems: 'center', justifyContent: 'center',
                  backgroundColor: '#141414',
                  borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: circleRadius,
                }}
              >
                <Image source={require('../../assets/WiFighter_Icon.png')} style={{ width: 18, height: 18 }} resizeMode="contain" />
              </TouchableOpacity>
            )}
            {show3Dot && (
              <View style={{ position: 'relative', zIndex: 10 }}>
                <TouchableOpacity
                  // Wrapped in a 28×28 frame whose corners follow the
                  // active theme (circle in bubble mode via the
                  // theme's circleRadius=9999, sharp square in
                  // monospace).
                  style={{
                    width: 28, height: 28,
                    alignItems: 'center', justifyContent: 'center',
                    backgroundColor: isMenuOpen ? '#1A1A1A' : '#141414',
                    borderWidth: 1,
                    borderColor: isMenuOpen ? accent : '#2A2A2A',
                    borderRadius: circleRadius,
                  }}
                  ref={btnRef}
                  onPress={() => {
                    if (Platform.OS === 'web' && btnRef.current?.getBoundingClientRect) {
                      const rect = btnRef.current.getBoundingClientRect();
                      setMenuPos({ top: rect.bottom + 4, right: window.innerWidth - rect.right });
                    }
                    setShowConfirm(false);
                    if (isMenuOpen) {
                      setIsMenuOpen(false);
                    } else {
                      _menuSetters.forEach((fn, key) => {
                        if (key !== instanceId.current) fn(false);
                      });
                      setIsMenuOpen(true);
                    }
                  }}
                >
                  <Text style={{ color: '#666666', fontSize: 14, letterSpacing: 1 }}>···</Text>
                </TouchableOpacity>
                {isMenuOpen && renderMenu()}
              </View>
            )}
          </View>
        </View>
      )}

      {isMenuOpen && <TouchableOpacity style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 9 }} onPress={() => closeAllMenus()} activeOpacity={0} />}

      {showConfirm && (
        <View style={{ marginHorizontal: 16, marginBottom: 12, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 16 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', marginBottom: 4 }}>Remove this post?</Text>
          <Text style={{ color: '#666666', fontSize: 12, lineHeight: 20, marginBottom: 12 }}>The post will be removed from your feed but your ownership certificate and fingerprint are kept permanently on your Digital Data Card.</Text>
          <View style={{ flexDirection: 'row', gap: 12 }}>
            <TouchableOpacity style={{ flex: 1, borderWidth: 1, borderColor: '#2A2A2A', paddingVertical: 8, alignItems: 'center' }} onPress={() => setShowConfirm(false)}>
              <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity style={{ flex: 1, backgroundColor: 'rgba(127,29,29,0.4)', borderWidth: 1, borderColor: 'rgba(127,29,29,0.6)', paddingVertical: 8, alignItems: 'center' }} onPress={handleDelete} disabled={deleting}>
              {deleting ? <ActivityIndicator size="small" color="#f87171" /> : <Text style={{ color: '#f87171', fontSize: 14, fontWeight: '600' }}>Remove</Text>}
            </TouchableOpacity>
          </View>
        </View>
      )}

      {isRepost ? <OriginalPostPreview post={post} onOpenPost={goToPost} /> : (
        <>
          {(imageUrl || mediaItems.length > 0) && (
            <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
              {mediaItems.length > 1 ? (
                <View>
                  <View style={{ overflow: 'hidden', backgroundColor: '#141414', aspectRatio: 1, position: 'relative' }}>
                    {mediaItems.map((item, index) => (
                      <View key={item.id} style={{ position: 'absolute', top: 0, left: 0, width: '100%', height: '100%', opacity: index === carouselIndex ? 1 : 0, zIndex: index === carouselIndex ? 1 : 0 }}>
                        {item.media_type === 'image' ? (
                          <TouchableOpacity activeOpacity={0.9} style={{ width: '100%', height: '100%' }} onPress={() => openLightbox(mediaItems, index)}>
                            <Image source={{ uri: mediaUri(item.media_url) }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                          </TouchableOpacity>
                        ) : typeof window !== 'undefined' ? (
                          <video src={mediaUri(item.media_url)} style={{ width: '100%', height: '100%', objectFit: 'cover' }} controls playsInline preload={index === carouselIndex ? 'auto' : 'metadata'} />
                        ) : null}
                      </View>
                    ))}
                    <TouchableOpacity style={{ position: 'absolute', left: 8, top: 0, bottom: 0, width: 44, alignItems: 'center', justifyContent: 'center', zIndex: 10 }} onPress={() => setCarouselIndex(i => i > 0 ? i - 1 : mediaItems.length - 1)}>
                      <View style={{ backgroundColor: 'rgba(0,0,0,0.55)', width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)' }}><Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '300', marginRight: 2 }}>‹</Text></View>
                    </TouchableOpacity>
                    <TouchableOpacity style={{ position: 'absolute', right: 8, top: 0, bottom: 0, width: 44, alignItems: 'center', justifyContent: 'center', zIndex: 10 }} onPress={() => setCarouselIndex(i => i < mediaItems.length - 1 ? i + 1 : 0)}>
                      <View style={{ backgroundColor: 'rgba(0,0,0,0.55)', width: 36, height: 36, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)' }}><Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '300', marginLeft: 2 }}>›</Text></View>
                    </TouchableOpacity>
                    <View style={{ position: 'absolute', top: 10, right: 10, backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 8, paddingVertical: 3, borderWidth: 1, borderColor: 'rgba(255,255,255,0.1)' }}><Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600' }}>{carouselIndex + 1}/{mediaItems.length}</Text></View>
                    {/* Expand button for video slides — sits above the
                        native controls so tapping it goes to the
                        lightbox without triggering play/pause. */}
                    {mediaItems[carouselIndex]?.media_type === 'video' && (
                      <TouchableOpacity onPress={() => openLightbox(mediaItems, carouselIndex)} style={{ position: 'absolute', top: 10, left: 10, backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', width: 30, height: 30, alignItems: 'center', justifyContent: 'center', zIndex: 11 }}>
                        <Text style={{ color: '#FFFFFF', fontSize: 14 }}>⤢</Text>
                      </TouchableOpacity>
                    )}
                  </View>
                  <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 4, marginTop: 8 }}>
                    {mediaItems.map((_, i) => <TouchableOpacity key={i} onPress={() => setCarouselIndex(i)}><View style={{ width: i === carouselIndex ? 16 : 6, height: 6, backgroundColor: i === carouselIndex ? '#FFFFFF' : '#333333' }} /></TouchableOpacity>)}
                  </View>
                </View>
              ) : imageUrl && post.media_type === 'video' ? (
                <View style={{ overflow: 'hidden', backgroundColor: '#0A0A0A', aspectRatio: 16 / 9, position: 'relative' }}>
                  {typeof window !== 'undefined' ? (
                    <CrtFrame disabled={crtGate.disabled}>
                      <video src={imageUrl} style={{ width: '100%', height: '100%', objectFit: 'contain', backgroundColor: '#000' }} controls playsInline preload="metadata" onLoadedMetadata={crtGate.onLoadedMetadata} />
                    </CrtFrame>
                  ) : null}
                  {/* Expand-to-lightbox overlay. Top-left so it
                      doesn't collide with the browser's own
                      fullscreen button (which lives top-right). */}
                  <TouchableOpacity onPress={() => openLightbox([{ media_url: post.media_url!, media_type: 'video' }], 0)} style={{ position: 'absolute', top: 10, left: 10, backgroundColor: 'rgba(0,0,0,0.6)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.2)', width: 30, height: 30, alignItems: 'center', justifyContent: 'center', zIndex: 5 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 14 }}>⤢</Text>
                  </TouchableOpacity>
                </View>
              ) : imageUrl ? (
                <TouchableOpacity activeOpacity={0.9} onPress={() => openLightbox([{ media_url: post.media_url!, media_type: 'image' }], 0)} style={{ overflow: 'hidden', backgroundColor: '#141414', aspectRatio: 1 }}>
                  <Image source={{ uri: imageUrl }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
                </TouchableOpacity>
              ) : null}
            </View>
          )}
          {liveCaption
            ? <ExpandableCaption text={liveCaption} textTranslated={liveCaption === post.caption ? post.caption_translated : null} title={'@' + post.username} onPressBody={goToPost} expandedInline={!linkToPost} style={{ color: '#FFFFFF', fontSize: 16, lineHeight: 24, paddingHorizontal: 16, marginBottom: 12 }} />
            : <View style={{ marginBottom: 12 }} />}
          <VideoLinkCard caption={liveCaption} />

          {(post.has_files === undefined || post.has_files) && (
            <PostFiles postId={post.id} token={token!} accent={accent} />
          )}
        </>
      )}

      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 20, paddingHorizontal: 16, marginBottom: 8 }}>
        <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} onPress={handleLike}>
          <Text style={{ fontSize: 16, color: liked ? accent : '#FFFFFF' }}>{liked ? '♥' : '♡'}</Text>
          <Text style={{ color: '#666666', fontSize: 14 }}>{likes}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }} onPress={() => setShowComments(!showComments)}>
          <CommentIcon active={showComments} />
          <Text style={{ color: '#666666', fontSize: 14 }}>{commentCount}</Text>
        </TouchableOpacity>
        {canRepost && (
          <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'center', gap: 6, opacity: reposting ? 0.5 : 1 }} onPress={handleRepost} disabled={reposting}>
            <RepostIcon active={reposted} />
            <Text style={{ color: reposted ? accent : '#666666', fontSize: 14 }}>{reposts > 0 ? reposts : ''}</Text>
          </TouchableOpacity>
        )}
        {goToPost ? (
          <TouchableOpacity style={{ flex: 1, alignSelf: 'stretch' }} onPress={goToPost} activeOpacity={1} accessibilityLabel="Open post" />
        ) : (
          <View style={{ flex: 1 }} />
        )}
        {post.ownership_type === 'original' && post.fingerprint && <Text style={{ color: '#333333', fontSize: 12, fontFamily: 'ui-monospace' }}>{post.fingerprint.slice(7, 15)}…</Text>}
      </View>

      {showComments && <CommentsSection postId={isRepost ? post.original_post_id! : post.id} token={token!} />}

      {showSharePrompt && renderPortal(<SharePromptModal visible={showSharePrompt} onClose={() => setShowSharePrompt(false)} postId={post.id} onObiShare={() => { setShowSharePrompt(false); setShowObiShare(true); }} />)}
      {showObiShare && renderPortal(<ObiShareModal visible={showObiShare} onClose={() => setShowObiShare(false)} postId={post.id} visibility={post.visibility} creatorUsername={post.username} />)}

      {showBigThree && renderPortal(
        <View style={{ position: 'fixed' as any, top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.88)', alignItems: 'center', justifyContent: 'center', zIndex: 9999999, padding: 24 } as any}>
          <View style={{ maxWidth: 460, width: '100%', backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: 'rgba(220,90,90,0.5)', padding: 24, gap: 14 }}>
            {!bigThreeDone ? (
              <>
                <Text style={{ color: '#f87171', fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>BIG THREE — EMERGENCY RESPONSE</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', lineHeight: 24 }}>Ban @{post.username} and remove all their content?</Text>
                <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
                  This immediately bans the account across every session, takes down every post they've made, and places the account under legal hold so evidence is preserved. Choose the violation to record:
                </Text>
                {([['csam', 'CSAM'], ['terror', 'Terrorism / Cartel'], ['animal_abuse', 'Animal abuse']] as const).map(([val, label]) => (
                  <TouchableOpacity key={val} disabled={bigThreeBusy} onPress={() => handleBigThree(val)}
                    style={{ borderWidth: 1, borderColor: 'rgba(220,90,90,0.55)', backgroundColor: 'rgba(127,29,29,0.25)', paddingVertical: 12, alignItems: 'center', opacity: bigThreeBusy ? 0.5 : 1 }}>
                    <Text style={{ color: '#FF8A8A', fontSize: 14, fontWeight: '700' }}>{label}</Text>
                  </TouchableOpacity>
                ))}
                <TouchableOpacity onPress={() => setShowBigThree(false)} disabled={bigThreeBusy} style={{ paddingVertical: 10, alignItems: 'center' }}>
                  <Text style={{ color: '#888888', fontSize: 13 }}>{bigThreeBusy ? 'Working…' : 'Cancel'}</Text>
                </TouchableOpacity>
              </>
            ) : (
              <>
                <Text style={{ color: '#f87171', fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>ACTION COMPLETE</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', lineHeight: 22 }}>@{bigThreeDone.username} banned · {bigThreeDone.posts_removed} post{bigThreeDone.posts_removed === 1 ? '' : 's'} removed</Text>
                <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
                  Download the full evidence package (account, posts, media, and decrypted DMs, with a file-integrity manifest) to hand to the proper authorities. Nothing decrypted is stored on the server — it's generated on demand.
                </Text>
                <TouchableOpacity onPress={downloadEvidence} disabled={evidenceBusy} style={{ backgroundColor: accent, paddingVertical: 12, alignItems: 'center', opacity: evidenceBusy ? 0.6 : 1 }}>
                  {evidenceBusy ? <ActivityIndicator size="small" color="#FFFFFF" /> : <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>⤓ Download evidence package</Text>}
                </TouchableOpacity>
                <TouchableOpacity onPress={() => { setShowBigThree(false); setBigThreeDone(null); }} style={{ paddingVertical: 10, alignItems: 'center' }}>
                  <Text style={{ color: '#888888', fontSize: 13 }}>Close</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        </View>
      )}
      {lightbox && <MediaLightbox items={lightbox.items} startIndex={lightbox.index} onClose={closeLightbox} />}
      {showReport && (
        <ReportSheet
          visible={showReport}
          onClose={() => setShowReport(false)}
          targetType="post"
          targetId={isRepost && post.original_post_id ? post.original_post_id : post.id}
          targetLabel="this post"
        />
      )}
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

export default PostCard;
