import { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, ScrollView, Modal, ActivityIndicator, useWindowDimensions } from 'react-native';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';
import { ModelLibrary } from '@/components/ModelLibrary';
import { ModelLogos } from '@/components/ModelLogos';
import { RigModels } from '@/components/RigModels';

const PANEL = '#111111', CARD = '#151515', BORDER = '#242424';
const ACCENT = '#4ADE80', MUTED = '#8A8A8A', TEXT = '#F2F2F2', WARN = '#F59E0B', OFF = '#333333';

// THE MIND cards per engine. `slot` = the ops override key a swap writes.
const LOBES10 = [
  { key: 'articulate', slot: 'articulate', icon: '🗣', name: 'Talk', blurb: 'his social/talking voice' },
  { key: 'reason', slot: 'reason', icon: '🧠', name: 'Think', blurb: 'deep reasoning gear' },
  { key: 'comprehend', slot: 'comprehend', icon: '📖', name: 'Read', blurb: 'reading & reflection' },
  { key: 'vision', slot: 'vision', icon: '👁', name: 'See', blurb: 'his eyes' },
  { key: 'embed', slot: 'embed', icon: '🧬', name: 'Remember', blurb: 'memory embeddings' },
];
const LOBES11 = [
  { key: 'frontal', slot: 'v11_frontal', icon: '🧠', name: 'Frontal', blurb: 'thinks + speaks · talk / reason' },
  { key: 'temporal', slot: 'v11_temporal', icon: '🗣', name: 'Temporal', blurb: 'senses · memory · routes · voice' },
  { key: 'occipital', slot: 'vision', icon: '👁', name: 'Occipital', blurb: 'his eyes' },
];
// Single-key override slots (no local/cortex duality — one model, fixed machine).
const DIRECT_SLOTS = new Set(['vision', 'v11_frontal', 'v11_temporal']);
const LOOPS: Record<string, string> = {
  dm: 'DMs', reading: 'Reading', inner: 'Inner life', chess: 'Chess', games: 'Games',
  feed: 'Feed', study: 'Study', watchdog: 'Watchdog', consolidate: 'Memory', tune: 'Self-tune',
};
const MACHINE = { mini: { icon: '🖥', short: 'mini' }, cortex: { icon: '💻', short: 'MBP' }, rig: { icon: '🎮', short: '5070 Ti' } };

type Lobe = { task: string; model: string; machine: 'mini' | 'cortex'; localModel?: string; cortexModel?: string | null; switchable: boolean };
type CraftMod = { task: string; model: string; modelKey: string; machine: 'mini' | 'cortex' | 'rig'; up?: boolean; switchable: boolean };
type GenOpt = { key: string; label: string; note?: string };
type Goal = { id: number; goal: string; source: string; scale: string; status: string; notes?: string };
type Status = {
  engine?: string;
  goals?: Goal[];
  cortexUp?: boolean;
  lobes?: Record<string, Lobe>;
  lobes11?: Record<string, Lobe>;
  machines?: { mini: { loaded: string[] }; cortex: { up: boolean; loaded: string[] }; rig?: { up: boolean; label?: string } };
  loops?: Record<string, boolean>;
  craft?: { image: CraftMod; video: CraftMod };
  genOptions?: { image: GenOpt[]; video: GenOpt[] };
};

const CRAFT_META: Record<string, { icon: string; blurb: string }> = {
  image: { icon: '🎨', blurb: 'still image generation' },
  video: { icon: '🎬', blurb: 'short animated clips' },
};

const baseName = (m: string) => (m || '').split(':')[0];
const isHot = (model: string, loaded: string[] = []) => !!model && loaded.some((l) => l === model || baseName(l) === baseName(model));

export function AdamMind() {
  const { token } = useAuthStore();
  const { width } = useWindowDimensions();
  const cols = width >= 900 ? 5 : width >= 620 ? 3 : 2;

  const [status, setStatus] = useState<Status>({});
  const [alive, setAlive] = useState(false);
  const [hostModels, setHostModels] = useState<{ mini: string[]; mbp: string[] }>({ mini: [], mbp: [] });
  const [picker, setPicker] = useState<string | null>(null);   // lobe key being edited
  const [genPick, setGenPick] = useState<'image' | 'video' | null>(null);   // gen module being swapped
  const [libOpen, setLibOpen] = useState(false);   // model library / download browser
  const [rigOpen, setRigOpen] = useState(false);   // rig (5070 Ti) gen-model downloads
  const [logosOpen, setLogosOpen] = useState(false);   // model-logos management panel
  const [busy, setBusy] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const loadOps = useCallback(async () => {
    try { const j = await (await fetch(`${API_URL}/api/lab/adam-ops`, { headers })).json(); setStatus(j.status || {}); setAlive(!!j.alive); }
    catch { setAlive(false); }
  }, [token]);
  const loadModels = useCallback(async () => {
    try { const j = await (await fetch(`${API_URL}/api/lab/models`, { headers })).json();
      setHostModels({ mini: (j.hosts?.mini?.models || []).map((m: any) => m.name), mbp: (j.hosts?.mbp?.models || []).map((m: any) => m.name) }); }
    catch { /* offline */ }
  }, [token]);
  useEffect(() => { loadOps(); loadModels(); const id = setInterval(loadOps, 5000); return () => clearInterval(id); }, [loadOps, loadModels]);

  // Swap a lobe's model — and, since a lobe lives on the cortex only if it has a
  // cortex model, this is also how it MOVES between machines:
  //   mini  → set the local model + NULL the cortex model (pins it home)
  //   MBP   → set the cortex model (runs there when docked, mini-fallback kept)
  //   reset → clear both keys (back to his configured defaults)
  const swap = async (lobeKey: string, machine: 'mini' | 'cortex', model: string | null) => {
    setBusy(lobeKey); setErr(null); setPicker(null);
    let patch: any;
    if (model === null) patch = { clear: DIRECT_SLOTS.has(lobeKey) ? [lobeKey] : [lobeKey, `${lobeKey}_cortex`] };
    else if (DIRECT_SLOTS.has(lobeKey)) patch = { set: { [lobeKey]: model } };
    else if (machine === 'cortex') patch = { set: { [`${lobeKey}_cortex`]: model } };
    else patch = { set: { [lobeKey]: model, [`${lobeKey}_cortex`]: null } };
    try {
      const r = await fetch(`${API_URL}/api/lab/adam-ops`, { method: 'POST', headers, body: JSON.stringify(patch) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      for (let i = 0; i < 6; i++) { await new Promise((res) => setTimeout(res, 1800)); await loadOps(); }
    } catch (e: any) { setErr(e?.message || 'swap failed'); }
    finally { setBusy(null); }
  };

  // Swap (or reset) an image/video generation model — sets the image_model /
  // video_model override; comfy.js renders with the matching workflow next call.
  const swapGen = async (kind: 'image' | 'video', key: string | null) => {
    setBusy('gen_' + kind); setErr(null); setGenPick(null);
    const patch = key ? { set: { [`${kind}_model`]: key } } : { clear: [`${kind}_model`] };
    try {
      const r = await fetch(`${API_URL}/api/lab/adam-ops`, { method: 'POST', headers, body: JSON.stringify(patch) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      for (let i = 0; i < 5; i++) { await new Promise((res) => setTimeout(res, 1600)); await loadOps(); }
    } catch (e: any) { setErr(e?.message || 'swap failed'); }
    finally { setBusy(null); }
  };

  // Goal governance — approve a proposed (big) goal, pause/resume/drop any.
  const goalAction = async (id: number, action: string) => {
    setBusy('goal_' + id); setErr(null);
    try {
      const r = await fetch(`${API_URL}/api/lab/adam-goals`, { method: 'POST', headers, body: JSON.stringify({ id, action }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      for (let i = 0; i < 3; i++) { await new Promise((res) => setTimeout(res, 1500)); await loadOps(); }
    } catch (e: any) { setErr(e?.message || 'failed'); } finally { setBusy(null); }
  };

  // Unload a resident model from a host's Ollama — frees its RAM (keep_alive:0).
  const unloadModel = async (host: string, model: string) => {
    setBusy('unload_' + model); setErr(null);
    try {
      const r = await fetch(`${API_URL}/api/lab/unload`, { method: 'POST', headers, body: JSON.stringify({ host, model }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      for (let i = 0; i < 3; i++) { await new Promise((res) => setTimeout(res, 1200)); await loadOps(); }
    } catch (e: any) { setErr(e?.message || 'unload failed'); } finally { setBusy(null); }
  };

  const s = status;
  const engine = s.engine === 'v11' ? 'v11' : 'v10';
  const LOBES = engine === 'v11' ? LOBES11 : LOBES10;
  const lobesData = engine === 'v11' ? s.lobes11 : s.lobes;
  const cortexUp = !!s.cortexUp;
  const rigUp = !!s.machines?.rig?.up;
  const loadedFor = (machine: 'mini' | 'cortex') => (machine === 'cortex' ? s.machines?.cortex.loaded : s.machines?.mini.loaded) || [];
  const pickerMeta = picker ? LOBES.find((l) => l.key === picker) : null;
  const pickerSlot = pickerMeta?.slot || picker || '';
  const pickerLobe = picker ? lobesData?.[picker] : null;
  // Which machines the picker offers: v1.1 lobes are fixed to one machine; v1.0
  // reason/talk/read span both, vision is mini-only.
  const pickerMachines: ('mini' | 'cortex')[] = engine === 'v11'
    ? (picker === 'frontal' ? ['cortex'] : ['mini'])
    : (picker === 'vision' ? ['mini'] : ['mini', 'cortex']);

  return (
    <View style={{ flex: 1 }}>
      {/* Heartbeat bar — horizontally scrollable so the badges + buttons never cram on mobile */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0E0E0E' }}
        contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 8, flexGrow: 1 }}>
        <View style={{ width: 8, height: 8, borderRadius: 8, backgroundColor: alive ? ACCENT : '#C0392B' }} />
        <Text style={{ color: alive ? ACCENT : '#C0392B', fontSize: 12, fontWeight: '700' }}>{alive ? 'Adam alive' : 'Adam offline'}</Text>
        <View style={{ backgroundColor: engine === 'v11' ? '#132018' : '#1A1A1A', borderWidth: 1, borderColor: engine === 'v11' ? '#2E4A34' : BORDER, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 1 }}>
          <Text style={{ color: engine === 'v11' ? ACCENT : MUTED, fontSize: 10, fontWeight: '800' }}>{engine === 'v11' ? '⬡ 1.1 lobe flow' : '1.0 engine'}</Text>
        </View>
        <Text style={{ color: MUTED, fontSize: 11 }}> · tap a lobe to swap its model{engine === 'v11' ? '' : ' or move machines'}</Text>
        <View style={{ flex: 1, minWidth: 8 }} />
        <TouchableOpacity onPress={() => setLibOpen(true)} style={{ borderWidth: 1, borderColor: BORDER, borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3 }}>
          <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '800' }}>＋ models</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => setLogosOpen(true)} style={{ borderWidth: 1, borderColor: BORDER, borderRadius: 7, paddingHorizontal: 8, paddingVertical: 3 }}>
          <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '800' }}>🎨 appearance</Text>
        </TouchableOpacity>
        <Text style={{ color: cortexUp ? ACCENT : MUTED, fontSize: 11, fontWeight: '600' }}>{cortexUp ? '💻 cortex up' : '💤 cortex asleep'}</Text>
      </ScrollView>
      <ModelLibrary visible={libOpen} onClose={() => { setLibOpen(false); loadOps(); loadModels(); }} />
      <RigModels visible={rigOpen} onClose={() => { setRigOpen(false); loadOps(); }} />
      <ModelLogos visible={logosOpen} onClose={() => setLogosOpen(false)} />

      <ScrollView contentContainerStyle={{ padding: 14, gap: 20, maxWidth: 1000, width: '100%', alignSelf: 'center' }}>
        {err ? <Text style={{ color: '#F87171', fontSize: 12 }}>⚠ {err}</Text> : null}

        {/* THE MIND */}
        <View style={{ gap: 10 }}>
          <SectionLabel text="THE MIND" hint="which model runs each kind of thinking" />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
            {LOBES.map((L) => {
              const lobe = lobesData?.[L.key];
              const hot = lobe ? isHot(lobe.model, loadedFor(lobe.machine)) : false;
              return (
                <View key={L.key} style={{ width: `${100 / cols}%`, padding: 5 }}>
                  <TouchableOpacity activeOpacity={lobe?.switchable ? 0.7 : 1}
                    onPress={() => lobe?.switchable && setPicker(L.key)}
                    style={{ backgroundColor: CARD, borderWidth: 1, borderColor: hot ? '#2E4A34' : BORDER, borderRadius: 14, padding: 12, minHeight: 138, gap: 6 }}>
                    <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                      <Text style={{ fontSize: 20 }}>{L.icon}</Text>
                      {busy === L.key ? <ActivityIndicator size="small" color={ACCENT} />
                        : hot ? <Text style={{ color: ACCENT, fontSize: 9, fontWeight: '800' }}>⚡ HOT</Text> : null}
                    </View>
                    <Text style={{ color: TEXT, fontSize: 14, fontWeight: '700' }}>{L.name}</Text>
                    <Text style={{ color: MUTED, fontSize: 10 }}>{L.blurb}</Text>
                    <View style={{ marginTop: 'auto', gap: 4 }}>
                      <Text numberOfLines={1} style={{ color: hot ? ACCENT : '#CFCFCF', fontSize: 12, fontWeight: '700' }}>{lobe?.model || '—'}</Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                        {lobe ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: lobe.machine === 'cortex' ? '#1A2438' : '#20201A', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                          <Text style={{ fontSize: 10 }}>{MACHINE[lobe.machine].icon}</Text>
                          <Text style={{ color: '#BBBBBB', fontSize: 10, fontWeight: '700' }}>{MACHINE[lobe.machine].short}</Text>
                        </View> : null}
                        {lobe?.switchable ? <Text style={{ color: '#5A5A5A', fontSize: 10 }}>swap ›</Text> : <Text style={{ color: '#5A5A5A', fontSize: 10 }}>fixed</Text>}
                      </View>
                    </View>
                  </TouchableOpacity>
                </View>
              );
            })}
          </View>
        </View>

        {/* THE BODY */}
        <View style={{ gap: 10 }}>
          <SectionLabel text="THE BODY" hint="the machines he runs across" />
          <View style={{ flexDirection: width >= 620 ? 'row' : 'column', gap: 10, flexWrap: width >= 620 ? 'wrap' : 'nowrap' }}>
            <MachineCard icon="🖥" label="Mac mini" role="always-on home" up loaded={s.machines?.mini.loaded || []} host="mini" onUnload={unloadModel} busy={busy} />
            <MachineCard icon="💻" label="MBP M1 Max" role="cortex — big lobes" up={cortexUp} loaded={s.machines?.cortex.loaded || []} link={cortexUp ? 'boosts docked lobes' : undefined} host="mbp" onUnload={unloadModel} busy={busy} />
            <MachineCard icon="🎮" label={s.machines?.rig?.label || 'RTX 5070 Ti'} role="gen engine — image + video" up={rigUp}
              loaded={rigUp ? ([s.craft?.image?.model, s.craft?.video?.model].filter(Boolean) as string[]) : []}
              link={rigUp ? 'CUDA — fast image + video' : undefined} residentLabel="GENERATES" emptyText="powered off" busy={busy}
              onManage={() => setRigOpen(true)} manageLabel="＋ gen models" />
          </View>
        </View>

        {/* THE CRAFT — swappable image + video generators */}
        {s.craft ? (
          <View style={{ gap: 10 }}>
            <SectionLabel text="THE CRAFT" hint="his hands — image & video generation (swappable)" />
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 10 }}>
              {(['image', 'video'] as const).map((kind) => {
                const mod = s.craft?.[kind];
                return (
                  <View key={kind} style={{ width: width >= 620 ? '50%' : '100%', padding: 5 }}>
                    <TouchableOpacity activeOpacity={mod?.switchable ? 0.7 : 1} onPress={() => mod?.switchable && setGenPick(kind)}
                      style={{ backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 14, padding: 12, gap: 5 }}>
                      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ fontSize: 20 }}>{CRAFT_META[kind].icon}</Text>
                        {busy === 'gen_' + kind ? <ActivityIndicator size="small" color={ACCENT} /> : null}
                      </View>
                      <Text style={{ color: TEXT, fontSize: 14, fontWeight: '700' }}>{mod?.task || (kind === 'image' ? 'Image' : 'Video')}</Text>
                      <Text style={{ color: MUTED, fontSize: 10 }}>{CRAFT_META[kind].blurb}</Text>
                      <Text numberOfLines={1} style={{ color: '#CFCFCF', fontSize: 12, fontWeight: '700', marginTop: 2 }}>{mod?.model || '—'}</Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
                        {mod ? <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3, backgroundColor: mod.machine === 'cortex' ? '#1A2438' : mod.machine === 'rig' ? '#16281E' : '#20201A', borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>
                          <Text style={{ fontSize: 10 }}>{MACHINE[mod.machine].icon}</Text><Text style={{ color: '#BBBBBB', fontSize: 10, fontWeight: '700' }}>{MACHINE[mod.machine].short}</Text>
                        </View> : null}
                        {kind === 'video' && mod && !rigUp ? <Text style={{ color: WARN, fontSize: 10 }}>rig off</Text> : <Text style={{ color: '#5A5A5A', fontSize: 10 }}>swap ›</Text>}
                      </View>
                    </TouchableOpacity>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* GOALS — what he's chosen to work toward (governed) */}
        {s.goals && s.goals.length ? (
          <View style={{ gap: 10 }}>
            <SectionLabel text="GOALS" hint="what he's chosen to pursue · you approve the big ones" />
            <View style={{ gap: 8 }}>
              {s.goals.map((g) => {
                const proposed = g.status === 'proposed', paused = g.status === 'paused';
                const dim = proposed ? WARN : paused ? MUTED : ACCENT;
                return (
                  <View key={g.id} style={{ backgroundColor: CARD, borderWidth: 1, borderColor: proposed ? '#4A3A1A' : BORDER, borderRadius: 12, padding: 12, gap: 6 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <View style={{ width: 7, height: 7, borderRadius: 7, backgroundColor: dim }} />
                      <Text style={{ color: dim, fontSize: 10, fontWeight: '800', letterSpacing: 0.5 }}>{g.status.toUpperCase()}</Text>
                      <Text style={{ color: MUTED, fontSize: 10 }}>{g.scale === 'big' ? '◆ big' : 'small'} · {g.source === 'creator' ? 'you set' : 'self-set'}</Text>
                      {busy === 'goal_' + g.id ? <ActivityIndicator size="small" color={ACCENT} /> : null}
                    </View>
                    <Text style={{ color: TEXT, fontSize: 14 }}>{g.goal}</Text>
                    {g.notes ? <Text style={{ color: MUTED, fontSize: 11 }}>{g.notes}</Text> : null}
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 2 }}>
                      {proposed ? <GoalBtn label="✓ Approve" color={ACCENT} onPress={() => goalAction(g.id, 'approve')} /> : null}
                      {g.status === 'active' ? <GoalBtn label="Pause" color={MUTED} onPress={() => goalAction(g.id, 'pause')} /> : null}
                      {paused ? <GoalBtn label="Resume" color={ACCENT} onPress={() => goalAction(g.id, 'resume')} /> : null}
                      {g.status === 'active' ? <GoalBtn label="✓ Done" color={MUTED} onPress={() => goalAction(g.id, 'done')} /> : null}
                      <GoalBtn label="Drop" color="#C0392B" onPress={() => goalAction(g.id, 'drop')} />
                    </View>
                  </View>
                );
              })}
            </View>
          </View>
        ) : null}

        {/* THE LIFE */}
        <View style={{ gap: 10 }}>
          <SectionLabel text="THE LIFE" hint="the background loops that make him autonomous" />
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8 }}>
            {Object.keys(LOOPS).map((k) => {
              const on = !!s.loops?.[k];
              return (
                <View key={k} style={{ flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: on ? '#132018' : '#141414', borderWidth: 1, borderColor: on ? '#2E4A34' : BORDER, borderRadius: 20, paddingHorizontal: 11, paddingVertical: 6 }}>
                  <View style={{ width: 7, height: 7, borderRadius: 7, backgroundColor: on ? ACCENT : OFF }} />
                  <Text style={{ color: on ? TEXT : MUTED, fontSize: 12, fontWeight: '600' }}>{LOOPS[k]}</Text>
                </View>
              );
            })}
          </View>
        </View>
        <View style={{ height: 30 }} />
      </ScrollView>

      {/* Model picker — grouped by machine */}
      <Modal visible={!!picker} transparent animationType="fade" onRequestClose={() => setPicker(null)}>
        <TouchableOpacity activeOpacity={1} onPress={() => setPicker(null)} style={{ flex: 1, backgroundColor: '#000000AA', justifyContent: 'center', padding: 20 }}>
          <TouchableOpacity activeOpacity={1} style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxHeight: '82%', maxWidth: 480, width: '100%', alignSelf: 'center', overflow: 'hidden' }}>
            <View style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER }}>
              <Text style={{ color: TEXT, fontSize: 15, fontWeight: '800' }}>{pickerMeta?.name || ''} — pick a model{engine === 'v11' ? '' : ' & machine'}</Text>
              <Text style={{ color: MUTED, fontSize: 11, marginTop: 2 }}>He swaps in-flight, no restart.{engine === 'v11' ? '' : " Choosing a machine's model moves the lobe there."}</Text>
            </View>
            <ScrollView>
              <TouchableOpacity onPress={() => picker && swap(pickerSlot, 'mini', null)} style={{ paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: BORDER }}>
                <Text style={{ color: WARN, fontSize: 13, fontWeight: '700' }}>↺ Reset to default</Text>
                <Text style={{ color: MUTED, fontSize: 10 }}>back to his configured model</Text>
              </TouchableOpacity>
              {pickerMachines.map((mach) => {
                const models = mach === 'cortex' ? hostModels.mbp : hostModels.mini;
                return (
                  <View key={mach}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingHorizontal: 14, paddingTop: 12, paddingBottom: 4 }}>
                      <Text style={{ fontSize: 12 }}>{MACHINE[mach].icon}</Text>
                      <Text style={{ color: MUTED, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 }}>{mach === 'cortex' ? 'MBP · CORTEX' : 'MAC MINI'}</Text>
                      {mach === 'cortex' && !cortexUp ? <Text style={{ color: WARN, fontSize: 10 }}> (asleep — routes here when docked)</Text> : null}
                    </View>
                    {models.length === 0 ? (
                      <Text style={{ color: '#5A5A5A', fontSize: 12, paddingHorizontal: 14, paddingVertical: 8 }}>{mach === 'cortex' ? 'MBP unreachable' : 'no models'}</Text>
                    ) : models.map((m) => {
                      const current = pickerLobe?.machine === mach && pickerLobe?.model === m;
                      return (
                        <TouchableOpacity key={mach + m} onPress={() => picker && swap(pickerSlot, mach, m)}
                          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: '#1B1B1B' }}>
                          <Text style={{ color: current ? ACCENT : TEXT, fontSize: 13, fontWeight: current ? '800' : '500' }}>{m}</Text>
                          {current ? <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>current</Text> : null}
                        </TouchableOpacity>
                      );
                    })}
                  </View>
                );
              })}
              <View style={{ height: 8 }} />
            </ScrollView>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>

      {/* Gen-model picker (image / video) */}
      <Modal visible={!!genPick} transparent animationType="fade" onRequestClose={() => setGenPick(null)}>
        <TouchableOpacity activeOpacity={1} onPress={() => setGenPick(null)} style={{ flex: 1, backgroundColor: '#000000AA', justifyContent: 'center', padding: 20 }}>
          <TouchableOpacity activeOpacity={1} style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxHeight: '80%', maxWidth: 460, width: '100%', alignSelf: 'center', overflow: 'hidden' }}>
            <View style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER }}>
              <Text style={{ color: TEXT, fontSize: 15, fontWeight: '800' }}>Swap {genPick === 'video' ? 'video' : 'image'} model</Text>
              <Text style={{ color: MUTED, fontSize: 11, marginTop: 2 }}>Runs on the RTX 5070 Ti — applied on his next render.</Text>
            </View>
            <ScrollView>
              <TouchableOpacity onPress={() => genPick && swapGen(genPick, null)} style={{ paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: BORDER }}>
                <Text style={{ color: WARN, fontSize: 13, fontWeight: '700' }}>↺ Reset to default</Text>
              </TouchableOpacity>
              {(genPick ? (s.genOptions?.[genPick] || []) : []).map((opt) => {
                const current = !!genPick && s.craft?.[genPick]?.modelKey === opt.key;
                return (
                  <TouchableOpacity key={opt.key} onPress={() => genPick && swapGen(genPick, opt.key)}
                    style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1B1B1B' }}>
                    <View style={{ flex: 1 }}>
                      <Text style={{ color: current ? ACCENT : TEXT, fontSize: 13, fontWeight: current ? '800' : '600' }}>{opt.label}</Text>
                      {opt.note ? <Text style={{ color: MUTED, fontSize: 10, marginTop: 1 }}>{opt.note}</Text> : null}
                    </View>
                    {current ? <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>current</Text> : null}
                  </TouchableOpacity>
                );
              })}
              <View style={{ height: 8 }} />
            </ScrollView>
          </TouchableOpacity>
        </TouchableOpacity>
      </Modal>
    </View>
  );
}

function GoalBtn({ label, color, onPress }: { label: string; color: string; onPress: () => void }) {
  return (
    <TouchableOpacity onPress={onPress} style={{ borderWidth: 1, borderColor: BORDER, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 }}>
      <Text style={{ color, fontSize: 12, fontWeight: '700' }}>{label}</Text>
    </TouchableOpacity>
  );
}

function SectionLabel({ text, hint }: { text: string; hint: string }) {
  return (
    <View style={{ flexDirection: 'row', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
      <Text style={{ color: TEXT, fontSize: 12, fontWeight: '800', letterSpacing: 1.5 }}>{text}</Text>
      <Text style={{ color: MUTED, fontSize: 11 }}>{hint}</Text>
    </View>
  );
}

function MachineCard({ icon, label, role, up, loaded, link, host, onUnload, busy, residentLabel = 'RESIDENT', emptyText = 'nothing loaded', onManage, manageLabel = '＋ models' }: { icon: string; label: string; role: string; up: boolean; loaded: string[]; link?: string; host?: string; onUnload?: (host: string, model: string) => void; busy?: string | null; residentLabel?: string; emptyText?: string; onManage?: () => void; manageLabel?: string }) {
  return (
    <View style={{ flex: 1, backgroundColor: CARD, borderWidth: 1, borderColor: up ? '#2E4A34' : BORDER, borderRadius: 14, padding: 14, gap: 8 }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        <Text style={{ fontSize: 20 }}>{icon}</Text>
        <View style={{ flex: 1 }}>
          <Text style={{ color: TEXT, fontSize: 14, fontWeight: '700' }}>{label}</Text>
          <Text style={{ color: MUTED, fontSize: 11 }}>{role}</Text>
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5 }}>
          <View style={{ width: 8, height: 8, borderRadius: 8, backgroundColor: up ? ACCENT : OFF }} />
          <Text style={{ color: up ? ACCENT : MUTED, fontSize: 11, fontWeight: '700' }}>{up ? 'up' : 'asleep'}</Text>
        </View>
      </View>
      {link ? <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>⚡ {link}</Text> : null}
      <View style={{ gap: 4 }}>
        <Text style={{ color: MUTED, fontSize: 10, fontWeight: '700', letterSpacing: 0.5 }}>{residentLabel}</Text>
        {loaded.length ? loaded.map((m) => (
          <View key={m} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
            <Text numberOfLines={1} style={{ color: '#CFCFCF', fontSize: 12, flex: 1 }}>• {m}</Text>
            {host && onUnload ? (busy === 'unload_' + m
              ? <ActivityIndicator size="small" color="#F59E0B" />
              : <TouchableOpacity onPress={() => onUnload(host, m)} hitSlop={8}><Text style={{ color: '#F59E0B', fontSize: 11, fontWeight: '700' }}>unload</Text></TouchableOpacity>) : null}
          </View>
        )) : <Text style={{ color: '#5A5A5A', fontSize: 12 }}>{emptyText}</Text>}
      </View>
      {onManage ? (
        <TouchableOpacity onPress={onManage} style={{ marginTop: 2, alignSelf: 'flex-start', borderWidth: 1, borderColor: BORDER, borderRadius: 7, paddingHorizontal: 9, paddingVertical: 4 }}>
          <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>{manageLabel}</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}
