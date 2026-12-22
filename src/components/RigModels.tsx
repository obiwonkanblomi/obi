import { useState, useEffect, useCallback, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, Modal, ActivityIndicator } from 'react-native';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';

const PANEL = '#111111', CARD = '#161616', BORDER = '#242424';
const ACCENT = '#4ADE80', MUTED = '#8A8A8A', TEXT = '#F2F2F2', WARN = '#F59E0B', RED = '#EF4444';

type CatFile = { url: string; folder: string; name: string };
type CatItem = { key: string; label: string; kind: string; sizeGB: number; note: string; files: CatFile[] };
type Job = { id: string; name: string; folder: string; url: string; pct: number; total: number | null; done?: boolean; error?: string | null };
type Installed = { models: Record<string, { name: string; size: number }[]>; diskFreeGB: number | null; diskUsedGB?: number | null; offline?: boolean; error?: string };

const KIND: Record<string, { icon: string; color: string }> = {
  image: { icon: '🎨', color: '#8FB0FF' }, video: { icon: '🎬', color: '#C79BFF' },
  controlnet: { icon: '🧭', color: '#77CC99' }, upscale: { icon: '🔍', color: '#F0A868' },
};
const gb = (bytes?: number | null) => (bytes ? (bytes / 1e9).toFixed(bytes >= 1e9 ? 1 : 2) : null);
const fmtBytes = (n?: number | null) => (n == null ? '' : n >= 1e9 ? (n / 1e9).toFixed(1) + 'GB' : (n / 1e6).toFixed(0) + 'MB');

export function RigModels({ visible, onClose }: { visible: boolean; onClose: () => void }) {
  const { token } = useAuthStore();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  const [catalog, setCatalog] = useState<CatItem[]>([]);
  const [folders, setFolders] = useState<string[]>([]);
  const [installed, setInstalled] = useState<Installed | null>(null);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  // custom download form
  const [url, setUrl] = useState('');
  const [folder, setFolder] = useState('checkpoints');
  const [name, setName] = useState('');
  const [showCustom, setShowCustom] = useState(false);

  const poll = useRef<any>(null);

  const loadCatalog = useCallback(async () => {
    try {
      const j = await (await fetch(`${API_URL}/api/lab/rig-catalog`, { headers })).json();
      if (j.error) throw new Error(j.error);
      setCatalog(j.catalog || []); setFolders(j.folders || []);
      if (j.folders?.length && !j.folders.includes(folder)) setFolder(j.folders[0]);
    } catch (e: any) { setErr(e?.message || 'could not load catalog'); }
  }, [token]); // eslint-disable-line

  const loadInstalled = useCallback(async () => {
    try { setInstalled(await (await fetch(`${API_URL}/api/lab/rig-models`, { headers })).json()); }
    catch (e: any) { setInstalled({ models: {}, diskFreeGB: null, offline: true, error: e?.message }); }
  }, [token]);

  const loadJobs = useCallback(async () => {
    try { const j = await (await fetch(`${API_URL}/api/lab/rig-downloads`, { headers })).json(); setJobs(j.jobs || []); }
    catch { /* transient */ }
  }, [token]);

  useEffect(() => {
    if (!visible) { if (poll.current) clearInterval(poll.current); return; }
    setErr(null); loadCatalog(); loadInstalled(); loadJobs();
    poll.current = setInterval(loadJobs, 1500);
    return () => { if (poll.current) clearInterval(poll.current); };
  }, [visible]); // eslint-disable-line

  // when a download finishes, refresh what's installed
  const prevActive = useRef(0);
  useEffect(() => {
    const active = jobs.filter((j) => !j.done && !j.error).length;
    if (active < prevActive.current) loadInstalled();
    prevActive.current = active;
  }, [jobs]); // eslint-disable-line

  const installedNames = new Set(Object.values(installed?.models || {}).flat().map((f) => f.name));
  const jobFor = (fname: string) => jobs.find((j) => j.name === fname && !j.done && !j.error);
  const isInstalled = (it: CatItem) => it.files.every((f) => installedNames.has(f.name));

  const startCatalog = async (key: string) => {
    setBusy(key); setErr(null);
    try {
      const j = await (await fetch(`${API_URL}/api/lab/rig-download`, { method: 'POST', headers, body: JSON.stringify({ catalog: key }) })).json();
      if (j.error) throw new Error(j.error);
      loadJobs();
    } catch (e: any) { setErr(e?.message || 'could not start download'); } finally { setBusy(null); }
  };
  const startCustom = async () => {
    if (!url.trim()) return;
    setBusy('custom'); setErr(null);
    try {
      const j = await (await fetch(`${API_URL}/api/lab/rig-download`, { method: 'POST', headers, body: JSON.stringify({ url: url.trim(), folder, name: name.trim() || undefined }) })).json();
      if (j.error) throw new Error(j.error);
      setUrl(''); setName(''); loadJobs();
    } catch (e: any) { setErr(e?.message || 'could not start download'); } finally { setBusy(null); }
  };
  const cancel = async (id: string) => {
    try { await fetch(`${API_URL}/api/lab/rig-cancel`, { method: 'POST', headers, body: JSON.stringify({ id }) }); loadJobs(); } catch { /* ignore */ }
  };

  const disk = installed?.diskFreeGB;
  const active = jobs.filter((j) => !j.done && !j.error);
  const recent = jobs.filter((j) => j.done || j.error).slice(0, 4);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#000000CC', justifyContent: 'center', padding: 16 }}>
        <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 640, width: '100%', maxHeight: '92%', alignSelf: 'center', overflow: 'hidden' }}>
          {/* header */}
          <View style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ fontSize: 18 }}>🎮</Text>
              <View style={{ flex: 1 }}>
                <Text style={{ color: TEXT, fontSize: 16, fontWeight: '800' }}>RTX 5070 Ti — gen models</Text>
                <Text style={{ color: MUTED, fontSize: 11 }}>
                  {installed?.offline ? 'rig unreachable — is it powered on?'
                    : disk != null ? `E: ${disk}GB free — downloads land in E:\\ComfyUI\\models`
                    : 'checking the rig…'}
                </Text>
              </View>
              <TouchableOpacity onPress={onClose}><Text style={{ color: MUTED, fontSize: 20 }}>✕</Text></TouchableOpacity>
            </View>
          </View>

          <ScrollView contentContainerStyle={{ padding: 14, gap: 14 }}>
            {err ? <Text style={{ color: '#F87171', fontSize: 12 }}>⚠ {err}</Text> : null}

            {/* active downloads */}
            {active.length ? (
              <View style={{ gap: 8 }}>
                <Text style={{ color: MUTED, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 }}>DOWNLOADING TO THE RIG</Text>
                {active.map((j) => (
                  <View key={j.id} style={{ backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 10, padding: 11, gap: 6 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <Text numberOfLines={1} style={{ color: TEXT, fontSize: 12.5, fontWeight: '700', flex: 1 }}>{j.name}</Text>
                      <Text style={{ color: MUTED, fontSize: 10 }}>{j.folder}</Text>
                      <TouchableOpacity onPress={() => cancel(j.id)} hitSlop={8}><Text style={{ color: WARN, fontSize: 11, fontWeight: '700' }}>cancel</Text></TouchableOpacity>
                    </View>
                    <View style={{ height: 8, backgroundColor: '#0C0C0C', borderRadius: 5, overflow: 'hidden', borderWidth: 1, borderColor: BORDER }}>
                      <View style={{ width: `${Math.min(100, j.pct)}%`, height: '100%', backgroundColor: ACCENT }} />
                    </View>
                    <Text style={{ color: MUTED, fontSize: 10.5 }}>{j.pct}%{j.total ? `  ·  ${fmtBytes(j.total * (j.pct / 100))} / ${fmtBytes(j.total)}` : ''}</Text>
                  </View>
                ))}
              </View>
            ) : null}

            {/* curated catalog */}
            <View style={{ gap: 8 }}>
              <Text style={{ color: MUTED, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 }}>ONE-CLICK MODELS</Text>
              {!catalog.length ? <ActivityIndicator color={ACCENT} /> : catalog.map((it) => {
                const k = KIND[it.kind] || { icon: '📦', color: MUTED };
                const here = isInstalled(it);
                const job = it.files.map((f) => jobFor(f.name)).find(Boolean);
                const tooBig = disk != null && it.sizeGB > disk;
                return (
                  <View key={it.key} style={{ backgroundColor: CARD, borderWidth: 1, borderColor: here ? '#2E4A34' : BORDER, borderRadius: 12, padding: 12, gap: 6 }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                      <Text style={{ fontSize: 14 }}>{k.icon}</Text>
                      <Text style={{ color: TEXT, fontSize: 13.5, fontWeight: '700', flex: 1 }}>{it.label}</Text>
                      <Text style={{ color: MUTED, fontSize: 10.5 }}>≈ {it.sizeGB}GB</Text>
                      {here ? <Text style={{ color: ACCENT, fontSize: 12, fontWeight: '800' }}>✓ on rig</Text>
                        : job ? <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>{job.pct}% ›</Text>
                        : (
                          <TouchableOpacity disabled={!!busy || !!installed?.offline || tooBig} onPress={() => startCatalog(it.key)}
                            style={{ borderWidth: 1, borderColor: tooBig ? '#3A2A2A' : ACCENT, borderRadius: 8, paddingHorizontal: 12, paddingVertical: 5, opacity: busy === it.key ? 0.6 : 1 }}>
                            <Text style={{ color: tooBig ? RED : ACCENT, fontSize: 12, fontWeight: '800' }}>{tooBig ? 'no room' : 'Download'}</Text>
                          </TouchableOpacity>
                        )}
                    </View>
                    <Text style={{ color: MUTED, fontSize: 11, lineHeight: 15 }}>
                      <Text style={{ color: k.color, fontWeight: '700' }}>{it.kind}</Text>{'  ·  '}{it.note}
                    </Text>
                  </View>
                );
              })}
            </View>

            {/* custom URL */}
            <View style={{ gap: 8 }}>
              <TouchableOpacity onPress={() => setShowCustom((s) => !s)}>
                <Text style={{ color: MUTED, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 }}>{showCustom ? '▾' : '▸'} CUSTOM — PASTE A MODEL URL</Text>
              </TouchableOpacity>
              {showCustom ? (
                <View style={{ gap: 8 }}>
                  <TextInput value={url} onChangeText={setUrl} autoCapitalize="none" placeholder="https://huggingface.co/…/resolve/main/model.safetensors" placeholderTextColor={MUTED}
                    style={{ color: TEXT, fontSize: 12, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 8 }} />
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {folders.map((f) => (
                      <TouchableOpacity key={f} onPress={() => setFolder(f)}
                        style={{ borderWidth: 1, borderColor: folder === f ? ACCENT : BORDER, backgroundColor: folder === f ? '#132018' : 'transparent', borderRadius: 8, paddingHorizontal: 9, paddingVertical: 4 }}>
                        <Text style={{ color: folder === f ? ACCENT : MUTED, fontSize: 11, fontWeight: '700' }}>{f}</Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                  <View style={{ flexDirection: 'row', gap: 6 }}>
                    <TextInput value={name} onChangeText={setName} autoCapitalize="none" placeholder="filename (optional — inferred from URL)" placeholderTextColor={MUTED}
                      style={{ flex: 1, color: TEXT, fontSize: 12, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 7 }} />
                    <TouchableOpacity disabled={!url.trim() || !!busy || !!installed?.offline} onPress={startCustom}
                      style={{ borderWidth: 1, borderColor: url.trim() ? ACCENT : BORDER, borderRadius: 9, paddingHorizontal: 16, justifyContent: 'center', opacity: busy === 'custom' ? 0.6 : 1 }}>
                      <Text style={{ color: url.trim() ? ACCENT : MUTED, fontSize: 12, fontWeight: '800' }}>Download</Text>
                    </TouchableOpacity>
                  </View>
                  <Text style={{ color: '#5A5A5A', fontSize: 10.5 }}>Downloads over the rig's own internet, straight into E:\ComfyUI\models\{folder}.</Text>
                </View>
              ) : null}
            </View>

            {/* recent finishes */}
            {recent.length ? (
              <View style={{ gap: 5 }}>
                <Text style={{ color: MUTED, fontSize: 11, fontWeight: '800', letterSpacing: 0.5 }}>RECENT</Text>
                {recent.map((j) => (
                  <Text key={j.id} numberOfLines={1} style={{ color: j.error ? '#F87171' : ACCENT, fontSize: 11.5 }}>
                    {j.error ? '⚠' : '✓'} {j.name}{j.error ? ` — ${j.error}` : ' — installed'}
                  </Text>
                ))}
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
