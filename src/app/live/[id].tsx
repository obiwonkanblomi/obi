import { useEffect, useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator, Platform, useWindowDimensions, TextInput } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';
import { api } from '@/services/api';
import { setInviteKey } from '@/services/invite-key';
import { LivePlayer } from '@/components/LivePlayer';
import { BroadcastPlayer } from '@/components/BroadcastPlayer';
import { LiveChat } from '@/components/LiveChat';
import { ObiHeader } from '@/components/obi-header';
import { VisibilityBadge } from '@/components/PostCard';

// Live viewer screen: the broadcast video on top, live chat + viewer count
// below. When the stream ends mid-watch, LivePlayer reports it and we swap the
// player to the VOD BroadcastPlayer (the recording handed off to Bunny) so the
// page keeps working without a reload.

export default function LiveDetail() {
  const { id, chat } = useLocalSearchParams<{ id: string; chat?: string }>();
  const { token, user, isLoading: authLoading } = useAuthStore();
  const { width: winW } = useWindowDimensions();
  const theater = Platform.OS === 'web' && winW >= 768;
  const [creator, setCreator] = useState<{ username?: string; displayName?: string } | null>(null);
  const [visibility, setVisibility] = useState<string>('');
  const [linkUrl, setLinkUrl] = useState<string | null>(null);
  const [linkLabel, setLinkLabel] = useState<string | null>(null);
  const [ownership, setOwnership] = useState<string>('original');
  const [guestEnabled, setGuestEnabled] = useState(false);
  const [guestCode, setGuestCode] = useState('');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [loading, setLoading] = useState(true);
  const [ended, setEnded] = useState(false);
  const [guest, setGuest] = useState<{ token: string; name: string } | null>(null);

  useEffect(() => {
    if (!id || authLoading) return;
    // Logged-out and no guest session yet → show the code gate (don't fetch:
    // a fresh guest has no invite key so /view would 403).
    if (!token && !guest) { setLoading(false); return; }
    let cancelled = false;
    const load = async () => {
      setLoading(true);
      try {
        // Guests read the guest-token-gated metadata endpoint; members the normal one.
        const headers: Record<string, string> = {};
        let url = `${API_URL}/api/posts/${id}/view`;
        if (guest) { url = `${API_URL}/api/live/guest/${id}/view`; headers.Authorization = `Bearer ${guest.token}`; }
        else if (token) headers.Authorization = `Bearer ${token}`;
        const res = await fetch(url, { headers });
        const data = await res.json().catch(() => ({}));
        if (!cancelled && res.ok && data.post) {
          setCreator({ username: data.post.username, displayName: data.post.display_name });
          setVisibility(data.post.visibility || '');
          setLinkUrl(data.post.live_link_url || null);
          setLinkLabel(data.post.live_link_label || null);
          setOwnership(data.post.ownership_type || 'original');
          setGuestEnabled(!!data.post.live_guest_enabled);
          setGuestCode(data.post.live_guest_code || '');
        }
      } catch (e) { console.error('Live load error:', e); }
      finally { if (!cancelled) setLoading(false); }
    };
    load();
    return () => { cancelled = true; };
  }, [id, token, authLoading, guest]);

  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/feed'));
  const who = creator?.displayName || (creator?.username ? `@${creator.username}` : 'Live');
  const isOwner = !!user && !!creator?.username && (user as any).username === creator.username;
  const isGuest = !token && !!guest;
  const showGate = !authLoading && !token && !guest;
  const goSignup = () => router.push('/(auth)/signup' as any);
  const chatOnly = chat === '1';
  const popOutChat = () => {
    if (typeof window !== 'undefined') {
      window.open(`/live/${id}?chat=1`, `obi-live-chat-${id}`, 'width=380,height=680,menubar=no,toolbar=no,location=no');
    }
  };

  // Pop-out mode (?chat=1): just the live chat, sized for a small side window so
  // the host can watch comments without their own stream on screen.
  if (chatOnly) {
    return (
      <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>💬 Live chat</Text>
          <View style={{ flex: 1 }} />
          <Text style={{ color: '#555555', fontSize: 12 }} numberOfLines={1}>{who}</Text>
        </View>
        <LiveChat postId={String(id)} canChat={!!user} guestToken={guest?.token} />
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      {/* Constrain the header to the player width so its icons line up with the
          stream instead of hugging the browser edges (desktop). No-op on mobile,
          where the screen is already narrower than the cap. */}
      <View style={{ width: '100%', maxWidth: 1280, alignSelf: 'center' }}>
        <ObiHeader showNotifications={true} />
      </View>

      <View style={{
        width: '100%', maxWidth: 1280, alignSelf: 'center',
        paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center',
        gap: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
      }}>
        <TouchableOpacity onPress={goBack} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
        </TouchableOpacity>
        <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700', flexShrink: 1 }} numberOfLines={1}>{who}</Text>
        {visibility ? <VisibilityBadge visibility={visibility} /> : null}
        <View style={{ flex: 1 }} />
        {isOwner && Platform.OS === 'web' ? (
          <TouchableOpacity onPress={popOutChat} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
            <Text style={{ color: '#AAAAAA', fontSize: 13, fontWeight: '700' }}>⧉ Pop out chat</Text>
          </TouchableOpacity>
        ) : null}
        {isOwner ? (
          <TouchableOpacity onPress={() => setSettingsOpen(true)} style={{ paddingHorizontal: 8, paddingVertical: 4 }}>
            <Text style={{ color: '#AAAAAA', fontSize: 13, fontWeight: '700' }}>⚙ Stream settings</Text>
          </TouchableOpacity>
        ) : null}
        {!user ? (
          <TouchableOpacity onPress={goSignup} style={{ paddingHorizontal: 12, paddingVertical: 6, backgroundColor: '#E0245E', borderRadius: 8 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '800' }}>Sign Up</Text>
          </TouchableOpacity>
        ) : null}
      </View>

      {showGate ? (
        <GuestGate postId={String(id)} onJoined={(g) => setGuest(g)} onSignup={goSignup} />
      ) : loading ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
      ) : (
        <View style={{ flex: 1, width: '100%' }}>
          {ended ? (
            <View style={{ width: '100%', maxWidth: 1280, alignSelf: 'center' }}>
              <BroadcastPlayer postId={String(id)} token={token || undefined} />
            </View>
          ) : (
            // Wide desktop: "theater" — height bounded to the viewport, video
            // object-fit:contain so the whole frame shows and re-fits on resize.
            // Narrow (mobile/PWA): natural 16:9 so the video sits snug at the top
            // with no big letterbox bars, leaving room for the chat below.
            <View style={{
              width: '100%', maxWidth: 1280, alignSelf: 'center', backgroundColor: '#000',
              alignItems: 'center', justifyContent: 'center',
              ...(theater ? ({ height: '64vh' } as any) : { aspectRatio: 16 / 9 }),
            }}>
              <LivePlayer fill postId={String(id)} token={token || undefined} guestToken={guest?.token} handle={creator?.username}
                ownership={ownership} linkUrl={linkUrl} linkLabel={linkLabel} onEnded={() => setEnded(true)} />
            </View>
          )}

          {/* Chat below, same max width, fills the rest. */}
          <View style={{ flex: 1, width: '100%', maxWidth: 1280, alignSelf: 'center' }}>
            {isGuest ? (
              <LiveChat postId={String(id)} guestToken={guest?.token} canChat />
            ) : (
              <LiveChat postId={String(id)} canChat={!!user} />
            )}
          </View>
        </View>
      )}

      {settingsOpen ? (
        <LiveSettingsSheet
          postId={String(id)}
          token={token || undefined}
          initial={{ linkLabel, linkUrl, ownership, guestEnabled, guestCode }}
          onClose={() => setSettingsOpen(false)}
          onSaved={(v) => { setLinkLabel(v.linkLabel); setLinkUrl(v.linkUrl); setOwnership(v.ownership); setGuestEnabled(v.guestEnabled); setGuestCode(v.guestCode); }}
        />
      ) : null}
    </SafeAreaView>
  );
}

// Creator's live settings sheet — edit the link button + ownership badge before
// or during the stream (e.g. paste a donation link once you're on air).
function LiveSettingsSheet({ postId, token, initial, onClose, onSaved }: {
  postId: string; token?: string;
  initial: { linkLabel: string | null; linkUrl: string | null; ownership: string; guestEnabled: boolean; guestCode: string };
  onClose: () => void;
  onSaved: (v: { linkLabel: string | null; linkUrl: string | null; ownership: string; guestEnabled: boolean; guestCode: string }) => void;
}) {
  const [label, setLabel] = useState(initial.linkLabel || '');
  const [url, setUrl] = useState(initial.linkUrl || '');
  const [ownership, setOwnership] = useState(initial.ownership || 'original');
  const [gEnabled, setGEnabled] = useState(!!initial.guestEnabled);
  const [gCode, setGCode] = useState(initial.guestCode || '');
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [copied, setCopied] = useState('');

  const shareLink = (typeof window !== 'undefined' ? window.location.origin : 'https://obi.lat') + '/live/' + postId;
  const copy = async (what: string, text: string) => {
    try {
      if (typeof navigator !== 'undefined' && (navigator as any).clipboard) {
        await (navigator as any).clipboard.writeText(text); setCopied(what); setTimeout(() => setCopied(''), 1500);
      }
    } catch {}
  };

  const save = async () => {
    if (!token) return;
    setSaving(true); setErr(null);
    try {
      await api.live.updateSettings(token, postId, {
        linkUrl: url.trim(), linkLabel: label.trim(), ownershipType: ownership as 'original' | 'free_use',
        guestEnabled: gEnabled, guestCode: gCode.trim(),
      });
      onSaved({ linkLabel: label.trim() || null, linkUrl: url.trim() || null, ownership, guestEnabled: gEnabled, guestCode: gCode.trim() });
      onClose();
    } catch (e: any) { setErr(e?.message || 'Could not save'); setSaving(false); }
  };

  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 200, justifyContent: 'center', alignItems: 'center' }}>
      <TouchableOpacity activeOpacity={1} onPress={onClose} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }} />
      <View style={{ width: '92%', maxWidth: 440, backgroundColor: '#121212', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 14, padding: 18, gap: 14 }}>
        <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '800' }}>Stream settings</Text>

        <View style={{ gap: 6 }}>
          <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>LINK BUTTON</Text>
          <TextInput value={label} onChangeText={setLabel} placeholder="Label (e.g. Donate 💛)" placeholderTextColor="#555555" maxLength={40}
            style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 }} />
          <TextInput value={url} onChangeText={setUrl} placeholder="https://…" placeholderTextColor="#555555" autoCapitalize="none" keyboardType="url"
            style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 }} />
          <Text style={{ color: '#555555', fontSize: 11 }}>Leave the URL blank to remove the button.</Text>
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>OWNERSHIP</Text>
          <View style={{ flexDirection: 'row', gap: 8 }}>
            {(['original', 'free_use'] as const).map((o) => {
              const active = ownership === o;
              return (
                <TouchableOpacity key={o} onPress={() => setOwnership(o)}
                  style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, backgroundColor: active ? '#E0245E' : '#141414' }}>
                  <Text style={{ color: active ? '#FFFFFF' : '#888888', fontSize: 13, fontWeight: active ? '700' : '400' }}>{o === 'original' ? 'Protected' : 'Fair Use'}</Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </View>

        <View style={{ gap: 6 }}>
          <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>GUEST SHARING</Text>
          <TouchableOpacity onPress={() => setGEnabled((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <View style={{ width: 18, height: 18, borderRadius: 4, borderWidth: 1, borderColor: gEnabled ? '#E0245E' : '#444444', backgroundColor: gEnabled ? '#E0245E' : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
              {gEnabled ? <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800' }}>✓</Text> : null}
            </View>
            <Text style={{ color: '#DDDDDD', fontSize: 13 }}>Let non-members watch with a code</Text>
          </TouchableOpacity>
          {gEnabled ? (
            <>
              <TextInput value={gCode} onChangeText={setGCode} placeholder="Stream code (e.g. USA250)" placeholderTextColor="#555555" autoCapitalize="characters" autoCorrect={false} maxLength={24}
                style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, letterSpacing: 2 }} />
              <View style={{ backgroundColor: '#0E0E0E', borderRadius: 8, padding: 10, gap: 8 }}>
                <Text style={{ color: '#666666', fontSize: 11 }}>Share these — Save first to activate the code:</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text numberOfLines={1} style={{ color: '#9CC7FF', fontSize: 12, flex: 1 }}>{shareLink}</Text>
                  <TouchableOpacity onPress={() => copy('link', shareLink)} style={{ paddingHorizontal: 10, paddingVertical: 4, backgroundColor: '#1F1F1F', borderRadius: 6 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>{copied === 'link' ? 'Copied' : 'Copy'}</Text>
                  </TouchableOpacity>
                </View>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '800', letterSpacing: 2, flex: 1 }}>{gCode.trim().toUpperCase() || '—'}</Text>
                  <TouchableOpacity onPress={() => copy('code', gCode.trim().toUpperCase())} style={{ paddingHorizontal: 10, paddingVertical: 4, backgroundColor: '#1F1F1F', borderRadius: 6 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>{copied === 'code' ? 'Copied' : 'Copy'}</Text>
                  </TouchableOpacity>
                </View>
              </View>
            </>
          ) : null}
        </View>

        {err ? <Text style={{ color: '#E0245E', fontSize: 12 }}>{err}</Text> : null}

        <View style={{ flexDirection: 'row', justifyContent: 'flex-end', gap: 10, marginTop: 4 }}>
          <TouchableOpacity onPress={onClose} style={{ paddingHorizontal: 14, paddingVertical: 10 }}>
            <Text style={{ color: '#888888', fontSize: 14, fontWeight: '700' }}>Cancel</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={save} disabled={saving} style={{ paddingHorizontal: 18, paddingVertical: 10, borderRadius: 8, backgroundColor: saving ? '#1E1E1E' : '#E0245E' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>{saving ? 'Saving…' : 'Save'}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}

// Guest gate — a non-member enters the host's per-stream code to watch (no
// account). On success we seed the site invite key (so a later signup needs no
// second code), then hand the guest session up to the live page.
function GuestGate({ postId, onJoined, onSignup }: {
  postId: string; onJoined: (g: { token: string; name: string }) => void; onSignup: () => void;
}) {
  const [code, setCode] = useState('');
  const [joining, setJoining] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const join = async () => {
    if (!code.trim() || joining) return;
    setJoining(true); setErr(null);
    try {
      const r = await api.live.guestPass(postId, code.trim());
      await setInviteKey(r.inviteKey);   // seed → guest signup needs no 2nd code
      onJoined({ token: r.token, name: r.name });
    } catch (e: any) { setErr(e?.message || 'Could not join'); setJoining(false); }
  };
  return (
    <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
      <View style={{ width: '100%', maxWidth: 400, gap: 14 }}>
        <Text style={{ color: '#E0245E', fontSize: 11, fontWeight: '800', letterSpacing: 2 }}>LIVE · GUEST ACCESS</Text>
        <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '800' }}>Enter the stream code</Text>
        <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
          This is a shared live stream. Enter the code the host gave you — no account needed to watch.
        </Text>
        <TextInput value={code} onChangeText={setCode} onSubmitEditing={join}
          placeholder="Stream code (e.g. USA250)" placeholderTextColor="#555555"
          autoCapitalize="characters" autoCorrect={false} maxLength={24} returnKeyType="go"
          style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: err ? '#5A1A1A' : '#222222', color: '#FFFFFF', paddingHorizontal: 14, paddingVertical: 12, fontSize: 16, letterSpacing: 2 }} />
        {err ? <Text style={{ color: '#B04A4A', fontSize: 12, fontWeight: '600' }}>{err}</Text> : null}
        <TouchableOpacity onPress={join} disabled={joining || !code.trim()}
          style={{ paddingVertical: 14, alignItems: 'center', borderRadius: 8, backgroundColor: joining || !code.trim() ? '#1A1A1A' : '#E0245E' }}>
          <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800' }}>{joining ? 'Joining…' : 'Watch stream'}</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={onSignup} style={{ alignItems: 'center', paddingVertical: 8 }}>
          <Text style={{ color: '#888888', fontSize: 13 }}>Want your own channel? <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Sign up for Obi</Text></Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}
