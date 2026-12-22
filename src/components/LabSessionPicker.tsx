// Session picker for the Lab terminal (2026-09-13): the terminal starts a
// FRESH pi session on every open, so this is how you get back to an older one.
// Lists past pi conversations in the lab workspace (GET /api/lab/term-history),
// searchable by their first command, newest first; picking one reattaches the
// terminal to it (pi resumes via --session-id). "＋ New session" starts clean.
import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Modal, Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { API_URL } from '@/config';
import { useAuthStore } from '@/stores/auth';

type Entry = { name: string; id: string; preview: string; messages: number; created: string | null; modified: number; live: boolean };

const BG = '#0A0A0A', PANEL = '#141414', CARD = '#1B1B1B', BORDER = '#2A2A2A', MUTED = '#888888';
const ACCENT = '#4ADE80', TEXT = '#E6E6E6';

function ago(ms: number) {
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

export default function LabSessionPicker({
  visible, current, onPick, onNew, onClose,
}: { visible: boolean; current: string; onPick: (name: string) => void; onNew: () => void; onClose: () => void }) {
  const { token } = useAuthStore();
  const [entries, setEntries] = useState<Entry[] | null>(null);
  const [err, setErr] = useState('');
  const [q, setQ] = useState('');

  useEffect(() => {
    if (!visible) return;
    setEntries(null); setErr('');
    fetch(`${API_URL}/api/lab/term-history`, { headers: { Authorization: 'Bearer ' + token } })
      .then((r) => r.json())
      .then((j) => setEntries(j.sessions || []))
      .catch((e) => setErr(String(e?.message || e)));
  }, [visible, token]);

  const filtered = useMemo(() => {
    const list = entries || [];
    const needle = q.trim().toLowerCase();
    if (!needle) return list;
    return list.filter((e) => e.preview.toLowerCase().includes(needle) || e.name.toLowerCase().includes(needle));
  }, [entries, q]);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <Pressable onPress={onClose} style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'center', alignItems: 'center', padding: 16 }}>
        <Pressable onPress={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 560, maxHeight: '82%', backgroundColor: PANEL, borderRadius: 12, borderWidth: 1, borderColor: BORDER, overflow: 'hidden' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER }}>
            <Text style={{ color: TEXT, fontWeight: '700', flex: 1 }}>Sessions</Text>
            <Pressable onPress={onNew} style={{ backgroundColor: ACCENT, borderRadius: 6, paddingHorizontal: 12, paddingVertical: 7 }}>
              <Text style={{ color: '#062B14', fontWeight: '700', fontSize: 13 }}>＋ New session</Text>
            </Pressable>
            <Pressable onPress={onClose} hitSlop={10} style={{ marginLeft: 12 }}>
              <Text style={{ color: MUTED, fontSize: 18 }}>✕</Text>
            </Pressable>
          </View>

          <TextInput
            value={q}
            onChangeText={setQ}
            placeholder="Search past sessions…"
            placeholderTextColor={MUTED}
            style={{ color: TEXT, backgroundColor: CARD, margin: 12, marginBottom: 6, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 8, borderWidth: 1, borderColor: BORDER }}
          />

          {entries === null && !err && <ActivityIndicator color={ACCENT} style={{ marginVertical: 28 }} />}
          {!!err && <Text style={{ color: '#EF4444', padding: 16 }}>Couldn’t load sessions: {err}</Text>}
          {entries && !err && filtered.length === 0 && (
            <Text style={{ color: MUTED, padding: 20, textAlign: 'center' }}>{q ? 'No matching sessions.' : 'No past sessions yet.'}</Text>
          )}

          <ScrollView style={{ maxHeight: 460 }} contentContainerStyle={{ padding: 12, paddingTop: 6 }}>
            {filtered.map((e) => {
              const isCurrent = e.name === current;
              return (
                <Pressable
                  key={e.id}
                  onPress={() => onPick(e.name)}
                  style={{ backgroundColor: CARD, borderRadius: 8, borderWidth: 1, borderColor: isCurrent ? ACCENT : BORDER, padding: 12, marginBottom: 8 }}
                >
                  <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 4 }}>
                    <Text numberOfLines={1} style={{ color: TEXT, flex: 1, fontSize: 14 }}>
                      {e.preview || <Text style={{ color: MUTED, fontStyle: 'italic' }}>(no messages yet)</Text>}
                    </Text>
                    {e.live && <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: ACCENT, marginLeft: 8 }} />}
                  </View>
                  <Text style={{ color: MUTED, fontSize: 11 }}>
                    {ago(e.modified)} · {e.messages} msg{e.messages === 1 ? '' : 's'}
                    {e.live ? ' · live' : ''}{isCurrent ? ' · current' : ''} · {e.name}
                  </Text>
                </Pressable>
              );
            })}
          </ScrollView>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
