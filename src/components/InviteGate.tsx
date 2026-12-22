import { useEffect, useState } from 'react';
import { View, TouchableOpacity, Animated } from 'react-native';
import { usePathname } from 'expo-router';
import { Text } from '@/components/translatable-text';
import { TextInput } from '@/components/translatable-text-input';
import { useAccent } from '@/contexts/accent-context';
import { getInviteKey, loadInviteKey, setInviteKey } from '@/services/invite-key';

// Soft-launch invitation gate. Full-screen overlay mounted in the root
// layout so it covers every route — welcome, signin, public-feed, deep
// links, everything. Once a visitor passes once, the entered key is
// persisted via the invite-key service (AsyncStorage on native,
// localStorage on web) and attached to every API request as the
// X-Invite-Key header by the patched fetch — that's what makes hard
// enforcement on the backend possible.
//
// The input accepts up to 30 characters even though the real key is
// much shorter — keeps the actual length out of band so bots/bad
// actors can't infer it from the field's maxLength.
const VALID_KEY = '42069';

export function InviteGate() {
  const { accent } = useAccent();
  const [needs, setNeeds] = useState<boolean | null>(null);
  const [value, setValue] = useState('');
  const [error, setError] = useState(false);
  const shake = useState(new Animated.Value(0))[0];
  const pathname = usePathname();

  useEffect(() => {
    (async () => {
      // The root layout already calls loadInviteKey() at boot, but the
      // gate may mount before that resolves on a cold start. Awaiting
      // again here is cheap (AsyncStorage hit) and idempotent. Re-checked on
      // navigation so a key seeded mid-session (e.g. by a live guest pass)
      // dismisses the wall the moment they head to signup.
      await loadInviteKey();
      setNeeds(getInviteKey() !== VALID_KEY);
    })();
  }, [pathname]);

  // The live route self-gates: a shared-stream guest enters a PER-STREAM code
  // there (and on success is seeded with the site key), so the soft-launch wall
  // must stand down on /live/* — otherwise a guest could never reach the stream.
  if (pathname && pathname.startsWith('/live/')) return null;
  if (needs === null || needs === false) return null;

  const submit = async () => {
    if (value.trim() === VALID_KEY) {
      await setInviteKey(VALID_KEY);
      setNeeds(false);
      return;
    }
    setError(true);
    setValue('');
    Animated.sequence([
      Animated.timing(shake, { toValue: 8, duration: 50, useNativeDriver: true }),
      Animated.timing(shake, { toValue: -8, duration: 50, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 6, duration: 50, useNativeDriver: true }),
      Animated.timing(shake, { toValue: -6, duration: 50, useNativeDriver: true }),
      Animated.timing(shake, { toValue: 0, duration: 50, useNativeDriver: true }),
    ]).start();
  };

  return (
    <View
      style={{
        position: 'absolute',
        top: 0, left: 0, right: 0, bottom: 0,
        backgroundColor: 'rgba(0,0,0,0.96)',
        alignItems: 'center', justifyContent: 'center',
        padding: 24, zIndex: 10000,
      }}
    >
      <Animated.View style={{
        maxWidth: 440, width: '100%',
        backgroundColor: '#0F0F0F',
        borderWidth: 1, borderColor: error ? '#5A1A1A' : '#2A2A2A',
        padding: 24, gap: 14,
        transform: [{ translateX: shake }],
      }}>
        <Text style={{ color: accent, fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>
          INVITE ONLY
        </Text>
        <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700', lineHeight: 26 }}>
          Obi is in soft launch.
        </Text>
        <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
          Enter your invitation key to continue. If you don't have one,
          you'll need to wait until we open more widely.
        </Text>

        <TextInput
          value={value}
          onChangeText={(t) => { setValue(t); if (error) setError(false); }}
          onSubmitEditing={submit}
          placeholder="Invitation key"
          placeholderTextColor="#3A3A3A"
          autoCapitalize="none"
          autoCorrect={false}
          secureTextEntry
          maxLength={30}
          returnKeyType="go"
          style={{
            marginTop: 4,
            backgroundColor: '#0A0A0A',
            borderWidth: 1,
            borderColor: error ? '#5A1A1A' : '#222222',
            color: '#FFFFFF',
            paddingHorizontal: 14,
            paddingVertical: 12,
            fontSize: 15,
            letterSpacing: 2,
          }}
        />

        {error && (
          <Text style={{ color: '#B04A4A', fontSize: 12, fontWeight: '600' }}>
            Invalid key. Try again.
          </Text>
        )}

        <TouchableOpacity
          onPress={submit}
          disabled={value.length === 0}
          style={{
            marginTop: 4,
            paddingVertical: 14, alignItems: 'center',
            backgroundColor: value.length === 0 ? '#1A1A1A' : accent,
          }}
          activeOpacity={0.8}
        >
          <Text style={{
            color: value.length === 0 ? '#444444' : '#FFFFFF',
            fontSize: 13, fontWeight: '700', letterSpacing: 0.5,
          }}>
            ENTER
          </Text>
        </TouchableOpacity>
      </Animated.View>
    </View>
  );
}
