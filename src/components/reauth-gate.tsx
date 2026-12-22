import { useState } from 'react';
import { View, TouchableOpacity, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { useAuthStore } from '@/stores/auth';
import { api } from '@/services/api';
import { useAccent } from '@/contexts/accent-context';
import { useUiLanguage } from '@/lib/i18n';

interface ReauthGateProps {
  onVerified: () => void;
  onCancel: () => void;
}

export function ReauthGate({ onVerified, onCancel }: ReauthGateProps) {
  useUiLanguage();
  const [password, setPassword]         = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');
  const { accent } = useAccent();
  const { token, user } = useAuthStore();

  const handleVerify = async () => {
    if (!password) { setError('Please enter your password'); return; }
    setLoading(true);
    setError('');
    try {
      await api.verifyPassword(password, token!);
      onVerified();
    } catch (err: any) {
      setError(err.message || 'Incorrect password');
    } finally {
      setLoading(false);
    }
  };

  return (
    <View style={{
      flex: 1, backgroundColor: '#0A0A0A',
      alignItems: 'center', justifyContent: 'center',
      paddingHorizontal: 32,
    }}>
      <View style={{ width: '100%', maxWidth: 380, gap: 24 }}>

        {/* Header */}
        <View style={{ alignItems: 'center', gap: 12 }}>
          <View style={{
            width: 64, height: 64, borderRadius: 0,
            backgroundColor: '#141414', borderWidth: 1,
            borderColor: '#2A2A2A', alignItems: 'center',
            justifyContent: 'center',
          }}>
            <Text style={{ fontSize: 26, color: '#FFFFFF' }}>▤</Text>
          </View>
          <View style={{ alignItems: 'center', gap: 4 }}>
            <Text style={{
              color: '#FFFFFF', fontSize: 20, fontWeight: '700',
            }}>
              Verify Identity
            </Text>
            <Text style={{
              color: '#666666', fontSize: 14,
              textAlign: 'center', lineHeight: 20,
            }}>
              Enter your password to access your{'\n'}Digital Data Card
            </Text>
          </View>
          <View style={{
            backgroundColor: '#141414', borderWidth: 1,
            borderColor: '#2A2A2A', borderRadius: 0,
            paddingHorizontal: 12, paddingVertical: 4,
          }}>
            <Text style={{ color: '#FFFFFF', fontSize: 12 }}>
              @{user?.username}
            </Text>
          </View>
        </View>

        {/* Input */}
        <View>
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            backgroundColor: '#141414', borderWidth: 1,
            borderColor: '#2A2A2A', borderRadius: 0,
            paddingHorizontal: 16,
          }}>
            <TextInput
              style={{
                flex: 1, paddingVertical: 16,
                color: '#FFFFFF', fontSize: 15,
              }}
              placeholder="Enter your password"
              placeholderTextColor="#333333"
              value={password}
              onChangeText={t => { setPassword(t); setError(''); }}
              secureTextEntry={!showPassword}
              autoFocus
              onSubmitEditing={handleVerify}
            />
            <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
              <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>
                {showPassword ? 'HIDE' : 'SHOW'}
              </Text>
            </TouchableOpacity>
          </View>
          {error ? (
            <Text style={{
              color: '#f87171', fontSize: 12, marginTop: 8,
            }}>
              {error}
            </Text>
          ) : null}
        </View>

        {/* Buttons */}
        <View style={{ gap: 12 }}>
          <TouchableOpacity
            style={{
              backgroundColor: accent, borderRadius: 0,
              paddingVertical: 16, alignItems: 'center',
            }}
            onPress={handleVerify}
            disabled={loading}
          >
            {loading
              ? <ActivityIndicator color="#FFFFFF" />
              : <Text style={{
                  color: '#FFFFFF', fontWeight: '700', fontSize: 16,
                }}>
                  Verify & Continue
                </Text>
            }
          </TouchableOpacity>

          <TouchableOpacity
            style={{
              borderWidth: 1, borderColor: '#2A2A2A',
              borderRadius: 0, paddingVertical: 16,
              alignItems: 'center',
            }}
            onPress={onCancel}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 16 }}>
              Cancel
            </Text>
          </TouchableOpacity>
        </View>

        {/* Info */}
        <View style={{
          backgroundColor: '#141414', borderRadius: 0,
          padding: 16, borderWidth: 1, borderColor: '#2A2A2A',
          borderLeftWidth: 2, borderLeftColor: '#FFFFFF',
        }}>
          <Text style={{
            color: '#FFFFFF', fontSize: 12,
            fontWeight: '700', marginBottom: 4,
          }}>
            ▤ Why do we ask this?
          </Text>
          <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18 }}>
            Your Digital Data Card contains legal ownership
            certificates. We verify your identity every time
            it's accessed to protect your rights.
          </Text>
        </View>

      </View>
    </View>
  );
}
