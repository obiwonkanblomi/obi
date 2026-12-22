import { useState, useEffect, useCallback, useRef } from 'react';
import { View, Text, TextInput, TouchableOpacity, ScrollView, Modal, ActivityIndicator } from 'react-native';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';

const PANEL = '#111111', CARD = '#161616', BORDER = '#242424';
const ACCENT = '#4ADE80', MUTED = '#8A8A8A', TEXT = '#F2F2F2', WARN = '#F59E0B', RED = '#EF4444';

type HFModel = { id: string; downloads: number; likes: number; trending: number; task: string; tags: string[]; updated?: string; format?: string };
type HFFile = { quant: string; files: number; bytes: number };
type MlxQuant = { quant: string; variant: string; files: number; bytes: number };   // one quant subfolder of a multi-quant MLX repo ('root' = the repo root's own quant)
type HFDetail = {
  id: string; author?: string | null; downloads: number; likes: number; task: string; tags: string[];
  library?: string | null; license?: string | null; lastModified?: string | null; format?: string | null; mlx?: boolean;
  params: number | null; quants: string[]; files?: HFFile[]; mlxQuants?: MlxQuant[]; gguf_count: number; description: string;
};
// format badge (GGUF = Ollama-pullable, MLX = Apple-silicon) so recent MLX releases are easy to spot
function FormatBadge({ format }: { format?: string | null }) {
  if (!format) return null;
  const mlx = /mlx/i.test(format), both = /\+/.test(format);
  const label = both ? 'GGUF·MLX' : mlx ? 'MLX' : 'GGUF';
  const color = mlx && !both ? '#a78bfa' : ACCENT;
  return <Text style={{ color, fontSize: 9.5, fontWeight: '800', borderWidth: 1, borderColor: color, borderRadius: 5, paddingHorizontal: 5, paddingVertical: 1 }}>{label}</Text>;
}
type Host = { ram?: number | null; diskFree?: number | null; up?: boolean };
type Pull = { model: string; host: string; status: string; pct: number; done?: boolean; error?: string };
// One entry of the Lab's GET /downloads (via /state) — the backend's activePulls (GGUF) + the relay's
// mlx-active (MLX), per host. Same fields /pull-status served, so it's the progress source here now.
export type DownloadEntry = { model: string; kind: 'gguf' | 'mlx'; pct: number | null; status: string; done: boolean; error: string | null };

const SORTS: { key: string; label: string }[] = [
  { key: 'trending', label: 'Trending' }, { key: 'downloads', label: 'Downloads' },
  { key: 'likes', label: 'Likes' }, { key: 'recent', label: 'Recent' },
];
const PER_PAGE = 12;
const fmt = (n: number) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n || 0));
const fmtParams = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'B' : n >= 1e6 ? Math.round(n / 1e6) + 'M' : String(n));
const fmtBytes = (n: number) => (n >= 1e9 ? (n / 1e9).toFixed(1) + 'GB' : n >= 1e6 ? (n / 1e6).toFixed(0) + 'MB' : n ? (n / 1e3).toFixed(0) + 'KB' : '');
const fmtDate = (s?: string | null) => s ? new Date(s).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' }) : '';
// "org/model-name" → { author, name } — HF renders these as a breadcrumb, author dim, name bold.
function splitId(id: string): { author: string | null; name: string } {
  const i = id.indexOf('/');
  return i < 0 ? { author: null, name: id } : { author: id.slice(0, i), name: id.slice(i + 1) };
}
// Stable hash → hue, so the same author always gets the same fallback avatar color (mirrors HF's own scheme).
function hashHue(s: string): number {
  let h = 0; for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % 360;
}
function Avatar({ name, size = 30 }: { name: string; size?: number }) {
  const hue = hashHue(name || '?');
  return (
    <View style={{ width: size, height: size, borderRadius: size / 3.2, backgroundColor: `hsl(${hue},42%,20%)`, borderWidth: 1, borderColor: `hsl(${hue},42%,32%)`, alignItems: 'center', justifyContent: 'center' }}>
      <Text style={{ color: `hsl(${hue},70%,72%)`, fontSize: size * 0.42, fontWeight: '800' }}>{(name || '?').charAt(0).toUpperCase()}</Text>
    </View>
  );
}
// HF color-codes pipeline tags by task family — a coarse approximation kept to a few hues.
function taskColor(task: string): string {
  const t = (task || '').toLowerCase();
  if (/text-generation|conversational|text2text/.test(t)) return '#60A5FA';
  if (/image|vision|to-image|to-video/.test(t)) return '#F472B6';
  if (/audio|speech/.test(t)) return '#FBBF24';
  if (/embed|sentence|feature-extraction/.test(t)) return '#A78BFA';
  return '#77CC99';
}
// Param class parsed from the id (e.g. "…7B…" → "7B", "8x7b" → "8×7B").
function paramClass(id: string): string | null {
  const m = String(id).toLowerCase().match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*b|(\d+(?:\.\d+)?)\s*b/);
  if (!m) return null;
  return m[1] && m[2] ? `${m[1]}×${m[2]}B` : `${m[3]}B`;
}

// Rough download/RAM footprint from the model id (params × bytes-per-param by quant).
function estSizeGB(id: string): number | null {
  const s = String(id).toLowerCase();
  const mo = s.match(/(\d+(?:\.\d+)?)\s*x\s*(\d+(?:\.\d+)?)\s*b|(\d+(?:\.\d+)?)\s*b/);
  let params = 0;
  if (mo) params = mo[1] && mo[2] ? parseFloat(mo[1]) * parseFloat(mo[2]) : parseFloat(mo[3]);
  if (!params) return null;
  const up = id.toUpperCase();
  const q = up.match(/Q(\d)/);
  const bpp = /F16|BF16/.test(up) ? 2.0 : q ? ({ '2': 0.4, '3': 0.5, '4': 0.6, '5': 0.7, '6': 0.85, '8': 1.1 } as any)[q[1]] || 0.6 : 0.6;
  return Math.round(params * bpp * 10) / 10;
}
function fit(estGB: number | null, h: Host): { label: string; color: string; ok: boolean } {
  if (!h || h.up === false) return { label: 'asleep / unreachable', color: MUTED, ok: false };
  if (!estGB || !h.ram) return { label: 'size unknown', color: MUTED, ok: true };
  if (h.diskFree != null && estGB > h.diskFree) return { label: `not enough disk (${h.diskFree}GB free)`, color: RED, ok: false };
  if (estGB >= h.ram) return { label: `too big for ${h.ram}GB RAM`, color: RED, ok: false };
  if (estGB >= h.ram * 0.8) return { label: 'runs, but tight', color: WARN, ok: true };
  return { label: 'runs comfortably', color: ACCENT, ok: true };
}

// `downloads` = the Lab's live per-host download list (from its 10s /state snapshot); `onRefresh` asks
// the Lab to re-snapshot right now (called after kicking off a pull so progress shows without the wait).
// 2026-09-05: this component used to run its own 1.5s /pull-status poll (GGUF) and a 3s /mlx-pull-status
// poll (MLX) — the latter stored in a local var and never cleared on unmount, so a closed library kept
// hitting the relay until the download finished. /downloads already carries the identical pct/status/
// done/error for both kinds, so progress is now derived from it and both polls are gone.
export function ModelLibrary({ visible, onClose, downloads = {}, onRefresh }: { visible: boolean; onClose: () => void; downloads?: Record<string, DownloadEntry[]>; onRefresh?: () => void }) {
  const { token } = useAuthStore();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const findDl = (host: string, model: string, kind: DownloadEntry['kind']) => (downloads[host] || []).find((d) => d.kind === kind && d.model === model);

  const [search, setSearch] = useState('');
  const [sort, setSort] = useState('trending');
  const [models, setModels] = useState<HFModel[]>([]);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [byName, setByName] = useState('');
  const [confirm, setConfirm] = useState<string | null>(null);      // full pull-name awaiting host choice
  const [hosts, setHosts] = useState<{ mini: Host; mbp: Host } | null>(null);
  // Which GGUF pull the progress popup is showing (identity + the optimistic first frame); live
  // status/pct/done/error come from the `downloads` prop once the backend has the job.
  const [pullSeed, setPullSeed] = useState<Pull | null>(null);
  const pull: Pull | null = (() => {
    if (!pullSeed) return null;
    const live = findDl(pullSeed.host, pullSeed.model, 'gguf');
    if (!live) return pullSeed;
    return { model: pullSeed.model, host: pullSeed.host, status: live.status, pct: live.pct ?? 0, done: live.done, error: live.error || pullSeed.error || undefined };
  })();
  const [card, setCard] = useState<HFDetail | null>(null);          // model detail popup
  const [cardBusy, setCardBusy] = useState(false);
  const [quant, setQuant] = useState<string | null>(null);          // selected quantization
  const [mlxQ, setMlxQ] = useState<MlxQuant | null>(null);          // selected MLX quant (multi-quant repos)
  // MLX download to a Mac — identity + optimistic status; done/error come from the `downloads` prop.
  const [mlxSeed, setMlxSeed] = useState<{ host: string; repo: string; variant?: string; status: string; error?: string } | null>(null);
  const mlxDl = (() => {
    if (!mlxSeed) return null;
    const live = findDl(mlxSeed.host, mlxSeed.repo, 'mlx');
    if (!live) return mlxSeed;
    return { ...mlxSeed, status: live.error ? 'error' : live.done ? 'done' : 'downloading', error: live.error || undefined };
  })();

  // Download an HF MLX repo onto a Mac via its mlx_lm.server (Ollama can't run MLX). Progress via `downloads`.
  // `variant` narrows a multi-quant repo to one quant subfolder — without it the whole repo (every quant) downloads.
  const startMlxPull = async (host: string, repo: string, variant?: string) => {
    setMlxSeed({ host, repo, variant, status: 'downloading' });
    try {
      const j = await (await fetch(`${API_URL}/api/lab/mlx-pull`, { method: 'POST', headers, body: JSON.stringify({ host, repo, variant }) })).json();
      if (j.error) throw new Error(j.error);
      onRefresh?.();
    } catch (e: any) { setMlxSeed({ host, repo, variant, status: 'error', error: e.message }); }
  };

  // Open the model-card popup — fetch detail (params, quants, README).
  const openCard = async (id: string) => {
    setCard(null); setCardBusy(true); setQuant(null); setMlxQ(null);
    try {
      const j = await (await fetch(`${API_URL}/api/lab/hf-model?id=${encodeURIComponent(id)}`, { headers })).json();
      if (j.error) throw new Error(j.error);
      setCard(j);
      setQuant((j.quants || []).find((q: string) => /^Q4_K_M$/i.test(q)) || (j.quants || [])[0] || null);
      setMlxQ((j.mlxQuants || []).find((q: MlxQuant) => q.variant === 'root') || (j.mlxQuants || [])[0] || null);
    } catch (e: any) { setErr(e?.message || 'could not load model'); } finally { setCardBusy(false); }
  };

  const load = useCallback(async () => {
    setLoading(true); setErr(null);
    try {
      const u = `${API_URL}/api/lab/hf-search?sort=${sort}&search=${encodeURIComponent(search)}`;
      const j = await (await fetch(u, { headers })).json();
      setModels(Array.isArray(j.models) ? j.models : []); setPage(0);
      if (j.error) setErr(j.error);
    } catch (e: any) { setErr(e?.message || 'search failed'); } finally { setLoading(false); }
  }, [sort, search, token]);
  useEffect(() => { if (visible) load(); }, [visible, sort]); // eslint-disable-line
  // Search-as-you-type — debounced, so results (e.g. "deepseek") appear without
  // having to press Enter. The initial open + sort changes are handled above.
  const firstRun = useRef(true);
  useEffect(() => {
    if (!visible) return;
    if (firstRun.current) { firstRun.current = false; return; }   // don't double-load on open
    const t = setTimeout(() => load(), 400);
    return () => clearTimeout(t);
  }, [search]); // eslint-disable-line

  // Open the confirm popup — fetch host capacity so we can show disk + fit.
  const openConfirm = async (model: string) => {
    setConfirm(model); setHosts(null);
    try { setHosts(await (await fetch(`${API_URL}/api/lab/host-info`, { headers })).json()); }
    catch { setHosts({ mini: {}, mbp: { up: false } }); }
  };

  // Reopening the Lab (or just this popup) should surface whatever's already downloading in the
  // background, instead of starting blank. The pull runs detached on the backend (see /api/lab/pull) —
  // closing this modal, the tab, or the whole app doesn't stop it. Read from the `downloads` prop
  // (the same activePulls the old /pull-active served).
  useEffect(() => {
    if (!visible) return;
    const all = Object.entries(downloads).flatMap(([host, list]) => list.filter((d) => d.kind === 'gguf').map((d) => ({ host, ...d })));
    const inFlight = all.find((p) => !p.done && !p.error) || all[0];
    if (inFlight) setPullSeed({ model: inFlight.model, host: inFlight.host, status: inFlight.status, pct: inFlight.pct ?? 0, done: inFlight.done, error: inFlight.error || undefined });
  }, [visible]); // eslint-disable-line

  const startPull = async (model: string, host: string) => {
    setConfirm(null);
    setPullSeed({ model, host, status: 'starting…', pct: 0 });
    try {
      const j = await (await fetch(`${API_URL}/api/lab/pull`, { method: 'POST', headers, body: JSON.stringify({ host, model }) })).json();
      if (j.error) { setPullSeed((p) => p && { ...p, error: j.error, status: 'error' }); return; }
      onRefresh?.();   // pick the new job up in the next snapshot right away
    } catch (e: any) { setPullSeed((p) => p && { ...p, error: e?.message || 'pull failed', status: 'error' }); }
  };

  // Hide the popup only — the pull keeps running on the backend regardless.
  // Reopening the Lab (the `downloads` effect above) will pick it back up.
  const dismissPull = () => setPullSeed(null);
  // Actually stop the download (the "Cancel" button, only shown while running).
  const cancelPull = () => {
    const p = pull;
    if (p) fetch(`${API_URL}/api/lab/pull-cancel`, { method: 'POST', headers, body: JSON.stringify({ host: p.host, model: p.model }) }).catch(() => {});
    setPullSeed(null);
  };
  const paged = models.slice(page * PER_PAGE, page * PER_PAGE + PER_PAGE);
  const maxPage = Math.max(0, Math.ceil(models.length / PER_PAGE) - 1);

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: '#000000CC', justifyContent: 'center', padding: 16 }}>
        <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 720, width: '100%', maxHeight: '92%', alignSelf: 'center', overflow: 'hidden' }}>
          {/* header */}
          <View style={{ padding: 14, borderBottomWidth: 1, borderBottomColor: BORDER, gap: 10 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
              <Text style={{ color: TEXT, fontSize: 16, fontWeight: '800', flex: 1 }}>Model library</Text>
              <TouchableOpacity onPress={onClose}><Text style={{ color: MUTED, fontSize: 20 }}>✕</Text></TouchableOpacity>
            </View>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TextInput value={search} onChangeText={setSearch} onSubmitEditing={load} autoCapitalize="none" placeholder="search HuggingFace (GGUF) — e.g. deepseek, qwen, llama…" placeholderTextColor={MUTED}
                style={{ flex: 1, color: TEXT, fontSize: 13, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 8 }} />
              <TouchableOpacity onPress={load} style={{ borderWidth: 1, borderColor: ACCENT, borderRadius: 9, paddingHorizontal: 16, justifyContent: 'center' }}>
                <Text style={{ color: ACCENT, fontSize: 12, fontWeight: '800' }}>Search</Text>
              </TouchableOpacity>
            </View>
            <View style={{ flexDirection: 'row', gap: 6 }}>
              {SORTS.map((s) => (
                <TouchableOpacity key={s.key} onPress={() => setSort(s.key)}
                  style={{ borderWidth: 1, borderColor: sort === s.key ? ACCENT : BORDER, backgroundColor: sort === s.key ? '#132018' : 'transparent', borderRadius: 8, paddingHorizontal: 10, paddingVertical: 5 }}>
                  <Text style={{ color: sort === s.key ? ACCENT : MUTED, fontSize: 12, fontWeight: '700' }}>{s.label}</Text>
                </TouchableOpacity>
              ))}
            </View>
            {/* pull by name (Ollama library or hf.co/…) */}
            <View style={{ flexDirection: 'row', gap: 6 }}>
              <TextInput value={byName} onChangeText={setByName} placeholder="or pull by name: llama3.3  ·  hf.co/user/repo:Q4_K_M" placeholderTextColor={MUTED}
                style={{ flex: 1, color: TEXT, fontSize: 12, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 9, paddingHorizontal: 11, paddingVertical: 7 }} />
              <TouchableOpacity disabled={!byName.trim()} onPress={() => openConfirm(byName.trim())}
                style={{ borderWidth: 1, borderColor: byName.trim() ? ACCENT : BORDER, borderRadius: 9, paddingHorizontal: 14, justifyContent: 'center' }}>
                <Text style={{ color: byName.trim() ? ACCENT : MUTED, fontSize: 12, fontWeight: '800' }}>Pull</Text>
              </TouchableOpacity>
            </View>
          </View>

          {/* results */}
          <ScrollView style={{ maxHeight: 460 }}>
            {err ? <Text style={{ color: '#F87171', fontSize: 12, padding: 14 }}>⚠ {err}</Text> : null}
            {loading ? <View style={{ padding: 30, alignItems: 'center' }}><ActivityIndicator color={ACCENT} /></View> : null}
            {!loading && paged.map((m) => {
              const est = estSizeGB(m.id); const pc = paramClass(m.id);
              const { author, name } = splitId(m.id);
              return (
                <TouchableOpacity key={m.id} onPress={() => openCard(m.id)} activeOpacity={0.6}
                  style={{ flexDirection: 'row', alignItems: 'center', gap: 11, paddingHorizontal: 14, paddingVertical: 11, borderBottomWidth: 1, borderBottomColor: '#1B1B1B' }}>
                  <Avatar name={author || name} />
                  <View style={{ flex: 1 }}>
                    <Text numberOfLines={1} style={{ fontSize: 13 }}>
                      {author ? <Text style={{ color: MUTED, fontWeight: '600' }}>{author}<Text style={{ color: '#4A4A4A' }}> / </Text></Text> : null}
                      <Text style={{ color: TEXT, fontWeight: '800' }}>{name}</Text>
                    </Text>
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 4, alignItems: 'center' }}>
                      {m.task ? (
                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                          <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: taskColor(m.task) }} />
                          <Text style={{ color: taskColor(m.task), fontSize: 10, fontWeight: '700' }}>{m.task}</Text>
                        </View>
                      ) : null}
                      {pc ? <Text style={{ color: '#8FB0FF', fontSize: 11, fontWeight: '800' }}>{pc}</Text> : null}
                      <FormatBadge format={m.format} />
                      {est ? <Text style={{ color: MUTED, fontSize: 10 }}>≈ {est}GB</Text> : null}
                      <Text style={{ color: MUTED, fontSize: 11 }}>↓ {fmt(m.downloads)}   ♥ {fmt(m.likes)}</Text>
                    </View>
                  </View>
                  <Text style={{ color: ACCENT, fontSize: 14, fontWeight: '800' }}>›</Text>
                </TouchableOpacity>
              );
            })}
            {!loading && !paged.length && !err ? <Text style={{ color: MUTED, fontSize: 12, padding: 20, textAlign: 'center' }}>no models</Text> : null}
          </ScrollView>

          {/* pagination */}
          {maxPage > 0 ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 18, padding: 10, borderTopWidth: 1, borderTopColor: BORDER }}>
              <TouchableOpacity disabled={page === 0} onPress={() => setPage((p) => Math.max(0, p - 1))}><Text style={{ color: page === 0 ? '#3A3A3A' : ACCENT, fontSize: 13, fontWeight: '700' }}>‹ prev</Text></TouchableOpacity>
              <Text style={{ color: MUTED, fontSize: 12 }}>{page + 1} / {maxPage + 1}</Text>
              <TouchableOpacity disabled={page >= maxPage} onPress={() => setPage((p) => Math.min(maxPage, p + 1))}><Text style={{ color: page >= maxPage ? '#3A3A3A' : ACCENT, fontSize: 13, fontWeight: '700' }}>next ›</Text></TouchableOpacity>
            </View>
          ) : null}
        </View>
      </View>

      {/* --- confirm popup: which Mac + disk + fit --- */}
      {confirm ? (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#000000DD', justifyContent: 'center', padding: 22 }}>
          <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 440, width: '100%', alignSelf: 'center', padding: 18, gap: 12 }}>
            <Text style={{ color: MUTED, fontSize: 11, fontWeight: '700', letterSpacing: 0.5 }}>DOWNLOAD TO WHICH MAC?</Text>
            <Text numberOfLines={2} style={{ color: TEXT, fontSize: 14, fontWeight: '700' }}>{confirm}{estSizeGB(confirm) ? `  ·  ≈ ${estSizeGB(confirm)}GB` : ''}</Text>
            {!hosts ? <ActivityIndicator color={ACCENT} /> : ([['mini', 'Mac mini'], ['mbp', 'MBP M1 Max']] as const).map(([key, label]) => {
              const h = (hosts as any)[key] as Host;
              const v = fit(estSizeGB(confirm), h);
              return (
                <TouchableOpacity key={key} disabled={!v.ok} onPress={() => v.ok && startPull(confirm, key)}
                  style={{ borderWidth: 1, borderColor: v.ok ? BORDER : '#2A1A1A', borderRadius: 12, padding: 13, backgroundColor: CARD, opacity: v.ok ? 1 : 0.6 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                    <Text style={{ color: TEXT, fontSize: 14, fontWeight: '700', flex: 1 }}>{key === 'mini' ? '🖥' : '💻'} {label}</Text>
                    <Text style={{ color: v.color, fontSize: 12, fontWeight: '700' }}>{v.label}</Text>
                  </View>
                  <Text style={{ color: MUTED, fontSize: 11, marginTop: 3 }}>
                    {h.up === false ? 'not reachable right now' : `${h.ram ?? '?'}GB RAM · ${h.diskFree ?? '?'}GB free`}
                  </Text>
                </TouchableOpacity>
              );
            })}
            <TouchableOpacity onPress={() => setConfirm(null)} style={{ alignItems: 'center', paddingVertical: 6 }}><Text style={{ color: MUTED, fontSize: 13 }}>Cancel</Text></TouchableOpacity>
          </View>
        </View>
      ) : null}

      {/* --- model card: details + quant picker --- */}
      {card || cardBusy ? (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#000000E0', justifyContent: 'center', padding: 18 }}>
          <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 520, width: '100%', maxHeight: '88%', alignSelf: 'center', overflow: 'hidden' }}>
            {cardBusy || !card ? <View style={{ padding: 40, alignItems: 'center' }}><ActivityIndicator color={ACCENT} /></View> : (() => {
              const { author, name } = splitId(card.id);
              const filesByQuant = new Map((card.files || []).map((f) => [f.quant, f]));
              return (
              <>
                <View style={{ padding: 16, borderBottomWidth: 1, borderBottomColor: BORDER, gap: 10 }}>
                  <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 10 }}>
                    <Avatar name={author || name} size={36} />
                    <View style={{ flex: 1 }}>
                      <Text style={{ fontSize: 15 }}>
                        {author ? <Text style={{ color: MUTED, fontWeight: '700' }}>{author}<Text style={{ color: '#4A4A4A' }}> / </Text></Text> : null}
                        <Text style={{ color: TEXT, fontWeight: '800' }}>{name}</Text>
                      </Text>
                      {card.lastModified ? <Text style={{ color: '#6A6A6A', fontSize: 10.5, marginTop: 1 }}>Updated {fmtDate(card.lastModified)}</Text> : null}
                    </View>
                    <TouchableOpacity onPress={() => setCard(null)}><Text style={{ color: MUTED, fontSize: 20 }}>✕</Text></TouchableOpacity>
                  </View>
                  {/* pill row — task / library / license, HF-style badges */}
                  <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                    {card.task ? (
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>
                        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: taskColor(card.task) }} />
                        <Text style={{ color: '#CFCFCF', fontSize: 10.5, fontWeight: '700' }}>{card.task}</Text>
                      </View>
                    ) : null}
                    {card.library ? <Text style={{ color: '#CFCFCF', fontSize: 10.5, fontWeight: '700', backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>🧩 {card.library}</Text> : null}
                    <FormatBadge format={card.format} />
                    {card.license ? <Text style={{ color: '#CFCFCF', fontSize: 10.5, fontWeight: '700', backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>📄 {card.license}</Text> : null}
                    {(card.params ? fmtParams(card.params) : paramClass(card.id)) ? <Text style={{ color: '#8FB0FF', fontSize: 10.5, fontWeight: '800', backgroundColor: '#152238', borderWidth: 1, borderColor: '#2A3F5F', borderRadius: 6, paddingHorizontal: 8, paddingVertical: 3 }}>{card.params ? fmtParams(card.params) : paramClass(card.id)} params</Text> : null}
                  </View>
                  {/* stats strip */}
                  <View style={{ flexDirection: 'row', gap: 16 }}>
                    <Text style={{ color: MUTED, fontSize: 12 }}>↓ <Text style={{ color: TEXT, fontWeight: '700' }}>{fmt(card.downloads)}</Text> downloads</Text>
                    <Text style={{ color: MUTED, fontSize: 12 }}>♥ <Text style={{ color: TEXT, fontWeight: '700' }}>{fmt(card.likes)}</Text> likes</Text>
                  </View>
                </View>
                <ScrollView style={{ maxHeight: 320 }} contentContainerStyle={{ padding: 16, gap: 14 }}>
                  <View style={{ gap: 6 }}>
                    <Text style={{ color: MUTED, fontSize: 10.5, fontWeight: '800', letterSpacing: 0.6, borderBottomWidth: 1, borderBottomColor: BORDER, paddingBottom: 6 }}>MODEL CARD</Text>
                    {card.description ? <Text style={{ color: '#CFCFCF', fontSize: 12.5, lineHeight: 18 }}>{card.description}</Text> : <Text style={{ color: MUTED, fontSize: 12 }}>No description available.</Text>}
                  </View>
                  {card.tags?.length ? <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>{card.tags.map((t) => <Text key={t} style={{ color: '#6A6A6A', fontSize: 10, backgroundColor: CARD, borderWidth: 1, borderColor: BORDER, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2 }}>{t}</Text>)}</View> : null}

                  {card.quants?.length ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: MUTED, fontSize: 10.5, fontWeight: '800', letterSpacing: 0.6, borderBottomWidth: 1, borderBottomColor: BORDER, paddingBottom: 6 }}>
                        FILES AND VERSIONS · {card.gguf_count} GGUF file{card.gguf_count === 1 ? '' : 's'}
                      </Text>
                      <View style={{ gap: 5 }}>
                        {card.quants.map((q) => {
                          const f = filesByQuant.get(q);
                          const sel = quant === q;
                          return (
                            <TouchableOpacity key={q} onPress={() => setQuant(q)}
                              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: sel ? ACCENT : BORDER, backgroundColor: sel ? '#132018' : CARD, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 }}>
                              <Text style={{ fontSize: 12 }}>{sel ? '🟢' : '⚪'}</Text>
                              <Text style={{ color: sel ? ACCENT : '#CFCFCF', fontSize: 12.5, fontWeight: '700', flex: 1 }}>{q}</Text>
                              {f && f.files > 1 ? <Text style={{ color: MUTED, fontSize: 10.5 }}>{f.files} shards</Text> : null}
                              {f?.bytes ? <Text style={{ color: MUTED, fontSize: 11, fontVariant: ['tabular-nums'] }}>{fmtBytes(f.bytes)}</Text> : null}
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                    </View>
                  ) : card.mlx && card.mlxQuants?.length ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: MUTED, fontSize: 10.5, fontWeight: '800', letterSpacing: 0.6, borderBottomWidth: 1, borderBottomColor: BORDER, paddingBottom: 6 }}>
                        QUANTIZATIONS · {card.mlxQuants.length} in this repo — pick ONE (downloading all is {fmtBytes(card.mlxQuants.reduce((a, q) => a + q.bytes, 0))})
                      </Text>
                      <View style={{ gap: 5 }}>
                        {card.mlxQuants.map((q) => {
                          const sel = mlxQ?.variant === q.variant;
                          return (
                            <TouchableOpacity key={q.variant} onPress={() => setMlxQ(q)}
                              style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: sel ? '#a78bfa' : BORDER, backgroundColor: sel ? '#17131F' : CARD, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 }}>
                              <Text style={{ fontSize: 12 }}>{sel ? '🟣' : '⚪'}</Text>
                              <Text style={{ color: sel ? '#a78bfa' : '#CFCFCF', fontSize: 12.5, fontWeight: '700', flex: 1 }}>{q.quant}</Text>
                              {q.files > 1 ? <Text style={{ color: MUTED, fontSize: 10.5 }}>{q.files} shards</Text> : null}
                              {q.bytes ? <Text style={{ color: MUTED, fontSize: 11, fontVariant: ['tabular-nums'] }}>{fmtBytes(q.bytes)}</Text> : null}
                            </TouchableOpacity>
                          );
                        })}
                      </View>
                      <Text style={{ color: MUTED, fontSize: 10.5, lineHeight: 15 }}>Runs on your Macs via the MLX engine (not Ollama). Only the selected quant is downloaded.</Text>
                    </View>
                  ) : card.mlx && card.files?.length ? (
                    <View style={{ gap: 6 }}>
                      <Text style={{ color: MUTED, fontSize: 10.5, fontWeight: '800', letterSpacing: 0.6, borderBottomWidth: 1, borderBottomColor: BORDER, paddingBottom: 6 }}>MLX MODEL · {card.files[0].files} file{card.files[0].files === 1 ? '' : 's'}</Text>
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, borderWidth: 1, borderColor: '#3A2F5F', backgroundColor: CARD, borderRadius: 8, paddingHorizontal: 10, paddingVertical: 8 }}>
                        <Text style={{ fontSize: 12 }}>🍎</Text>
                        <Text style={{ color: '#a78bfa', fontSize: 12.5, fontWeight: '700', flex: 1 }}>MLX · Apple silicon{card.files[0].bytes ? ` · ${fmtBytes(card.files[0].bytes)}` : ''}</Text>
                      </View>
                      <Text style={{ color: MUTED, fontSize: 10.5, lineHeight: 15 }}>Runs on your Macs via the MLX engine (not Ollama). Use the download buttons below to fetch it onto the mini or the MBP.</Text>
                    </View>
                  ) : <Text style={{ color: WARN, fontSize: 11 }}>No GGUF quants listed — Ollama will pull the repo's default.</Text>}
                </ScrollView>
                <View style={{ padding: 14, borderTopWidth: 1, borderTopColor: BORDER }}>
                  {card.mlx && !card.gguf_count ? (
                    <View style={{ gap: 8 }}>
                      <Text style={{ color: '#a78bfa', fontSize: 11.5, fontWeight: '700' }}>🍎 MLX model{mlxQ ? ` · ${mlxQ.quant}` : ''} — runs on your Apple-silicon Macs (not Ollama). Download it to:</Text>
                      {mlxDl && mlxDl.repo === card.id ? (
                        <Text style={{ color: mlxDl.status === 'done' ? ACCENT : mlxDl.status === 'error' ? RED : WARN, fontSize: 12, fontWeight: '700' }}>
                          {mlxDl.status === 'downloading' ? `⏳ downloading${mlxDl.variant ? ` ${mlxDl.variant}` : ''} to ${mlxDl.host === 'mbp' ? 'MBP' : 'mini'}…` : mlxDl.status === 'done' ? `✓ on ${mlxDl.host === 'mbp' ? 'MBP' : 'mini'} — usable by Adam + in the picker` : `✗ ${mlxDl.error || 'failed'}`}
                        </Text>
                      ) : (
                        <View style={{ flexDirection: 'row', gap: 10 }}>
                          {([['mini', '🖥 mini'], ['mbp', '💻 MBP']] as const).map(([h, label]) => (
                            <TouchableOpacity key={h} onPress={() => startMlxPull(h, card.id, mlxQ?.variant)} style={{ flex: 1, borderWidth: 1, borderColor: '#a78bfa', backgroundColor: '#17131F', borderRadius: 10, paddingVertical: 10, alignItems: 'center' }}>
                              <Text style={{ color: '#a78bfa', fontSize: 12.5, fontWeight: '800' }}>{label}{mlxQ ? ` · ${mlxQ.quant.replace(/ · root$/, '')}` : ''}</Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                      )}
                      <Text style={{ color: MUTED, fontSize: 10, lineHeight: 14 }}>Downloads from HuggingFace onto that Mac, then it's available to Adam and in the model picker. Large repos take a while.</Text>
                    </View>
                  ) : (
                    <TouchableOpacity onPress={() => { const id = card.id; setCard(null); openConfirm(`hf.co/${id}${quant ? ':' + quant : ''}`); }}
                      style={{ backgroundColor: '#132018', borderWidth: 1, borderColor: ACCENT, borderRadius: 10, paddingVertical: 11, alignItems: 'center' }}>
                      <Text style={{ color: ACCENT, fontSize: 13, fontWeight: '800' }}>Download{quant ? ` · ${quant}` : ''} ›</Text>
                    </TouchableOpacity>
                  )}
                </View>
              </>
              );
            })()}
          </View>
        </View>
      ) : null}

      {/* --- pull progress --- */}
      {pull ? (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#000000DD', justifyContent: 'center', padding: 22 }}>
          <View style={{ backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 16, maxWidth: 440, width: '100%', alignSelf: 'center', padding: 18, gap: 12 }}>
            <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8 }}>
              <Text numberOfLines={2} style={{ color: TEXT, fontSize: 14, fontWeight: '700', flex: 1 }}>Pulling {pull.model}</Text>
              <TouchableOpacity onPress={dismissPull}><Text style={{ color: MUTED, fontSize: 18 }}>✕</Text></TouchableOpacity>
            </View>
            <Text style={{ color: MUTED, fontSize: 12 }}>→ {pull.host === 'mini' ? 'Mac mini' : 'MBP M1 Max'}</Text>
            <View style={{ height: 10, backgroundColor: CARD, borderRadius: 6, overflow: 'hidden', borderWidth: 1, borderColor: BORDER }}>
              <View style={{ width: `${Math.min(100, pull.pct)}%`, height: '100%', backgroundColor: pull.error ? RED : ACCENT }} />
            </View>
            <Text style={{ color: pull.error ? '#F87171' : pull.done ? ACCENT : MUTED, fontSize: 12 }}>
              {pull.error ? `⚠ ${pull.error}` : `${pull.status}${pull.pct && !pull.done ? `  ${pull.pct}%` : ''}`}
            </Text>
            {!pull.done && !pull.error ? (
              <>
                <Text style={{ color: '#6A6A6A', fontSize: 10.5, textAlign: 'center' }}>Keeps downloading in the background — close this anytime, reopen the library to check back.</Text>
                <TouchableOpacity onPress={cancelPull} style={{ alignItems: 'center', paddingVertical: 6, borderWidth: 1, borderColor: BORDER, borderRadius: 9 }}>
                  <Text style={{ color: MUTED, fontSize: 13, fontWeight: '700' }}>Cancel download</Text>
                </TouchableOpacity>
              </>
            ) : (
              <TouchableOpacity onPress={dismissPull} style={{ alignItems: 'center', paddingVertical: 6, borderWidth: 1, borderColor: BORDER, borderRadius: 9 }}>
                <Text style={{ color: ACCENT, fontSize: 13, fontWeight: '700' }}>Done</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      ) : null}
    </Modal>
  );
}
