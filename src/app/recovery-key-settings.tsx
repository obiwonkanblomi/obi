import { useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';

export default function RecoveryKeySettings() {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const [password, setPassword]         = useState('');
  const [customKey, setCustomKey]       = useState('');
  const [useCustom, setUseCustom]       = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');
  const [result, setResult]             = useState<{
    words?: string[];
    custom?: string;
  } | null>(null);

  const handleSet = async () => {
    if (!password) { setError('Current password is required'); return; }
    if (useCustom && customKey.trim().length < 8) {
      setError('Custom key must be at least 8 characters'); return;
    }
    setLoading(true);
    setError('');
    try {
      const response = await fetch(`${API_URL}/api/auth/set-recovery-key`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({
          password,
          customKey: useCustom ? customKey.trim() : undefined,
        }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.error || 'Failed to set key'); return; }
      setResult({
        words: data.recoveryWords,
        custom: data.customKey,
      });
    } catch { setError('Connection error'); }
    finally { setLoading(false); }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{
          paddingHorizontal: 16, paddingVertical: 16,
          flexDirection: 'row', alignItems: 'center', gap: 12,
          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity
            style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
            onPress={() => router.back()}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>
            Recovery Key
          </Text>
        </View>

        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ padding: 24 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
        >
          {result ? (
            /* Show the new key */
            <View style={{ gap: 16 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700' }}>
                Recovery Key Set
              </Text>
              <Text style={{ color: '#666666', fontSize: 14, lineHeight: 22 }}>
                Write this down somewhere safe. This is the last time it will be shown.
              </Text>

              <View style={{
                backgroundColor: '#141414', borderWidth: 1,
                borderColor: '#2A2A2A', borderRadius: 0, padding: 20,
              }}>
                {result.words ? (
                  <>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginBottom: 12 }}>
                      {result.words.map((word, i) => (
                        <View key={i} style={{
                          backgroundColor: '#0A0A0A', borderWidth: 1,
                          borderColor: '#3A3A3A', borderRadius: 0,
                          paddingHorizontal: 14, paddingVertical: 10,
                        }}>
                          <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', letterSpacing: 1 }}>
                            {word}
                          </Text>
                        </View>
                      ))}
                    </View>
                    <Text style={{ color: '#444444', fontSize: 12 }}>
                      {result.words.join(' - ')}
                    </Text>
                  </>
                ) : (
                  <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', letterSpacing: 1 }}>
                    {result.custom}
                  </Text>
                )}
              </View>

              <View style={{
                backgroundColor: '#1A0A0A', borderWidth: 1,
                borderColor: '#3A1A1A', borderRadius: 0, padding: 14,
                borderLeftWidth: 2, borderLeftColor: '#f87171',
              }}>
                <Text style={{ color: '#f87171', fontSize: 12, fontWeight: '700', marginBottom: 4 }}>
                  ⚠ This will never be shown again
                </Text>
                <Text style={{ color: '#888888', fontSize: 12, lineHeight: 18 }}>
                  Obi only stores a hashed version. We cannot recover or display it for you.
                </Text>
              </View>

              <TouchableOpacity
                style={{
                  backgroundColor: accent, borderRadius: 0,
                  paddingVertical: 16, alignItems: 'center', marginTop: 8,
                }}
                onPress={() => router.back()}
              >
                <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>
                  Done — I've saved it
                </Text>
              </TouchableOpacity>
            </View>
          ) : (
            /* Set key form */
            <View style={{ gap: 16 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700' }}>
                Set Recovery Key
              </Text>
              <Text style={{ color: '#666666', fontSize: 14, lineHeight: 22 }}>
                Your recovery key is the only way to reset your password
                if you get locked out. Confirm your current password to
                generate or set a new one.
              </Text>

              {/* Current password */}
              <View style={{ gap: 8 }}>
                <Text style={{
                  color: '#555555', fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: 0.8,
                }}>
                  Current Password
                </Text>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1,
                  borderColor: '#2A2A2A', borderRadius: 0,
                  flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 15 }}
                    placeholder="Your current password"
                    placeholderTextColor="#333333"
                    value={password}
                    onChangeText={t => { setPassword(t); setError(''); }}
                    secureTextEntry={!showPassword}
                  />
                  <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>{showPassword ? 'HIDE' : 'SHOW'}</Text>
                  </TouchableOpacity>
                </View>
              </View>

              {/* Custom key toggle */}
              <TouchableOpacity
                style={{
                  flexDirection: 'row', alignItems: 'flex-start', gap: 14,
                }}
                onPress={() => setUseCustom(!useCustom)}
                activeOpacity={0.8}
              >
                <View style={{
                  width: 22, height: 22, borderRadius: 0, borderWidth: 1.5,
                  borderColor: useCustom ? accent : '#333333',
                  backgroundColor: useCustom ? accent : 'transparent',
                  alignItems: 'center', justifyContent: 'center',
                  flexShrink: 0, marginTop: 1,
                }}>
                  {useCustom && (
                    <Text style={{ color: '#000000', fontSize: 13, fontWeight: '700' }}>✓</Text>
                  )}
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>
                    Use my own recovery key
                  </Text>
                  <Text style={{ color: '#666666', fontSize: 12, marginTop: 4, lineHeight: 18 }}>
                    Instead of generated words, set a passphrase you'll
                    remember. Must be at least 8 characters.
                  </Text>
                </View>
              </TouchableOpacity>

              {useCustom && (
                <View style={{ gap: 8 }}>
                  <Text style={{
                    color: '#555555', fontSize: 11,
                    textTransform: 'uppercase', letterSpacing: 0.8,
                  }}>
                    Custom Recovery Key
                  </Text>
                  <TextInput
                    style={{
                      backgroundColor: '#141414', borderWidth: 1,
                      borderColor: '#2A2A2A', borderRadius: 0,
                      paddingHorizontal: 16, paddingVertical: 16,
                      color: '#FFFFFF', fontSize: 15,
                    }}
                    placeholder="Min. 8 characters"
                    placeholderTextColor="#333333"
                    value={customKey}
                    onChangeText={t => { setCustomKey(t); setError(''); }}
                    autoCorrect={false}
                  />
                </View>
              )}

              {error ? (
                <View style={{
                  backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1,
                  borderColor: 'rgba(127,0,0,0.4)', borderRadius: 0, padding: 14,
                }}>
                  <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
                </View>
              ) : null}

              <TouchableOpacity
                style={{
                  backgroundColor: accent, borderRadius: 0,
                  paddingVertical: 16, alignItems: 'center', marginTop: 8,
                }}
                onPress={handleSet}
                disabled={loading}
              >
                {loading
                  ? <ActivityIndicator color="#000" />
                  : <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>
                      {useCustom ? 'Set Custom Key' : 'Generate Recovery Key'}
                    </Text>
                }
              </TouchableOpacity>
            </View>
          )}
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}
