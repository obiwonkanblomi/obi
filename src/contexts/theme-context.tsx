import React, { createContext, useContext, useEffect, useState, useMemo } from 'react';
import { Platform, Text, StyleSheet } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';

// Two-mode visual theme. "square" is the current Obi look — hard
// 0-radius corners + monospace. "bubble" softens edges (rounded
// surfaces on web via injected CSS) and swaps in a smoother
// system/rounded face that overrides every inline ui-monospace.
export type ThemeMode = 'square' | 'bubble';

const STORAGE_KEY = 'obi_theme_v1';

const monoFont = Platform.select({
  ios: 'ui-monospace',
  android: 'monospace',
  web: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
  default: undefined,
}) as string | undefined;

// Smooth/rounded face used in bubble mode. Explicit string so it
// reliably overrides any inline `fontFamily: 'ui-monospace'`.
const bubbleFont = Platform.select({
  ios: 'System',
  android: 'sans-serif',
  web: 'system-ui, -apple-system, "SF Pro Rounded", "Segoe UI Variable", "Segoe UI", Inter, sans-serif',
  default: undefined,
}) as string | undefined;

// Mutable mode reference read by the Text/TextInput render patch
// below. Updated by ThemeProvider whenever the user switches modes.
let currentMode: ThemeMode = 'bubble';

// One-shot patch of Text.render so the theme's font is merged on top
// of the caller's style. We use StyleSheet.flatten to produce a single
// plain object (avoids passing a fresh array RN's internals might
// later try to mutate — which throws "cannot set indexed properties
// on this object" on JSC when RN's frozen styles get re-used). The
// patch is wrapped in try/catch so any unexpected element shape just
// falls back to the unpatched output instead of crashing the tree.
// Idempotent — guarded by a sentinel so HMR doesn't double-patch.
function patchFontFamily(Comp: any) {
  if (!Comp || Comp.__obiThemePatched) return;
  Comp.__obiThemePatched = true;
  const orig = Comp.render;
  if (typeof orig !== 'function') return;
  Comp.render = function (...args: any[]) {
    const el = orig.apply(this, args);
    try {
      const family = currentMode === 'bubble' ? bubbleFont : monoFont;
      if (!family || !el || !el.props) return el;
      const flat = StyleSheet.flatten([el.props.style, { fontFamily: family }]);
      return React.cloneElement(el, { style: flat });
    } catch {
      return el;
    }
  };
}
// Only patch Text. TextInput's internal render is too brittle on some
// RN versions and isn't where the inline `'ui-monospace'` overrides
// live in this codebase.
patchFontFamily(Text);

type ThemeValues = {
  mode: ThemeMode;
  setMode: (m: ThemeMode) => void;
  // Generic small-radius for buttons, inputs, cards.
  radius: number;
  // Used wherever something wants to render as a full circle
  // (avatars, tiny pills) — picks "round" in bubble mode and
  // "squared" in square mode.
  circleRadius: number;
  // Font family applied via Text.defaultProps. undefined means use
  // the system default (which is the softer/rounder face).
  fontFamily: string | undefined;
  isBubble: boolean;
};

const ThemeContext = createContext<ThemeValues>({
  mode: 'bubble',
  setMode: () => {},
  radius: 12,
  circleRadius: 9999,
  fontFamily: bubbleFont,
  isBubble: true,
});

export function ThemeProvider({ children }: { children: React.ReactNode }) {
  // Default to bubble for new users; existing users keep whatever
  // they previously saved (loaded from AsyncStorage below).
  const [mode, setModeState] = useState<ThemeMode>('bubble');
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    (async () => {
      try {
        const v = await AsyncStorage.getItem(STORAGE_KEY);
        if (v === 'bubble' || v === 'square') setModeState(v);
      } catch {}
      setLoaded(true);
    })();
  }, []);

  // Whenever the theme switches, update the live mode reference the
  // Text/TextInput patch reads from, and (on web) inject a stylesheet
  // that rounds surfaces and force-overrides any inline monospace. The
  // !important rules win over inline RN styles so existing components
  // don't need to be audited.
  useEffect(() => {
    currentMode = mode;
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const ID = 'obi-bubble-overrides';
    document.documentElement.setAttribute('data-obi-theme', mode);
    if (mode !== 'bubble') {
      document.getElementById(ID)?.remove();
      return;
    }
    let el = document.getElementById(ID) as HTMLStyleElement | null;
    if (!el) {
      el = document.createElement('style');
      el.id = ID;
      document.head.appendChild(el);
    }
    el.textContent = `
      /* Smooth typography everywhere in bubble mode, overriding any
         inline fontFamily set by react-native-web. */
      [data-obi-theme="bubble"], [data-obi-theme="bubble"] * {
        font-family: ${bubbleFont} !important;
      }
      /* Round card-like surfaces and tab/segmented controls.
           • 4-sided shorthand (border-width:/border-color:) — cards,
             chips, avatars, buttons with all four borders
           • bottom-edge styling — segmented tabs (Main/Private,
             profile tabs, etc.) and their underline containers
           • <button>, form controls, video, img */
      [data-obi-theme="bubble"] div[style*="border-width:"],
      [data-obi-theme="bubble"] div[style*="border-color:"],
      [data-obi-theme="bubble"] div[style*="border-bottom-width:"],
      [data-obi-theme="bubble"] div[style*="border-bottom-color:"],
      [data-obi-theme="bubble"] button,
      [data-obi-theme="bubble"] input,
      [data-obi-theme="bubble"] textarea,
      [data-obi-theme="bubble"] video,
      [data-obi-theme="bubble"] img {
        border-radius: 14px !important;
      }
      /* Force edge-to-edge on chrome surfaces:
           • elements with only a top-edge border (Expo's bottom tab
             bar uses border-top-width/color)
           • anything explicitly tagged data-obi-nav (top header, the
             custom BottomTabBar) and all their descendants
         Doubled [data-obi-theme] selector bumps specificity so this
         beats the rounding rule above regardless of which rounding
         selector also happens to match. */
      [data-obi-theme="bubble"][data-obi-theme="bubble"] div[style*="border-top-width:"],
      [data-obi-theme="bubble"][data-obi-theme="bubble"] div[style*="border-top-color:"],
      [data-obi-theme="bubble"][data-obi-theme="bubble"] [data-obi-nav],
      [data-obi-theme="bubble"][data-obi-theme="bubble"] [data-obi-nav] *,
      [data-obi-theme="bubble"][data-obi-theme="bubble"] [data-obi-nav] img {
        border-radius: 0 !important;
      }
      /* Opt-in: individual nav-area elements that should become full
         circles / capsules in bubble mode (e.g. censorship eye toggle,
         MSG pill + its unread badge). Square mode keeps their inline
         borderRadius: 0. Triple-doubled selector raises specificity
         above the nav opt-out's (0,3,0). */
      [data-obi-theme="bubble"][data-obi-theme="bubble"][data-obi-theme="bubble"] [data-obi-nav] [data-obi-bubble-ok="circle"] {
        border-radius: 9999px !important;
      }
      /* Force-reset typography on common monospace-by-default elements
         (RN web doesn't use them, but Safari sometimes inherits). */
      [data-obi-theme="bubble"] pre,
      [data-obi-theme="bubble"] code,
      [data-obi-theme="bubble"] kbd,
      [data-obi-theme="bubble"] samp {
        font-family: ${bubbleFont} !important;
      }
    `;
  }, [mode]);

  const setMode = (m: ThemeMode) => {
    setModeState(m);
    AsyncStorage.setItem(STORAGE_KEY, m).catch(() => {});
  };

  const value = useMemo<ThemeValues>(() => ({
    mode,
    setMode,
    radius: mode === 'bubble' ? 12 : 0,
    circleRadius: mode === 'bubble' ? 9999 : 0,
    fontFamily: mode === 'square' ? monoFont : bubbleFont,
    isBubble: mode === 'bubble',
  }), [mode]);

  // Don't render children until we've loaded the preference. Avoids a
  // visible flip from square → bubble on app open for users who
  // previously chose bubble.
  if (!loaded) return null;
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme() { return useContext(ThemeContext); }
