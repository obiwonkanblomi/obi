import { useEffect, useState, useCallback } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Alert } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { API_URL, mediaUri } from '@/config';
import { ObiHeader } from '@/components/obi-header';
import { Container } from '@/components/container';

// Channel lineup editor. Lists every slot the viewer currently has
// assigned and lets them re-number, remove, and save. Adding new
// creators happens via the follow flow (which auto-assigns the next
// free slot) — this editor only manages existing assignments.
type LineupRow = {
  slot_number: number;
  creator_id: string;
  creator_username: string;
  creator_display_name: string | null;
  creator_avatar_url: string | null;
  is_following: boolean;
  playlist_count: number;
  // True for slots filled by auto-discovery (not a real pin). These must
  // NOT be persisted on save, or ephemeral discovery (incl. bots) becomes
  // permanently pinned and fills every slot, locking out new follows.
  is_auto?: boolean;
};

export default function ChannelLineup() {
  const { token } = useAuthStore();
  const { accent } = useAccent();
  const [rows, setRows] = useState<LineupRow[]>([]);
  const [draftSlots, setDraftSlots] = useState<Map<string, string>>(new Map()); // creator_id -> slot string
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/channels/lineup`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok) {
        setRows(d.lineup || []);
        const map = new Map<string, string>();
        for (const row of d.lineup || []) map.set(row.creator_id, String(row.slot_number));
        setDraftSlots(map);
      }
    } catch (e) {
      console.error('lineup load:', e);
    } finally { setLoading(false); }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const setDraft = (creatorId: string, value: string) => {
    setDraftSlots(prev => { const m = new Map(prev); m.set(creatorId, value); return m; });
  };

  const remove = async (slot: number) => {
    try {
      const r = await fetch(`${API_URL}/api/channels/lineup/${slot}`, {
        method: 'DELETE', headers: { Authorization: `Bearer ${token}` },
      });
      if (r.ok) load();
    } catch {}
  };

  const save = async () => {
    setSaving(true); setError(null);
    // Validate locally before sending: numeric, in range, no dupes.
    const assignments: { slot_number: number; creator_id: string }[] = [];
    const seen = new Set<number>();
    for (const row of rows) {
      // Only persist real pins — never auto-discovery fill (else bots get
      // permanently pinned and crowd out followed creators).
      if (row.is_auto) continue;
      const raw = draftSlots.get(row.creator_id) ?? String(row.slot_number);
      const n = parseInt(raw, 10);
      if (!Number.isInteger(n) || n < 1 || n > 100) {
        setError(`Invalid slot "${raw}" for @${row.creator_username}`);
        setSaving(false); return;
      }
      if (seen.has(n)) {
        setError(`Two creators on slot ${n}`);
        setSaving(false); return;
      }
      seen.add(n);
      assignments.push({ slot_number: n, creator_id: row.creator_id });
    }
    try {
      const r = await fetch(`${API_URL}/api/channels/lineup`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ assignments }),
      });
      const d = await r.json();
      if (!r.ok) { setError(d.error || 'Save failed'); }
      else { load(); }
    } catch (e) {
      setError('Network error');
    } finally { setSaving(false); }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ObiHeader />
        <View style={{ paddingHorizontal: 16, paddingVertical: 12, flexDirection: 'row', alignItems: 'center', gap: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity onPress={() => router.back()} style={{ width: 28, height: 28, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#888888', fontSize: 22 }}>‹</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', flex: 1 }}>Channel Lineup</Text>
          <TouchableOpacity
            onPress={save}
            disabled={saving}
            style={{ paddingHorizontal: 14, paddingVertical: 6, backgroundColor: accent, opacity: saving ? 0.5 : 1 }}
          >
            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 12, letterSpacing: 0.5 }}>SAVE</Text>
          </TouchableOpacity>
        </View>

        {error ? (
          <View style={{ paddingHorizontal: 16, paddingTop: 12 }}>
            <Text style={{ color: '#FF6B6B', fontSize: 13 }}>{error}</Text>
          </View>
        ) : null}

        {loading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color={accent} />
          </View>
        ) : rows.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
            <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center' }}>
              No channels yet. Follow a creator and they'll be assigned to your next free slot.
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }}>
            <Text style={{ color: '#555555', fontSize: 11, paddingHorizontal: 16, paddingTop: 12, paddingBottom: 6 }}>
              Edit slot numbers (1–100) and tap SAVE. Remove (×) deletes the slot immediately.
            </Text>
            {rows.map((row) => {
              const draft = draftSlots.get(row.creator_id) ?? String(row.slot_number);
              return (
                <View key={row.creator_id} style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A', gap: 12 }}>
                  <TextInput
                    value={draft}
                    onChangeText={(v) => setDraft(row.creator_id, v.replace(/[^0-9]/g, ''))}
                    keyboardType="number-pad"
                    maxLength={3}
                    style={{ width: 56, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', color: '#FFFFFF', paddingHorizontal: 8, paddingVertical: 8, fontFamily: 'ui-monospace', fontSize: 14, textAlign: 'center' }}
                  />
                  <View style={{ width: 40, height: 40, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', overflow: 'hidden' }}>
                    {row.creator_avatar_url ? (
                      <Image source={{ uri: mediaUri(row.creator_avatar_url) }} style={{ width: 40, height: 40 }} />
                    ) : (
                      <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>
                        {row.creator_username[0]?.toUpperCase()}
                      </Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{row.creator_username}</Text>
                    <Text style={{ color: '#666666', fontSize: 11 }}>
                      {row.is_following ? 'Following' : 'Not following'}
                      {row.playlist_count > 0 ? `  ·  ${row.playlist_count} curated` : ''}
                    </Text>
                  </View>
                  <TouchableOpacity onPress={() => remove(row.slot_number)} style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
                    <Text style={{ color: '#666666', fontSize: 18 }}>×</Text>
                  </TouchableOpacity>
                </View>
              );
            })}
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Container>
    </SafeAreaView>
  );
}
