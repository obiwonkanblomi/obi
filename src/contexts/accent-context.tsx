import React, { createContext, useContext, useState, useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';

export const ACCENT_COLORS = [
  {
    "id": "blue",
    "hex": "#3D8EFF",
    "label": "Blue"
  },
  {
    // Phosphor green — the deeper CRT/server-room variant of the
    // Matrix palette. Less laser-eye than #00FF41, more "old
    // terminal" depth. Chosen over the brighter Matrix Code green
    // for understated readability across long sessions.
    "id": "green",
    "hex": "#008F11",
    "label": "Green"
  },
  {
    "id": "red",
    "hex": "#DC2626",
    "label": "Red"
  },
  {
    // id kept as "orange" to preserve stored prefs from before the
    // swap; visually it's now a darker mustard yellow.
    "id": "orange",
    "hex": "#CA8A04",
    "label": "Yellow"
  },
  {
    "id": "purple",
    "hex": "#A855F7",
    "label": "Purple"
  }
];

// Default brand color when no per-user preference is set.
const DEFAULT_ACCENT = '#3D8EFF';

const AccentContext = createContext<{
  accent: string;
  setAccent: (hex: string) => void;
  resetAccent: () => void;
}>({ accent: DEFAULT_ACCENT, setAccent: () => {}, resetAccent: () => {} });

export function AccentProvider({ children }: { children: React.ReactNode }) {
  const [accent, setAccentState] = useState(DEFAULT_ACCENT);

  useEffect(() => {
    AsyncStorage.getItem('obi_accent').then(v => { if (v) setAccentState(v); });
  }, []);

  const setAccent = (hex: string) => {
    setAccentState(hex);
    AsyncStorage.setItem('obi_accent', hex);
  };

  // Drop back to the brand default and clear the stored preference.
  // Used on sign-out and when the welcome screen mounts so a fresh
  // visitor never sees the previous user's color theme.
  const resetAccent = () => {
    setAccentState(DEFAULT_ACCENT);
    AsyncStorage.removeItem('obi_accent').catch(() => {});
  };

  return (
    <AccentContext.Provider value={{ accent, setAccent, resetAccent }}>
      {children}
    </AccentContext.Provider>
  );
}

export function useAccent() { return useContext(AccentContext); }
