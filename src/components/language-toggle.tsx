// Reusable EN / ES toggle for pre-auth surfaces (welcome, sign-in,
// sign-up). Updates the i18n singleton immediately AND persists to
// AsyncStorage so a non-authed visitor's choice survives launches.
//
// Implementation notes:
//   * The hook return value is the source of truth for the active
//     state — using getUiLanguage() separately had a subtle
//     same-render mismatch where the visual didn't always reflect
//     the just-flipped singleton on certain platforms.
//   * Mirrored to a local useState so the toggle's own re-render is
//     immediate even if upstream subscribers (or the bundler in HMR)
//     end up holding a stale i18n module instance.
//   * zIndex 1000 + elevation 10 keeps it on top of any sibling that
//     might create a stacking context (animated views, modals, etc.)
//     so taps always land.

import { useState, useEffect } from 'react';
import { View, TouchableOpacity, type ViewStyle, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { setUiLanguage, useUiLanguage } from '@/lib/i18n';
import { useAccent } from '@/contexts/accent-context';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

type Props = { style?: ViewStyle };

export function LanguageToggle({ style }: Props) {
  const langFromStore = useUiLanguage();
  const [lang, setLang] = useState<'en' | 'es'>(langFromStore);
  const { accent } = useAccent();
  // Respect the iOS safe-area-inset-top so the toggle doesn't sit
  // behind the iPhone status bar in PWA standalone mode (where
  // content extends behind the system bar). Mobile web browser
  // has insets.top === 0 so the toggle keeps its current 12px
  // offset there. Math.max ensures we never DECREASE the offset.
  const insets = useSafeAreaInsets();
  const topOffset = Math.max(insets.top, 12);

  // Keep local mirror in sync if the language is changed elsewhere
  // (e.g. on Settings while this is mounted on welcome behind it).
  useEffect(() => { setLang(langFromStore); }, [langFromStore]);

  // On flip, persist the new language and trigger a full app reload.
  // Reloading guarantees every screen and component re-mounts with
  // the new language already in module scope (read from AsyncStorage
  // by _layout.tsx on cold start), bypassing any subscription
  // propagation quirks. This is what the user explicitly asked for.
  const handleSelect = async (l: 'en' | 'es') => {
    if (l === lang) return;
    setLang(l); // immediate visual feedback before the reload kicks in
    try { await AsyncStorage.setItem('obi_ui_language', l); } catch {}
    setUiLanguage(l);
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      // Tiny defer so React commits the press-flash before the reload.
      setTimeout(() => { try { window.location.reload(); } catch {} }, 50);
    } else {
      // Native: prefer DevSettings.reload() (dev) and fall back to
      // expo-updates' reloadAsync() if available in a built app.
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { DevSettings } = require('react-native');
        if (DevSettings && typeof DevSettings.reload === 'function') {
          setTimeout(() => DevSettings.reload(), 50);
          return;
        }
      } catch {}
      try {
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const Updates = require('expo-updates');
        if (Updates?.reloadAsync) setTimeout(() => Updates.reloadAsync().catch(() => {}), 50);
      } catch {}
    }
  };

  return (
    <View
      style={{
        position: 'absolute', top: topOffset, right: 12, zIndex: 1000,
        elevation: Platform.OS === 'android' ? 10 : 0,
        flexDirection: 'row', borderWidth: 1, borderColor: '#2A2A2A',
        backgroundColor: '#0A0A0A',
        ...style,
      }}
    >
      {(['en', 'es'] as const).map((l, i) => {
        const active = lang === l;
        return (
          <TouchableOpacity
            key={l}
            onPress={() => handleSelect(l)}
            activeOpacity={0.7}
            style={{
              paddingHorizontal: 14, paddingVertical: 8,
              backgroundColor: active ? accent : 'transparent',
              borderLeftWidth: i === 0 ? 0 : 1, borderLeftColor: '#2A2A2A',
              minWidth: 44, alignItems: 'center',
            }}
          >
            <Text
              style={{
                color: active ? '#FFFFFF' : '#888888',
                fontSize: 12, fontWeight: active ? '700' : '500',
                letterSpacing: 0.8,
              }}
            >
              {l === 'en' ? 'EN' : 'ES'}
            </Text>
          </TouchableOpacity>
        );
      })}
    </View>
  );
}
