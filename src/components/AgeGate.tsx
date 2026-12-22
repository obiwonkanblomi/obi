import { useEffect, useState } from 'react';
import { View, TouchableOpacity, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAccent } from '@/contexts/accent-context';

// Full-screen 18+ confirmation gate. Mounted on the welcome screen and
// any signed-out browse surface. Once the visitor confirms, the choice
// is persisted to AsyncStorage on native and localStorage on web so we
// don't ask again on the same device.
const STORAGE_KEY = 'obi_age_verified_v1';

export function AgeGate() {
  const { accent } = useAccent();
  const [needs, setNeeds] = useState<boolean | null>(null); // null = unknown yet

  useEffect(() => {
    (async () => {
      try {
        const v = await AsyncStorage.getItem(STORAGE_KEY);
        setNeeds(v !== 'true');
      } catch { setNeeds(true); }
    })();
  }, []);

  if (needs === null || needs === false) return null;

  const confirm = async () => {
    try { await AsyncStorage.setItem(STORAGE_KEY, 'true'); } catch {}
    setNeeds(false);
  };

  const decline = () => {
    // Hard exit: navigate away. On web, close or send to a benign page.
    // We can't reliably force-close a mobile app, but we can blank the
    // gate and leave them stuck on the modal so they can't proceed.
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      try { window.location.href = 'https://www.google.com'; } catch {}
    }
    // Re-show the modal — they didn't pass the gate.
    setNeeds(true);
  };

  return (
    <View
      style={{
        position: 'absolute',
        top: 0, left: 0, right: 0, bottom: 0,
        backgroundColor: 'rgba(0,0,0,0.92)',
        alignItems: 'center', justifyContent: 'center',
        padding: 24, zIndex: 9999,
      }}
    >
      <View style={{
        maxWidth: 440, width: '100%',
        backgroundColor: '#0F0F0F',
        borderWidth: 1, borderColor: '#2A2A2A',
        padding: 24, gap: 14,
      }}>
        <Text style={{ color: accent, fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>
          AGE CHECK
        </Text>
        <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700', lineHeight: 26 }}>
          You must be 18 or older to use Obi.
        </Text>
        <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
          Obi hosts user-generated broadcasts that can include mature
          content. By continuing, you confirm you are at least 18 years
          old and agree to view content in line with Obi's community
          guidelines.
        </Text>
        <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
          <TouchableOpacity
            onPress={decline}
            style={{
              flex: 1, paddingVertical: 12, alignItems: 'center',
              borderWidth: 1, borderColor: '#2A2A2A',
            }}
          >
            <Text style={{ color: '#888888', fontSize: 13, fontWeight: '600', letterSpacing: 0.5 }}>
              I'M UNDER 18
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={confirm}
            style={{
              flex: 1, paddingVertical: 12, alignItems: 'center',
              backgroundColor: accent,
            }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', letterSpacing: 0.5 }}>
              I'M 18 OR OLDER
            </Text>
          </TouchableOpacity>
        </View>
      </View>
    </View>
  );
}
