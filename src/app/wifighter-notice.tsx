// Thief-facing view of a post that was taken down by WiFighter.
// Reached from the wifighter_takedown notification. Shows the
// removed post (still hidden from every public surface) along with
// the detection metadata — which original it matched, the Hamming
// distance, the verdict — and an Appeal to Admins button that sends
// a written appeal to every admin via the internal email system.

import { useEffect, useState } from 'react';
import {
  View,
  ScrollView,
  TouchableOpacity,
  ActivityIndicator,
  TextInput,
  Alert,
} from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { Container } from '@/components/container';
import { useAuthStore } from '@/stores/auth';
import { API_URL, mediaUri } from '@/config';

type Notice = {
  post: {
    id: string;
    caption: string | null;
    media_url: string | null;
    media_type: string;
    created_at: string;
    deleted_at: string;
  };
  match: {
    original_post_id: string | null;
    distance: number | null;
    verdict: string | null;
    decided_at: string | null;
    threshold: number;
    original: {
      username: string;
      display_name: string | null;
      avatar_url: string | null;
      caption: string | null;
      media_type: string;
    } | null;
  };
};

export default function WifighterNotice() {
  const { token } = useAuthStore();
  const params = useLocalSearchParams<{ postId?: string }>();
  const postId = params.postId;

  const [loading, setLoading] = useState(true);
  const [error, setError]     = useState<string | null>(null);
  const [data, setData]       = useState<Notice | null>(null);

  const [appealOpen, setAppealOpen] = useState(false);
  const [appealText, setAppealText] = useState('');
  const [appealBusy, setAppealBusy] = useState(false);
  const [appealDone, setAppealDone] = useState(false);

  useEffect(() => {
    if (!postId) { setError('Missing post id'); setLoading(false); return; }
    (async () => {
      try {
        const r = await fetch(`${API_URL}/api/wifighter/notice/${postId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        const j = await r.json();
        if (!r.ok) { setError(j.error || 'Could not load takedown notice'); return; }
        setData(j);
      } catch {
        setError('Network error.');
      } finally {
        setLoading(false);
      }
    })();
  }, [postId, token]);

  const submitAppeal = async () => {
    const text = appealText.trim();
    if (text.length < 20) {
      Alert.alert('Too short', 'Your appeal must be at least 20 characters.');
      return;
    }
    setAppealBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/wifighter/appeal/${postId}`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ message: text }),
      });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) {
        Alert.alert('Appeal failed', j.error || 'Could not send appeal.');
        return;
      }
      setAppealDone(true);
      setAppealOpen(false);
    } catch {
      Alert.alert('Appeal failed', 'Network error.');
    } finally {
      setAppealBusy(false);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{
          paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row',
          alignItems: 'center', gap: 12,
          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity onPress={() => router.back()}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <View style={{ flex: 1 }}>
            <Text style={{ color: '#DC2626', fontSize: 11, fontWeight: '900', letterSpacing: 2 }}>
              WIFIGHTER · TAKEDOWN NOTICE
            </Text>
            <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginTop: 2 }}>
              One of your posts was removed
            </Text>
          </View>
        </View>

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        ) : error ? (
          <View style={{ flex: 1, padding: 24, alignItems: 'center', justifyContent: 'center', gap: 10 }}>
            <Text style={{ color: '#DC2626', fontSize: 14, fontWeight: '700' }}>{error}</Text>
            <Text style={{ color: '#666666', fontSize: 12, textAlign: 'center' }}>
              If you believe this is a mistake, contact support via your Obi inbox.
            </Text>
          </View>
        ) : data && (
          <ScrollView contentContainerStyle={{ padding: 16, gap: 16, paddingBottom: 40 }}>

            <View style={{
              backgroundColor: 'rgba(220,38,38,0.08)',
              borderWidth: 1, borderColor: '#7F1D1D',
              padding: 14, gap: 6,
            }}>
              <Text style={{ color: '#DC2626', fontSize: 11, fontWeight: '900', letterSpacing: 1.5 }}>
                WHY YOUR POST WAS REMOVED
              </Text>
              <Text style={{ color: '#FFFFFF', fontSize: 13, lineHeight: 19 }}>
                WiFighter detected that this post matched protected content
                {data.match.original?.username ? ` belonging to @${data.match.original.username}` : ' uploaded earlier'}.
                The original creator requested its removal.
              </Text>
              <Text style={{ color: '#888888', fontSize: 12, lineHeight: 18, marginTop: 4 }}>
                Posts are removed from the site only when their perceptual-hash similarity
                to a protected original is at or below the threshold of {data.match.threshold} bits
                (lower distance = more similar). Server-side anti-tamper re-verifies the
                match at decide-time so a client cannot fake one.
              </Text>
            </View>

            <View style={{
              backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 14, gap: 10,
            }}>
              <Text style={{ color: '#888888', fontSize: 11, fontWeight: '700', letterSpacing: 1.5 }}>
                YOUR REMOVED POST
              </Text>
              <View style={{ flexDirection: 'row', gap: 12 }}>
                {data.post.media_url ? (
                  <Image
                    source={{ uri: mediaUri(data.post.media_url) || undefined }}
                    style={{ width: 84, height: 84 }}
                    resizeMode="cover"
                  />
                ) : (
                  <View style={{ width: 84, height: 84, backgroundColor: '#141414' }} />
                )}
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 13, lineHeight: 18 }} numberOfLines={4}>
                    {data.post.caption || '(no caption)'}
                  </Text>
                  <Text style={{ color: '#666666', fontSize: 11, marginTop: 6 }}>
                    Posted {new Date(data.post.created_at).toLocaleString()}
                  </Text>
                  <Text style={{ color: '#DC2626', fontSize: 11, marginTop: 2, fontWeight: '700' }}>
                    Removed {new Date(data.post.deleted_at).toLocaleString()}
                  </Text>
                </View>
              </View>
            </View>

            {data.match.original && (
              <View style={{
                backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 14, gap: 10,
              }}>
                <Text style={{ color: '#888888', fontSize: 11, fontWeight: '700', letterSpacing: 1.5 }}>
                  MATCHED PROTECTED WORK
                </Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                  {data.match.original.avatar_url ? (
                    <Image
                      source={{ uri: mediaUri(data.match.original.avatar_url) || undefined }}
                      style={{ width: 36, height: 36, borderRadius: 18 }}
                    />
                  ) : (
                    <View style={{ width: 36, height: 36, borderRadius: 18, backgroundColor: '#141414' }} />
                  )}
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                      @{data.match.original.username}
                    </Text>
                    {data.match.original.caption ? (
                      <Text style={{ color: '#888888', fontSize: 12, marginTop: 2 }} numberOfLines={2}>
                        {data.match.original.caption}
                      </Text>
                    ) : null}
                  </View>
                </View>
              </View>
            )}

            <View style={{
              backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 14, gap: 6,
            }}>
              <Text style={{ color: '#888888', fontSize: 11, fontWeight: '700', letterSpacing: 1.5 }}>
                DETECTION
              </Text>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ color: '#CCCCCC', fontSize: 13 }}>Hamming distance</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                  {data.match.distance ?? '—'} bits
                </Text>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ color: '#CCCCCC', fontSize: 13 }}>Verdict</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                  {data.match.verdict || '—'}
                </Text>
              </View>
              <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                <Text style={{ color: '#CCCCCC', fontSize: 13 }}>Threshold</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
                  ≤ {data.match.threshold} bits
                </Text>
              </View>
              {data.match.decided_at && (
                <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
                  <Text style={{ color: '#CCCCCC', fontSize: 13 }}>Decided</Text>
                  <Text style={{ color: '#FFFFFF', fontSize: 13 }}>
                    {new Date(data.match.decided_at).toLocaleString()}
                  </Text>
                </View>
              )}
            </View>

            {!appealDone && !appealOpen && (
              <TouchableOpacity
                onPress={() => setAppealOpen(true)}
                style={{
                  paddingVertical: 14, alignItems: 'center',
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#B45309',
                }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '800', letterSpacing: 1 }}>
                  APPEAL TO ADMINS
                </Text>
                <Text style={{ color: '#888888', fontSize: 11, marginTop: 4, paddingHorizontal: 12, textAlign: 'center' }}>
                  Believe this was a mistake? Send a written appeal — every admin will receive it.
                </Text>
              </TouchableOpacity>
            )}

            {appealOpen && !appealDone && (
              <View style={{
                backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#B45309', padding: 14, gap: 10,
              }}>
                <Text style={{ color: '#B45309', fontSize: 11, fontWeight: '900', letterSpacing: 1.5 }}>
                  WRITE YOUR APPEAL
                </Text>
                <Text style={{ color: '#888888', fontSize: 12, lineHeight: 18 }}>
                  Explain why you believe the takedown was incorrect. Be specific —
                  fair-use claim, your own original work, public-domain source, etc.
                  Abuse of the appeals process can result in account action.
                </Text>
                <TextInput
                  multiline
                  value={appealText}
                  onChangeText={setAppealText}
                  placeholder="Explain why this takedown was incorrect…"
                  placeholderTextColor="#444444"
                  style={{
                    minHeight: 120,
                    backgroundColor: '#0A0A0A',
                    borderWidth: 1, borderColor: '#2A2A2A',
                    padding: 12, color: '#FFFFFF', fontSize: 13,
                    textAlignVertical: 'top',
                  }}
                />
                <View style={{ flexDirection: 'row', gap: 10 }}>
                  <TouchableOpacity
                    onPress={() => { setAppealOpen(false); setAppealText(''); }}
                    disabled={appealBusy}
                    style={{
                      flex: 1, paddingVertical: 12, alignItems: 'center',
                      borderWidth: 1, borderColor: '#2A2A2A',
                    }}
                  >
                    <Text style={{ color: '#888888', fontSize: 12, fontWeight: '700', letterSpacing: 1 }}>
                      CANCEL
                    </Text>
                  </TouchableOpacity>
                  <TouchableOpacity
                    onPress={submitAppeal}
                    disabled={appealBusy}
                    style={{
                      flex: 1, paddingVertical: 12, alignItems: 'center',
                      backgroundColor: appealBusy ? '#3A2A0A' : '#B45309',
                    }}
                  >
                    {appealBusy
                      ? <ActivityIndicator size="small" color="#FFFFFF" />
                      : <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800', letterSpacing: 1 }}>
                          SEND APPEAL
                        </Text>}
                  </TouchableOpacity>
                </View>
              </View>
            )}

            {appealDone && (
              <View style={{
                backgroundColor: 'rgba(180,83,9,0.10)', borderWidth: 1, borderColor: '#B45309',
                padding: 14,
              }}>
                <Text style={{ color: '#B45309', fontSize: 12, fontWeight: '800', letterSpacing: 1.5 }}>
                  APPEAL SENT
                </Text>
                <Text style={{ color: '#FFFFFF', fontSize: 13, lineHeight: 19, marginTop: 6 }}>
                  Every admin has received your appeal in their Obi inbox. You'll be
                  notified if the takedown is lifted.
                </Text>
              </View>
            )}

          </ScrollView>
        )}
      </Container>
    </SafeAreaView>
  );
}
