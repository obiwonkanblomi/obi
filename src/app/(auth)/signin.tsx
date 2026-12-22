import { LOGO_URI } from '@/assets/logoData';
import { useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { LanguageToggle } from '@/components/language-toggle';

export default function Signin() {
  const { accent } = useAccent();
  const { setAuth } = useAuthStore();
  const [email, setEmail]               = useState('');
  const [password, setPassword]         = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');
  // Admin accounts must present their Recovery Key on every signin.
  // We don't ask for it upfront — instead the server returns a 401
  // with code 'recovery_key_required' when the password is correct
  // and the account is admin, which unlocks the field below.
  const [recoveryKey, setRecoveryKey]   = useState('');
  const [recoveryRequired, setRecoveryRequired] = useState(false);

  const handleSignin = async () => {
    setError('');
    if (!email.trim() || !password) {
      setError('Please enter your email and password');
      return;
    }
    if (recoveryRequired && !recoveryKey.trim()) {
      setError('Please enter your Recovery Key');
      return;
    }
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/auth/signin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: email.trim(),
          password,
          ...(recoveryRequired ? { recoveryKey: recoveryKey.trim() } : {}),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        if (data.code === 'recovery_key_required') {
          // Password was accepted — second-factor step. Reveal the
          // field and prompt the user. Don't render an error banner;
          // the field's helper text explains.
          setRecoveryRequired(true);
          setError('');
          return;
        }
        if (data.code === 'recovery_key_invalid') {
          // Keep the field visible but clear what they typed so the
          // re-entry is obvious.
          setRecoveryKey('');
          setError(data.error || 'Invalid recovery key');
          return;
        }
        setError(data.error || 'Sign in failed');
        return;
      }
      await setAuth(data.user, data.accessToken, data.refreshToken);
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
          <View style={{ flex: 1, paddingHorizontal: 32, justifyContent: 'center', paddingVertical: 40 }}>

            <TouchableOpacity style={{ marginBottom: 40 }} onPress={() => router.back()}>
              <Text style={{ color: '#444444', fontSize: 13 }}>← Back</Text>
            </TouchableOpacity>

            <View style={{ alignItems: 'center', marginBottom: 48 }}>
              <Image source={{ uri: LOGO_URI }} style={{ width: 120, height: 48 }} resizeMode="contain" />
              <Text style={{ color: '#FFFFFF', fontSize: 24, fontWeight: '700', marginTop: 24 }}>
                Welcome back
              </Text>
              <Text style={{ color: '#555555', fontSize: 14, marginTop: 6 }}>
                Sign in to your account
              </Text>
            </View>

            <View style={{ gap: 16 }}>
              <View style={{ gap: 8 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  Email or Obi Email
                </Text>
                <TextInput
                  style={{
                    backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                    borderRadius: 0, paddingHorizontal: 16, paddingVertical: 16,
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

              <View style={{ gap: 8 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  Password
                </Text>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: 0, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 15 }}
                    placeholder="Your password"
                    placeholderTextColor="#333333"
                    value={password}
                    onChangeText={t => { setPassword(t); setError(''); }}
                    secureTextEntry={!showPassword}
                    onSubmitEditing={handleSignin}
                  />
                  <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>{showPassword ? 'HIDE' : 'SHOW'}</Text>
                  </TouchableOpacity>
                </View>
              </View>

              {/* Recovery Key field — only shown after the server
                  responds with code 'recovery_key_required'. Admin
                  accounts must clear this gate on every sign-in. */}
              {recoveryRequired && (
                <View style={{ gap: 8 }}>
                  <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                    Recovery Key
                  </Text>
                  <TextInput
                    style={{
                      backgroundColor: '#141414', borderWidth: 1, borderColor: accent,
                      borderRadius: 0, paddingHorizontal: 16, paddingVertical: 16,
                      color: '#FFFFFF', fontSize: 15,
                      fontFamily: 'ui-monospace', letterSpacing: 1,
                    }}
                    placeholder="ALPHA-CRANE-FROST-GUIDE-4821"
                    placeholderTextColor="#333333"
                    value={recoveryKey}
                    onChangeText={t => { setRecoveryKey(t); setError(''); }}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    autoComplete="off"
                    spellCheck={false}
                    onSubmitEditing={handleSignin}
                  />
                  <Text style={{ color: '#666666', fontSize: 12, lineHeight: 17 }}>
                    The key from when you set up this account — four words + a four-digit
                    number, e.g. {'\n'}ALPHA-CRANE-FROST-GUIDE-4821. Dashes or spaces both
                    work, and capitalization doesn't matter.
                  </Text>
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
                  paddingVertical: 18, alignItems: 'center', marginTop: 8,
                }}
                onPress={handleSignin}
                disabled={loading}
              >
                {loading
                  ? <ActivityIndicator color="#000" />
                  : <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Sign In</Text>
                }
              </TouchableOpacity>
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 6, marginTop: 32 }}>
              <Text style={{ color: '#555555', fontSize: 14 }}>Don't have an account?</Text>
              <TouchableOpacity onPress={() => router.replace('/(auth)/signup')}>
                <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>Create one</Text>
              </TouchableOpacity>
            </View>

            <TouchableOpacity
              style={{ alignItems: 'center', marginTop: 16 }}
              onPress={() => router.push('/(auth)/recover' as any)}
            >
              <Text style={{ color: '#444444', fontSize: 13 }}>
                Forgot password? Use recovery key
              </Text>
            </TouchableOpacity>

          </View>
        </ScrollView>
      </Container>
      <LanguageToggle />
    </SafeAreaView>
  );
}
