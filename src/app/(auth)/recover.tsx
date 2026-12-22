import { useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { Container } from '@/components/container';
import { RecoveryKeyInput } from '@/components/recovery-key-input';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';

type Step = 'verify' | 'reset' | 'done';

export default function Recover() {
  const { accent } = useAccent();
  const [step, setStep]               = useState<Step>('verify');
  const [email, setEmail]             = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading]         = useState(false);
  const [error, setError]             = useState('');

  const handleRecover = async () => {
    setError('');
    if (!email.trim()) { setError('Email is required'); return; }
    if (!recoveryKey.trim()) { setError('Recovery key is required'); return; }
    if (!newPassword || newPassword.length < 8) {
      setError('New password must be at least 8 characters'); return;
    }

    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/auth/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          recoveryKey: recoveryKey.trim(),
          newPassword,
        }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.error || 'Recovery failed'); return; }
      setStep('done');
    } catch {
      setError('Connection error. Is the server running?');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ScrollView
          style={{ flex: 1 }}
          contentContainerStyle={{ flexGrow: 1 }}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
        >
          <View style={{
            flex: 1, paddingHorizontal: 32,
            justifyContent: 'center', paddingVertical: 40,
          }}>

            <TouchableOpacity
              style={{ marginBottom: 40 }}
              onPress={() => router.back()}
            >
              <Text style={{ color: '#444444', fontSize: 13 }}>← Back</Text>
            </TouchableOpacity>

            {step === 'done' ? (
              <View style={{ alignItems: 'center', gap: 16 }}>
                <Text style={{ fontSize: 32 }}>✓</Text>
                <Text style={{
                  color: '#FFFFFF', fontSize: 22,
                  fontWeight: '700', textAlign: 'center',
                }}>
                  Password reset
                </Text>
                <Text style={{
                  color: '#666666', fontSize: 14,
                  textAlign: 'center', lineHeight: 22,
                }}>
                  Your password has been updated. All existing
                  sessions have been signed out for security.
                </Text>
                <TouchableOpacity
                  style={{
                    backgroundColor: accent, borderRadius: 0,
                    paddingVertical: 16, paddingHorizontal: 32,
                    alignItems: 'center', marginTop: 16, width: '100%',
                  }}
                  onPress={() => router.replace('/(auth)/signin')}
                >
                  <Text style={{
                    color: '#FFFFFF', fontSize: 15, fontWeight: '700',
                  }}>
                    Sign In
                  </Text>
                </TouchableOpacity>
              </View>
            ) : (
              <>
                <View style={{ marginBottom: 40 }}>
                  <Text style={{
                    color: '#FFFFFF', fontSize: 24,
                    fontWeight: '700', marginBottom: 8,
                  }}>
                    Recover Account
                  </Text>
                  <Text style={{
                    color: '#555555', fontSize: 14, lineHeight: 22,
                  }}>
                    Enter your email, recovery key, and a new password.
                    Your recovery key is the 4 words + number you wrote
                    down when you created your account.
                  </Text>
                </View>

                <View style={{ gap: 16 }}>
                  {/* Email */}
                  <View style={{ gap: 8 }}>
                    <Text style={{
                      color: '#555555', fontSize: 11,
                      textTransform: 'uppercase', letterSpacing: 0.8,
                    }}>
                      Email or Obi Email
                    </Text>
                    <TextInput
                      style={{
                        backgroundColor: '#141414', borderWidth: 1,
                        borderColor: '#2A2A2A', borderRadius: 0,
                        paddingHorizontal: 16, paddingVertical: 16,
                        color: '#FFFFFF', fontSize: 15,
                      }}
                      placeholder="you@obi.lat"
                      placeholderTextColor="#333333"
                      value={email}
                      onChangeText={t => { setEmail(t); setError(''); }}
                      keyboardType="email-address"
                      autoCapitalize="none"
                      autoCorrect={false}
                    />
                  </View>

                  {/* Recovery key */}
                  <View style={{ gap: 8 }}>
                    <Text style={{
                      color: '#555555', fontSize: 11,
                      textTransform: 'uppercase', letterSpacing: 0.8,
                    }}>
                      Recovery Key
                    </Text>
                    <RecoveryKeyInput
                      value={recoveryKey}
                      onChange={v => { setRecoveryKey(v); setError(''); }}
                    />
                  </View>

                  {/* New password */}
                  <View style={{ gap: 8 }}>
                    <Text style={{
                      color: '#555555', fontSize: 11,
                      textTransform: 'uppercase', letterSpacing: 0.8,
                    }}>
                      New Password
                    </Text>
                    <View style={{
                      backgroundColor: '#141414', borderWidth: 1,
                      borderColor: '#2A2A2A', borderRadius: 0,
                      flexDirection: 'row', alignItems: 'center',
                      paddingHorizontal: 16,
                    }}>
                      <TextInput
                        style={{
                          flex: 1, paddingVertical: 16,
                          color: '#FFFFFF', fontSize: 15,
                        }}
                        placeholder="Min. 8 characters"
                        placeholderTextColor="#333333"
                        value={newPassword}
                        onChangeText={t => { setNewPassword(t); setError(''); }}
                        secureTextEntry={!showPassword}
                      />
                      <TouchableOpacity
                        onPress={() => setShowPassword(!showPassword)}
                      >
                        <Text style={{ fontSize: 18 }}>
                          {showPassword ? 'HIDE' : 'SHOW'}
                        </Text>
                      </TouchableOpacity>
                    </View>
                  </View>

                  {error ? (
                    <View style={{
                      backgroundColor: 'rgba(127,0,0,0.2)',
                      borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)',
                      borderRadius: 0, padding: 14,
                    }}>
                      <Text style={{ color: '#f87171', fontSize: 13 }}>
                        {error}
                      </Text>
                    </View>
                  ) : null}

                  <TouchableOpacity
                    style={{
                      backgroundColor: accent, borderRadius: 0,
                      paddingVertical: 18, alignItems: 'center',
                      marginTop: 8,
                    }}
                    onPress={handleRecover}
                    disabled={loading}
                  >
                    {loading
                      ? <ActivityIndicator color="#000" />
                      : <Text style={{
                          color: '#000000', fontSize: 16,
                          fontWeight: '700',
                        }}>
                          Reset Password
                        </Text>
                    }
                  </TouchableOpacity>
                </View>
              </>
            )}

          </View>
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}
