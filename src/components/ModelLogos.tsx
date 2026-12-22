import { useState, useEffect, useSyncExternalStore } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, Modal, ActivityIndicator } from 'react-native';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';
import { ModelLogo, brandFor, BRANDS } from '@/components/ModelLogo';
import { resetLogo, getLogos, subscribe, getVersion, setAlias, displayName } from '@/components/modelLogoStore';

const PANEL = '#111111', BORDER = '#242424', ACCENT = '#4ADE80', MUTED = '#8A8A8A', TEXT = '#F2F2F2';

// A model row: its logo + an editable Lab display name (alias). Tap the logo to
// upload; type a name to rename it in the picker/header/history.
function ModelRow({ model, token }: { model: string; token: string }) {
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const [draft, setDraft] = useState<string | null>(null);
  const alias = displayName(model);
  const shown = draft ?? (alias === model ? '' : alias);
  const save = () => { if (draft !== null) setAlias(model, draft, token); setDraft(null); };
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1B1B1B' }}>
      <ModelLogo name={model} size={40} editable />
      <View style={{ flex: 1 }}>
        <TextInput value={shown} placeholder={model} placeholderTextColor="#666" returnKeyType="done"
          onChangeText={setDraft} onBlur={save} onSubmitEditing={save}
          style={{ color: TEXT, fontSize: 13, fontWeight: '700', paddingVertical: 2, borderBottomWidth: 1, borderBottomColor: '#242424' }} />
        <Text numberOfLines={1} style={{ color: MUTED, fontSize: 10, marginTop: 2 }}>{model}</Text>
      </View>
      {alias !== model ? (
        <TouchableOpacity onPress={() => { setAlias(model, '', token); setDraft(null); }} hitSlop={8}>
          <Text style={{ color: '#F87171', fontSize: 11, fontWeight: '700' }}>reset name</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

// Manage every model logo in one place: set a logo per exact model, or per brand
// family (applies to all its models that don't have their own). Tap = upload
// (square-cropped), reset = back to the badge. Backed by /api/lab/model-logo(s).
export function ModelLogos({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { token } = useAuthStore();
  const [models, setModels] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  useSyncExternalStore(subscribe, getVersion, getVersion);   // re-render as logos change (reset buttons)

  useEffect(() => {
    if (!visible) return;
    setLoading(true);
    fetch(`${API_URL}/api/lab/models`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => r.json())
      .then((j) => {
        const names = new Set<string>();
        Object.values(j.hosts || {}).forEach((h: any) => (h.models || []).forEach((m: any) => names.add(m.name)));
        setModels([...names].sort());
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [visible, token]);

  const logos = getLogos();
  const families = [...new Set(models.map((m) => brandFor(m).key))].sort();

  const Row = ({ label, sub, logoName, editKey }: { label: string; sub?: string; logoName: string; editKey?: string }) => {
    const key = editKey ?? logoName.toLowerCase();
    return (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 14, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1B1B1B' }}>
        <ModelLogo name={logoName} size={40} editable editKey={editKey} />
        <View style={{ flex: 1 }}>
          <Text numberOfLines={1} style={{ color: TEXT, fontSize: 13, fontWeight: '700' }}>{label}</Text>
          {sub ? <Text style={{ color: MUTED, fontSize: 11 }}>{sub}</Text> : null}
        </View>
        {logos[key]
          ? <TouchableOpacity onPress={() => resetLogo(key, token)} hitSlop={8}><Text style={{ color: '#F87171', fontSize: 11, fontWeight: '700' }}>reset</Text></TouchableOpacity>
          : <Text style={{ color: '#555', fontSize: 11 }}>tap to set</Text>}
      </View>
    );
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#000000CC', justifyContent: 'center', padding: 16 }}>
        <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 560, width: '100%', maxHeight: '90%', alignSelf: 'center', overflow: 'hidden' }}>
          <View style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER, flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ color: TEXT, fontSize: 16, fontWeight: '800', flex: 1 }}>Model appearance</Text>
            <TouchableOpacity onPress={onClose}><Text style={{ color: MUTED, fontSize: 20 }}>✕</Text></TouchableOpacity>
          </View>
          <Text style={{ color: MUTED, fontSize: 11, paddingHorizontal: 14, paddingTop: 10 }}>
            Tap a logo to upload (square-cropped); type a name to rename a model in the Lab. Per-model logos override the family.
          </Text>
          {loading ? <View style={{ padding: 30, alignItems: 'center' }}><ActivityIndicator color={ACCENT} /></View> : (
            <ScrollView style={{ maxHeight: 520 }}>
              <Text style={{ color: MUTED, fontSize: 10, fontWeight: '800', letterSpacing: 0.5, paddingHorizontal: 14, paddingTop: 14, paddingBottom: 4 }}>FAMILIES</Text>
              {families.map((f) => <Row key={'fam:' + f} label={(BRANDS[f]?.label || f) + ' family'} sub={`all ${f} models`} logoName={f} editKey={f} />)}
              <Text style={{ color: MUTED, fontSize: 10, fontWeight: '800', letterSpacing: 0.5, paddingHorizontal: 14, paddingTop: 16, paddingBottom: 4 }}>MODELS</Text>
              {models.map((m) => <ModelRow key={m} model={m} token={token || ''} />)}
              {!models.length ? <Text style={{ color: MUTED, fontSize: 12, padding: 20, textAlign: 'center' }}>No installed models found.</Text> : null}
            </ScrollView>
          )}
        </View>
      </View>
    </Modal>
  );
}
