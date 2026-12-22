import { useState } from 'react';
import { View, TouchableOpacity, ScrollView } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { useAccent } from '@/contexts/accent-context';

export default function RecoveryKey() {
  const { accent } = useAccent();
  const { wordsJson, userJson, accessToken, refreshToken } =
    useLocalSearchParams<{
      wordsJson: string;
      userJson: string;
      accessToken: string;
      refreshToken: string;
    }>();

  const { setAuth } = useAuthStore();
  const [confirmed, setConfirmed] = useState(false);
  const [loading, setLoading] = useState(false);

  const words: string[] = JSON.parse(wordsJson || '[]');
  const user = JSON.parse(userJson || '{}');

  const handleConfirm = async () => {
    if (!confirmed) return;
    setLoading(true);
    await setAuth(user, accessToken, refreshToken);
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1 }}
          showsVerticalScrollIndicator={false}
        >
          <View style={{
            flex: 1, paddingHorizontal: 32,
            paddingVertical: 40, justifyContent: 'center',
          }}>

            {/* Header */}
            <View style={{ marginBottom: 32 }}>
              <Text style={{
                color: '#FFFFFF', fontSize: 24,
                fontWeight: '700', marginBottom: 8,
              }}>
                Your Recovery Key
              </Text>
              <Text style={{
                color: '#666666', fontSize: 14, lineHeight: 22,
              }}>
                This is the only way to recover your account if you
                forget your password. Obi cannot recover it for you.
                Write it down somewhere safe.
              </Text>
            </View>

            {/* Key display */}
            <View style={{
              backgroundColor: '#141414', borderWidth: 1,
              borderColor: '#2A2A2A', borderRadius: 0,
              padding: 24, marginBottom: 24,
            }}>
              <Text style={{
                color: '#444444', fontSize: 11,
                textTransform: 'uppercase', letterSpacing: 1,
                marginBottom: 16,
              }}>
                Your Recovery Key
              </Text>
              <View style={{
                flexDirection: 'row', flexWrap: 'wrap', gap: 8,
              }}>
                {words.map((word, i) => (
                  <View key={i} style={{
                    backgroundColor: '#0A0A0A', borderWidth: 1,
                    borderColor: '#3A3A3A', borderRadius: 0,
                    paddingHorizontal: 14, paddingVertical: 10,
                  }}>
                    <Text style={{
                      color: '#FFFFFF', fontSize: 18,
                      fontWeight: '700', letterSpacing: 1,
                    }}>
                      {word}
                    </Text>
                  </View>
                ))}
              </View>
              <Text style={{
                color: '#444444', fontSize: 12,
                marginTop: 16, lineHeight: 18,
              }}>
                {words.join(' - ')}
              </Text>
            </View>

            {/* Warning box */}
            <View style={{
              backgroundColor: '#1A0A0A', borderWidth: 1,
              borderColor: '#3A1A1A', borderRadius: 0,
              padding: 16, marginBottom: 24,
              borderLeftWidth: 2, borderLeftColor: '#f87171',
            }}>
              <Text style={{
                color: '#f87171', fontSize: 12,
                fontWeight: '700', marginBottom: 6,
              }}>
                ⚠ This will never be shown again
              </Text>
              <Text style={{
                color: '#888888', fontSize: 12, lineHeight: 18,
              }}>
                Obi stores only a hashed version of this key.
                We cannot recover or display it for you. If you
                lose this key and forget your password, your
                account cannot be recovered.
              </Text>
            </View>

            {/* Checkbox */}
            <TouchableOpacity
              style={{
                flexDirection: 'row', alignItems: 'flex-start',
                gap: 14, marginBottom: 28,
              }}
              onPress={() => setConfirmed(!confirmed)}
              activeOpacity={0.8}
            >
              <View style={{
                width: 24, height: 24, borderRadius: 0,
                borderWidth: 1.5,
                borderColor: confirmed ? '#FFFFFF' : '#333333',
                backgroundColor: confirmed ? '#FFFFFF' : 'transparent',
                alignItems: 'center', justifyContent: 'center',
                flexShrink: 0, marginTop: 1,
              }}>
                {confirmed && (
                  <Text style={{
                    color: '#000000', fontSize: 13,
                    fontWeight: '700', lineHeight: 16,
                  }}>✓</Text>
                )}
              </View>
              <Text style={{
                color: '#CCCCCC', fontSize: 14,
                lineHeight: 22, flex: 1,
              }}>
                I have written down my recovery key and understand
                that{' '}
                <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
                  Obi cannot recover it
                </Text>
                {' '}if I lose it.
              </Text>
            </TouchableOpacity>

            {/* Continue button */}
            <TouchableOpacity
              style={{
                backgroundColor: confirmed ? accent : '#141414',
                borderRadius: 0, paddingVertical: 16,
                alignItems: 'center', borderWidth: 1,
                borderColor: confirmed ? accent : '#2A2A2A',
              }}
              onPress={handleConfirm}
              disabled={!confirmed || loading}
              activeOpacity={confirmed ? 0.8 : 1}
            >
              <Text style={{
                color: confirmed ? '#FFFFFF' : '#333333',
                fontSize: 15, fontWeight: '700',
              }}>
                {loading ? 'Entering Obi...' : 'I\'ve saved it — Enter Obi'}
              </Text>
            </TouchableOpacity>

          </View>
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}
