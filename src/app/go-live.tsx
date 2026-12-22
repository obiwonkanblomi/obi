import { useEffect, useState } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { TextInput } from '@/components/translatable-text-input';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { ObiHeader } from '@/components/obi-header';
import { api } from '@/services/api';

// "Go Live" setup — the external-encoder (Streamlabs / OBS) path.
//
// Provisions the creator's persistent ingest endpoint, shows the RTMPS server +
// stream key to paste into Streamlabs → Custom RTMP (so they can multistream to
// Twitch/YouTube + Obi at once), then "arms" a broadcast and opens the live
// viewer. The in-app one-tap (WHIP) publisher is a separate, later slice.

type Provision = Awaited<ReturnType<typeof api.live.provisionInput>>;

const VISIBILITIES: { key: string; label: string }[] = [
  { key: 'obi_only', label: 'Obi members' },
  { key: 'public', label: 'Public' },
  { key: 'followers', label: 'Followers' },
];

async function copyText(text: string): Promise<boolean> {
  try {
    if (typeof navigator !== 'undefined' && (navigator as any).clipboard) {
      await (navigator as any).clipboard.writeText(text);
      return true;
    }
  } catch {}
  return false;
}

function Field({ label, value, secret }: { label: string; value: string; secret?: boolean }) {
  const [copied, setCopied] = useState(false);
  const onCopy = async () => {
    if (await copyText(value)) { setCopied(true); setTimeout(() => setCopied(false), 1500); }
  };
  return (
    <View style={{ gap: 6 }}>
      <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>{label}</Text>
      <View style={{
        flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#141414',
        borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10,
      }}>
        <Text selectable style={{ color: '#DDDDDD', fontSize: 13, flex: 1, fontFamily: 'monospace' }} numberOfLines={1}>
          {value}
        </Text>
        <TouchableOpacity onPress={onCopy} style={{ paddingHorizontal: 10, paddingVertical: 4, backgroundColor: '#1F1F1F', borderRadius: 6 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700' }}>{copied ? 'Copied' : 'Copy'}</Text>
        </TouchableOpacity>
      </View>
      {secret ? (
        <Text style={{ color: '#555555', fontSize: 11 }}>
          Shown once — store it now. Lost it? Rotate below.
        </Text>
      ) : null}
    </View>
  );
}

export default function GoLive() {
  const { token } = useAuthStore();
  const [prov, setProv] = useState<Provision | null>(null);
  const [shownKey, setShownKey] = useState<string | null>(null); // plaintext, this session only
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [caption, setCaption] = useState('');
  const [visibility, setVisibility] = useState('obi_only');
  const [ownershipType, setOwnershipType] = useState<'original' | 'free_use'>('original');
  const [perjury, setPerjury] = useState(false);
  const [linkUrl, setLinkUrl] = useState('');
  const [linkLabel, setLinkLabel] = useState('');
  const [guestEnabled, setGuestEnabled] = useState(false);
  const [guestCode, setGuestCode] = useState('');
  const [arming, setArming] = useState(false);

  useEffect(() => {
    if (!token) return;
    let cancelled = false;
    (async () => {
      try {
        const p = await api.live.provisionInput(token);
        if (cancelled) return;
        setProv(p);
        if (p.streamKey) setShownKey(p.streamKey);
      } catch (e: any) {
        if (!cancelled) setErr(e?.message || 'Could not set up live.');
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [token]);

  const onRotate = async () => {
    if (!token) return;
    try {
      const r = await api.live.rotateKey(token);
      setShownKey(r.streamKey);
    } catch (e: any) { setErr(e?.message || 'Could not rotate key.'); }
  };

  const onGoLive = async () => {
    if (!token) return;
    if (ownershipType === 'original' && !perjury) {
      setErr('Confirm the ownership declaration to mark this Protected (or switch to Fair Use).');
      return;
    }
    setArming(true);
    try {
      const { postId } = await api.live.startBroadcast(token, {
        caption, visibility, ownershipType, linkUrl, linkLabel, guestEnabled, guestCode,
      });
      router.push(`/live/${postId}` as any);
    } catch (e: any) {
      setErr(e?.message || 'Could not start broadcast.');
      setArming(false);
    }
  };

  const goBack = () => (router.canGoBack() ? router.back() : router.replace('/(tabs)/create'));
  const server = prov?.ingest?.rtmps?.server || '—';

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ObiHeader showNotifications={false} />
        <View style={{
          paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center',
          gap: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity onPress={goBack} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Go Live</Text>
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 18 }} showsVerticalScrollIndicator={false}>
            {err ? <Text style={{ color: '#E0245E', fontSize: 13 }}>{err}</Text> : null}

            <Text style={{ color: '#AAAAAA', fontSize: 14, lineHeight: 21 }}>
              Stream from Streamlabs or OBS. Paste the server + key into{' '}
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Settings → Stream → Custom RTMP</Text>,
              then go live in your encoder. You can multistream to other platforms at the same time.
            </Text>

            <Field label="SERVER (RTMPS)" value={server} />
            {shownKey
              ? <Field label="STREAM KEY" value={shownKey} secret />
              : (
                <View style={{ gap: 6 }}>
                  <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>STREAM KEY</Text>
                  <Text style={{ color: '#555555', fontSize: 13 }}>
                    Already issued. Rotate to get a fresh key.
                  </Text>
                </View>
              )}

            <TouchableOpacity onPress={onRotate} style={{ alignSelf: 'flex-start' }}>
              <Text style={{ color: '#888888', fontSize: 13, textDecorationLine: 'underline' }}>Rotate stream key</Text>
            </TouchableOpacity>

            <View style={{ height: 1, backgroundColor: '#1A1A1A' }} />

            {/* Broadcast details */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>TITLE</Text>
              <TextInput
                value={caption}
                onChangeText={setCaption}
                placeholder="What's the stream about?"
                placeholderTextColor="#555555"
                maxLength={200}
                style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 }}
              />
            </View>

            <View style={{ gap: 8 }}>
              <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>WHO CAN WATCH</Text>
              <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap' }}>
                {VISIBILITIES.map((v) => {
                  const active = visibility === v.key;
                  return (
                    <TouchableOpacity
                      key={v.key}
                      onPress={() => setVisibility(v.key)}
                      style={{
                        paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20,
                        backgroundColor: active ? '#E0245E' : '#141414',
                      }}
                    >
                      <Text style={{ color: active ? '#FFFFFF' : '#888888', fontSize: 13, fontWeight: active ? '700' : '400' }}>
                        {v.label}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
            </View>

            {/* Ownership — Protected (certified) vs Fair Use. Protected needs
                the perjury declaration, matching how posts work. */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>OWNERSHIP</Text>
              <View style={{ flexDirection: 'row', gap: 8 }}>
                {(['original', 'free_use'] as const).map((o) => {
                  const active = ownershipType === o;
                  return (
                    <TouchableOpacity key={o} onPress={() => setOwnershipType(o)}
                      style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, backgroundColor: active ? '#E0245E' : '#141414' }}>
                      <Text style={{ color: active ? '#FFFFFF' : '#888888', fontSize: 13, fontWeight: active ? '700' : '400' }}>
                        {o === 'original' ? 'Protected' : 'Fair Use'}
                      </Text>
                    </TouchableOpacity>
                  );
                })}
              </View>
              {ownershipType === 'original' ? (
                <TouchableOpacity onPress={() => setPerjury((p) => !p)} style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, marginTop: 2 }}>
                  <View style={{ width: 18, height: 18, borderRadius: 4, borderWidth: 1, borderColor: perjury ? '#E0245E' : '#444444', backgroundColor: perjury ? '#E0245E' : 'transparent', alignItems: 'center', justifyContent: 'center', marginTop: 1 }}>
                    {perjury ? <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800' }}>✓</Text> : null}
                  </View>
                  <Text style={{ color: '#888888', fontSize: 12, lineHeight: 17, flex: 1 }}>
                    I declare, under penalty of perjury, that I own or am authorized to broadcast this content.
                  </Text>
                </TouchableOpacity>
              ) : null}
            </View>

            {/* Optional CTA link button (e.g. a donation link). */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>LINK BUTTON (OPTIONAL)</Text>
              <Text style={{ color: '#666666', fontSize: 12 }}>A tappable button on your stream — e.g. a donation link. Editable after you go live.</Text>
              <TextInput value={linkLabel} onChangeText={setLinkLabel} placeholder="Button label (e.g. Donate 💛)" placeholderTextColor="#555555" maxLength={40}
                style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 }} />
              <TextInput value={linkUrl} onChangeText={setLinkUrl} placeholder="https://…" placeholderTextColor="#555555" autoCapitalize="none" keyboardType="url"
                style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14 }} />
            </View>

            {/* Guest sharing — non-members watch with a code (no signup). Share
                the stream link + code on your other socials. */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700' }}>GUEST SHARING (OPTIONAL)</Text>
              <Text style={{ color: '#666666', fontSize: 12 }}>Let non-members watch with a code — post the stream link + code anywhere. No signup needed.</Text>
              <TouchableOpacity onPress={() => setGuestEnabled((v) => !v)} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 2 }}>
                <View style={{ width: 18, height: 18, borderRadius: 4, borderWidth: 1, borderColor: guestEnabled ? '#E0245E' : '#444444', backgroundColor: guestEnabled ? '#E0245E' : 'transparent', alignItems: 'center', justifyContent: 'center' }}>
                  {guestEnabled ? <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800' }}>✓</Text> : null}
                </View>
                <Text style={{ color: '#DDDDDD', fontSize: 13 }}>Allow guests with a code</Text>
              </TouchableOpacity>
              {guestEnabled ? (
                <TextInput value={guestCode} onChangeText={setGuestCode} placeholder="Stream code (e.g. USA250)" placeholderTextColor="#555555" autoCapitalize="characters" autoCorrect={false} maxLength={24}
                  style={{ color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 8, paddingHorizontal: 12, paddingVertical: 10, fontSize: 14, letterSpacing: 2 }} />
              ) : null}
            </View>

            <TouchableOpacity
              onPress={onGoLive}
              disabled={arming}
              style={{
                marginTop: 4, backgroundColor: arming ? '#1A1A1A' : '#E0245E',
                borderRadius: 10, paddingVertical: 14, alignItems: 'center',
              }}
            >
              {arming
                ? <ActivityIndicator color="#FFFFFF" />
                : <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '800' }}>● Go Live</Text>}
            </TouchableOpacity>
            <Text style={{ color: '#555555', fontSize: 12, textAlign: 'center' }}>
              Tap Go Live, then start streaming in Streamlabs. Your broadcast appears the moment the encoder connects.
            </Text>
          </ScrollView>
        )}
      </Container>
    </SafeAreaView>
  );
}
