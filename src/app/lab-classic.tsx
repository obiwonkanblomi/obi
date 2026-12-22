// The Lab — admin-only model playground + a direct line to Adam.
//
// Two dropdowns pick the target: SOURCE (Adam · mini · MBP) and MODEL (Adam has
// none). Adam = his real mind (persona/tools/memory, POST /api/lab/adam); a raw
// model = POST /api/lab/chat. Conversations are saved per-device (AsyncStorage)
// and shown as history — a persistent sidebar on desktop, a hamburger drawer on
// mobile.
import { memo, useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore, type ReactNode } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, FlatList, Animated, Modal,
  ScrollView, KeyboardAvoidingView, Platform, Linking, useWindowDimensions, ActivityIndicator,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';
import { Image } from '@/components/cached-image';
import { ChatImage } from '@/components/chat-image';
import { Markdown } from '@/components/LabMarkdown';
import { AdamBrain, type AdamOps } from '@/components/AdamBrain';
import { ModelLibrary, type DownloadEntry } from '@/components/ModelLibrary';
import { ModelLogo } from '@/components/ModelLogo';
import { displayName, setAlias, subscribe as logoStoreSub, getVersion as logoStoreVer } from '@/components/modelLogoStore';
import { PeerIndicator, type PeerStatus } from '@/components/PeerIndicator';
import { router, useLocalSearchParams } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { getSocket } from '@/services/socket';
import { API_URL, mediaUri } from '@/config';

type Source = { url: string; title?: string; image?: string | null };
type Msg = { role: 'user' | 'assistant'; content: string; sources?: Source[]; streaming?: boolean; image?: string; media?: { url: string; caption?: string }[]; thinking?: string };
type Attach = { kind: 'image'; b64: string; name: string; preview: string } | { kind: 'file'; name: string; text: string } | { kind: 'statement'; name: string; b64: string };
type ModelInfo = { name: string; size?: number; capabilities?: string[]; params?: string; ctx?: number; quant?: string; mlx?: boolean };
type HostInfo = { up: boolean; models: ModelInfo[]; loaded: string[] };
type Host = 'mini' | 'mbp';
type Src = 'adam' | Host | 'gen';
type GenModel = { key: string; label: string; note?: string };
type Target = { kind: 'adam' } | { kind: 'model'; host: Host; model: string } | { kind: 'gen'; genKind: 'image' | 'video'; model: string };
// `messages` is only present once a thread has been OPENED (GET /threads/:id) or written locally —
// the list endpoint (GET /threads) ships id/title/source/model/updatedAt/messageCount only (2026-09-05).
type Thread = { id: string; title: string; source: Src; model: string | null; messages?: Msg[]; messageCount?: number; updatedAt: number };
// The Lab's ONE idle poll — GET /api/lab/state, every 10s (2026-09-05). Replaced four independent
// pollers (rig-requests @3s, downloads @5s, adam-ops @5s in AdamBrain + @20s here, rig-session @10s).
type LabState = { rigPending: { id: number; reason: string; created_at: string }[]; rigSession: { active: boolean; scope?: string | null; expires_at?: string | null }; downloads: Record<string, DownloadEntry[]>; adamOps: AdamOps | null; ts: number };

const BG = '#0A0A0A', PANEL = '#141414', BORDER = '#2A2A2A', MUTED = '#888888';
const ACCENT = '#4ADE80', ACCENT_DIM = 'rgba(74,222,128,0.12)', OFF = '#555555';
const DESKTOP = 900;   // px breakpoint for the persistent sidebar

const EMPTY_HOST: HostInfo = { up: false, models: [], loaded: [] };
const HOST_META: Record<Host, { label: string; sub: string }> = {
  mbp: { label: 'MBP', sub: 'cortex' },
  mini: { label: 'mini', sub: 'home' },
};

function fmtSize(bytes?: number) {
  if (!bytes) return '';
  const gb = bytes / 1e9;
  return gb >= 1 ? `${gb.toFixed(gb >= 10 ? 0 : 1)} GB` : `${Math.round(bytes / 1e6)} MB`;
}
function fmtCtx(ctx?: number) { return ctx ? (ctx >= 1024 ? `${Math.round(ctx / 1024)}K` : String(ctx)) : ''; }
function fmtTok(n: number) { return n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}K` : String(Math.round(n)); }
// Ollama capability → icon (from /api/show). completion is universal → skipped.
const CAP_ICON: Record<string, string> = { vision: '👁', tools: '🔧', thinking: '💭', embedding: '🔢', insert: '✏️' };
const capIcons = (caps?: string[]) => (caps || []).map((c) => CAP_ICON[c]).filter(Boolean).join(' ');

// Read an SSE stream from a lab endpoint, invoking onEvent for each JSON event.
// Throws 'NO_STREAM' if the platform can't read the response body (native) → the
// caller falls back to a plain (non-streaming) request.
async function streamRequest(url: string, headers: any, body: any, onEvent: (ev: any) => void, signal?: AbortSignal) {
  const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify({ ...body, stream: true }), signal });
  if (!res.ok) { let j: any = {}; try { j = await res.json(); } catch {} throw new Error(j.error || `error ${res.status}`); }
  const reader = (res as any).body?.getReader?.();
  if (!reader) throw new Error('NO_STREAM');
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const s = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
      if (!s.startsWith('data:')) continue;
      let ev: any; try { ev = JSON.parse(s.slice(5).trim()); } catch { continue; }
      onEvent(ev);
    }
  }
}
function genId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }

// Functional-setState guard: hand back the PREVIOUS value when the polled payload is byte-identical,
// so a no-change poll doesn't re-render the whole Lab tree (2026-09-05). Cheap at these payload sizes.
const keepIfSame = <T,>(next: T) => (prev: T): T => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next);

// Poll `fn` every `ms` — but ONLY while the tab is visible (web). Every Lab poll ultimately reaches real
// hardware (VPS → Postgres, VPS → mini relay → the Macs), and a Lab tab left open in the background was
// doing that all day for nobody. Hidden → the interval stops; visible again → an immediate refresh, then
// the cadence resumes. `deps` restart the loop (e.g. a changed query param); the latest `fn` closure is
// always the one called, so callers don't need to memoize it. Returns a manual `refresh()`.
function usePoll(fn: () => void | Promise<void>, ms: number, enabled = true, deps: any[] = []) {
  const fnRef = useRef(fn); fnRef.current = fn;
  useEffect(() => {
    if (!enabled) return;
    let id: ReturnType<typeof setInterval> | null = null;
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    const start = () => { if (id) return; fnRef.current(); id = setInterval(() => fnRef.current(), ms); };
    const stop = () => { if (id) { clearInterval(id); id = null; } };
    const onVis = () => (hidden() ? stop() : start());
    if (!hidden()) start();
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
    return () => { stop(); if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis); };
  }, [ms, enabled, ...deps]); // eslint-disable-line
  return useCallback(() => { fnRef.current(); }, []);
}
function threadTitle(msgs: Msg[]) {
  const t = (msgs.find((m) => m.role === 'user')?.content || '').trim().replace(/\s+/g, ' ');
  return t ? (t.length > 42 ? t.slice(0, 42) + '…' : t) : 'New chat';
}
function timeAgo(ts: number) {
  const s = Math.max(1, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60); if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60); if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function Dot({ on, size = 7 }: { on: boolean; size?: number }) {
  return <View style={{ width: size, height: size, borderRadius: size, backgroundColor: on ? ACCENT : OFF }} />;
}

// A gently pulsing dot + label for the "waiting for the first token" state.
function ThinkingDots({ label }: { label: string }) {
  const a = useRef(new Animated.Value(0.3)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(a, { toValue: 1, duration: 550, useNativeDriver: true }),
      Animated.timing(a, { toValue: 0.3, duration: 550, useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, [a]);
  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingBottom: 6, gap: 8 }}>
      <Animated.View style={{ width: 8, height: 8, borderRadius: 8, backgroundColor: ACCENT, opacity: a }} />
      <Text style={{ color: MUTED, fontSize: 12 }}>{label}</Text>
    </View>
  );
}

// ── Dropdown: button that opens an absolutely-positioned option list. ──
type Opt = { value: string; label: string; icon?: string; iconNode?: ReactNode; sublabel?: string; right?: ReactNode; disabled?: boolean };
function Dropdown({ value, placeholder, options, onSelect, flex, zIndex = 20 }: {
  value: string | null; placeholder: string; options: Opt[]; onSelect: (v: string) => void; flex?: number; zIndex?: number;
}) {
  const [open, setOpen] = useState(false);
  const selected = options.find((o) => o.value === value);
  return (
    <View style={{ flex, zIndex: open ? zIndex + 100 : zIndex }}>
      <TouchableOpacity onPress={() => setOpen((o) => !o)} activeOpacity={0.8} style={{
        flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8,
        backgroundColor: PANEL, borderWidth: 1, borderColor: open ? ACCENT : BORDER,
        borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10,
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7, flexShrink: 1 }}>
          {selected?.iconNode ? selected.iconNode : selected?.icon ? <Text style={{ fontSize: 14 }}>{selected.icon}</Text> : null}
          <Text numberOfLines={1} style={{ color: selected ? '#FFFFFF' : MUTED, fontSize: 13, fontWeight: '600', flexShrink: 1 }}>
            {selected?.label || placeholder}
          </Text>
        </View>
        <Text style={{ color: MUTED, fontSize: 10 }}>{open ? '▴' : '▾'}</Text>
      </TouchableOpacity>
      {open && (
        <>
          <TouchableOpacity activeOpacity={1} onPress={() => setOpen(false)}
            style={{ position: 'absolute', top: -1000, left: -1000, right: -1000, height: 3000, zIndex: zIndex + 90 }} />
          <View style={{
            position: 'absolute', top: '100%', left: 0, right: 0, marginTop: 4, zIndex: zIndex + 100,
            backgroundColor: '#161616', borderWidth: 1, borderColor: BORDER, borderRadius: 10, overflow: 'hidden',
            shadowColor: '#000', shadowOpacity: 0.5, shadowRadius: 16, shadowOffset: { width: 0, height: 8 },
          }}>
            <ScrollView style={{ maxHeight: 300 }} keyboardShouldPersistTaps="handled">
              {options.map((o, i) => {
                const active = o.value === value;
                return (
                  <TouchableOpacity key={o.value} disabled={o.disabled} onPress={() => { onSelect(o.value); setOpen(false); }}
                    style={{
                      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8,
                      paddingHorizontal: 12, paddingVertical: 10, opacity: o.disabled ? 0.4 : 1,
                      backgroundColor: active ? ACCENT_DIM : 'transparent',
                      borderBottomWidth: i < options.length - 1 ? 1 : 0, borderBottomColor: '#242424',
                    }}>
                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, flexShrink: 1 }}>
                      {o.iconNode ? o.iconNode : o.icon ? <Text style={{ fontSize: 14 }}>{o.icon}</Text> : null}
                      <View style={{ flexShrink: 1 }}>
                        <Text numberOfLines={1} style={{ color: active ? ACCENT : '#EEEEEE', fontSize: 13, fontWeight: '600' }}>{o.label}</Text>
                        {o.sublabel ? <Text numberOfLines={1} style={{ color: MUTED, fontSize: 10.5, marginTop: 1 }}>{o.sublabel}</Text> : null}
                      </View>
                    </View>
                    {o.right}
                  </TouchableOpacity>
                );
              })}
            </ScrollView>
          </View>
        </>
      )}
    </View>
  );
}

// ── Chat-history panel (shared by desktop sidebar + mobile drawer). ──
function HistoryPanel({ threads, activeId, onOpen, onNew, onDelete, onRefresh, onClose, style }: {
  threads: Thread[]; activeId: string | null; onOpen: (t: Thread) => void;
  onNew: () => void; onDelete: (id: string) => void; onRefresh?: () => void; onClose?: () => void; style?: any;
}) {
  return (
    <View style={[{ backgroundColor: '#0C0C0C', borderRightWidth: 1, borderRightColor: BORDER }, style]}>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 14, paddingVertical: 13, borderBottomWidth: 1, borderBottomColor: BORDER }}>
        <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '800', letterSpacing: 1.5 }}>HISTORY</Text>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14 }}>
          {onRefresh ? <TouchableOpacity onPress={onRefresh}><Text style={{ color: MUTED, fontSize: 15 }}>⟳</Text></TouchableOpacity> : null}
          {onClose ? <TouchableOpacity onPress={onClose}><Text style={{ color: MUTED, fontSize: 18 }}>✕</Text></TouchableOpacity> : null}
        </View>
      </View>
      <TouchableOpacity onPress={onNew} activeOpacity={0.85} style={{ margin: 10, borderRadius: 10, borderWidth: 1, borderColor: ACCENT, backgroundColor: ACCENT_DIM, paddingVertical: 10, alignItems: 'center' }}>
        <Text style={{ color: ACCENT, fontWeight: '700', fontSize: 13 }}>+ New chat</Text>
      </TouchableOpacity>
      <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 8, paddingBottom: 12, gap: 4 }}>
        {threads.length === 0 ? (
          <Text style={{ color: OFF, fontSize: 12, textAlign: 'center', paddingTop: 24 }}>No conversations yet</Text>
        ) : threads.map((t) => {
          const active = t.id === activeId;
          return (
            <View key={t.id} style={{ flexDirection: 'row', alignItems: 'center', borderRadius: 8, borderWidth: 1, backgroundColor: active ? ACCENT_DIM : 'transparent', borderColor: active ? 'rgba(74,222,128,0.3)' : 'transparent' }}>
              <TouchableOpacity onPress={() => onOpen(t)} activeOpacity={0.8} style={{ flex: 1, paddingHorizontal: 10, paddingVertical: 8 }}>
                <Text numberOfLines={1} style={{ color: active ? '#FFFFFF' : '#DDDDDD', fontSize: 13, fontWeight: '600' }}>{t.title}</Text>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 5, marginTop: 3 }}>
                  {t.source === 'adam' ? <Text style={{ fontSize: 11 }}>🌱</Text> : <ModelLogo name={t.model || ''} size={13} />}
                  <Text numberOfLines={1} style={{ color: MUTED, fontSize: 10.5, flexShrink: 1 }}>
                    {t.source === 'adam' ? 'Adam' : displayName(t.model || '')} · {timeAgo(t.updatedAt)}
                  </Text>
                </View>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => onDelete(t.id)} style={{ paddingHorizontal: 11, paddingVertical: 10 }}>
                <Text style={{ color: OFF, fontSize: 14 }}>✕</Text>
              </TouchableOpacity>
            </View>
          );
        })}
      </ScrollView>
    </View>
  );
}

// A collapsible reasoning trace for thinking models (think:true) — the model's
// chain of thought, shown above its answer the way reasoning-model UIs do.
function ThinkingBlock({ text, streaming }: { text: string; streaming?: boolean }) {
  const [open, setOpen] = useState(false);
  const show = open || streaming;
  return (
    <View style={{ marginBottom: 10 }}>
      <TouchableOpacity onPress={() => setOpen((o) => !o)} activeOpacity={0.7} style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
        <Text style={{ fontSize: 12 }}>💭</Text>
        <Text style={{ color: MUTED, fontSize: 12, fontWeight: '700' }}>{streaming ? 'Thinking…' : 'Thought process'}</Text>
        <Text style={{ color: MUTED, fontSize: 10 }}>{show ? '▴' : '▾'}</Text>
      </TouchableOpacity>
      {show ? (
        <View style={{ marginTop: 6, borderLeftWidth: 2, borderLeftColor: '#3A3A3A', paddingLeft: 10 }}>
          <Text selectable style={{ color: '#9AA0A6', fontSize: 12.5, lineHeight: 19, fontStyle: 'italic' }}>{text}{streaming ? ' ▍' : ''}</Text>
        </View>
      ) : null}
    </View>
  );
}

// (AdamStream removed 2026-09-05 — defined but never rendered; the inner-monologue stream lives in AdamBrain's expanded bubble.)

// ── Source cards — copied verbatim from the DM chat. ──
function domainOf(url: string) { try { return new URL(url).hostname.replace(/^www\./, ''); } catch { return url; } }
function openUrl(url: string) { Linking.openURL(url).catch(() => {}); }
function SourcePills({ sources }: { sources: Source[] }) {
  return (
    <View style={{ marginTop: 6, alignSelf: 'flex-start', maxWidth: 300, gap: 5 }}>
      {sources.map((s, i) => (
        <TouchableOpacity key={i} onPress={() => openUrl(s.url)} activeOpacity={0.7}
          style={{ flexDirection: 'row', alignItems: 'center', backgroundColor: '#141414', borderColor: '#2A2A2A', borderWidth: 1, borderRadius: 12, padding: 6, gap: 8 }}>
          {s.image ? (
            <Image source={{ uri: s.image }} style={{ width: 38, height: 38, borderRadius: 7, backgroundColor: '#222' }} resizeMode="cover" />
          ) : (
            <View style={{ width: 38, height: 38, borderRadius: 7, backgroundColor: '#222', alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: '#888', fontSize: 16 }}>🔗</Text>
            </View>
          )}
          <View style={{ flexShrink: 1, paddingRight: 4 }}>
            <Text numberOfLines={1} style={{ color: '#ddd', fontSize: 12, fontWeight: '600' }}>{s.title || domainOf(s.url)}</Text>
            <Text numberOfLines={1} style={{ color: '#777', fontSize: 11 }}>{domainOf(s.url)}</Text>
          </View>
        </TouchableOpacity>
      ))}
    </View>
  );
}

// ── Gears of War control on the 🎮 Gears tab ──────────────────────────────────
// A command terminal over /api/lab/gears/* (proxied to adam/gears.js → the rig's
// WarAgent). Sense the match (/perceive), start/stop Adam's autonomous play in a
// role (/squad /solo /coop /stop), pick his brain model, or send a raw order.
type GBlock =
  | { kind: 'user'; text: string }
  | { kind: 'sys'; text: string }
  | { kind: 'ok'; text: string }
  | { kind: 'err'; text: string }
  | { kind: 'scene'; scene: any };

const GEARS_CHARMAP: Record<string, string> = { COGGus: 'COGCole' };
const gDisp = (cls: string = '') => { const s = cls.replace('Pawn_', '').replace('MP', ''); return GEARS_CHARMAP[s] || s; };
const gFmt = (b: any) => `${gDisp(b.class)}@${b.pawn} hp${b.health}${b.pos ? ` [${b.pos.join(',')}]` : ''}`;
const GEARS_HELP = [
  'commands',
  '  /launch              boot Gears of War: Redux + the WarAgent on the rig',
  '  /status              is the game up? in a match? what role?',
  '  /perceive            snapshot the battlefield (bots, health, positions)',
  '  /squad               Adam commands the whole enemy team',
  '  /solo                Adam is one enemy bot',
  '  /coop                Adam plays on YOUR team (co-op)',
  '  /campaign            campaign co-op — Adam commands YOUR squad through the story',
  '     (picking a role just queues Adam — he auto-joins when your match goes live; Launch is separate)',
  '  ⟳ auto-join   (status bar toggle) — when ON, just load the game and Adam auto-starts his last role',
  '  /stop                stop Adam playing (auto-reflects a lesson)',
  '  /score               the live scoreboard (rounds won · kills/deaths)',
  '  /tune [chill|ruthless|default]   retune the game’s own bots (aim/evade/grenades — needs a relaunch)',
  '  /reflect             reflect on the last match → a lesson now',
  '  /notes               show his accumulated Gears lessons',
  '  /model <name>        pick Adam’s brain model for play (any device)',
  '  /models              list every model',
  '  /clear   /help',
  '',
  'Adam now TALKS in-game while he plays — trash talk when he’s against you, callouts in co-op.',
  'His lines land in your game chat and show as 🗣 in the thoughts panel.',
  'you can also type a raw order, e.g.  order smoke geist  ·  say geist get ready  ·  score  ·  perceive',
  'note: live sensing/orders need Gears of War: Redux running in a Warzone bots match on the rig.',
].join('\n');

function GearsTerminal({ authHeaders, hosts }: { authHeaders: any; hosts: { mini: HostInfo; mbp: HostInfo } }) {
  const [blocks, setBlocks] = useState<GBlock[]>([]);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<any>(null);
  const [gModel, setGModel] = useState<string>('');   // '' = default (lfm2 on mini); else 'host/model'
  const [thoughts, setThoughts] = useState<any[]>([]);
  const [showThoughts, setShowThoughts] = useState(true);
  const [notes, setNotes] = useState<any[]>([]);
  const [showNotes, setShowNotes] = useState(false);
  const [target, setTarget] = useState<'rig' | 'ally'>('rig');   // which game machine: PC (rig) or ROG Ally
  // AUTO-JOIN: when on, the tab auto-queues Adam in his last role the moment it sees the game is up and
  // he isn't already playing — so "load the game" is all you do; picking a role manually still works.
  const readLS = (k: string, d: string) => { try { return (typeof localStorage !== 'undefined' && localStorage.getItem(k)) || d; } catch { return d; } };
  const [autoJoin, setAutoJoin] = useState<boolean>(() => readLS('gearsAutoJoin', '1') === '1');
  const [lastRole, setLastRole] = useState<string>(() => readLS('gearsLastRole', 'squad'));
  const autoFiring = useRef(false);
  const manualStop = useRef(false);   // set on manual Stop → suppresses auto-join until the game reloads
  const scrollRef = useRef<any>(null);
  const mono = Platform.OS === 'web' ? 'monospace' : undefined;
  const push = (b: GBlock) => setBlocks((p) => [...p, b]);
  const sys = (text: string) => push({ kind: 'sys', text });
  const scrollEnd = () => setTimeout(() => scrollRef.current?.scrollToEnd?.({ animated: true }), 0);

  const allModels = [
    ...(hosts.mini.models || []).map((m) => ({ host: 'mini' as const, name: m.name })),
    ...(hosts.mbp.models || []).map((m) => ({ host: 'mbp' as const, name: m.name })),
  ];
  const resolveModel = (q: string) => {
    let host: string | null = null; let name = q.trim();
    const at = name.match(/@(mini|mbp)\s*$/i);
    if (at) { host = at[1].toLowerCase(); name = name.slice(0, at.index).trim(); }
    const pool = host ? allModels.filter((m) => m.host === host) : allModels;
    return pool.find((m) => m.name === name) || pool.find((m) => m.name.toLowerCase().includes(name.toLowerCase())) || null;
  };

  const refreshStatus = async () => {
    try { const r = await fetch(`${API_URL}/api/lab/gears/status?target=${target}`, { headers: authHeaders }); const j = await r.json(); setStatus(keepIfSame(j)); } catch { /* */ }
  };
  usePoll(refreshStatus, 8000, true, [target]);   // paused while the tab is hidden

  // Trash-talk ratings — 👍/👎 on his 🗣 lines. Loved lines steer his future quips (style exemplars),
  // hated ones become a banned style + output filter, applied by the bridge within ~a minute.
  const [talkRatings, setTalkRatings] = useState<Record<string, 1 | -1>>({});
  useEffect(() => {
    fetch(`${API_URL}/api/lab/gears/ratings`, { headers: authHeaders }).then((r) => r.json())
      .then((j) => { const m: Record<string, 1 | -1> = {}; for (const x of (j.ratings || [])) m[x.text] = x.rating; setTalkRatings(m); })
      .catch(() => { /* none yet */ });
  }, []); // eslint-disable-line
  const rateTalk = (text: string, rating: 1 | -1) => {
    const line = String(text).replace(/\s+/g, ' ').trim().slice(0, 140);
    setTalkRatings((prev) => ({ ...prev, [line]: rating }));
    fetch(`${API_URL}/api/lab/gears/rate`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ text: line, rating }) }).catch(() => { /* best-effort */ });
  };
  // Poll Adam's live thoughts (only while shown, and only while the tab is visible).
  usePoll(async () => {
    try { const r = await fetch(`${API_URL}/api/lab/gears/thoughts?n=30`, { headers: authHeaders }); const j = await r.json(); setThoughts(keepIfSame(j.thoughts || [])); } catch { /* */ }
  }, 3000, showThoughts);

  const post = async (path: string, body?: any) => {
    const r = await fetch(`${API_URL}/api/lab/gears/${path}`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ target, ...(body || {}) }) });
    return r.json().catch(() => ({}));
  };
  const sendRaw = async (cmd: string) => {
    setBusy(true); push({ kind: 'user', text: cmd });
    try {
      const j = await post('cmd', { cmd });
      if (cmd.trim() === 'perceive' && j && j.bots !== undefined) push({ kind: 'scene', scene: j });
      else if (j && (j.ok === false || j.error)) push({ kind: 'err', text: j.err || j.error || 'no reply' });
      else push({ kind: 'ok', text: typeof j === 'object' ? JSON.stringify(j) : String(j) });
    } catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
    finally { setBusy(false); scrollEnd(); }
  };
  const doPerceive = () => sendRaw('perceive');
  const doPlay = async (mode: string, opts: { auto?: boolean } = {}) => {
    setBusy(true);
    manualStop.current = false;   // starting a role clears any prior manual-stop suppression
    if (mode !== 'stop') { setLastRole(mode); try { localStorage?.setItem('gearsLastRole', mode); } catch { /* */ } }
    const slash = gModel.indexOf('/');
    const body: any = { mode };   // just QUEUE Adam in this role; he auto-injects when the match is live. Launch is separate.
    if (gModel) { body.host = gModel.slice(0, slash); body.model = gModel.slice(slash + 1); }
    push({ kind: 'user', text: `${opts.auto ? '⟳ auto ' : ''}/${mode}${gModel ? ` (${body.model})` : ''}` });
    try { const j = await post('play', body); if (j.ok) push({ kind: 'sys', text: `▸ ${j.note || ('queued ' + mode)}` }); else push({ kind: 'err', text: j.error || 'failed to start' }); }
    catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
    finally { refreshStatus(); setBusy(false); scrollEnd(); }
  };
  const doStop = async () => { manualStop.current = true; setBusy(true); push({ kind: 'user', text: '/stop' }); try { const j = await post('stop'); push({ kind: 'sys', text: (j.note || 'stopped.') + (j.reflecting ? ' Reflecting on the match…' : '') }); } catch { /* */ } finally { refreshStatus(); setBusy(false); setTimeout(loadNotes, 9000); } };
  // AUTO-JOIN watcher: once the game is up and Adam isn't already playing, auto-queue his last role.
  // Suppressed after a manual Stop until the game is reloaded (gameUp cycles), so Stop really means stop.
  const prevGameUp = useRef(false);
  useEffect(() => {
    const up = !!status?.gameUp, playing = !!status?.playing;
    if (prevGameUp.current && !up) manualStop.current = false;   // game closed → reset suppression for the next load
    prevGameUp.current = up;
    if (!autoJoin || busy || autoFiring.current || manualStop.current) return;
    if (up && !playing) {
      autoFiring.current = true;
      doPlay(lastRole, { auto: true }).finally(() => { setTimeout(() => { autoFiring.current = false; }, 12000); });
    }
  }, [status, autoJoin, lastRole, busy]);
  const loadNotes = async () => { try { const r = await fetch(`${API_URL}/api/lab/gears/notes`, { headers: authHeaders }); const j = await r.json(); setNotes(j.notes || []); } catch { /* */ } };
  const doReflect = async () => {
    setBusy(true); push({ kind: 'user', text: '/reflect' });
    try { const j = await post('reflect'); if (j.ok) push({ kind: 'sys', text: `▸ reflected — ${j.count || 0} lesson(s) saved${j.takeaway ? `. Takeaway: ${j.takeaway}` : ''}` }); else push({ kind: 'err', text: j.error || 'nothing to reflect on yet' }); }
    catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
    finally { setBusy(false); loadNotes(); setShowNotes(true); scrollEnd(); }
  };
  useEffect(() => { loadNotes(); }, []);
  const doLaunch = async () => {
    setBusy(true); push({ kind: 'user', text: '/launch' });
    try { const j = await post('launch'); if (j.ok) push({ kind: 'sys', text: `▸ ${j.note}` }); else push({ kind: 'err', text: j.error || 'launch failed' }); }
    catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
    finally { setBusy(false); scrollEnd(); setTimeout(refreshStatus, 6000); }   // game takes a bit to come up
  };

  const handleCommand = (line: string) => {
    const parts = line.slice(1).trim().split(/\s+/);
    const cmd = (parts.shift() || '').toLowerCase();
    const arg = parts.join(' ');
    switch (cmd) {
      case 'help': sys(GEARS_HELP); break;
      case 'clear': setBlocks([]); break;
      case 'status': (async () => {
        push({ kind: 'user', text: '/status' });
        try {
          const r = await fetch(`${API_URL}/api/lab/gears/status`, { headers: authHeaders }); const j = await r.json(); setStatus(j);
          sys(`game: ${j.gameUp ? 'up' : 'not running'}${j.gameUp ? ` · ${j.inMatch ? j.bots + ' bots in a match' : 'no match yet'}` : ''}${j.playing ? ` · playing ${j.mode}` : ''}${j.note ? '\n' + j.note : ''}`);
        } catch { sys('status check failed'); }
        scrollEnd();
      })(); break;
      case 'perceive': doPerceive(); break;
      case 'launch': case 'start': doLaunch(); break;
      case 'reflect': doReflect(); break;
      case 'notes': setShowNotes(true); loadNotes(); break;
      case 'squad': case 'enemy': doPlay('squad'); break;
      case 'solo': doPlay('solo'); break;
      case 'coop': case 'co-op': case 'ally': doPlay('coop'); break;
      case 'campaign': case 'story': doPlay('campaign'); break;
      case 'stop': doStop(); break;
      case 'score': (async () => {
        push({ kind: 'user', text: '/score' });
        try {
          const j = await post('cmd', { cmd: 'score' });
          if (j && j.ok) {
            const t = (j.teams || []).map((x: any) => `team ${x.index}: ${x.score}`).join('  ·  ') || '(no teams)';
            const p = (j.players || []).map((x: any) => `  ${x.human ? '👤' : '🤖'} ${(x.name || '?').padEnd(14)} team ${x.team}  score ${x.score}  deaths ${x.deaths}`).join('\n');
            sys(`${t}\n${p || '  (no players)'}`);
          } else push({ kind: 'err', text: (j && (j.err || j.error)) || 'no scoreboard — in a match?' });
        } catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
        scrollEnd();
      })(); break;
      case 'tune': (async () => {
        push({ kind: 'user', text: `/tune${arg ? ' ' + arg : ''}` });
        try {
          if (!arg) {
            const r = await fetch(`${API_URL}/api/lab/gears/ai`, { headers: authHeaders }); const j = await r.json();
            if (j.ok) sys(Object.entries(j.knobs as any).map(([k, v]: any) => `  ${k.padEnd(19)} versus ${v.tdm ?? '—'} · campaign ${v.campaign ?? '—'}`).join('\n') + '\n\npresets: /tune chill · /tune ruthless · /tune default (restore original)\nchanges take effect on the next game launch');
            else push({ kind: 'err', text: j.error || 'failed to read the AI config' });
          } else {
            const r = await fetch(`${API_URL}/api/lab/gears/ai`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ preset: arg.toLowerCase() }) }); const j = await r.json();
            if (j.ok) sys(`▸ ${j.note || 'applied'}${j.applied ? `\n${Object.entries(j.applied).map(([k, v]) => `  ${k} = ${v}`).join('\n')}` : ''}`);
            else push({ kind: 'err', text: j.error || 'tune failed' });
          }
        } catch (e: any) { push({ kind: 'err', text: e.message || String(e) }); }
        scrollEnd();
      })(); break;
      case 'model': {
        if (!arg) { sys(allModels.map((m, i) => `  ${String(i + 1).padStart(2)}  ${m.name} · ${m.host === 'mbp' ? 'MBP' : 'mini'}`).join('\n') + '\n\npick: /model <name>  ·  default = lfm2:24b-a2b on the mini'); break; }
        const n = parseInt(arg, 10);
        const m = (/^\d+$/.test(arg) && n >= 1 && n <= allModels.length) ? allModels[n - 1] : resolveModel(arg);
        if (!m) { sys(`no model matching "${arg}". try /models`); break; }
        setGModel(`${m.host}/${m.name}`); sys(`▸ Adam will play on ${m.name} · ${m.host === 'mbp' ? 'MBP' : 'mini'} (applies next /squad·/solo·/coop)`); break;
      }
      case 'models': sys(allModels.map((m, i) => `  ${String(i + 1).padStart(2)}  ${m.name} · ${m.host === 'mbp' ? 'MBP' : 'mini'}`).join('\n')); break;
      default: sys(`unknown command: /${cmd} — try /help`);
    }
    scrollEnd();
  };
  const submit = () => {
    const text = input.trim();
    if (!text || busy) return;
    setInput('');
    if (text.startsWith('/')) { handleCommand(text); return; }
    if (/^(order |hold |setname |say |saymsg |perceive$|ping$|resolve$|score$)/i.test(text)) { sendRaw(text); return; }
    push({ kind: 'user', text }); sys('not a command — try /help, or a raw order like "order smoke geist"'); scrollEnd();
  };

  const agentUp = status?.agentUp; const gameUp = status?.gameUp; const inMatch = status?.inMatch; const playing = status?.playing;
  const stateLabel = gameUp ? '🎮 game up' : agentUp ? '🟡 agent up · game off' : '⚫ agent offline';
  const stateColor = gameUp ? '#8fca9e' : agentUp ? '#fbbf24' : '#f87171';
  return (
    <View style={{ flex: 1, backgroundColor: '#080808' }}>
      {/* status bar */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0C0C0C', flexWrap: 'wrap' }}>
        <Text style={{ fontFamily: mono, fontSize: 11.5, fontWeight: '800', color: stateColor }}>{stateLabel}</Text>
        {gameUp && <Text style={{ fontFamily: mono, fontSize: 11, color: inMatch ? '#93c5fd' : OFF }}>{inMatch ? `in match · ${status?.bots} bots` : 'no match yet'}</Text>}
        {inMatch && Array.isArray(status?.score?.teams) && status.score.teams.length > 0 && (
          <Text style={{ fontFamily: mono, fontSize: 11, color: '#f9a8d4', fontWeight: '700' }}>
            ⚑ {status.score.teams.slice().sort((a: any, b: any) => a.index - b.index).map((t: any) => t.score).join(' – ')}
          </Text>
        )}
        {playing ? <Text style={{ fontFamily: mono, fontSize: 11, color: '#fbbf24' }}>▶ playing: {status?.mode}</Text> : null}
        {gameUp && !playing && !autoJoin ? <Text style={{ fontFamily: mono, fontSize: 11, color: '#fbbf24', fontWeight: '800' }}>▸ in a match — pick a role to put Adam in</Text> : null}
        <View style={{ flex: 1 }} />
        <TouchableOpacity onPress={() => { const v = !autoJoin; setAutoJoin(v); try { localStorage?.setItem('gearsAutoJoin', v ? '1' : '0'); } catch { /* */ } }}>
          <Text style={{ fontFamily: mono, fontSize: 11, color: autoJoin ? '#8fca9e' : MUTED, fontWeight: '700' }}>⟳ auto-join {autoJoin ? `on (${lastRole})` : 'off'}</Text>
        </TouchableOpacity>
        <Text style={{ fontFamily: mono, fontSize: 11, color: OFF }}>brain: {gModel ? gModel.slice(gModel.indexOf('/') + 1) : 'lfm2:24b-a2b'}</Text>
        <TouchableOpacity onPress={() => setShowThoughts((s) => !s)}><Text style={{ fontFamily: mono, fontSize: 11, color: showThoughts ? '#c084fc' : MUTED, fontWeight: '700' }}>🧠 {showThoughts ? 'hide' : 'thoughts'}</Text></TouchableOpacity>
        <TouchableOpacity onPress={() => setShowNotes((s) => { if (!s) loadNotes(); return !s; })}><Text style={{ fontFamily: mono, fontSize: 11, color: showNotes ? '#fbbf24' : MUTED, fontWeight: '700' }}>📝 notes</Text></TouchableOpacity>
        <TouchableOpacity onPress={() => handleCommand('/help')}><Text style={{ fontFamily: mono, fontSize: 11, color: MUTED }}>/help</Text></TouchableOpacity>
      </View>
      {/* Adam's live thoughts — his per-tick reasoning, streamed while he plays */}
      {showThoughts && (
        <View style={{ maxHeight: 210, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0A0A0A' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 2 }}>
            <Text style={{ color: '#c084fc', fontSize: 10.5, fontWeight: '800', fontFamily: mono, letterSpacing: 0.5 }}>🧠 ADAM’S THOUGHTS</Text>
            {playing ? <Text style={{ color: '#8fca9e', fontSize: 10, fontFamily: mono }}>● live</Text> : <Text style={{ color: OFF, fontSize: 10, fontFamily: mono }}>idle</Text>}
            <View style={{ flex: 1 }} />
            <TouchableOpacity onPress={() => setShowThoughts(false)}><Text style={{ color: MUTED, fontSize: 10, fontFamily: mono }}>hide ▲</Text></TouchableOpacity>
          </View>
          {/* Standing strategy — the deep lobe's game-plan the fast lobe is executing (from the latest tick) */}
          {(() => { const cur: any = thoughts.length ? thoughts[thoughts.length - 1] : null; return cur && cur.strat ? (
            <View style={{ paddingHorizontal: 12, paddingBottom: 4 }}>
              <Text selectable style={{ color: '#e6b3ff', fontSize: 10.5, fontFamily: mono, lineHeight: 15 }}>
                <Text style={{ color: '#c084fc', fontWeight: '800' }}>🎯 STRATEGY </Text>
                <Text style={{ color: OFF }}>[{cur.stratSource || '?'}{cur.round ? ` · rd ${cur.round}` : ''}] </Text>
                {cur.strat}
              </Text>
            </View>
          ) : null; })()}
          <ScrollView style={{ maxHeight: 124 }} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 8, gap: 3 }}>
            {thoughts.length === 0 && <Text style={{ color: OFF, fontSize: 11, fontFamily: mono, lineHeight: 16 }}>No thoughts yet — start a role and Adam’s reasoning streams here each tick.</Text>}
            {thoughts.slice().reverse().map((th, i) => (
              <View key={i}>
                <Text selectable style={{ color: '#dddddd', fontSize: 11.5, fontFamily: mono, lineHeight: 16 }}><Text style={{ color: '#c084fc' }}>{(() => { try { return new Date(th.t).toLocaleTimeString(); } catch { return ''; } })()} </Text>{th.think || '…'}</Text>
                {th.restrategy ? <Text selectable style={{ color: '#e6b3ff', fontSize: 10, fontFamily: mono, paddingLeft: 10, lineHeight: 15, fontStyle: 'italic' }}>⟳ new plan: {th.restrategy}</Text> : null}
                {th.say ? (() => { const line = String(th.say).replace(/\s+/g, ' ').trim().slice(0, 140); const rated = talkRatings[line]; return (
                  <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, paddingLeft: 10 }}>
                    <Text selectable style={{ color: '#f9a8d4', fontSize: 11, fontFamily: mono, lineHeight: 15, flexShrink: 1 }}>🗣 “{th.say}”</Text>
                    <TouchableOpacity onPress={() => rateTalk(line, 1)} hitSlop={6} accessibilityLabel="More like this">
                      <Text style={{ fontSize: 11, opacity: rated === 1 ? 1 : 0.35 }}>👍</Text>
                    </TouchableOpacity>
                    <TouchableOpacity onPress={() => rateTalk(line, -1)} hitSlop={6} accessibilityLabel="Less like this">
                      <Text style={{ fontSize: 11, opacity: rated === -1 ? 1 : 0.35 }}>👎</Text>
                    </TouchableOpacity>
                  </View>
                ); })() : null}
                {(th.orders || []).length > 0 && <Text style={{ color: '#7fae8c', fontSize: 10.5, fontFamily: mono, paddingLeft: 10, lineHeight: 15 }}>▸ {th.orders.join(' · ')}</Text>}
              </View>
            ))}
          </ScrollView>
        </View>
      )}
      {/* Adam's Gears notes — the lessons his self-play learning loop accumulates */}
      {showNotes && (
        <View style={{ maxHeight: 168, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0A0A0A' }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 6, paddingBottom: 2 }}>
            <Text style={{ color: '#fbbf24', fontSize: 10.5, fontWeight: '800', fontFamily: mono, letterSpacing: 0.5 }}>📝 GEARS NOTES</Text>
            <Text style={{ color: OFF, fontSize: 10, fontFamily: mono }}>{notes.length} lessons</Text>
            <View style={{ flex: 1 }} />
            <TouchableOpacity onPress={doReflect} disabled={busy}><Text style={{ color: '#8fca9e', fontSize: 10, fontFamily: mono, fontWeight: '700' }}>reflect now</Text></TouchableOpacity>
            <TouchableOpacity onPress={() => setShowNotes(false)}><Text style={{ color: MUTED, fontSize: 10, fontFamily: mono }}>hide ▲</Text></TouchableOpacity>
          </View>
          <ScrollView style={{ maxHeight: 138 }} contentContainerStyle={{ paddingHorizontal: 12, paddingBottom: 8, gap: 5 }}>
            {notes.length === 0 && <Text style={{ color: OFF, fontSize: 11, fontFamily: mono, lineHeight: 16 }}>No lessons yet — Adam writes one after each match (Stop auto-reflects), or hit “reflect now.” They feed back into how he plays.</Text>}
            {notes.map((n, i) => (
              <Text key={i} selectable style={{ color: '#e8d9a8', fontSize: 11.5, fontFamily: mono, lineHeight: 16 }}>• {n.content}</Text>
            ))}
          </ScrollView>
        </View>
      )}
      {/* quick actions */}
      <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: BORDER, flexWrap: 'wrap', alignItems: 'center' }}>
        {/* which machine to launch + play on */}
        <View style={{ flexDirection: 'row', backgroundColor: '#161616', borderRadius: 7, borderWidth: 1, borderColor: BORDER, padding: 2 }}>
          {(['rig', 'ally'] as const).map((tg) => (
            <TouchableOpacity key={tg} onPress={() => setTarget(tg)} style={{ paddingHorizontal: 9, paddingVertical: 5, borderRadius: 6, backgroundColor: target === tg ? '#60a5fa' : 'transparent' }}>
              <Text style={{ color: target === tg ? '#0A0A0A' : MUTED, fontSize: 11, fontWeight: '800' }}>{tg === 'rig' ? '🖥 PC' : '🎮 Ally'}</Text>
            </TouchableOpacity>
          ))}
        </View>
        <TouchableOpacity disabled={busy} onPress={doLaunch} style={{ paddingHorizontal: 11, paddingVertical: 6, borderRadius: 7, backgroundColor: gameUp ? '#161616' : '#14351f', borderWidth: 1, borderColor: gameUp ? BORDER : ACCENT }}>
          <Text style={{ color: gameUp ? '#CCC' : '#8fe3a0', fontSize: 11.5, fontWeight: '800' }}>▶ Launch{target === 'ally' ? ' on Ally' : ''}</Text>
        </TouchableOpacity>
        {[['Perceive', doPerceive], ['Squad', () => doPlay('squad')], ['Solo', () => doPlay('solo')], ['Co-op', () => doPlay('coop')], ['Campaign', () => doPlay('campaign')]].map(([label, fn]: any) => (
          <TouchableOpacity key={label} disabled={busy} onPress={fn} style={{ paddingHorizontal: 11, paddingVertical: 6, borderRadius: 7, backgroundColor: '#161616', borderWidth: 1, borderColor: BORDER }}>
            <Text style={{ color: '#CCC', fontSize: 11.5, fontWeight: '700' }}>{label}</Text>
          </TouchableOpacity>
        ))}
        <TouchableOpacity disabled={busy} onPress={doStop} style={{ paddingHorizontal: 11, paddingVertical: 6, borderRadius: 7, backgroundColor: '#3a1414', borderWidth: 1, borderColor: '#f87171' }}>
          <Text style={{ color: '#fca5a5', fontSize: 11.5, fontWeight: '800' }}>■ Stop</Text>
        </TouchableOpacity>
      </View>

      <ScrollView ref={scrollRef} style={{ flex: 1 }} contentContainerStyle={{ padding: 14, gap: 6, maxWidth: 900, width: '100%', alignSelf: 'center' }}>
        {blocks.length === 0 && (
          <Text selectable style={{ color: MUTED, fontSize: 12.5, lineHeight: 19, fontFamily: mono }}>
            Gears of War — command Adam on the battlefield.{'\n'}
            {'\n'}· <Text style={{ color: '#8fca9e' }}>⟳ auto-join</Text> is ON by default: just load the game and Adam auto-starts his last role (currently <Text style={{ color: '#93c5fd' }}>{lastRole}</Text>). Toggle it top-right.{'\n'}· Or pick <Text style={{ color: '#93c5fd' }}>Squad / Solo / Co-op / Campaign</Text> yourself anytime — Adam queues and <Text style={{ color: '#8fca9e' }}>auto-loads in</Text> the moment your match goes live.{'\n'}· <Text style={{ color: '#93c5fd' }}>Perceive</Text> to see the battlefield · <Text style={{ color: '#93c5fd' }}>/model</Text> to pick his brain · <Text style={{ color: '#93c5fd' }}>/help</Text> for all.{'\n'}· You can set his role even while the game is loading — he waits and slots in when the Warzone match starts.
          </Text>
        )}
        {blocks.map((b, i) => {
          if (b.kind === 'user') return <Text key={i} selectable style={{ fontFamily: mono, fontSize: 12.5, lineHeight: 18 }}><Text style={{ color: '#8fca9e', fontWeight: '700' }}>gears</Text><Text style={{ color: ACCENT }}> › </Text><Text style={{ color: b.text.startsWith('/') ? '#93c5fd' : '#EFEFEF' }}>{b.text}</Text></Text>;
          if (b.kind === 'sys') return <Text key={i} selectable style={{ fontFamily: mono, fontSize: 12, lineHeight: 17, color: MUTED }}>{b.text}</Text>;
          if (b.kind === 'ok') return <Text key={i} selectable style={{ fontFamily: mono, fontSize: 11.5, lineHeight: 16, color: '#7fae8c' }}>{b.text}</Text>;
          if (b.kind === 'err') return <Text key={i} selectable style={{ fontFamily: mono, fontSize: 12, lineHeight: 17, color: '#f87171' }}>⚠ {b.text}</Text>;
          if (b.kind === 'scene') {
            const s = b.scene; const bots = s.bots || [];
            return (
              <View key={i} style={{ borderWidth: 1, borderColor: BORDER, borderRadius: 8, padding: 9, gap: 2, backgroundColor: '#0C0C0C' }}>
                <Text style={{ fontFamily: mono, fontSize: 11, color: OFF }}>tick {s.tick ?? '—'} · human team {s.humanTeam || '?'} · {bots.length} bots</Text>
                {s.self && <Text style={{ fontFamily: mono, fontSize: 11.5, color: '#93c5fd' }}>YOU  {gFmt(s.self)}</Text>}
                {bots.map((bt: any, k: number) => (
                  <Text key={k} style={{ fontFamily: mono, fontSize: 11.5, color: bt.team === s.humanTeam ? '#8fca9e' : '#f0a5a5' }}>{bt.team}  {gFmt(bt)}</Text>
                ))}
                {!bots.length && <Text style={{ fontFamily: mono, fontSize: 11.5, color: OFF }}>(no bots on the field — not in a live match)</Text>}
              </View>
            );
          }
          return null;
        })}
        {busy && <Text style={{ color: MUTED, fontSize: 12, fontFamily: mono }}>…</Text>}
      </ScrollView>

      <View style={{ flexDirection: 'row', gap: 8, paddingHorizontal: 10, paddingVertical: 9, borderTopWidth: 1, borderTopColor: BORDER, backgroundColor: '#0C0C0C', alignItems: 'center' }}>
        <Text style={{ color: '#8fca9e', fontFamily: mono, fontSize: 13, fontWeight: '700' }}>›</Text>
        <TextInput value={input} onChangeText={setInput} placeholder="/perceive  /squad  /model <name>  ·  or a raw order" placeholderTextColor={OFF}
          onSubmitEditing={submit} blurOnSubmit={false} autoCapitalize="none" autoCorrect={false}
          style={{ flex: 1, color: '#EFEFEF', fontSize: 13.5, fontFamily: mono, backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: BORDER, borderRadius: 8, paddingHorizontal: 11, paddingVertical: 9 }} />
        <TouchableOpacity onPress={submit} disabled={busy || !input.trim()} style={{ paddingHorizontal: 15, paddingVertical: 9, borderRadius: 8, backgroundColor: busy || !input.trim() ? '#1E1E1E' : ACCENT }}>
          <Text style={{ color: busy || !input.trim() ? MUTED : '#0A0A0A', fontWeight: '800', fontSize: 13 }}>Send</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

// ── One chat bubble. React.memo'd (2026-09-05): patchLast() copies the array but keeps every OTHER
// message's object identity, so during a stream only the last row's props change and the rest skip
// render. Everything it needs arrives as scalar props (no closures over `messages`/`feedback` maps), and
// `actions` is one stable object whose methods read the latest handlers through a ref in Lab.
type RowActions = {
  copy: (t: string) => void;
  feedback: (idx: number, rating: 'up' | 'down', prompt: string, reply: string) => void;
  noteChange: (idx: number, t: string) => void;
  noteSend: (idx: number) => void;
  edit: (idx: number) => void;
  regenerate: () => void;
  expand: (uri: string) => void;
};
const MessageRow = memo(function MessageRow({ item, index, isAdam, isLastUser, isLast, prevContent, rating, note, noteSaved, actions }: {
  item: Msg; index: number; isAdam: boolean; isLastUser: boolean; isLast: boolean; prevContent: string;
  rating?: 'up' | 'down'; note: string; noteSaved: boolean; actions: RowActions;
}) {
  const mine = item.role === 'user';
  if (!mine && item.streaming && !item.content && !(item.media && item.media.length) && !item.thinking) return null; // still waiting → the "thinking" line covers it
  return (
    <View style={{ alignSelf: mine ? 'flex-end' : 'flex-start', maxWidth: '75%' }}>
      <View style={{
        backgroundColor: mine ? '#FFFFFF' : '#141414', borderWidth: mine ? 0 : 1, borderColor: '#2A2A2A',
        borderRadius: 16, borderTopRightRadius: mine ? 2 : 16, borderTopLeftRadius: mine ? 16 : 2,
        paddingHorizontal: 16, paddingVertical: 12,
      }}>
        {mine ? (
          <>
            {item.image ? <ChatImage uri={item.image} maxW={220} maxH={300} style={{ borderRadius: 10, marginBottom: item.content ? 8 : 0 }} /> : null}
            {item.content ? <Text selectable style={{ color: '#000000', fontSize: 14, lineHeight: 20 }}>{item.content}</Text> : null}
          </>
        ) : (
          <>
            {item.thinking ? <ThinkingBlock text={item.thinking} streaming={item.streaming} /> : null}
            {/* The cursor is a SIBLING, not appended to the text — concatenating it changed `text` on every
                streaming↔done flip and defeated Markdown's memo (a full re-parse for a cosmetic glyph). */}
            <Markdown text={item.content} />
            {item.streaming ? <Text style={{ color: '#F2F2F2', fontSize: 14, lineHeight: 21 }}>▍</Text> : null}
          </>
        )}
      </View>
      {!mine && item.media && item.media.length > 0 ? (
        <View style={{ gap: 8, marginTop: 8 }}>
          {item.media.map((md: { url: string; caption?: string }, i: number) => {
            const uri = mediaUri(md.url);
            return (
              <TouchableOpacity key={i} activeOpacity={0.9} onPress={() => uri && actions.expand(uri)}>
                <ChatImage uri={uri || ''} maxW={264} maxH={340} style={{ borderRadius: 12, backgroundColor: '#0E0E0E' }} />
              </TouchableOpacity>
            );
          })}
        </View>
      ) : null}
      {!mine && item.sources && item.sources.length > 0 && <SourcePills sources={item.sources} />}
      {/* Per-message actions: copy · edit (last user) · regenerate (last reply). */}
      {!item.streaming && (item.content || mine) ? (
        <View style={{ flexDirection: 'row', gap: 14, marginTop: 4, alignSelf: mine ? 'flex-end' : 'flex-start', paddingHorizontal: 2 }}>
          {item.content ? <TouchableOpacity onPress={() => actions.copy(item.content)}><Text style={{ color: MUTED, fontSize: 11, fontWeight: '600' }}>Copy</Text></TouchableOpacity> : null}
          {isAdam && !mine && item.content ? (
            <>
              <TouchableOpacity onPress={() => actions.feedback(index, 'up', prevContent, item.content)} hitSlop={6}>
                <Text style={{ fontSize: 12, opacity: rating === 'up' ? 1 : rating ? 0.25 : 0.5 }}>👍</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => actions.feedback(index, 'down', prevContent, item.content)} hitSlop={6}>
                <Text style={{ fontSize: 12, opacity: rating === 'down' ? 1 : rating ? 0.25 : 0.5 }}>👎</Text>
              </TouchableOpacity>
            </>
          ) : null}
          {mine && isLastUser ? <TouchableOpacity onPress={() => actions.edit(index)}><Text style={{ color: MUTED, fontSize: 11, fontWeight: '600' }}>Edit</Text></TouchableOpacity> : null}
          {!mine && isLast ? <TouchableOpacity onPress={actions.regenerate}><Text style={{ color: MUTED, fontSize: 11, fontWeight: '600' }}>↻ Regenerate</Text></TouchableOpacity> : null}
        </View>
      ) : null}
      {isAdam && !mine && rating ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 5, alignSelf: 'flex-start' }}>
          <TextInput
            value={note}
            onChangeText={(t) => actions.noteChange(index, t)}
            onBlur={() => actions.noteSend(index)}
            onSubmitEditing={() => actions.noteSend(index)}
            placeholder="why? (optional — trains him)"
            placeholderTextColor={MUTED}
            style={{ color: '#DDDDDD', fontSize: 12, borderWidth: 1, borderColor: BORDER, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4, minWidth: 200, maxWidth: 300 }}
          />
          <TouchableOpacity onPress={() => actions.noteSend(index)} hitSlop={6}>
            <Text style={{ color: noteSaved ? ACCENT : MUTED, fontSize: 12, fontWeight: '600' }}>{noteSaved ? 'saved ✓' : 'Save'}</Text>
          </TouchableOpacity>
        </View>
      ) : null}
    </View>
  );
});

// adamOnly (2026-09-05): the /adam route renders this same screen as ADAM'S CHAT
// APP — installable PWA, no Lab chrome (no tab bar, source/model pickers, host
// dots, ⏏/⟳), source pinned to him. A fresh chat on every launch, and again when
// the app is brought back after ≥30 min hidden.
export default function Lab({ adamOnly = false }: { adamOnly?: boolean } = {}) {
  const { user, token } = useAuthStore();
  const { thread: threadParam } = useLocalSearchParams<{ thread?: string }>();
  const { width } = useWindowDimensions();
  const isDesktop = width >= DESKTOP;

  const [hosts, setHosts] = useState<{ mini: HostInfo; mbp: HostInfo }>({ mini: EMPTY_HOST, mbp: EMPTY_HOST });
  const [chatNumCtx, setChatNumCtx] = useState<number | null>(null);   // what chat's stack actually enforces (Ollama num_ctx) on the mini
  const [cortexNumCtx, setCortexNumCtx] = useState<number | null>(null);   // …and on the MBP cortex (ADAM_CORTEX_NUM_CTX, 32k default)
  const [source, setSource] = useState<Src>('adam');
  const [model, setModel] = useState<string | null>(null);
  const [messages, setMessages] = useState<Msg[]>([]);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [view, setView] = useState<'chat' | 'gears'>('chat');   // 💻 Code tab retired 2026-09-05 — coding lives in pi (adam.ts)
  const [libOpen, setLibOpen] = useState(false);   // model search/download panel
  const [thinkOn, setThinkOn] = useState(true);   // reasoning trace toggle for raw models (Ollama think:true/false)
  const [toolsOn, setToolsOn] = useState(true);   // per-model tools toggle — persisted; honored by Adam's lobes
  const [modelSettings, setModelSettings] = useState<Record<string, { think: boolean | null; tools: boolean }>>({});
  const [genModels, setGenModels] = useState<{ image: GenModel[]; video: GenModel[] }>({ image: [], video: [] });
  // Context usage — exact for raw models (Ollama reports prompt/reply token counts
  // straight from the last real exchange); estimated (char/4) for Adam and for any
  // chat that hasn't had a live exchange yet. Cleared whenever the thread/model changes.
  const [exactUsage, setExactUsage] = useState<{ promptTokens: number; replyTokens: number } | null>(null);
  const [compacting, setCompacting] = useState(false);
  const [nameEditing, setNameEditing] = useState(false);   // editing the current model's Lab display name
  const [nameDraft, setNameDraft] = useState('');
  useSyncExternalStore(logoStoreSub, logoStoreVer, logoStoreVer);   // re-render on logo/alias changes
  const [adamStatus, setAdamStatus] = useState<PeerStatus>('idle');   // his live DM-style presence while he works
  const [asyncBusy, setAsyncBusy] = useState(false);   // a detached render (video) is running — keep the "generating" indicator up past the SSE
  const asyncTimer = useRef<any>(null);
  const [feedback, setFeedback] = useState<Record<number, 'up' | 'down'>>({});   // 👍/👎 per Adam reply (index → rating)
  const [feedbackId, setFeedbackId] = useState<Record<number, string>>({});      // the stored row id, for attaching a note
  const [noteText, setNoteText] = useState<Record<number, string>>({});          // in-progress "why" note per reply
  const [noteSaved, setNoteSaved] = useState<Record<number, boolean>>({});        // note PATCH confirmed → flip Save to "saved ✓"
  const [expanded, setExpanded] = useState<string | null>(null);   // tapped image → fullscreen viewer
  const [input, setInput] = useState('');
  const [attach, setAttach] = useState<Attach | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const listRef = useRef<FlatList>(null);
  // Whether the viewer is pinned near the bottom of the chat. Auto-scroll on a
  // content-size change is only correct while they're following the newest
  // message — content height ALSO changes when an older image lazy-loads or a
  // poll-driven re-render re-measures rows, and unconditionally scrolling then
  // yanked the view back down whenever someone tried to scroll UP through a
  // media-heavy thread (live on the PWA, 2026-08-23).
  const nearBottomRef = useRef(true);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  // Adam's identity in the Lab: his real avatar (shown instead of the 🌱 glyph) and
  // his own generated chat background. Fetched once; falls back gracefully.
  const [adamTheme, setAdamTheme] = useState<{ avatar: string | null; background: string | null }>({ avatar: null, background: null });

  // Async video delivery: a clip render takes minutes — too long to hold the Lab's
  // request open through the Cloudflare tunnel — so Adam kicks it off, replies right
  // away, and the backend pushes the finished clip here over the socket (lab:media)
  // when it's ready. Append it to the chat as a fresh message from him.
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;
    const clearAsync = () => { if (asyncTimer.current) clearTimeout(asyncTimer.current); setAsyncBusy(false); setAdamStatus('idle'); };
    const onMedia = ({ url, caption, error }: { url: string | null; caption?: string; error?: string | null }) => {
      clearAsync();   // the render finished (or failed) → drop the "generating" indicator
      setMessages((cur) => [
        ...cur,
        error || !url
          ? { role: 'assistant', content: error ? `⚠️ ${error}` : `⚠️ That render didn't finish. Want me to try again?` }
          : { role: 'assistant', content: caption || '', media: [{ url, caption: caption || '' }] },
      ]);
    };
    // Live presence for a detached render — Adam's backend pushes { status } here
    // while he's generating a clip, so the "is generating" brush stays up the whole
    // time (the SSE that carried his "on it" reply has already closed).
    const onStatus = ({ status }: { status?: string }) => {
      if (asyncTimer.current) clearTimeout(asyncTimer.current);
      if (status && status !== 'idle') {
        setAsyncBusy(true); setAdamStatus(status as PeerStatus);
        // safety net: a lost "idle"/clip event shouldn't pin the indicator forever
        asyncTimer.current = setTimeout(() => { setAsyncBusy(false); setAdamStatus('idle'); }, 360000);
      } else { setAsyncBusy(false); setAdamStatus('idle'); }
    };
    socket.on('lab:media', onMedia);
    socket.on('lab:status', onStatus);
    return () => { socket.off('lab:media', onMedia); socket.off('lab:status', onStatus); if (asyncTimer.current) clearTimeout(asyncTimer.current); };
  }, []);

  // One web picker (the Lab is web-first) behind a single "+" button: an image
  // → base64 for vision models / Adam's eyes; a text file → content injected.
  // Stage one picked/dropped File as the pending attachment. Images (if the
  // current model can see) load full-resolution as base64+preview — nothing here
  // crops or resizes, so Adam receives the whole image; text files inline.
  // Bank/data-statement formats route through the real parser (backend
  // bank-parser.js, same as the DM path) instead of being dumped as raw text —
  // xlsx is binary (readAsText would produce garbage) and PDF needs real text
  // extraction, so both are read as base64 and parsed server-side.
  const STATEMENT_EXT = /\.(csv|tsv|pdf|xlsx|xls)$/i;

  const loadFile = (f: File) => {
    const canSee = source === 'adam' || (source !== 'gen' && !!model && !!hosts[source as Host].models.find((m) => m.name === model)?.capabilities?.includes('vision'));
    const reader = new FileReader();
    if (f.type.startsWith('image/')) {
      if (!canSee) { setErr("This model can't see images — pick a text file, or switch to a vision model."); return; }
      reader.onload = () => { const url = String(reader.result || ''); setAttach({ kind: 'image', b64: url.split(',')[1] || '', name: f.name, preview: url }); };
      reader.readAsDataURL(f);
    } else if (STATEMENT_EXT.test(f.name)) {
      reader.onload = () => { const url = String(reader.result || ''); setAttach({ kind: 'statement', name: f.name, b64: url.split(',')[1] || '' }); };
      reader.readAsDataURL(f);
    } else {
      reader.onload = () => setAttach({ kind: 'file', name: f.name, text: String(reader.result || '').slice(0, 40000) });
      reader.readAsText(f);
    }
  };

  // Web drag-and-drop for the Lab composer: dropping a file stages it as the
  // pending attachment (one at a time, matching the picker), then you hit Send.
  // Attached via a CALLBACK REF (not useEffect+ref): the Lab early-returns a
  // placeholder while `user` hydrates, so the chat container mounts on a LATER
  // render — a mount-time effect would miss it. A callback ref fires exactly
  // when the DOM node mounts/unmounts, so listeners always land.
  const [dragging, setDragging] = useState(false);
  const dropHandlerRef = useRef<(files: FileList) => void>(() => {});
  dropHandlerRef.current = (files: FileList) => { if (files[0]) loadFile(files[0]); };
  const viewRef = useRef(view);
  viewRef.current = view;   // read the live view inside the (stable) listeners
  const dndCleanup = useRef<null | (() => void)>(null);
  const attachDrop = useCallback((node: any) => {
    if (dndCleanup.current) { dndCleanup.current(); dndCleanup.current = null; }   // detach from a prior node
    if (Platform.OS !== 'web' || !node || typeof node.addEventListener !== 'function') return;
    const el = node as HTMLElement;
    let depth = 0;
    const active = () => viewRef.current === 'chat';   // only stage in the chat view (where the composer is)
    const hasFiles = (e: DragEvent) => !!e.dataTransfer?.types?.includes('Files');
    const onDragOver = (e: DragEvent) => { if (!active() || !hasFiles(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; };
    const onDragEnter = (e: DragEvent) => { if (!active() || !hasFiles(e)) return; e.preventDefault(); depth++; setDragging(true); };
    const onDragLeave = () => { depth = Math.max(0, depth - 1); if (depth === 0) setDragging(false); };
    const onDrop = (e: DragEvent) => { if (!active()) return; e.preventDefault(); depth = 0; setDragging(false); if (e.dataTransfer?.files?.length) dropHandlerRef.current(e.dataTransfer.files); };
    el.addEventListener('dragover', onDragOver);
    el.addEventListener('dragenter', onDragEnter);
    el.addEventListener('dragleave', onDragLeave);
    el.addEventListener('drop', onDrop);
    dndCleanup.current = () => {
      el.removeEventListener('dragover', onDragOver);
      el.removeEventListener('dragenter', onDragEnter);
      el.removeEventListener('dragleave', onDragLeave);
      el.removeEventListener('drop', onDrop);
    };
  }, []);

  useEffect(() => { if (user && !user.is_admin) router.replace('/' as any); }, [user]);

  const authHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  // Rig (5070 Ti) access gate — Adam must ask "Can Adam access the 5070ti?"
  // fresh every single time before touching it (generation or the rig coding
  // faculty). Arrives in the /state snapshot (10s) — see the poll below.
  const [rigPending, setRigPending] = useState<{ id: number; reason: string; created_at: string }[]>([]);
  const respondRig = async (id: number, approve: boolean) => {
    setRigPending((cur) => cur.filter((r) => r.id !== id));   // optimistic
    try { await fetch(`${API_URL}/api/lab/rig-requests/${id}/respond`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ approve }) }); } catch { /* best-effort */ }
  };
  // "Building session" — a deliberate, explicit exception to "ask every
  // single time," scoped to the rig CODING faculty only (never generation —
  // see rig-gate.js). Opted into per-request from the same modal, not a
  // standing default.
  const [rigSession, setRigSession] = useState<{ active: boolean; scope?: string | null; expires_at?: string | null }>({ active: false });
  const approveWithSession = async (id: number, minutes: number) => {
    setRigPending((cur) => cur.filter((r) => r.id !== id));   // optimistic
    try {
      await fetch(`${API_URL}/api/lab/rig-requests/${id}/respond`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ approve: true }) });
      const j = await (await fetch(`${API_URL}/api/lab/rig-session/start`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ minutes, scope: 'code' }) })).json();
      setRigSession(j);
    } catch { /* best-effort */ }
  };
  const endRigSession = async () => {
    setRigSession({ active: false });   // optimistic
    try { await fetch(`${API_URL}/api/lab/rig-session/end`, { method: 'POST', headers: authHeaders }); } catch { /* best-effort */ }
  };

  // Push notifications — PWA-only (web Push API; no native app). On iOS this
  // only works once Obi is installed to the home screen — Safari refuses push
  // for a page open in a plain tab, so subscribing in a regular browser tab
  // there will silently have no effect until it's installed.
  const [pushState, setPushState] = useState<'unknown' | 'unsupported' | 'default' | 'denied' | 'subscribed'>('unknown');
  useEffect(() => {
    if (Platform.OS !== 'web') { setPushState('unsupported'); return; }
    (async () => {
      if (typeof navigator === 'undefined' || !('serviceWorker' in navigator) || !('PushManager' in window)) { setPushState('unsupported'); return; }
      try {
        const reg = await navigator.serviceWorker.ready;
        const sub = await reg.pushManager.getSubscription();
        if (sub) { setPushState('subscribed'); return; }
      } catch { /* fall through to permission check */ }
      setPushState(typeof Notification !== 'undefined' && Notification.permission === 'denied' ? 'denied' : 'default');
    })();
  }, []);
  const urlBase64ToUint8Array = (base64: string) => {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  };
  const enablePush = async () => {
    try {
      const perm = await Notification.requestPermission();
      if (perm !== 'granted') { setPushState('denied'); return; }
      const keyRes = await fetch(`${API_URL}/api/push/vapid-public-key`);
      const { key, configured } = await keyRes.json();
      if (!configured || !key) { setPushState('unsupported'); return; }
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(key) });
      await fetch(`${API_URL}/api/push/subscribe`, { method: 'POST', headers: authHeaders, body: JSON.stringify(sub.toJSON()) });
      setPushState('subscribed');
    } catch { setPushState('default'); }
  };
  const disablePush = async () => {
    try {
      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (sub) {
        await fetch(`${API_URL}/api/push/unsubscribe`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ endpoint: sub.endpoint }) });
        await sub.unsubscribe();
      }
    } catch { /* best-effort */ }
    setPushState('default');
  };

  // /models is the ONE poller that's allowed to stay separate (its own 20s cadence — /api/tags + /api/show
  // + relay mlx-installed on BOTH Macs is the heaviest call the Lab makes, so it's deliberately slower than
  // /state). AdamBrain used to fetch it too on mount; it now gets the model names from `hosts` as a prop.
  const loadModels = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/lab/models`, { headers: authHeaders });
      const j = await r.json();
      if (j.hosts) setHosts(keepIfSame({ mini: j.hosts.mini || EMPTY_HOST, mbp: j.hosts.mbp || EMPTY_HOST }));
      if (j.runtime?.chatNumCtx) setChatNumCtx(j.runtime.chatNumCtx);
      if (j.runtime?.cortexNumCtx) setCortexNumCtx(j.runtime.cortexNumCtx);
    } catch { /* offline host → shown as offline */ }
  }, [token]);
  usePoll(loadModels, 20000, true, [token]);   // paused while the tab is hidden

  // ── THE idle poll: GET /state every 10s (paused while hidden) → rig gate, rig session, downloads, adam-ops.
  // Every setter bails out when its slice is unchanged, so a quiet snapshot re-renders nothing.
  const [downloads, setDownloads] = useState<Record<string, DownloadEntry[]>>({});
  const [adamOps, setAdamOps] = useState<AdamOps | null>(null);
  const prevDlCount = useRef(-1);
  const refreshState = usePoll(async () => {
    try {
      const j: LabState = await (await fetch(`${API_URL}/api/lab/state`, { headers: authHeaders })).json();
      setRigPending(keepIfSame(j.rigPending || []));
      setRigSession(keepIfSame(j.rigSession || { active: false }));
      setDownloads(keepIfSame(j.downloads || {}));
      if (j.adamOps) setAdamOps(keepIfSame<AdamOps | null>(j.adamOps));   // null section (DB hiccup) → keep last-known
      const n = Object.values(j.downloads || {}).flat().length;
      if (prevDlCount.current !== -1 && n !== prevDlCount.current) loadModels();   // a download appeared/finished → refresh the ready model list
      prevDlCount.current = n;
    } catch { /* best-effort — next tick */ }
  }, 10000, true, [token]);
  // Adam's live frontal-lobe model (whichever machine is actually thinking/speaking for him right now) —
  // needed to look up its real context window for the usage bar. Derived from the snapshot (was its own
  // duplicate GET /adam-ops poller @20s).
  const adamFrontal = useMemo<{ model: string; host: Host } | null>(() => {
    const f = adamOps?.status?.lobes11?.frontal;
    return f?.model ? { model: f.model, host: f.machine === 'cortex' ? 'mbp' : 'mini' } : null;
  }, [adamOps]);

  // Evict loaded models to free RAM (2026-08-20: leftover residents crashed a freshly-downloaded model).
  // keep = what's about to be used; keepAdam spares his live lobes. The backend always spares his pinned
  // talker and, mid-Gears-match, his game brains. Fire-and-forget — a failed unload just leaves HOT badges.
  // 2026-09-05: this is now ONLY reachable from the header ⏏ button (and per-row ⏏ via unloadOne). It used
  // to also fire on every tab switch, source switch and model pick — each call evicts every resident model
  // on BOTH Macs and restarts mlx_lm.server on both (~30s), so flipping Chat↔Gears cold-reloaded Adam's 35B
  // frontal. Picking a model doesn't need it either: Ollama evicts on its own when RAM is short, and the
  // 2026-08-20 crash it was born from is better served by an explicit eject than by a silent one on click.
  const [unloading, setUnloading] = useState(false);
  const unloadAll = useCallback(async (keep: { host: Host; model: string }[], keepAdam = false) => {
    setUnloading(true);
    try { await fetch(`${API_URL}/api/lab/unload-all`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ keep, keepAdam }) }); } catch { /* best-effort */ }
    finally { setUnloading(false); loadModels(); }
  }, [token, loadModels]);
  // Single-model eject (the ⏏ on a HOT picker row). MLX has no per-model eviction — its server holds one
  // model, so ejecting it restarts the server.
  const unloadOne = useCallback(async (host: Host, name: string, isMlx: boolean) => {
    try {
      await fetch(`${API_URL}/api/lab/${isMlx ? 'mlx-unload' : 'unload'}`, { method: 'POST', headers: authHeaders, body: JSON.stringify(isMlx ? { host } : { host, model: name }) });
    } catch { /* best-effort */ }
    loadModels();
  }, [token, loadModels]);

  // Per-model behavior settings (think/tools) — load once, reflect the selected
  // model in the toggles, persist on change. Also honored by Adam (ops + llm.js).
  useEffect(() => {
    fetch(`${API_URL}/api/lab/model-settings`, { headers: authHeaders }).then((r) => r.json()).then((j) => setModelSettings(j.settings || {})).catch(() => {});
    fetch(`${API_URL}/api/lab/gen-models`, { headers: authHeaders }).then((r) => r.json()).then((j) => setGenModels({ image: j.image || [], video: j.video || [] })).catch(() => {});
  }, [token]);
  useEffect(() => {
    if (!model) return;
    const s = modelSettings[model];
    setThinkOn(s?.think !== false); setToolsOn(s?.tools !== false);   // null/absent → on (the model's own default)
  }, [model, modelSettings]);
  const saveModelSetting = useCallback((think: boolean, tools: boolean) => {
    if (!model) return;
    setModelSettings((prev) => ({ ...prev, [model]: { think, tools } }));
    fetch(`${API_URL}/api/lab/model-settings`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ model, think, tools }) }).catch(() => {});
  }, [model, token]);

  // Chat history lives in the backend now → syncs across devices. Load on mount;
  // the HISTORY ⟳ (and opening the mobile drawer) pull the latest.
  // GET /threads is list-only now (no messages) — merging keeps any `messages` we already hold locally
  // (the open thread, or ones opened earlier this session) so a list refresh never blanks them.
  const loadThreads = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/lab/threads`, { headers: authHeaders });
      const j = await r.json();
      if (Array.isArray(j.threads)) setThreads((prev) => {
        const have = new Map(prev.map((t) => [t.id, t]));
        return j.threads.map((t: Thread) => ({ ...t, messages: have.get(t.id)?.messages }));
      });
    } catch { /* offline → keep current */ }
  }, [token]);
  useEffect(() => { loadThreads(); }, [loadThreads]);
  // Adam app: coming back after ≥30 min away = a fresh conversation (iOS kills
  // backgrounded PWAs anyway, so cold launches are new chats by construction;
  // this makes the warm-resume case behave the same).
  useEffect(() => {
    if (!adamOnly || typeof document === 'undefined') return;
    let hiddenAt: number | null = null;
    const onVis = () => {
      if (document.visibilityState === 'hidden') { hiddenAt = Date.now(); return; }
      if (hiddenAt && Date.now() - hiddenAt > 30 * 60 * 1000) newChat();
      hiddenAt = null;
    };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [adamOnly]);   // eslint-disable-line react-hooks/exhaustive-deps
  // One thread WITH its messages (GET /threads/:id). null when it's gone or we're offline.
  const fetchThread = useCallback(async (id: string): Promise<Thread | null> => {
    try {
      const r = await fetch(`${API_URL}/api/lab/threads/${encodeURIComponent(id)}`, { headers: authHeaders });
      if (!r.ok) return null;
      const j = await r.json();
      return j.thread && Array.isArray(j.thread.messages) ? j.thread : null;
    } catch { return null; }
  }, [token]);

  // Recover async renders that landed while this client was away. A media render
  // (especially a slow rig-reconnect edit, or a video) can finish AFTER the SSE/
  // socket that would carry it has died — phone auto-lock, tab closed. The backend
  // attaches those to the thread server-side, so when we (re)connect or the tab
  // returns to the foreground we re-fetch the active thread and merge in any media
  // the client is missing (deduped by URL). This is what makes "kick off a render,
  // pocket the phone, come back later" just work.
  const sendingRef = useRef(false);
  useEffect(() => { sendingRef.current = loading; }, [loading]);
  // Fetches just the ONE active thread (GET /threads/:id) — this used to pull the whole list with every
  // thread's full history on each foreground/reconnect.
  const syncActiveMedia = useCallback(async () => {
    if (!activeId || sendingRef.current) return;   // don't disturb an in-flight stream
    const th = await fetchThread(activeId);
    if (!th || !th.messages) return;   // offline/gone → retry on the next reconnect/foreground
    setMessages((cur) => {
      const have = new Set(cur.flatMap((m) => (Array.isArray(m.media) ? m.media.map((x) => x.url) : [])));
      const missing = th.messages!.filter((m: Msg) => Array.isArray(m.media) && m.media.some((x) => x.url && !have.has(x.url)));
      return missing.length ? [...cur, ...missing] : cur;
    });
  }, [activeId, fetchThread]);
  // Fire it the two moments a client "comes back": socket (re)connect, and the tab
  // returning to the foreground (covers a phone unlock even if the socket held).
  useEffect(() => {
    const socket = getSocket();
    if (!socket) return;
    const onConnect = () => syncActiveMedia();
    socket.on('connect', onConnect);
    return () => { socket.off('connect', onConnect); };
  }, [syncActiveMedia]);
  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onVis = () => { if (document.visibilityState === 'visible') syncActiveMedia(); };
    document.addEventListener('visibilitychange', onVis);
    return () => document.removeEventListener('visibilitychange', onVis);
  }, [syncActiveMedia]);

  // Adam's avatar + generated chat background (GET /api/lab/adam-theme).
  useEffect(() => {
    if (!token) return;
    fetch(`${API_URL}/api/lab/adam-theme`, { headers: authHeaders })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (d) setAdamTheme({ avatar: d.avatar || null, background: d.background || null }); })
      .catch(() => {});
  }, [token]);

  const target: Target | null =
    source === 'adam' ? { kind: 'adam' }
    : source === 'gen' ? (model ? { kind: 'gen', genKind: model.startsWith('video:') ? 'video' : 'image', model: model.split(':')[1] } : null)
    : (model ? { kind: 'model', host: source, model } : null);

  // Context window for whatever's actually answering right now — the EFFECTIVE
  // window, not the model card's native maximum (2026-08-24: the bar showed a
  // 256K card ctx while Adam's Ollama-served lobes really run at NUM_CTX).
  // Adam-on-Ollama → capped by his stack's num_ctx. Raw model chat sends no
  // num_ctx (Ollama loads native) and MLX has no fixed allocation — for both,
  // the card number stands. null when unknown (offline host, or Adam's live
  // frontal model hasn't reported in yet).
  const adamFrontalInfo = target?.kind === 'adam' && adamFrontal ? hosts[adamFrontal.host]?.models.find((m) => m.name === adamFrontal.model) : null;
  const usageCtx =
    target?.kind === 'model' ? (hosts[target.host]?.models.find((m) => m.name === target.model)?.ctx ?? null)
    : adamFrontalInfo?.ctx ? (() => {
        // Ollama frontals are capped by the enforced num_ctx of the host they run on (mbp → cortex tier).
        const enforced = adamFrontal?.host === 'mbp' ? cortexNumCtx : chatNumCtx;
        return (!adamFrontalInfo.mlx && enforced) ? Math.min(adamFrontalInfo.ctx, enforced) : adamFrontalInfo.ctx;
      })()
    : null;
  // Estimate (chars/4) is always available immediately, incl. on a freshly-opened
  // thread with no live exchange yet; exact (from Ollama's own token counts) only
  // exists for raw-model chat right after a real send, and only until the next
  // thread/model switch clears it.
  const estimateTokens = Math.round(messages.reduce((s, m) => s + (m.content?.length || 0), 0) / 4);
  const usageExact = target?.kind === 'model' && exactUsage != null;
  const usageUsed = target?.kind === 'model' && exactUsage != null ? exactUsage.promptTokens + exactUsage.replyTokens : estimateTokens;
  const usagePct = usageCtx ? Math.min(100, Math.round((usageUsed / usageCtx) * 100)) : null;

  const defaultModelFor = (h: Host) => {
    const info = hosts[h];
    return info.loaded.find((n) => info.models.some((m) => m.name === n)) || info.models[0]?.name || null;
  };
  // Switching target starts a NEW (unsaved) conversation. It no longer evicts anything (2026-09-05 —
  // see the unloadAll comment above): picking a model is a UI choice, the first SEND is what loads it,
  // and Ollama/mlx_lm handle their own residency. The ⏏ buttons are the only unload path now.
  const chooseSource = (s: string) => {
    const src = s as Src;
    setSource(src);
    const def = src === 'adam' ? null : src === 'gen' ? (genModels.image[0] ? `image:${genModels.image[0].key}` : null) : defaultModelFor(src as Host);
    setModel(def);
    setMessages([]); setActiveId(null); setErr(null); setNameEditing(false); setExactUsage(null);
  };
  const chooseModel = (name: string) => {
    if (name.startsWith('__dl__')) return;
    setModel(name); setMessages([]); setActiveId(null); setErr(null); setNameEditing(false); setExactUsage(null);
  };
  const [deleting, setDeleting] = useState<string | null>(null);   // model name mid-delete (spinner)
  const deleteModel = async (host: Host, name: string) => {
    if (typeof window !== 'undefined' && !window.confirm(`Delete "${displayName(name)}" from ${host === 'mbp' ? 'the MBP' : 'the mini'}? This frees disk space but you'll need to re-download it to use it again.`)) return;
    setDeleting(name);
    try {
      const r = await fetch(`${API_URL}/api/lab/delete-model`, { method: 'POST', headers: authHeaders, body: JSON.stringify({ host, model: name }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      if (model === name) setModel(null);
      await loadModels();
    } catch (e: any) { setErr(e?.message || 'delete failed'); }
    finally { setDeleting(null); }
  };

  const newChat = () => { setMessages([]); setActiveId(null); setErr(null); setDrawerOpen(false); setExactUsage(null); };
  // Open a thread. Its messages are fetched on demand (GET /threads/:id) unless we already hold them
  // locally; `openingRef` drops a late response if the user has clicked on to another thread meanwhile.
  const openingRef = useRef<string | null>(null);
  const openThread = (t: Thread) => {
    setActiveId(t.id); setSource(t.source); setModel(t.model);
    setErr(null); setDrawerOpen(false); setExactUsage(null);
    if (t.messages) { openingRef.current = null; setMessages(t.messages); return; }
    setMessages([]);
    openingRef.current = t.id;
    fetchThread(t.id).then((full) => {
      if (openingRef.current !== t.id) return;
      openingRef.current = null;
      if (!full || !full.messages) return;
      setMessages(full.messages);
      setThreads((prev) => prev.map((x) => (x.id === t.id ? { ...x, messages: full.messages } : x)));   // cache for re-opens
    });
  };
  // Landing logic, runs once when threads first load: prefer the exact
  // "?thread=" deep link (a push notification's target); if there isn't one,
  // or it's gone (e.g. deleted, or the link failed and this is a plain reopen),
  // fall back to resuming the most recent Adam conversation rather than a
  // blank chat — only on a truly fresh landing (no message sent yet).
  const appliedLanding = useRef(false);
  useEffect(() => {
    if (appliedLanding.current || !threads.length || activeId || messages.length) return;
    const wanted = threadParam ? threads.find((th) => th.id === threadParam) : null;
    const fallback = threads.filter((t) => t.source === 'adam').sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const target = wanted || fallback;
    if (target) { appliedLanding.current = true; openThread(target); }
  }, [threadParam, threads]); // eslint-disable-line
  const deleteThread = (id: string) => {
    const t = threads.find((th) => th.id === id);
    if (typeof window !== 'undefined' && !window.confirm(`Delete "${t?.title || 'this conversation'}"? This can't be undone.`)) return;
    setThreads((prev) => prev.filter((th) => th.id !== id));   // optimistic
    fetch(`${API_URL}/api/lab/threads/${id}`, { method: 'DELETE', headers: authHeaders }).catch(() => {});
    if (id === activeId) newChat();
  };
  // Save/refresh the active thread after each exchange (optimistic local update
  // + background PUT so it syncs to the other devices).
  const upsertThread = (msgs: Msg[], id: string) => {
    // Don't persist base64 image previews into synced threads (they'd bloat the
    // history) — keep a 🖼 marker instead.
    const lite = msgs.map((m) => { const { image, ...rest } = m as any; return image ? { ...rest, content: (rest.content ? rest.content + ' ' : '') + '🖼' } : rest; });
    const thread: Thread = { id, title: threadTitle(lite), source, model, messages: lite, updatedAt: Date.now() };
    setThreads((prev) => [thread, ...prev.filter((t) => t.id !== id)]);
    fetch(`${API_URL}/api/lab/threads/${id}`, { method: 'PUT', headers: authHeaders, body: JSON.stringify(thread) }).catch(() => {});
  };

  // Compact: summarize everything except the last exchange into one recap card,
  // so the running conversation stops growing every model call has to re-send.
  const KEEP_VERBATIM = 2;   // last N messages (one exchange) kept word-for-word
  const doCompact = async () => {
    if (!target || target.kind === 'gen' || messages.length <= KEEP_VERBATIM) return;
    const compactHost = target.kind === 'model' ? target.host : adamFrontal?.host;
    const compactModel = target.kind === 'model' ? target.model : adamFrontal?.model;
    if (!compactHost || !compactModel) { setErr("Adam's current model isn't known yet — try again in a moment."); return; }
    const older = messages.slice(0, -KEEP_VERBATIM);
    const recent = messages.slice(-KEEP_VERBATIM);
    if (typeof window !== 'undefined' && !window.confirm(`Summarize the earlier ${older.length} message${older.length === 1 ? '' : 's'} into a short recap? The full text won't be recoverable after this — the last exchange stays as-is.`)) return;
    setCompacting(true);
    try {
      const r = await fetch(`${API_URL}/api/lab/compact`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ host: compactHost, model: compactModel, messages: older.map((m) => ({ role: m.role, content: m.content })) }),
      });
      const j = await r.json();
      if (!r.ok || j.error) throw new Error(j.error || `error ${r.status}`);
      const summaryMsg: Msg = { role: 'assistant', content: `📋 Compacted ${older.length} earlier message${older.length === 1 ? '' : 's'}:\n\n${j.summary}` };
      const next = [summaryMsg, ...recent];
      setMessages(next);
      setExactUsage(null);
      if (activeId) upsertThread(next, activeId);
    } catch (e: any) { setErr(e?.message || 'compact failed'); }
    finally { setCompacting(false); }
  };

  const copyText = (t: string) => { try { if (typeof navigator !== 'undefined' && (navigator as any).clipboard) (navigator as any).clipboard.writeText(t); } catch {} };

  // 👍/👎 on one of Adam's replies → preference data for training him (POST is
  // fire-and-forget; the prompt is the user turn that preceded this reply).
  const sendFeedback = async (idx: number, rating: 'up' | 'down', promptText: string, replyText: string) => {
    setFeedback((f) => ({ ...f, [idx]: rating }));
    try {
      const r = await fetch(`${API_URL}/api/messages/adam-feedback`, {
        method: 'POST', headers: authHeaders,
        body: JSON.stringify({ rating, prompt: promptText, reply: replyText, source: 'lab' }),
      });
      const j = await r.json();
      if (j?.id) setFeedbackId((m) => ({ ...m, [idx]: String(j.id) }));
    } catch { /* fire-and-forget */ }
  };
  // Attach the optional "why" note to an already-recorded rating.
  const sendNote = async (idx: number) => {
    const id = feedbackId[idx];
    if (!id) return;
    try {
      await fetch(`${API_URL}/api/messages/adam-feedback/${id}`, {
        method: 'PATCH', headers: authHeaders, body: JSON.stringify({ note: noteText[idx] || '' }),
      });
      setNoteSaved((m) => ({ ...m, [idx]: true }));   // confirm it landed so it doesn't feel like a no-op
    } catch { /* fire-and-forget */ }
  };

  // Download an expanded image. It's cross-origin (api.obi.lat), so <a download>
  // won't force a save — fetch it as a blob and download that, falling back to
  // opening it in a new tab if CORS blocks the fetch.
  const downloadImage = async (uri: string) => {
    if (typeof document === 'undefined') { Linking.openURL(uri).catch(() => {}); return; }
    const ext = (uri.split('?')[0].match(/\.(png|webp|jpe?g|gif)$/i)?.[1] || 'png').toLowerCase();
    const name = `adam-${Date.now()}.${ext}`;
    try {
      const res = await fetch(uri);
      if (!res.ok) throw new Error(String(res.status));
      const blob = await res.blob();
      const obj = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = obj; a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(obj), 2000);
    } catch {
      try { (window as any).open(uri, '_blank'); } catch {}
    }
  };

  // Core turn: append a user message to `base` and stream the assistant reply.
  const sendAbortRef = useRef<AbortController | null>(null);
  const doSend = useCallback(async (rawText: string, att: Attach | null, base: Msg[]) => {
    const text = rawText.trim();
    if ((!text && !att) || !target) return;
    setErr(null);
    nearBottomRef.current = true;   // sending = follow the new reply, wherever they were scrolled
    let effectiveText = text;
    let images: string[] | undefined;
    let dataFile: { name: string; base64: string } | undefined;
    if (att?.kind === 'file') effectiveText = `File "${att.name}":\n\`\`\`\n${att.text}\n\`\`\`\n\n${text}`.trim();
    if (att?.kind === 'image') { images = [att.b64]; if (!text) effectiveText = 'What do you see in this image?'; }
    if (att?.kind === 'statement') {
      if (target?.kind === 'adam') { dataFile = { name: att.name, base64: att.b64 }; if (!text) effectiveText = "Here's a bank statement — take a look."; }
      else { setErr('Bank statement parsing only works when talking to Adam.'); return; }
    }
    const userMsg: Msg = { role: 'user', content: text || (att?.kind === 'file' ? `📄 ${att.name}` : att?.kind === 'statement' ? `💵 ${att.name}` : ''), image: att?.kind === 'image' ? att.preview : undefined };
    const withUser: Msg[] = [...base, userMsg];
    setMessages([...withUser, { role: 'assistant', content: '', streaming: true }]);
    setLoading(true);
    const ac = new AbortController(); sendAbortRef.current = ac;   // lets the Stop button abort this stream
    setAdamStatus(source === 'adam' ? 'seen' : 'idle');   // mirror his DM presence; SSE updates the phase
    let id = activeId; if (!id) { id = genId(); setActiveId(id); }

    const patchLast = (fn: (m: Msg) => Msg) =>
      setMessages((cur) => { const c = [...cur]; const i = c.length - 1; if (i >= 0 && c[i].role === 'assistant') c[i] = fn(c[i]); return c; });

    const url = target.kind === 'adam' ? `${API_URL}/api/lab/adam` : target.kind === 'gen' ? `${API_URL}/api/lab/gen` : `${API_URL}/api/lab/chat`;
    const body = target.kind === 'adam'
      ? { text: effectiveText, history: base, images, dataFile, threadId: id }
      : target.kind === 'gen'
      ? { kind: target.genKind, model: target.model, prompt: effectiveText }
      : { host: target.host, model: target.model, messages: [...base, { role: 'user', content: effectiveText, ...(images ? { images } : {}) }], think: thinkOn };
    let final: Msg = { role: 'assistant', content: '' };

    // Delta coalescing (2026-09-05): `final` is the single source of truth for the streaming reply; SSE
    // events only mutate it and schedule ONE setMessages per animation frame (50ms fallback without rAF).
    // A fast model emits 30-80 deltas/s and each used to be its own setState → full list re-render →
    // markdown re-parse. rAF also doesn't fire in a hidden tab, so a backgrounded stream costs nothing
    // until it's looked at (the final `done` patch below is synchronous regardless).
    const raf: (cb: () => void) => any = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (cb) => setTimeout(cb, 50);
    const caf: (h: any) => void = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout;
    let flushHandle: any = null;
    const flushNow = () => { flushHandle = null; const snap = final; patchLast((m) => ({ ...m, content: snap.content, thinking: snap.thinking, media: snap.media })); };
    const scheduleFlush = () => { if (flushHandle == null) flushHandle = raf(flushNow); };
    const cancelFlush = () => { if (flushHandle != null) { caf(flushHandle); flushHandle = null; } };

    try {
      await streamRequest(url, authHeaders, body, (ev) => {
        if (ev.error) throw new Error(ev.error);
        if (ac.signal.aborted) return;   // stopped by the user — ignore late events
        if (ev.status) setAdamStatus(ev.status);
        if (ev.thinkingDelta !== undefined) { final = { ...final, thinking: (final.thinking || '') + ev.thinkingDelta }; scheduleFlush(); }
        if (ev.delta !== undefined) { final = { ...final, content: final.content + ev.delta }; scheduleFlush(); }
        else if (ev.full !== undefined) { final = { ...final, content: ev.full }; scheduleFlush(); }
        if (ev.mediaItem) { final = { ...final, media: [...(final.media || []), ev.mediaItem] }; scheduleFlush(); }
        if (ev.done) {
          const src = Array.isArray(ev.sources) && ev.sources.length ? ev.sources : undefined;
          final = { role: 'assistant', content: ev.text !== undefined ? ev.text : final.content, sources: src, thinking: final.thinking, media: Array.isArray(ev.media) && ev.media.length ? ev.media : final.media };
          cancelFlush();
          patchLast(() => ({ ...final, streaming: false }));
          if (target.kind === 'model' && ev.promptTokens != null) setExactUsage({ promptTokens: ev.promptTokens, replyTokens: ev.replyTokens || 0 });
        }
      }, ac.signal);
      cancelFlush();
      patchLast((m) => ({ ...m, ...final, streaming: false }));
      upsertThread([...withUser, final], id);
    } catch (e: any) {
      cancelFlush();
      if (e?.name === 'AbortError' || ac.signal.aborted) {
        // User hit Stop — keep whatever streamed so far (incl. deltas still waiting on a flush), no error, and persist it.
        patchLast((m) => ({ ...m, ...final, streaming: false }));
        if (final.content || (final.media && final.media.length)) upsertThread([...withUser, { ...final, streaming: false }], id);
      } else if (e?.message === 'NO_STREAM') {
        try {
          const r = await fetch(url, { method: 'POST', headers: authHeaders, body: JSON.stringify(body) });
          const j = await r.json();
          if (!r.ok) throw new Error(j.error || `error ${r.status}`);
          const content = target.kind === 'adam' ? (j.text || '…') : (j.message?.content || '…');
          const src = target.kind === 'adam' && Array.isArray(j.sources) && j.sources.length ? j.sources : undefined;
          final = { role: 'assistant', content, sources: src, thinking: target.kind !== 'adam' ? j.message?.thinking : undefined, media: target.kind === 'adam' && Array.isArray(j.media) && j.media.length ? j.media : undefined };
          patchLast(() => ({ ...final }));
          upsertThread([...withUser, final], id);
          if (target.kind === 'model' && j.promptTokens != null) setExactUsage({ promptTokens: j.promptTokens, replyTokens: j.replyTokens || 0 });
        } catch (e2: any) { setErr(e2?.message || 'request failed'); patchLast((m) => ({ ...m, streaming: false })); }
      } else {
        setErr(e?.message || 'request failed');
        patchLast((m) => ({ ...m, ...final, streaming: false }));
      }
    } finally {
      cancelFlush();
      setLoading(false);
      sendAbortRef.current = null;
      setAdamStatus('idle');
      // Respect a mid-stream scroll-up: if they've gone back to read something
      // older while the reply generated, don't yank them down when it finishes.
      setTimeout(() => { if (nearBottomRef.current) listRef.current?.scrollToEnd({ animated: true }); }, 50);
    }
  }, [target, activeId, source, model, token, thinkOn]);

  const send = useCallback(() => {
    if (loading) return;
    const t = input, a = attach;
    setInput(''); setAttach(null);
    doSend(t, a, messages);
  }, [loading, input, attach, messages, doSend]);

  // Stop whatever Adam's doing: abort the streaming reply, and clear the detached-
  // render ("generating") indicator. A server-side async render may still finish —
  // that's fine, it now lands durably in the thread — but the UI stops waiting.
  const stopSend = useCallback(() => {
    try { sendAbortRef.current?.abort(); } catch { /* already gone */ }
    if (asyncTimer.current) clearTimeout(asyncTimer.current);
    setAsyncBusy(false); setAdamStatus('idle'); setLoading(false);
  }, []);

  // Re-run the last user prompt (drops the previous reply). Text-only.
  const regenerate = useCallback(() => {
    if (loading) return;
    let idx = -1;
    for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') { idx = i; break; }
    if (idx < 0) return;
    doSend(messages[idx].content, null, messages.slice(0, idx));
  }, [loading, messages, doSend]);

  // Pull a past user message back into the composer + truncate everything after it,
  // so editing and re-sending continues cleanly from that point.
  const editMessage = useCallback((idx: number) => {
    if (loading) return;
    const m = messages[idx];
    if (m?.role !== 'user') return;
    setInput(m.content);
    setMessages(messages.slice(0, idx));
  }, [loading, messages]);

  // Stable per-row action bundle for MessageRow's memo: the object identity never changes, each method
  // dispatches to the LATEST handler via the ref (regenerate/editMessage close over `messages` and would
  // otherwise get a new identity on every streamed delta, re-rendering every row).
  const rowActionsRef = useRef<RowActions>(null as unknown as RowActions);
  rowActionsRef.current = {
    copy: copyText, feedback: sendFeedback, noteSend: sendNote, edit: editMessage, regenerate, expand: setExpanded,
    noteChange: (i, t) => { setNoteText((m) => ({ ...m, [i]: t })); setNoteSaved((m) => ({ ...m, [i]: false })); },
  };
  const rowActions = useMemo<RowActions>(() => ({
    copy: (t) => rowActionsRef.current.copy(t),
    feedback: (i, r, p, a) => rowActionsRef.current.feedback(i, r, p, a),
    noteChange: (i, t) => rowActionsRef.current.noteChange(i, t),
    noteSend: (i) => rowActionsRef.current.noteSend(i),
    edit: (i) => rowActionsRef.current.edit(i),
    regenerate: () => rowActionsRef.current.regenerate(),
    expand: (u) => rowActionsRef.current.expand(u),
  }), []);

  if (!user) return <SafeAreaView style={{ flex: 1, backgroundColor: BG }} />;

  const cortexUp = hosts.mbp.up;
  // Adam's face — his real avatar rendered round, falling back to the seedling glyph.
  const AdamFace = ({ size }: { size: number }) =>
    adamTheme.avatar
      ? <Image source={{ uri: mediaUri(adamTheme.avatar) }} style={{ width: size, height: size, borderRadius: size / 2, backgroundColor: '#222' }} resizeMode="cover" />
      : <Text style={{ fontSize: Math.round(size * 0.82) }}>🌱</Text>;
  const sourceOpts: Opt[] = [
    { value: 'adam', label: 'Adam', iconNode: <AdamFace size={18} />, sublabel: 'persona · tools · memory' },
    { value: 'mbp', label: 'MBP · cortex', icon: '▚', sublabel: cortexUp ? `${hosts.mbp.models.length} models` : 'offline', right: <Dot on={hosts.mbp.up} /> },
    { value: 'mini', label: 'mini · home', icon: '▚', sublabel: hosts.mini.up ? `${hosts.mini.models.length} models` : 'offline', right: <Dot on={hosts.mini.up} /> },
    { value: 'gen', label: '✨ Generate', icon: '✨', sublabel: 'image · video' },
  ];
  const modelOpts: Opt[] =
    source === 'adam' ? []
    : source === 'gen' ? [
        ...genModels.image.map((g) => ({ value: `image:${g.key}`, label: g.label, icon: '🖼', sublabel: g.note })),
        ...genModels.video.map((g) => ({ value: `video:${g.key}`, label: g.label, icon: '🎬', sublabel: g.note })),
      ]
    : [
    // live downloads for this host (GGUF + MLX) — shown at the top until they land in the ready list
    ...((downloads[source] as any[]) || [])
      .filter((d) => !hosts[source as Host].models.some((m) => m.name === d.model))
      .map((d) => ({
        value: `__dl__${d.model}`, label: displayName(d.model),
        icon: d.error ? '⚠️' : d.done ? '✅' : '⏳',
        sublabel: d.error ? 'download failed' : d.done ? 'downloaded ✓' : (d.kind === 'gguf' && d.pct != null ? `downloading… ${d.pct}%` : `downloading${d.kind === 'mlx' ? ' (mlx)' : ''}…`),
        disabled: true,
      })),
    ...hosts[source].models.map((m) => ({
    value: m.name, label: displayName(m.name), iconNode: <ModelLogo name={m.name} size={18} />,
    sublabel: [m.params, m.ctx ? `${fmtCtx(m.ctx)} ctx` : null, fmtSize(m.size)].filter(Boolean).join(' · ') || undefined,
    right: (
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
        {capIcons(m.capabilities) ? <Text style={{ fontSize: 12 }}>{capIcons(m.capabilities)}</Text> : null}
        {hosts[source as Host].loaded.includes(m.name) && (
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 3 }}>
            <Dot on size={5} /><Text style={{ color: ACCENT, fontSize: 8.5, fontWeight: '800' }}>HOT</Text>
            <TouchableOpacity onPress={(e) => { e.stopPropagation?.(); unloadOne(source as Host, m.name, !!m.mlx); }} hitSlop={8}
              accessibilityLabel={`Unload ${displayName(m.name)} — free its memory`}>
              <Text style={{ color: MUTED, fontSize: 12 }}>⏏</Text>
            </TouchableOpacity>
          </View>
        )}
        {deleting === m.name ? <ActivityIndicator size="small" color="#F87171" /> : (
          <TouchableOpacity onPress={(e) => { e.stopPropagation?.(); deleteModel(source as Host, m.name); }} hitSlop={8}>
            <Text style={{ color: '#7A3333', fontSize: 13 }}>🗑</Text>
          </TouchableOpacity>
        )}
      </View>
    ),
  }))];

  const curIcon = source === 'adam' ? '🌱' : source === 'gen' ? '✨' : '▚';
  const curTitle = source === 'adam' ? 'Adam' : source === 'gen' ? (model ? model.replace(':', ' · ') : '✨ Generate') : (model ? displayName(model) : `${HOST_META[source as Host].label} — pick a model`);
  const placeholder = !target ? 'Pick a model to start…' : (source === 'adam' ? 'Message Adam…' : source === 'gen' ? (model?.startsWith('video:') ? 'Describe the clip to render…' : 'Describe the image to render…') : `Message ${displayName(model || '')}…`);
  const lastMsg = messages[messages.length - 1];
  const waiting = loading && lastMsg?.role === 'assistant' && !lastMsg.content;   // before the first token
  let lastUserIdx = -1; for (let i = messages.length - 1; i >= 0; i--) if (messages[i].role === 'user') { lastUserIdx = i; break; }

  const chat = (
    <View ref={attachDrop} style={{ flex: 1 }}>
      {/* Header: (hamburger on mobile) · LAB · view tabs · live host status · refresh.
          Horizontally scrollable so nothing (esp. the host status) gets clipped on
          narrow screens now that there are three view tabs. The flexGrow:1 content +
          flex:1 spacer still right-align the status when there's room. */}
      <ScrollView horizontal showsHorizontalScrollIndicator={false}
        style={{ flexGrow: 0, flexShrink: 0, borderBottomWidth: 1, borderBottomColor: BORDER }}
        contentContainerStyle={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 12, paddingVertical: 10, flexGrow: 1 }}>
        {!isDesktop && (
          <TouchableOpacity onPress={() => { setDrawerOpen(true); loadThreads(); }} style={{ paddingRight: 2 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>☰</Text>
          </TouchableOpacity>
        )}
        {adamOnly ? (
          <>
            <Text style={{ fontSize: 16 }}>🌱</Text>
            <Text style={{ color: '#FFFFFF', fontWeight: '800', fontSize: 15, letterSpacing: 3 }}>ADAM</Text>
            <TouchableOpacity onPress={newChat} style={{ marginLeft: 6, borderWidth: 1, borderColor: BORDER, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 3 }}>
              <Text style={{ color: ACCENT, fontSize: 11, fontWeight: '700' }}>+ new</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
        <TouchableOpacity onPress={() => router.back()} style={{ paddingVertical: 2 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 24, lineHeight: 24 }}>‹</Text>
        </TouchableOpacity>
        <Text style={{ color: '#FFFFFF', fontWeight: '800', fontSize: 15, letterSpacing: 3 }}>LAB</Text>
          </>
        )}
        {!adamOnly && <View style={{ flexDirection: 'row', backgroundColor: '#161616', borderRadius: 9, borderWidth: 1, borderColor: BORDER, padding: 2, marginLeft: 4 }}>
          {(['chat', 'gears'] as const).map((v) => (
            <TouchableOpacity key={v}
              // Just a view switch (2026-09-05). This used to call unloadAll() — evicting every resident
              // model on both Macs + restarting both mlx_lm.servers — so a glance at the Gears tab cold-
              // reloaded Adam's 35B frontal. Each surface loads what it needs when it's actually used.
              onPress={() => { if (v !== view) setView(v); }}
              style={{ paddingHorizontal: 11, paddingVertical: 5, borderRadius: 7, backgroundColor: view === v ? ACCENT : 'transparent' }}>
              <Text style={{ color: view === v ? '#0A0A0A' : MUTED, fontSize: 12, fontWeight: '800' }}>{v === 'chat' ? 'Chat' : '🎮 Gears'}</Text>
            </TouchableOpacity>
          ))}
        </View>}
        <View style={{ flex: 1 }} />
        {!adamOnly && (['mbp', 'mini'] as Host[]).map((h) => (
          <View key={h} style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
            <Text style={{ color: hosts[h].up ? '#CCCCCC' : OFF, fontSize: 10.5, fontWeight: '600' }}>{HOST_META[h].label}</Text>
            <Dot on={hosts[h].up} />
          </View>
        ))}
        {pushState !== 'unsupported' && pushState !== 'unknown' && (
          <TouchableOpacity onPress={pushState === 'subscribed' ? disablePush : enablePush} style={{ paddingHorizontal: 4, paddingVertical: 2 }}
            accessibilityLabel={pushState === 'subscribed' ? 'Notifications on — tap to turn off' : pushState === 'denied' ? 'Notifications blocked in browser settings' : "Turn on notifications for Adam's replies"}>
            <Text style={{ fontSize: 15 }}>{pushState === 'subscribed' ? '🔔' : '🔕'}</Text>
          </TouchableOpacity>
        )}
        {/* ⏏ = free ALL model RAM on both Macs, now (the backend still spares his pinned talker + live Gears brains) */}
        {!adamOnly && <TouchableOpacity onPress={() => unloadAll([])} disabled={unloading} style={{ paddingHorizontal: 4, paddingVertical: 2 }}
          accessibilityLabel="Unload all models — free memory on both Macs">
          {unloading ? <ActivityIndicator size="small" color={MUTED} /> : <Text style={{ color: MUTED, fontSize: 15 }}>⏏</Text>}
        </TouchableOpacity>}
        {!adamOnly && <TouchableOpacity onPress={loadModels} style={{ paddingHorizontal: 4, paddingVertical: 2 }}>
          <Text style={{ color: MUTED, fontSize: 16 }}>⟳</Text>
        </TouchableOpacity>}
      </ScrollView>

      {view === 'gears' ? <GearsTerminal authHeaders={authHeaders} hosts={hosts} /> : (
      <>
      {/* Two dropdowns: SOURCE, and (unless Adam) MODEL — plus a + to search/pull
          new models onto a host, right where you'd pick one. (Hidden in the Adam app.) */}
      {!adamOnly && <View style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 8, paddingHorizontal: 12, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0F0F0F', zIndex: 30 }}>
        <Dropdown value={source} placeholder="Source" options={sourceOpts} onSelect={chooseSource}
          flex={source === 'adam' ? 1 : undefined} zIndex={40} />
        {source !== 'adam' && (
          <Dropdown value={model} placeholder={source === 'gen' ? 'Pick a gen model' : hosts[source as Host].up ? 'Select model' : 'host offline'}
            options={modelOpts} onSelect={chooseModel} flex={2} zIndex={30} />
        )}
        {source !== 'adam' && source !== 'gen' ? (
          <TouchableOpacity onPress={() => setLibOpen(true)} activeOpacity={0.8} style={{ borderWidth: 1, borderColor: BORDER, borderRadius: 10, paddingHorizontal: 12, paddingVertical: 10 }}>
            <Text style={{ color: ACCENT, fontSize: 14, fontWeight: '800' }}>＋</Text>
          </TouchableOpacity>
        ) : null}
      </View>}
      <ModelLibrary visible={libOpen} onClose={() => { setLibOpen(false); loadModels(); }} downloads={downloads} onRefresh={refreshState} />

      {/* His live brain — frontal (MBP) + senses (mini) — shown only on his own page */}
      {source === 'adam' ? <AdamBrain adamOps={adamOps} /> : null}

      {/* Context usage — exact for raw models (Ollama's own token counts, right
          after a real exchange), ~estimated otherwise. Compact summarizes
          everything but the last exchange into one recap card to free it up. */}
      {target && target.kind !== 'gen' && messages.length > 0 ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 6, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0F0F0F' }}>
          <View style={{ flex: 1, height: 4, backgroundColor: '#1E1E1E', borderRadius: 2, overflow: 'hidden' }}>
            {usagePct != null ? (
              <View style={{ width: `${usagePct}%`, height: '100%', backgroundColor: usagePct > 85 ? '#EF4444' : usagePct > 60 ? '#F59E0B' : ACCENT }} />
            ) : null}
          </View>
          <Text style={{ color: usagePct != null && usagePct > 85 ? '#F87171' : MUTED, fontSize: 10 }}>
            {usageExact ? '' : '~'}{fmtTok(usageUsed)}{usageCtx ? ` / ${fmtCtx(usageCtx)}` : ''} tok{usagePct != null ? ` · ${usagePct}%` : ''}
          </Text>
          {messages.length > KEEP_VERBATIM ? (
            <TouchableOpacity onPress={doCompact} disabled={compacting} activeOpacity={0.7}>
              <Text style={{ color: compacting ? MUTED : ACCENT, fontSize: 10, fontWeight: '700' }}>{compacting ? 'compacting…' : '🗜 compact'}</Text>
            </TouchableOpacity>
          ) : null}
        </View>
      ) : null}

      {source !== 'adam' && source !== 'gen' ? (
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 14, paddingHorizontal: 14, paddingVertical: 5, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0F0F0F' }}>
          {/* Capability badge, NOT a toggle (2026-09-10: the static "👁 vision" label sat
              beside the on/off toggles and read as one — vision isn't switchable, it's
              whether the model reports the capability; images go in via the + button). */}
          {(() => {
            const sees = !!model && !!hosts[source as Host]?.models.find((m) => m.name === model)?.capabilities?.includes('vision');
            return <Text style={{ color: sees ? MUTED : OFF, fontSize: 10 }}>{sees ? '👁 sees images — attach with +' : '👁 no vision'}</Text>;
          })()}
          <TouchableOpacity onPress={() => { const v = !toolsOn; setToolsOn(v); saveModelSetting(thinkOn, v); }} activeOpacity={0.7}>
            <Text style={{ color: toolsOn ? ACCENT : MUTED, fontSize: 10, fontWeight: toolsOn ? '700' : '400' }}>🔧 tools {toolsOn ? 'on' : 'off'}</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { const v = !thinkOn; setThinkOn(v); saveModelSetting(v, toolsOn); }} activeOpacity={0.7}>
            <Text style={{ color: thinkOn ? ACCENT : MUTED, fontSize: 10, fontWeight: thinkOn ? '700' : '400' }}>💭 thinking {thinkOn ? 'on' : 'off'}</Text>
          </TouchableOpacity>
          <Text style={{ color: '#555', fontSize: 10 }}>· saved per model · applies to Adam</Text>
        </View>
      ) : null}

      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined} keyboardVerticalOffset={80}>
        {/* Adam's own generated background sits behind his messages (bubbles keep
            their colors); a soft scrim keeps everything readable. */}
        {source === 'adam' && adamTheme.background ? (
          <>
            <Image source={{ uri: mediaUri(adamTheme.background) }} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, width: '100%', height: '100%' }} resizeMode="cover" pointerEvents="none" />
            <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(10,10,10,0.2)' }} pointerEvents="none" />
          </>
        ) : null}
        <FlatList
          ref={listRef}
          data={messages}
          keyExtractor={(_, i) => String(i)}
          contentContainerStyle={{ padding: 12, gap: 10, flexGrow: 1, maxWidth: 760, width: '100%', alignSelf: 'center' }}
          onScroll={(e) => {
            const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
            nearBottomRef.current = contentOffset.y + layoutMeasurement.height >= contentSize.height - 120;
          }}
          scrollEventThrottle={100}
          onContentSizeChange={() => { if (nearBottomRef.current) listRef.current?.scrollToEnd({ animated: true }); }}
          ListEmptyComponent={
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 6 }}>
              {source === 'adam' ? <AdamFace size={52} /> : source === 'gen' ? <Text style={{ fontSize: 44 }}>{model?.startsWith('video:') ? '🎬' : '🖼'}</Text> : model ? <ModelLogo name={model} size={46} editable /> : <Text style={{ fontSize: 30 }}>{curIcon}</Text>}
              {source !== 'adam' && source !== 'gen' && model ? (
                nameEditing ? (
                  <TextInput
                    value={nameDraft} onChangeText={setNameDraft} autoFocus placeholder={model} placeholderTextColor="#666"
                    onSubmitEditing={() => { setAlias(model, nameDraft, token); setNameEditing(false); }}
                    onBlur={() => { setAlias(model, nameDraft, token); setNameEditing(false); }}
                    style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '600', textAlign: 'center', borderBottomWidth: 1, borderBottomColor: ACCENT, minWidth: 180, paddingVertical: 2 }} />
                ) : (
                  <TouchableOpacity onPress={() => { setNameDraft(displayName(model) === model ? '' : displayName(model)); setNameEditing(true); }} activeOpacity={0.7}>
                    <Text style={{ color: '#DDDDDD', fontSize: 15, fontWeight: '600' }}>{curTitle}  <Text style={{ color: MUTED, fontSize: 12 }}>✎</Text></Text>
                  </TouchableOpacity>
                )
              ) : (
                <Text style={{ color: '#DDDDDD', fontSize: 15, fontWeight: '600' }}>{curTitle}</Text>
              )}
              <Text style={{ color: MUTED, fontSize: 12, textAlign: 'center' }}>
                {source === 'adam' ? 'His real mind — persona, tools, and memory. Ask him anything.'
                  : source === 'gen' ? "Pick a gen model, type a prompt — it renders on the MBP's ComfyUI and appears here."
                  : target ? `Raw model on the ${HOST_META[source as Host].label} — no persona, no tools.`
                  : 'Pick a model from the dropdown above to start.'}
              </Text>
            </View>
          }
          renderItem={({ item, index }) => (
            <MessageRow
              item={item} index={index} isAdam={source === 'adam'}
              isLastUser={index === lastUserIdx} isLast={index === messages.length - 1}
              prevContent={index > 0 ? (messages[index - 1]?.content || '') : ''}
              rating={feedback[index]} note={noteText[index] || ''} noteSaved={!!noteSaved[index]}
              actions={rowActions}
            />
          )}
        />

        {(waiting || asyncBusy || (loading && adamStatus === 'generating')) && (source === 'adam'
          ? <PeerIndicator status={asyncBusy || adamStatus === 'generating' ? 'generating' : (adamStatus === 'idle' ? 'thinking' : adamStatus)} name="Adam" />
          : <ThinkingDots label={`${displayName(model || '')} is generating…`} />)}
        {err && <View style={{ paddingHorizontal: 16, paddingBottom: 6 }}><Text style={{ color: '#F87171', fontSize: 12 }}>⚠ {err}</Text></View>}

        {/* Composer */}
        <View style={{ borderTopWidth: 1, borderTopColor: BORDER, backgroundColor: BG }}>
          {attach ? (
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 8 }}>
              {attach.kind === 'image'
                ? <Image source={{ uri: attach.preview }} style={{ width: 40, height: 40, borderRadius: 6 }} />
                : <Text style={{ fontSize: 20 }}>{attach.kind === 'statement' ? '💵' : '📄'}</Text>}
              <Text numberOfLines={1} style={{ color: '#DDDDDD', fontSize: 12, flex: 1 }}>
                {attach.kind === 'image' ? attach.name : attach.kind === 'statement' ? attach.name : `${attach.name} · ${attach.text.length.toLocaleString()} chars`}
              </Text>
              <TouchableOpacity onPress={() => setAttach(null)} style={{ paddingHorizontal: 6 }}><Text style={{ color: MUTED, fontSize: 16 }}>✕</Text></TouchableOpacity>
            </View>
          ) : null}
          <View style={{ flexDirection: 'row', alignItems: 'flex-end', gap: 6, paddingHorizontal: 10, paddingVertical: 10 }}>
            {Platform.OS === 'web' ? (
              // A native <label htmlFor> so the browser opens the OS file picker as
              // its own direct response to the tap — no JS-triggered input.click().
              // iOS Safari also refuses full file-provider access (picker opens but
              // every file greyed out) for a `display:none` input, so the paired
              // hidden <input> below is hidden via off-screen absolute positioning
              // instead. See src/app/conversation/[id].tsx for the same fix.
              <label htmlFor="lab-file-input" style={{
                width: 34, height: 42, display: 'flex', alignItems: 'center', justifyContent: 'center',
                cursor: target ? 'pointer' : 'default', opacity: target ? 1 : 0.5,
              } as any}>
                <Text style={{ color: target ? '#FFFFFF' : '#555555', fontSize: 26, fontWeight: '300', lineHeight: 28 }}>+</Text>
              </label>
            ) : (
              <View style={{ width: 34, height: 42, alignItems: 'center', justifyContent: 'center' }}>
                <Text style={{ color: '#555555', fontSize: 26, fontWeight: '300', lineHeight: 28 }}>+</Text>
              </View>
            )}
            <TextInput value={input} onChangeText={setInput} placeholder={placeholder} placeholderTextColor="#555555"
              multiline editable={!!target}
              style={{ flex: 1, color: '#FFFFFF', backgroundColor: PANEL, borderWidth: 1, borderColor: BORDER, borderRadius: 12, paddingHorizontal: 14, paddingVertical: 10, fontSize: 15, maxHeight: 120 }} />
            {loading || asyncBusy ? (
              <TouchableOpacity onPress={stopSend} activeOpacity={0.85}
                style={{ paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12, backgroundColor: '#3A1414', borderWidth: 1, borderColor: '#7A2E2E' }}>
                <Text style={{ color: '#FF6B6B', fontWeight: '800', fontSize: 14 }}>Stop</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity onPress={send} disabled={(!input.trim() && !attach) || !target} activeOpacity={0.85}
                style={{ paddingHorizontal: 18, paddingVertical: 12, borderRadius: 12, backgroundColor: (!input.trim() && !attach) || !target ? '#1E1E1E' : ACCENT }}>
                <Text style={{ color: (!input.trim() && !attach) || !target ? MUTED : '#0A0A0A', fontWeight: '800', fontSize: 14 }}>Send</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>
      </KeyboardAvoidingView>
      </>
      )}
      {view === 'chat' && dragging && Platform.OS === 'web' ? (
        <View
          pointerEvents="none"
          style={{
            position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
            alignItems: 'center', justifyContent: 'center',
            backgroundColor: 'rgba(10,10,10,0.72)',
            borderWidth: 2, borderColor: ACCENT, borderStyle: 'dashed', borderRadius: 16,
          }}
        >
          <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700' }}>Drop to attach</Text>
          <Text style={{ color: MUTED, fontSize: 12, marginTop: 4 }}>an image, text file, or bank statement</Text>
        </View>
      ) : null}
      {Platform.OS === 'web' && (
        <input
          ref={fileInputRef}
          id="lab-file-input"
          type="file"
          disabled={!target}
          style={{ position: 'absolute', left: -9999, top: -9999, width: 1, height: 1, opacity: 0 } as any}
          onChange={(e: any) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) loadFile(file);
          }}
        />
      )}
    </View>
  );

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: BG }}>
      <View style={{ flex: 1, flexDirection: 'row' }}>
        {isDesktop && (
          <HistoryPanel threads={threads} activeId={activeId} onOpen={openThread} onNew={newChat} onDelete={deleteThread} onRefresh={loadThreads} style={{ width: 268 }} />
        )}
        {chat}
      </View>

      {/* Mobile: hamburger drawer */}
      {!isDesktop && drawerOpen && (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 300, flexDirection: 'row' }}>
          <HistoryPanel threads={threads} activeId={activeId} onOpen={openThread} onNew={newChat} onDelete={deleteThread}
            onRefresh={loadThreads} onClose={() => setDrawerOpen(false)} style={{ width: 288, height: '100%' }} />
          <TouchableOpacity activeOpacity={1} onPress={() => setDrawerOpen(false)} style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.6)' }} />
        </View>
      )}

      {/* Fullscreen image viewer — tap the image/backdrop to close; Save + ✕ overlaid */}
      <Modal visible={!!expanded} transparent animationType="fade" onRequestClose={() => setExpanded(null)}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.94)' }}>
          <TouchableOpacity activeOpacity={1} onPress={() => setExpanded(null)}
            style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 16 }}>
            {expanded ? <Image source={{ uri: expanded }} style={{ width: '100%', height: '100%' }} resizeMode="contain" /> : null}
          </TouchableOpacity>
          <TouchableOpacity onPress={() => expanded && downloadImage(expanded)} activeOpacity={0.8}
            style={{ position: 'absolute', top: 40, left: 20, flexDirection: 'row', alignItems: 'center', gap: 6, backgroundColor: 'rgba(255,255,255,0.15)', borderRadius: 22, paddingHorizontal: 15, paddingVertical: 9 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 16 }}>⤓</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>Save</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => setExpanded(null)} activeOpacity={0.8} style={{ position: 'absolute', top: 40, right: 22, padding: 4 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 30, fontWeight: '300' }}>✕</Text>
          </TouchableOpacity>
        </View>
      </Modal>

      {/* Rig (5070 Ti) access gate — Adam asks this fresh every single time he
          wants to touch the rig; a prior yes never carries forward. */}
      <Modal visible={rigPending.length > 0} transparent animationType="fade" onRequestClose={() => {}}>
        <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.75)', alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ backgroundColor: '#1a1a1a', borderRadius: 16, padding: 24, width: '100%', maxWidth: 380, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)' }}>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', marginBottom: 8 }}>Can Adam access the 5070ti?</Text>
            {rigPending[0]?.reason ? (
              <Text style={{ color: 'rgba(255,255,255,0.55)', fontSize: 13, marginBottom: 18 }}>{rigPending[0].reason}</Text>
            ) : <View style={{ marginBottom: 10 }} />}
            {rigPending.length > 1 && (
              <Text style={{ color: 'rgba(255,255,255,0.4)', fontSize: 12, marginBottom: 10 }}>+{rigPending.length - 1} more waiting</Text>
            )}
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
              <TouchableOpacity onPress={() => respondRig(rigPending[0].id, false)} activeOpacity={0.8}
                style={{ flex: 1, backgroundColor: 'rgba(255,255,255,0.08)', borderRadius: 10, paddingVertical: 12, alignItems: 'center' }}>
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '600' }}>No</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={() => respondRig(rigPending[0].id, true)} activeOpacity={0.8}
                style={{ flex: 1, backgroundColor: '#3B82F6', borderRadius: 10, paddingVertical: 12, alignItems: 'center' }}>
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '600' }}>Yes</Text>
              </TouchableOpacity>
            </View>
            <TouchableOpacity onPress={() => approveWithSession(rigPending[0].id, 30)} activeOpacity={0.8}
              style={{ marginTop: 10, borderRadius: 10, paddingVertical: 11, alignItems: 'center', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)' }}>
              <Text style={{ color: 'rgba(255,255,255,0.75)', fontSize: 13, fontWeight: '600' }}>Yes, for 30 min (coding only)</Text>
            </TouchableOpacity>
            <Text style={{ color: 'rgba(255,255,255,0.35)', fontSize: 10.5, marginTop: 6, textAlign: 'center' }}>Only covers his rig coding faculty — generation still asks every time.</Text>
          </View>
        </View>
      </Modal>

      {/* Building-session indicator — shown only while a session is actually
          active, so it's never mistaken for the default (which is still
          "ask every time"). */}
      {rigSession.active && (
        <View style={{ position: 'absolute', top: 8, right: 8, backgroundColor: '#132018', borderWidth: 1, borderColor: '#3B82F6', borderRadius: 20, paddingHorizontal: 12, paddingVertical: 6, flexDirection: 'row', alignItems: 'center', gap: 8, zIndex: 200 }}>
          <Text style={{ color: '#4ADE80', fontSize: 11, fontWeight: '700' }}>
            🛠 building session ({rigSession.scope || 'all'}) — ends {rigSession.expires_at ? new Date(rigSession.expires_at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''}
          </Text>
          <TouchableOpacity onPress={endRigSession} activeOpacity={0.8}>
            <Text style={{ color: 'rgba(255,255,255,0.6)', fontSize: 11, fontWeight: '700' }}>End</Text>
          </TouchableOpacity>
        </View>
      )}
    </SafeAreaView>
  );
}
