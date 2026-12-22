// The Lab — a real pi terminal (2026-09-13). This screen is a thin shell around
// LabTerminal: an xterm.js view of an actual pi process on the Mac mini. Model
// picking, pulls (Ollama + HF), rig switching, tools — all happen INSIDE the
// terminal with pi's own verbs (/model, /pull, /rigging, /point), because it is
// literally pi. The previous chat-style Lab lives on, untouched, at /lab-classic.
//
// A FRESH pi session starts on every open (no more auto-resuming the last one);
// past sessions are reachable through the picker (LabSessionPicker). adamOnly:
// the /adam PWA renders <Lab adamOnly /> — chromeless bar + a floating picker.
import { useEffect, useState } from 'react';
import { Text, TouchableOpacity, View } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import LabTerminal from '@/components/LabTerminal';
import LabSessionPicker from '@/components/LabSessionPicker';
import { useAuthStore } from '@/stores/auth';

const BG = '#0A0A0A', PANEL = '#141414', BORDER = '#2A2A2A', MUTED = '#888888';
const ACCENT = '#4ADE80', OFF = '#555555', WARN = '#FACC15';

const DOT: Record<string, string> = {
  'connected': ACCENT,
  'connected-direct': ACCENT,
  'connected-proxy': ACCENT,
  'connecting': WARN,
  'reconnecting': WARN,
  'superseded': OFF,
  'ended': '#EF4444',
};
// Which route the keystrokes take — ⚡ = straight to the mini (~6ms echo),
// "via VPS" = the slow fallback (~390ms; usually a stale DNS cache for
// term.obi.lat — toggle Wi-Fi / wait out the cache and reload).
const ROUTE_LABEL: Record<string, string> = { 'connected-direct': '⚡ direct', 'connected-proxy': 'via VPS (slow)' };

// A fresh, valid (^[a-z0-9-]{1,32}$) session name — new pi conversation per open.
const freshSession = () => `s-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

export default function Lab({ adamOnly = false }: { adamOnly?: boolean }) {
  const { user } = useAuthStore();
  const params = useLocalSearchParams<{ s?: string }>();
  // ?s= deep-links a specific session; otherwise a brand-new one, ONCE per mount
  // (reconnects reuse it — LabTerminal keeps the socket on this same name).
  const [session, setSession] = useState(() =>
    typeof params.s === 'string' && /^[a-z0-9-]{1,32}$/.test(params.s) ? params.s : freshSession());
  const [status, setStatus] = useState('connecting');
  const [picker, setPicker] = useState(false);

  useEffect(() => {
    if (user && !user.is_admin) router.replace('/');
  }, [user]);
  if (!user?.is_admin) return <View style={{ flex: 1, backgroundColor: BG }} />;

  const openSession = (name: string) => { setPicker(false); if (name !== session) setSession(name); };
  const newSession = () => { setPicker(false); setSession(freshSession()); };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: BG }} edges={['top']}>
      {!adamOnly && (
        <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: PANEL }}>
          <TouchableOpacity onPress={() => (router.canGoBack() ? router.back() : router.replace('/'))} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
            <Text style={{ color: MUTED, fontSize: 15 }}>‹</Text>
          </TouchableOpacity>
          <Text style={{ color: '#E6E6E6', fontWeight: '700', letterSpacing: 2, marginLeft: 12 }}>LAB</Text>
          <Text style={{ color: MUTED, marginLeft: 8, fontSize: 12 }}>· pi</Text>
          <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: DOT[status] || OFF, marginLeft: 10 }} />
          {!!ROUTE_LABEL[status] && (
            <Text style={{ color: status === 'connected-direct' ? ACCENT : WARN, marginLeft: 6, fontSize: 11 }}>{ROUTE_LABEL[status]}</Text>
          )}
          {/* No button — type /sessions in the terminal to open the picker. */}
          <Text style={{ color: OFF, marginLeft: 10, fontSize: 11 }}>type /sessions</Text>
          <View style={{ flex: 1 }} />
          {/* typed-routes codegen only learns /lab-classic on the next export — cast until then */}
          <TouchableOpacity onPress={() => router.push('/lab-classic' as any)}>
            <Text style={{ color: OFF, fontSize: 12 }}>classic</Text>
          </TouchableOpacity>
        </View>
      )}

      <LabTerminal session={session} onStatus={setStatus} onSessionsCommand={() => setPicker(true)} />

      <LabSessionPicker visible={picker} current={session} onPick={openSession} onNew={newSession} onClose={() => setPicker(false)} />
    </SafeAreaView>
  );
}
