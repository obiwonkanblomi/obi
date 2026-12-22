import { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';

const CARD = '#151515', BORDER = '#242424';
const ACCENT = '#4ADE80', MUTED = '#8A8A8A', WARN = '#F59E0B';

type Lobe = { model: string; machine: 'mini' | 'cortex'; switchable: boolean };
type Version = { name?: string; commit?: string | null; since?: string };
type Status = { engine?: string; alive?: boolean; cortexUp?: boolean; lobes11?: Record<string, Lobe>; version?: Version };
// The /state.adamOps payload — owned by the Lab's single snapshot poll and passed down.
export type AdamOps = { status?: Status; overrides?: Record<string, any>; control?: any; alive?: boolean; updatedAt?: number };

// Adam's strip on his chat page — slimmed 2026-09-05. This used to be the
// model-swap console from the experiment era (🧠 frontal picker, 🖥 temporal
// bubble that lit up whenever gemma4:e4b was merely RESIDENT, an inner-stream
// dropdown that was always empty with inner life off). The lineup is settled
// (35B `adam` talker on the MBP, e4b as the mini's sense/fallback lobe), so
// what's left is what the owner actually uses: the thoughts toggle, plus a
// version chip so it's always clear which iteration of him is running — read
// from the LIVE process's status report, not from the frontend build.
export function AdamBrain({ adamOps }: { adamOps?: AdamOps | null }) {
  const { token } = useAuthStore();
  const headers = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };
  const status: Status = adamOps?.status || {};
  const frontal = status.lobes11?.frontal;
  const version = status.version;

  const [err, setErr] = useState<string | null>(null);
  // Per-model think setting (shared with the raw-chat model picker's toggle —
  // same store, keyed by model name, so flipping it here also flips it there).
  const [modelSettings, setModelSettings] = useState<Record<string, { think: boolean | null; tools: boolean }>>({});
  const [thinkBusy, setThinkBusy] = useState(false);

  const loadModelSettings = useCallback(async () => {
    try { const j = await (await fetch(`${API_URL}/api/lab/model-settings`, { headers })).json(); setModelSettings(j.settings || {}); }
    catch { /* keep last */ }
  }, [token]);
  useEffect(() => { loadModelSettings(); }, [loadModelSettings]);

  // Off by default (real latency cost — a thinking pass roughly doubles his
  // reasoning time). Same store the raw-chat model picker's toggle uses, keyed
  // by model name, so this is genuinely "on for Adam" not a separate setting.
  const thinkOn = !!frontal?.model && modelSettings[frontal.model]?.think === true;
  const toggleThink = async () => {
    if (!frontal?.model) return;
    setThinkBusy(true); setErr(null);
    const next = !thinkOn;
    try {
      const r = await fetch(`${API_URL}/api/lab/model-settings`, { method: 'POST', headers, body: JSON.stringify({ model: frontal.model, think: next, tools: true }) });
      if (!r.ok) { const j = await r.json().catch(() => ({})); throw new Error(j.error || `error ${r.status}`); }
      setModelSettings((m) => ({ ...m, [frontal.model]: { ...(m[frontal.model] || { tools: true }), think: next } }));
    } catch (e: any) { setErr(e?.message || 'thinking toggle failed'); }
    finally { setThinkBusy(false); }
  };

  if (status.engine && status.engine !== 'v11') return null;   // v10 doesn't have this lobe shape

  const versionLabel = version?.name ? `Adam ${version.name}${version.commit ? ` · ${version.commit}` : ''}` : 'Adam';
  const upSince = version?.since ? new Date(version.since) : null;

  return (
    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 14, paddingVertical: 8, borderBottomWidth: 1, borderBottomColor: BORDER, backgroundColor: '#0E0E0E' }}>
      {/* See his thoughts — toggles think:on for the frontal model. Reasoning
          trace renders above his reply in the message list once on. */}
      {frontal?.model ? (
        <TouchableOpacity onPress={toggleThink} disabled={thinkBusy} activeOpacity={0.7}
          style={{ flexDirection: 'row', alignItems: 'center', gap: 5, borderWidth: 1, borderColor: thinkOn ? ACCENT : BORDER, borderRadius: 20, paddingHorizontal: 9, paddingVertical: 5, backgroundColor: thinkOn ? '#132018' : CARD }}>
          {thinkBusy ? <ActivityIndicator size="small" color={ACCENT} /> : (
            <>
              <Text style={{ fontSize: 12 }}>💭</Text>
              <Text style={{ color: thinkOn ? ACCENT : MUTED, fontSize: 10.5, fontWeight: thinkOn ? '700' : '400' }}>thoughts {thinkOn ? 'on' : 'off'}</Text>
            </>
          )}
        </TouchableOpacity>
      ) : null}

      {/* Version chip — which iteration of him is RUNNING right now (from his own status report). */}
      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6, borderWidth: 1, borderColor: BORDER, borderRadius: 20, paddingHorizontal: 10, paddingVertical: 5, backgroundColor: CARD }}>
        <Text style={{ color: '#CFCFCF', fontSize: 11, fontWeight: '700' }}>{versionLabel}</Text>
        {upSince ? <Text style={{ color: '#5A5A5A', fontSize: 10 }}>up since {upSince.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}</Text> : null}
        {status.cortexUp === false ? <Text style={{ color: WARN, fontSize: 9.5, fontWeight: '700' }}>MBP asleep — fallback voice</Text> : null}
        {adamOps && adamOps.alive === false ? <Text style={{ color: WARN, fontSize: 9.5, fontWeight: '700' }}>process down</Text> : null}
      </View>
      {err ? <Text style={{ color: '#F87171', fontSize: 10.5 }} numberOfLines={1}>⚠ {err}</Text> : null}
    </View>
  );
}
