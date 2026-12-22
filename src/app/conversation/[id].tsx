import { useState, useEffect, useRef, useCallback } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator, KeyboardAvoidingView, Platform, Animated, Linking, ScrollView } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { ChatImage } from '@/components/chat-image';
import { ChessGame } from '@/components/chess-game';
import { PeerIndicator, STATUS_LABEL, type PeerStatus } from '@/components/PeerIndicator';
// Judgement Day is being reworked as a standalone game (pulled from the panel for now).
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { getSocket } from '@/services/socket';
import { API_URL, mediaUri } from '@/config';
import { t, useUiLanguage } from '@/lib/i18n';
import { useAccent } from '@/contexts/accent-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { playClick } from '@/services/click-sound';
import * as DocumentPicker from 'expo-document-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import { Audio } from 'expo-av';
import { api } from '@/services/api';
import { searchGifs as searchGiphy, giphyEnabled } from '@/services/giphy';

interface Message {
  id: string;
  content: string;
  content_lang?: string | null;
  content_translated?: string | null;
  media_url?: string | null;
  gif_url?: string | null;
  sources?: { url: string; title?: string; image?: string | null }[] | null;
  created_at: string;
  sender_id: string;
  sender_username: string;
}

function timeAgo(date: string) {
  const seconds = Math.floor(
    (new Date().getTime() - new Date(date).getTime()) / 1000
  );
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

// A voice message — tap to play. Uses expo-av (works on web/PWA + native).
// If a transcript is provided, a "show transcript" toggle reveals exactly what
// was said (useful when a synthesized voice is hard to make out).
function VoiceMessage({ url, isOwn, transcript }: { url: string; isOwn: boolean; transcript?: string }) {
  const [playing, setPlaying] = useState(false);
  const [loading, setLoading] = useState(false);
  const [showText, setShowText] = useState(false);
  const soundRef = useRef<Audio.Sound | null>(null);
  const creatingRef = useRef(false);

  useEffect(() => () => { soundRef.current?.unloadAsync().catch(() => {}); }, []);

  const toggle = async () => {
    try {
      if (playing) { await soundRef.current?.pauseAsync(); setPlaying(false); return; }
      // Already loaded → restart cleanly from the top (one playback only).
      if (soundRef.current) { await soundRef.current.playFromPositionAsync(0); setPlaying(true); return; }
      if (creatingRef.current) return;   // guard against double-tap creating two sounds
      creatingRef.current = true;
      setLoading(true);
      try { await Audio.setAudioModeAsync({ playsInSilentModeIOS: true }); } catch {}
      // Create paused, then play exactly once. (Creating with shouldPlay:true +
      // a finish handler that reset position caused a double-play on iOS.)
      const { sound } = await Audio.Sound.createAsync(
        { uri: url }, { shouldPlay: false },
        (st: any) => { if (st.isLoaded && st.didJustFinish) setPlaying(false); }
      );
      soundRef.current = sound;
      creatingRef.current = false;
      setLoading(false);
      await sound.playAsync();
      setPlaying(true);
    } catch { creatingRef.current = false; setLoading(false); setPlaying(false); }
  };

  const iconColor = isOwn ? '#000000' : '#FFFFFF';
  return (
    <View style={{ alignItems: isOwn ? 'flex-end' : 'flex-start' }}>
      <TouchableOpacity onPress={toggle} activeOpacity={0.7}
        className={`rounded-2xl px-4 py-3 flex-row items-center ${isOwn ? 'bg-white rounded-tr-sm' : 'bg-[#141414] border border-[#2A2A2A] rounded-tl-sm'}`}
        style={{ gap: 10 }}>
        <View style={{ width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexDirection: 'row', gap: 3 }}>
          {loading ? (
            <Text style={{ fontSize: 15, color: iconColor }}>…</Text>
          ) : playing ? (
            <>
              <View style={{ width: 4, height: 14, borderRadius: 1, backgroundColor: iconColor }} />
              <View style={{ width: 4, height: 14, borderRadius: 1, backgroundColor: iconColor }} />
            </>
          ) : (
            <View style={{ width: 0, height: 0, marginLeft: 3, borderTopWidth: 7, borderBottomWidth: 7, borderLeftWidth: 12, borderTopColor: 'transparent', borderBottomColor: 'transparent', borderLeftColor: iconColor }} />
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
          {[9, 15, 11, 17, 8, 14, 10, 16, 12, 7].map((h, i) => (
            <View key={i} style={{ width: 3, height: h, borderRadius: 2, backgroundColor: isOwn ? '#00000055' : '#FFFFFF55' }} />
          ))}
        </View>
        <Text style={{ fontSize: 11, color: isOwn ? '#666666' : '#888888' }}>voice</Text>
      </TouchableOpacity>
      {transcript ? (
        <>
          <TouchableOpacity onPress={() => setShowText(s => !s)} style={{ paddingTop: 4, paddingHorizontal: 2 }}>
            <Text style={{ color: '#666666', fontSize: 11, fontStyle: 'italic' }}>
              {showText ? '▾ hide transcript' : '▸ show transcript'}
            </Text>
          </TouchableOpacity>
          {showText && (
            <View className="bg-[#0F0F0F] border border-[#222222] rounded-xl px-3 py-2" style={{ marginTop: 4 }}>
              <Text className="text-[#BBBBBB] text-sm leading-5">{transcript}</Text>
            </View>
          )}
        </>
      ) : null}
    </View>
  );
}

// Message bubble with translation support. If the server attached a
// `content_translated` (meaning the message was originally in a
// different language than the viewer's preferred), we show that by
// default and offer a "See original" toggle.
function domainOf(url: string) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } }
function openUrl(url: string) { Linking.openURL(url).catch(() => {}); }

// Clickable source cards — each shows the site's header image + title + domain.
function SourcePills({ sources }: { sources: NonNullable<Message['sources']> }) {
  return (
    <View style={{ marginTop: 6, alignSelf: 'flex-start', maxWidth: 300, gap: 5 }}>
      {sources.map((s, i) => (
        <TouchableOpacity key={i} onPress={() => openUrl(s.url)} activeOpacity={0.7}
          style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#141414', borderColor: '#2A2A2A', borderWidth: 1, borderRadius: 12, padding: 6, gap: 8 }}>
          {s.image ? (
            <Image source={{ uri: s.image }} style={{ width: 38, height: 38, borderRadius: 7, backgroundColor: '#222' }} resizeMode="cover" />
          ) : (
            <View style={{ width: 38, height: 38, borderRadius: 7, backgroundColor: '#222', alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: '#888', fontSize: 16 }}>🔗</Text>
            </View>
          )}
          <View style={{ flexShrink: 1, paddingRight: 4 }}>
            <Text numberOfLines={1} style={{ color: '#ddd', fontSize: 12, fontWeight: '600' }}>{s.title || domainOf(s.url)}</Text>
            <Text numberOfLines={1} style={{ color: '#777', fontSize: 11 }}>{domainOf(s.url)}</Text>
          </View>
        </TouchableOpacity>
      ))}
    </View>
  );
}

function MessageBubble({ item, isOwn }: { item: Message; isOwn: boolean }) {
  const [showOriginal, setShowOriginal] = useState(false);
  useUiLanguage();  // re-render on UI-language flip
  const { isFiltered } = useFilter();
  const isAudio = !!item.media_url && /\.(mp3|m4a|wav|aac|ogg)(\?|$)/i.test(item.media_url || '');
  const hasTranslation = !!item.content_translated && item.content_translated !== item.content;
  const rawText = hasTranslation && !showOriginal ? item.content_translated! : item.content;
  // A voice message carries its spoken words as the (🎙️-prefixed) content →
  // shown as a transcript dropdown, not a normal text bubble.
  const voiceTranscript = isAudio && rawText && rawText.startsWith('🎙️') ? rawText.slice(2).trim() : null;
  const text = voiceTranscript ? '' : (isFiltered ? filterText(rawText) : rawText);
  return (
    <View className={`px-4 mb-1 flex-row
      ${isOwn ? 'justify-end' : 'justify-start'}`}>
      <View style={{ maxWidth: '75%' }}>
        {isAudio ? (
          <View style={{ marginBottom: text ? 4 : 0, alignSelf: isOwn ? 'flex-end' : 'flex-start' }}>
            <VoiceMessage url={mediaUri(item.media_url!) || ''} isOwn={isOwn} transcript={voiceTranscript || undefined} />
          </View>
        ) : item.media_url ? (
          <ChatImage
            uri={mediaUri(item.media_url) || ''}
            alignSelf={isOwn ? 'flex-end' : 'flex-start'}
            style={{ borderRadius: 16, marginBottom: text ? 4 : 0 }}
          />
        ) : null}
        {item.gif_url ? (
          <Image
            source={{ uri: item.gif_url }}
            style={{ width: 180, height: 135, borderRadius: 16, marginBottom: text ? 4 : 0, alignSelf: isOwn ? 'flex-end' : 'flex-start' }}
            resizeMode="cover"
          />
        ) : null}
        {text ? (
        <View className={`rounded-2xl px-4 py-3
          ${isOwn
            ? 'bg-white rounded-tr-sm'
            : 'bg-[#141414] border border-[#2A2A2A] rounded-tl-sm'}`}>
          <Text className={`text-sm leading-5
            ${isOwn ? 'text-black' : 'text-white'}`}>
            {text}
          </Text>
        </View>
        ) : null}
        {hasTranslation && (
          <TouchableOpacity
            onPress={() => setShowOriginal(s => !s)}
            style={{ paddingTop: 4, alignSelf: isOwn ? 'flex-end' : 'flex-start' }}
          >
            <Text style={{ color: '#666666', fontSize: 11, fontStyle: 'italic' }}>
              {showOriginal ? t('action.seeTranslation') : t('action.seeOriginal')}
            </Text>
          </TouchableOpacity>
        )}
        {!isOwn && item.sources && item.sources.length > 0 && (
          <SourcePills sources={item.sources} />
        )}
      </View>
    </View>
  );
}

// PeerStatus, STATUS_LABEL, and PeerIndicator now live in
// @/components/PeerIndicator (shared with the Lab so both read identically).

export default function Conversation() {
  const { accent } = useAccent();
  const { id, username: paramUsername } = useLocalSearchParams<{ id: string; username?: string }>();
  const { token, user } = useAuthStore();
  const [messages, setMessages] = useState<Message[]>([]);
  const [loading, setLoading] = useState(true);
  const [newMessage, setNewMessage] = useState('');
  const [sending, setSending] = useState(false);
  const { playClick: _click } = (() => { try { return require('@/services/click-sound'); } catch { return { playClick: () => {} }; } })();
  const [otherUser, setOtherUser] = useState(paramUsername || '');
  const [otherAvatarUrl, setOtherAvatarUrl] = useState<string | null>(null);
  const flatListRef = useRef<FlatList>(null);
  // Keep the view pinned to the newest message while opening a thread. Content
  // height settles asynchronously (images, voice players, long text), so we
  // re-snap on every content-size change until the user scrolls up themselves.
  const pinnedToBottom = useRef(true);
  const [peerStatus, setPeerStatus] = useState<PeerStatus>('idle');
  const [streamText, setStreamText] = useState('');   // live reply being typed by the other side
  const [showChess, setShowChess] = useState(false);
  const [showGif, setShowGif] = useState(false);
  const [gifSearch, setGifSearch] = useState('');
  const [gifs, setGifs] = useState<any[]>([]);
  const [showAttachMenu, setShowAttachMenu] = useState(false);
  const statusTimer = useRef<any>(null);
  const streamTimer = useRef<any>(null);

  // Re-arm the auto-pin whenever we switch to a different conversation.
  useEffect(() => { pinnedToBottom.current = true; }, [id]);

  // Scroll to the newest message. On react-native-web, scrollToEnd called
  // synchronously can read a stale content height, so we defer past paint
  // (double rAF) and use a huge offset, which clamps to the true bottom.
  const scrollToBottom = useCallback((animated = false) => {
    const doScroll = () => {
      const list = flatListRef.current as any;
      if (!list) return;
      list.scrollToOffset?.({ offset: 1e7, animated });
      list.scrollToEnd?.({ animated });
    };
    requestAnimationFrame(() => { doScroll(); requestAnimationFrame(doScroll); });
  }, []);

  // Fetch the other participant's profile so we can show their real
  // avatar + handle in the header right away, even for brand-new
  // conversations that have no messages yet. Runs whenever we learn a
  // new username (from the route param at open time, or from the first
  // message that arrives).
  useEffect(() => {
    if (!otherUser || !token) return;
    let cancelled = false;
    (async () => {
      try {
        const r = await fetch(`${API_URL}/api/users/${otherUser}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!r.ok) return;
        const data = await r.json();
        if (!cancelled) setOtherAvatarUrl(data?.user?.avatar_url ?? null);
      } catch {}
    })();
    return () => { cancelled = true; };
  }, [otherUser, token]);

  const loadMessages = useCallback(async () => {
    try {
      const response = await fetch(
        `${API_URL}/api/messages/conversations/${id}/messages`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data = await response.json();
      if (response.ok) {
        setMessages(data.messages);
        if (data.messages.length > 0) {
          const other = data.messages.find(
            (m: Message) => m.sender_id !== user?.id
          );
          if (other) setOtherUser(other.sender_username);
        }
      }
    } catch (error) {
      console.error('Load messages error:', error);
    } finally {
      setLoading(false);
    }
  }, [id, token]);

  useEffect(() => {
    loadMessages();

    const socket = getSocket();
    if (socket) {
      socket.on('new_message', ({ conversationId, message }: any) => {
        if (conversationId === id) {
          setPeerStatus('idle');   // their message arrived → clear the indicator
          setStreamText('');       // the real message supersedes the live-typing bubble
          pinnedToBottom.current = true;   // re-pin so async-height content snaps too
          setMessages(prev => [...prev, message]);
          scrollToBottom(true);
        }
      });
      // Live reply streaming — the other side (e.g. Adam) typing in real time.
      socket.on('message_stream', ({ conversationId, text, done }: any) => {
        if (conversationId !== id) return;
        // Keep his streamed answer ON SCREEN until the REAL message replaces it
        // (new_message clears it at line ~349). Do NOT blank it on `done` or on
        // an empty clear (e.g. a mid-reply tool call), and don't let a brief
        // generation stall wipe it — otherwise a finished answer vanishes the
        // moment he flips back to thinking/articulating. A long grace timer is
        // the only hard clear, in case a stream is truly abandoned.
        if (done || text === '') {
          if (streamTimer.current) clearTimeout(streamTimer.current);
          streamTimer.current = setTimeout(() => setStreamText(''), 90000);
          return;
        }
        setPeerStatus('idle');     // the live text replaces the typing dots
        setStreamText(String(text));
        if (streamTimer.current) clearTimeout(streamTimer.current);
        streamTimer.current = setTimeout(() => setStreamText(''), 90000);
        if (pinnedToBottom.current) scrollToBottom(true);
      });
      // Live phase presence from the other person (e.g. Adam): seen → thinking
      // → reading/watching/generating → articulating → typing.
      socket.on('message_status', ({ conversationId, status }: any) => {
        if (conversationId !== id) return;
        // Derived from the shared label map so a new phase (searching,
        // remembering, …) never needs re-listing here.
        const known = Object.keys(STATUS_LABEL);
        const next: PeerStatus = known.includes(status) ? status : 'idle';
        setPeerStatus(next);
        if (statusTimer.current) clearTimeout(statusTimer.current);
        if (next !== 'idle') {
          // generous fallback — a long phase (watching a video) shouldn't vanish
          statusTimer.current = setTimeout(() => setPeerStatus('idle'), 150000);
          if (pinnedToBottom.current) scrollToBottom(true);
        }
      });
    }

    return () => {
      const socket = getSocket();
      if (socket) { socket.off('new_message'); socket.off('message_status'); socket.off('message_stream'); }
      if (statusTimer.current) clearTimeout(statusTimer.current);
      if (streamTimer.current) clearTimeout(streamTimer.current);
    };
  }, [id, loadMessages]);

  useEffect(() => {
    if (!loading && messages.length > 0) {
      pinnedToBottom.current = true;
      scrollToBottom(false);
    }
  }, [loading]);

  const handleSend = async () => {
    if (!newMessage.trim() || sending) return;
    const content = newMessage.trim();
    setNewMessage('');
    setSending(true);
    pinnedToBottom.current = true;   // snap to bottom for my own new message

    // Optimistic update
    const tempMessage: Message = {
      id: `temp-${Date.now()}`,
      content,
      created_at: new Date().toISOString(),
      sender_id: user?.id || '',
      sender_username: user?.username || '',
    };
    setMessages(prev => [...prev, tempMessage]);
    _click();
    scrollToBottom(true);

    try {
      const response = await fetch(
        `${API_URL}/api/messages/conversations/${id}/messages`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ content }),
        }
      );
      const data = await response.json();
      if (response.ok) {
        setMessages(prev =>
          prev.map(m => m.id === tempMessage.id ? data.message : m)
        );
      }
    } catch (error) {
      console.error('Send error:', error);
      setMessages(prev => prev.filter(m => m.id !== tempMessage.id));
      setNewMessage(content);
    } finally {
      setSending(false);
    }
  };

  // Send a Giphy GIF as its own message (external Giphy CDN url, carried in
  // gif_url — encrypted at rest server-side like the body).
  const sendGif = async (gifUrl: string) => {
    if (!gifUrl || sending) return;
    setShowGif(false); setGifSearch(''); setGifs([]);
    setSending(true);
    pinnedToBottom.current = true;
    const tempMessage: Message = {
      id: `temp-${Date.now()}`,
      content: '',
      gif_url: gifUrl,
      created_at: new Date().toISOString(),
      sender_id: user?.id || '',
      sender_username: user?.username || '',
    } as Message;
    setMessages(prev => [...prev, tempMessage]);
    _click();
    scrollToBottom(true);
    try {
      const response = await fetch(`${API_URL}/api/messages/conversations/${id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ gifUrl }),
      });
      const data = await response.json();
      if (response.ok) setMessages(prev => prev.map(m => m.id === tempMessage.id ? data.message : m));
      else setMessages(prev => prev.filter(m => m.id !== tempMessage.id));
    } catch {
      setMessages(prev => prev.filter(m => m.id !== tempMessage.id));
    } finally {
      setSending(false);
    }
  };

  const runGifSearch = async (q: string) => {
    setGifSearch(q);
    if (!q.trim()) { setGifs([]); return; }
    setGifs(await searchGiphy(q));
  };

  // Upload one attachment (image / video / document) and send it as a message.
  // Shared by the "+" picker and web drag-and-drop. Images upload at full
  // resolution — nothing here crops or squares them; the display sizes them by
  // aspect ratio (ChatImage) and Adam's vision fetches the whole image. Only
  // non-web-friendly stills (iOS HEIC/HEIF, unknown) are transcoded to JPEG;
  // PNG/JPEG/WebP/GIF pass through untouched so a transparent, pixel-perfect
  // sprite keeps its transparency and crispness.
  const sendAttachment = async (srcUri: string, meta: { mime: string; name?: string }) => {
    const mime = meta.mime || '';
    const isImage = mime.startsWith('image/');
    const isDoc = !isImage && !mime.startsWith('video/');
    const caption = newMessage.trim();
    setNewMessage('');
    setSending(true);
    pinnedToBottom.current = true;
    const tempId = `temp-${Date.now()}`;
    try {
      let uploadUri = srcUri;
      let uploadName = meta.name;
      let uploadType = mime || undefined;
      if (isImage && !/^image\/(png|jpe?g|webp|gif)$/i.test(mime)) {
        const normalized = await ImageManipulator.manipulateAsync(srcUri, [], { format: ImageManipulator.SaveFormat.JPEG, compress: 0.85 });
        uploadUri = normalized.uri;
        uploadName = 'image.jpg';
        uploadType = 'image/jpeg';
      }
      const uploaded = await api.uploadMedia(uploadUri, token!, { name: uploadName, type: uploadType });
      const content = caption || (isDoc ? `📄 ${meta.name || 'file'}` : '');
      const tempMessage: Message = {
        id: tempId, content, media_url: uploaded.url,
        created_at: new Date().toISOString(),
        sender_id: user?.id || '', sender_username: user?.username || '',
      };
      setMessages(prev => [...prev, tempMessage]);
      _click();
      scrollToBottom(true);
      const response = await fetch(
        `${API_URL}/api/messages/conversations/${id}/messages`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ mediaUrl: uploaded.url, content }),
        },
      );
      const data = await response.json();
      if (response.ok) setMessages(prev => prev.map(m => m.id === tempId ? data.message : m));
      else setMessages(prev => prev.filter(m => m.id !== tempId));
    } catch (error) {
      console.error('Attach error:', error);
      setMessages(prev => prev.filter(m => m.id !== tempId));
    } finally {
      setSending(false);
    }
  };

  // The + button opens a small menu (GIF / Photo·Video / File). Each option
  // launches the right picker. Adam sees images, watches videos, reads docs.
  const pickAndSend = async (types: string[]) => {
    if (sending) return;
    const picked = await DocumentPicker.getDocumentAsync({ type: types, copyToCacheDirectory: true });
    if (picked.canceled || !picked.assets?.[0]) return;
    const asset = picked.assets[0];
    await sendAttachment(asset.uri, { mime: asset.mimeType || '', name: asset.name });
  };
  const pickPhotoVideo = () => pickAndSend(['image/*', 'video/*']);
  // Web's "File" menu row is a <label htmlFor="dm-file-input"> (see below) so this
  // only runs on native, where there's no hidden <input> to point a label at.
  const pickFile = () => pickAndSend(['*/*']);

  // Web drag-and-drop: dropping files/images onto the conversation uploads and
  // sends them (sequentially) through the same path as the picker. Attached via
  // a CALLBACK REF so the listeners land whenever the container mounts —
  // robust to any loading/gating that mounts it on a later render (a mount-time
  // useEffect would miss that). dropHandlerRef keeps the latest closure.
  const [dragging, setDragging] = useState(false);
  const dropHandlerRef = useRef<(files: File[]) => void>(() => {});
  dropHandlerRef.current = async (files: File[]) => {
    for (const file of files) {
      const url = URL.createObjectURL(file);
      try {
        await sendAttachment(url, { mime: file.type || '', name: file.name });
      } finally {
        URL.revokeObjectURL(url);
      }
    }
  };
  const dndCleanup = useRef<null | (() => void)>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const attachDrop = useCallback((node: any) => {
    if (dndCleanup.current) { dndCleanup.current(); dndCleanup.current = null; }   // detach from a prior node
    if (Platform.OS !== 'web' || !node || typeof node.addEventListener !== 'function') return;
    const el = node as HTMLElement;
    let depth = 0;   // dragenter/leave fire per child; count depth so the overlay doesn't flicker
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types?.includes('Files');
    const onDragOver = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; };
    const onDragEnter = (e: DragEvent) => { if (!hasFiles(e)) return; e.preventDefault(); depth++; setDragging(true); };
    const onDragLeave = () => { depth = Math.max(0, depth - 1); if (depth === 0) setDragging(false); };
    const onDrop = (e: DragEvent) => {
      e.preventDefault();
      depth = 0;
      setDragging(false);
      const files = e.dataTransfer?.files;
      if (files && files.length) dropHandlerRef.current(Array.from(files));
    };
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragenter', onDragEnter);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('drop', onDrop);
    dndCleanup.current = () => {
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('dragenter', onDragEnter);
      el.removeEventListener('dragleave', onDragLeave);
      el.removeEventListener('drop', onDrop);
    };
  }, []);

  // 👍/👎 on one of Adam's DM replies → preference data for training him (a 👎 also
  // feeds his immediate correction signal). Keyed by message id.
  const [msgFeedback, setMsgFeedback] = useState<Record<string, 'up' | 'down'>>({});
  const [msgFbId, setMsgFbId] = useState<Record<string, string>>({});       // feedback row id per msg — needed to attach a "why" note
  const [msgNote, setMsgNote] = useState<Record<string, string>>({});       // in-progress "why" note per msg
  const [msgNoteSaved, setMsgNoteSaved] = useState<Record<string, boolean>>({});  // note PATCH confirmed → flip Save to "saved ✓"
  const rateAdamMsg = async (msg: Message, prevContent: string | undefined, rating: 'up' | 'down') => {
    setMsgFeedback((f) => ({ ...f, [msg.id]: rating }));
    try {
      const r = await fetch(`${API_URL}/api/messages/adam-feedback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ rating, prompt: prevContent || '', reply: msg.content || '', source: 'dm', conversationId: id }),
      });
      const j = await r.json();
      if (j?.id) setMsgFbId((m) => ({ ...m, [msg.id]: String(j.id) }));   // keep the row id so the optional note can attach to it
    } catch { /* fire-and-forget */ }
  };
  // Attach the optional "why" note to an already-recorded rating.
  const saveMsgNote = async (msgId: string) => {
    const fid = msgFbId[msgId];
    if (!fid) return;
    try {
      await fetch(`${API_URL}/api/messages/adam-feedback/${fid}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ note: msgNote[msgId] || '' }),
      });
      setMsgNoteSaved((m) => ({ ...m, [msgId]: true }));
    } catch { /* fire-and-forget */ }
  };

  const renderMessage = ({ item, index }: {
    item: Message; index: number;
  }) => {
    const isOwn = item.sender_id === user?.id;
    const prevMessage = messages[index - 1];
    const showTime = !prevMessage ||
      new Date(item.created_at).getTime() -
      new Date(prevMessage.created_at).getTime() > 5 * 60 * 1000;

    return (
      <View>
        {showTime && (
          <View className="items-center py-3">
            <Text className="text-[#444444] text-xs">
              {timeAgo(item.created_at)}
            </Text>
          </View>
        )}
        <MessageBubble item={item} isOwn={isOwn} />
        {!isOwn && otherUser === 'adam' && item.content ? (
          <View className="flex-row px-4 mb-1" style={{ gap: 14, marginLeft: 4, marginTop: 1 }}>
            <TouchableOpacity onPress={() => rateAdamMsg(item, prevMessage?.content, 'up')} hitSlop={8}>
              <Text style={{ fontSize: 13, opacity: msgFeedback[item.id] === 'up' ? 1 : msgFeedback[item.id] ? 0.25 : 0.4 }}>👍</Text>
            </TouchableOpacity>
            <TouchableOpacity onPress={() => rateAdamMsg(item, prevMessage?.content, 'down')} hitSlop={8}>
              <Text style={{ fontSize: 13, opacity: msgFeedback[item.id] === 'down' ? 1 : msgFeedback[item.id] ? 0.25 : 0.4 }}>👎</Text>
            </TouchableOpacity>
          </View>
        ) : null}
        {!isOwn && otherUser === 'adam' && item.content && msgFeedback[item.id] ? (
          <View className="flex-row px-4 mb-2" style={{ gap: 8, marginLeft: 4, alignItems: 'center' }}>
            <TextInput
              value={msgNote[item.id] || ''}
              onChangeText={(txt) => { setMsgNote((m) => ({ ...m, [item.id]: txt })); setMsgNoteSaved((m) => ({ ...m, [item.id]: false })); }}
              onBlur={() => saveMsgNote(item.id)}
              onSubmitEditing={() => saveMsgNote(item.id)}
              placeholder="why? (optional — trains him)"
              placeholderTextColor="#666666"
              style={{ color: '#DDDDDD', fontSize: 12, borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, minWidth: 200, maxWidth: 300 }}
            />
            <TouchableOpacity onPress={() => saveMsgNote(item.id)} hitSlop={6}>
              <Text style={{ color: msgNoteSaved[item.id] ? '#4ADE80' : '#888888', fontSize: 12, fontWeight: '600' }}>{msgNoteSaved[item.id] ? 'saved ✓' : 'Save'}</Text>
            </TouchableOpacity>
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView className="flex-1 bg-[#0A0A0A]">
      <Container>
       <View ref={attachDrop} style={{ flex: 1 }}>
        <KeyboardAvoidingView
          className="flex-1"
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
        >
          {/* Header */}
          <View className="px-4 py-4 flex-row items-center gap-3
            border-b border-[#1A1A1A]">
            <TouchableOpacity
              className="w-8 h-8 items-center justify-center"
              onPress={() => router.back()}
            >
              <Text className="text-white text-xl">←</Text>
            </TouchableOpacity>

            <TouchableOpacity
              className="flex-1 flex-row items-center gap-2"
              onPress={() => otherUser &&
                router.push(`/user/${otherUser}` as any)}
            >
              <View
                className="w-8 h-8 rounded-full bg-[#141414]
                  border border-[#2A2A2A] items-center justify-center"
                style={{ overflow: 'hidden' }}
              >
                {otherAvatarUrl ? (
                  <Image
                    source={{ uri: mediaUri(otherAvatarUrl) }}
                    style={{ width: 32, height: 32 }}
                  />
                ) : (
                  <Text className="text-white text-sm font-bold">
                    {otherUser?.[0]?.toUpperCase() || '?'}
                  </Text>
                )}
              </View>
              <Text className="text-white font-bold text-base">
                {otherUser ? `@${otherUser}` : 'Loading...'}
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              onPress={() => setShowChess(s => !s)}
              className="w-9 h-9 rounded-full items-center justify-center
                border border-[#2A2A2A]"
              style={{ backgroundColor: showChess ? '#1f2a18' : '#141414' }}
            >
              <Text style={{ fontSize: 18, color: showChess ? '#9bb36a' : '#888888', lineHeight: 22 }}>♟</Text>
            </TouchableOpacity>
          </View>

          {/* Messages */}
          {loading ? (
            <View className="flex-1 items-center justify-center">
              <ActivityIndicator color={accent} />
            </View>
          ) : messages.length === 0 ? (
            <View className="flex-1 items-center justify-center
              px-8 gap-3">
              <Text style={{ fontSize: 32, color: '#333333' }}>✉</Text>
              <Text className="text-white font-semibold">
                Start the conversation
              </Text>
              <Text className="text-[#444444] text-sm text-center">
                Messages are private between you and
                @{otherUser || '...'}.
              </Text>
            </View>
          ) : (
            <FlatList
              ref={flatListRef}
              data={messages}
              keyExtractor={item => item.id}
              renderItem={renderMessage}
              className="flex-1"
              contentContainerStyle={{ paddingVertical: 12 }}
              showsVerticalScrollIndicator={false}
              // Render the whole thread so content height is exact (not a
              // virtualization estimate) — otherwise scrollToEnd lands short.
              initialNumToRender={9999}
              windowSize={9999}
              maxToRenderPerBatch={9999}
              removeClippedSubviews={false}
              // As content height settles (async image/audio/text layout), keep
              // snapping to the newest message — until the user scrolls up.
              onContentSizeChange={() => { if (pinnedToBottom.current) scrollToBottom(false); }}
              onLayout={() => { if (pinnedToBottom.current) scrollToBottom(false); }}
              onScrollBeginDrag={() => { pinnedToBottom.current = false; }}
            />
          )}

          {/* Live reply being typed in real time (e.g. Adam). Supersedes the
              phase indicator — you watch the words appear as he generates them. */}
          {streamText ? (
            <View style={{ paddingHorizontal: 12, paddingVertical: 4, alignItems: 'flex-start' }}>
              <View style={{ backgroundColor: '#1a1a1a', borderRadius: 16, borderTopLeftRadius: 4, paddingHorizontal: 14, paddingVertical: 10, maxWidth: '85%' }}>
                <Text style={{ color: '#e8e8e8', fontSize: 15, lineHeight: 21 }}>{streamText}<Text style={{ color: '#888888' }}>▍</Text></Text>
              </View>
            </View>
          ) : peerStatus !== 'idle' ? (
            <PeerIndicator status={peerStatus} name={otherUser ? `@${otherUser}` : 'They'} />
          ) : null}

          {/* Games panel (toggled with the ♟ button) — chess, played over time.
              (Battleship is built but not offered yet — not ready.) */}
          {showChess && token && user?.id ? (
            <View style={{ borderTopWidth: 1, borderTopColor: '#1A1A1A', backgroundColor: '#0c0c0c', maxHeight: 520 }}>
              <ChessGame conversationId={id as string} token={token} userId={user.id} otherName={otherUser ? `@${otherUser}` : undefined} />
            </View>
          ) : null}

          {/* Input
              On web, paddingBottom uses env(keyboard-inset-height, 0px)
              so the row lifts above the soft keyboard when it opens
              (paired with interactive-widget=overlays-content on the
              viewport meta). KeyboardAvoidingView already handles this
              on native iOS via behavior='padding', so the web-only env
              is gated to Platform.OS === 'web'. */}
          {showAttachMenu && (
            <View style={{ backgroundColor: '#0F0F0F', borderTopWidth: 1, borderTopColor: '#1A1A1A', paddingVertical: 4 }}>
              {[
                { key: 'gif', label: 'GIF', onPress: () => { setShowAttachMenu(false); setShowGif(true); } },
                { key: 'media', label: 'Photo or video', onPress: () => { setShowAttachMenu(false); pickPhotoVideo(); } },
                { key: 'file', label: 'File', onPress: () => { setShowAttachMenu(false); pickFile(); } },
              ].map(opt => {
                const rowStyle = { paddingHorizontal: 20, paddingVertical: 13, flexDirection: 'row' as const, alignItems: 'center' as const, gap: 12 };
                const icon = <Text style={{ color: accent, fontSize: 12, fontWeight: '700', width: 34 }}>{opt.key === 'gif' ? 'GIF' : opt.key === 'media' ? '▣' : '▤'}</Text>;
                const label = <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '500' }}>{opt.label}</Text>;
                // The "File" row on web is a native <label htmlFor> pointing at the hidden
                // <input type="file"> — the browser opens the OS picker as a direct effect
                // of the click itself, not a JS-triggered .click() proxy. iOS Safari's file
                // picker will silently show every item greyed-out/unselectable if the picker
                // wasn't opened as the browser's own synchronous response to the tap; a label
                // association sidesteps that entirely (no imperative click(), nothing async
                // in between). Previously tried a ref.click() version of this that failed.
                if (opt.key === 'file' && Platform.OS === 'web') {
                  return (
                    <label key={opt.key} htmlFor="dm-file-input" onClick={() => setShowAttachMenu(false)}
                      style={{ ...rowStyle, cursor: 'pointer' } as any}>
                      {icon}{label}
                    </label>
                  );
                }
                return (
                  <TouchableOpacity key={opt.key} onPress={opt.onPress} style={rowStyle}>
                    {icon}{label}
                  </TouchableOpacity>
                );
              })}
            </View>
          )}
          {showGif && (
            <View style={{ backgroundColor: '#0F0F0F', borderTopWidth: 1, borderTopColor: '#1A1A1A', padding: 8 }}>
              <TextInput
                style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 10, paddingVertical: 8, color: '#FFFFFF', fontSize: 13, marginBottom: 8, borderRadius: 8 }}
                placeholder="Search GIFs..." placeholderTextColor="#444444"
                value={gifSearch} onChangeText={runGifSearch} autoFocus
              />
              <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                <View style={{ flexDirection: 'row', gap: 6 }}>
                  {gifs.map((gif: any) => (
                    <TouchableOpacity key={gif.id} onPress={() => sendGif(gif.url)}>
                      <Image source={{ uri: gif.preview }} style={{ width: 100, height: 75 }} resizeMode="cover" />
                    </TouchableOpacity>
                  ))}
                  {gifs.length === 0 && gifSearch.length > 0 && (
                    <Text style={{ color: '#444444', fontSize: 12, padding: 8 }}>{giphyEnabled() ? 'No GIFs found' : 'GIF search unavailable — no Giphy key set'}</Text>
                  )}
                </View>
              </ScrollView>
            </View>
          )}
          <View
            className="px-4 py-3 border-t border-[#1A1A1A]
              flex-row items-end gap-2"
            style={Platform.OS === 'web'
              ? ({ paddingBottom: 'calc(env(keyboard-inset-height, 0px) + 12px)' } as any)
              : undefined}
          >
            <TouchableOpacity
              onPress={() => { setShowGif(false); setShowAttachMenu(v => !v); }}
              disabled={sending}
              className="w-10 h-10 rounded-2xl items-center justify-center
                flex-shrink-0 border"
              style={{ backgroundColor: showAttachMenu ? accent : '#141414', borderColor: showAttachMenu ? accent : '#2A2A2A', opacity: sending ? 0.5 : 1 }}
              accessibilityLabel="Attach a GIF, photo, video, or file"
            >
              <Text style={{ fontSize: 22, color: showAttachMenu ? '#FFFFFF' : '#888888', lineHeight: 24 }}>+</Text>
            </TouchableOpacity>
            <TextInput
              className="flex-1 bg-[#141414] border border-[#2A2A2A]
                rounded-2xl px-4 py-3 text-white text-sm"
              style={{ maxHeight: 100 }}
              placeholder="Message..."
              placeholderTextColor="#444444"
              value={newMessage}
              onChangeText={setNewMessage}
              multiline
              onSubmitEditing={handleSend}
            />
            <TouchableOpacity
              className={`w-10 h-10 rounded-2xl items-center
                justify-center flex-shrink-0
                ${newMessage.trim()
                  ? 'bg-white'
                  : 'bg-[#141414] border border-[#2A2A2A]'}`}
              onPress={handleSend}
              disabled={sending || !newMessage.trim()}
            >
              {sending
                ? <ActivityIndicator size="small"
                    color={newMessage.trim() ? '#000' : '#444'} />
                : <Text style={{
                    fontSize: 16,
                    color: newMessage.trim() ? '#000000' : '#444444',
                  }}>›</Text>
              }
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
        {dragging && Platform.OS === 'web' ? (
          <View
            pointerEvents="none"
            style={{
              position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
              alignItems: 'center', justifyContent: 'center',
              backgroundColor: 'rgba(10,10,10,0.72)',
              borderWidth: 2, borderColor: accent, borderStyle: 'dashed', borderRadius: 16,
            }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '600' }}>Drop to send</Text>
            <Text style={{ color: '#888888', fontSize: 12, marginTop: 4 }}>images, videos, or documents</Text>
          </View>
        ) : null}
       </View>
      </Container>
      {Platform.OS === 'web' && (
        <input
          ref={fileInputRef}
          id="dm-file-input"
          type="file"
          // iOS Safari refuses full file-provider access (shows the picker
          // but every file greyed out / unselectable) for a file input that
          // is `display:none` — even when triggered via a native <label
          // htmlFor>. Keep it in the layout instead, hidden off-screen, so
          // WebKit treats it as a real interactive element.
          style={{ position: 'absolute', left: -9999, top: -9999, width: 1, height: 1, opacity: 0 } as any}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = '';   // allow re-picking the same file next time
            if (!file) return;
            const url = URL.createObjectURL(file);
            try { await sendAttachment(url, { mime: file.type || '', name: file.name }); }
            finally { URL.revokeObjectURL(url); }
          }}
        />
      )}
    </SafeAreaView>
  );
}
