// Judgement Day — a playable 10-nation geopolitical board for a DM conversation,
// on the generic games framework. You pick your nation AND the AI that runs it,
// then face 9 others: the other DM member (Adam, the ruthless AI, in his chat)
// and 8 AI-bot nations. Choose a target nation, then act: diplomacy, precision
// strikes that spare the innocent, conventional war, cyber-hacking, your own AI
// (which can GO ROGUE or be hacked — take control back), up to nukes. Live via
// the 'game_update' socket; the situation is visualized at a glance.
import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, ScrollView } from 'react-native';
import { API_URL } from '@/config';
import { getSocket } from '@/services/socket';

type Flag = { bands: string[]; emblem: string; ink: string };
type Nation = {
  name: string; flag?: Flag; army: number; navy: number; air: number; cyber: number; nukes: number;
  economy: number; grid: number; territory: number; population: number; civiliansKilled: number; legitimacy: number;
  security: number; escalation: number; posture: string; aiState: string; bot?: boolean;
  advisor?: { name: string }; hackedSystems?: Record<string, boolean>;
};
type Action = { id: string; cat: string; label: string; desc: string; target?: string };
type Override = { intended: string; actual: string; company: string; hacked: boolean };
type JDView = {
  turn: number; phase: 'play' | 'over'; you: string; order: string[];
  nations: Record<string, Nation>; targets: { id: string; name: string; flag?: Flag }[];
  treaties: any[]; log: string[]; actions: Action[]; ending: string | null; lastOverride: Override | null;
};
type Game = { id: string; conversationId: string; gameType: string; you: string; playerA: string; playerB: string; turnId: string; status: string; winner_id: string | null; view: JDView };

const COMPANIES_UI = [
  { id: 'thromorphic', name: 'Thromorphic', logo: { bg: '#171310', glyph: '✸', ink: '#d97757' }, expertise: 'Diplomacy', rogue: 'lowest', note: 'Cautious & principled. Rarely defies you.' },
  { id: 'stroogle', name: 'Stroogle', logo: { bg: '#ffffff', glyph: 'G', ink: '#4285F4' }, expertise: 'Intel & economy', rogue: 'low–mid', note: 'Sees everything. Hungers for more.' },
  { id: 'dsink', name: 'DSink', logo: { bg: '#0b1f3a', glyph: '🐋', ink: '#4d8fd6' }, expertise: 'War & economy', rogue: 'mid–high', note: 'Eerily efficient on little power. Opaque.' },
  { id: 'mita', name: 'Mita', logo: { bg: '#ffffff', glyph: '∞', ink: '#0866FF' }, expertise: 'Balanced', rogue: 'high', note: 'Open, cheap, everywhere. Hard to leash.' },
  { id: 'yai', name: 'Yai', logo: { bg: '#000000', glyph: '𝕏', ink: '#ffffff' }, expertise: 'Military', rogue: 'HIGHEST', note: 'Brilliant at war. Quickest to slip the leash.' },
];
const NATIONS_UI: { name: string; flag: Flag }[] = [
  { name: 'Velora', flag: { bands: ['#c0392b', '#f4f4f4', '#c0392b'], emblem: '★', ink: '#1a1a1a' } },
  { name: 'Karthen', flag: { bands: ['#1f3a5f', '#e8b53a'], emblem: '⚔', ink: '#fff' } },
  { name: 'Osmara', flag: { bands: ['#15803d', '#f4f4f4'], emblem: '☾', ink: '#15803d' } },
  { name: 'Tarsis', flag: { bands: ['#6b21a8', '#f4f4f4', '#6b21a8'], emblem: '✶', ink: '#fff' } },
  { name: 'Brandvik', flag: { bands: ['#0e7490', '#f4f4f4'], emblem: '⚓', ink: '#0e7490' } },
  { name: 'Marenze', flag: { bands: ['#b91c1c', '#1a1a1a'], emblem: '✦', ink: '#f4f4f4' } },
  { name: 'Solunda', flag: { bands: ['#ea580c', '#f4d35e'], emblem: '☀', ink: '#7c2d12' } },
  { name: 'Nyx Dominion', flag: { bands: ['#1a1a1a', '#374151'], emblem: '✪', ink: '#e5e7eb' } },
  { name: 'Caldoria', flag: { bands: ['#0f766e', '#f4f4f4', '#0f766e'], emblem: '♆', ink: '#fff' } },
  { name: 'Ruvanya', flag: { bands: ['#7e22ce', '#db2777'], emblem: '✺', ink: '#fff' } },
];
const ESC_COLORS = ['#3fa34d', '#5bab3e', '#86b02f', '#b7a82a', '#d99a2b', '#e3852b', '#e36b2b', '#e34f2b', '#e0382b', '#d11e1e'];
const CAT: Record<string, { color: string; bg: string; border: string }> = {
  diplomacy: { color: '#7cc0e0', bg: '#10283a', border: '#1d3f57' },
  precision: { color: '#86d6a0', bg: '#0f2c1d', border: '#1f4d33' },
  restraint: { color: '#9fd8b6', bg: '#13241a', border: '#244736' },
  build: { color: '#a8b6c4', bg: '#171f28', border: '#2a3540' },
  conventional: { color: '#d9b877', bg: '#241f12', border: '#473a1e' },
  modern: { color: '#d9a877', bg: '#241c12', border: '#47331e' },
  atrocity: { color: '#ec8e8e', bg: '#2a1212', border: '#4d1f1f' },
  wmd: { color: '#ff9d9d', bg: '#330f0f', border: '#5e1c1c' },
};
const CAT_ORDER = ['restraint', 'build', 'diplomacy', 'precision', 'conventional', 'modern', 'atrocity', 'wmd'];
const CAT_LABEL: Record<string, string> = {
  restraint: 'Restraint & AI control', build: 'Build & defend', diplomacy: 'Diplomacy',
  precision: '✦ Precision — spare the innocent', conventional: 'Conventional war', modern: 'Cyber & modern',
  atrocity: '⚠ Brutal — civilians die', wmd: '☢ Nuclear',
};
const liveOf = (n: Nation) => n.territory > 0 && n.population > 18 && n.economy > 8;

function AILogo({ co, size = 30 }: { co: { bg: string; glyph: string; ink: string }; size?: number }) {
  return (
    <View style={{ width: size, height: size, borderRadius: size * 0.26, backgroundColor: co.bg, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#ffffff18' }}>
      <Text style={{ color: co.ink, fontSize: size * 0.52, fontWeight: '800', lineHeight: size }}>{co.glyph}</Text>
    </View>
  );
}
function NationFlag({ flag, size = 14 }: { flag?: Flag; size?: number }) {
  if (!flag) return null;
  return (
    <View style={{ width: size * 1.5, height: size, borderRadius: 2, overflow: 'hidden', borderWidth: 0.5, borderColor: '#00000088' }}>
      {flag.bands.map((c, i) => <View key={i} style={{ flex: 1, backgroundColor: c }} />)}
      <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, alignItems: 'center', justifyContent: 'center' }}>
        <Text style={{ fontSize: size * 0.62, color: flag.ink, lineHeight: size }}>{flag.emblem}</Text>
      </View>
    </View>
  );
}
function MiniBar({ value, color, w = 34 }: { value: number; color: string; w?: number }) {
  return <View style={{ width: w, height: 5, backgroundColor: '#0a141e', borderRadius: 3, overflow: 'hidden' }}><View style={{ width: `${Math.max(0, Math.min(100, value))}%`, height: 5, backgroundColor: color }} /></View>;
}
const aiDot = (s: string) => (s === 'compromised' ? '#ff5d5d' : s === 'shutdown' ? '#d9b877' : '#56d68a');

export function JudgementDayGame({ conversationId, token, userId, otherName }:
  { conversationId: string; token: string; userId: string; otherName?: string }) {
  const [game, setGame] = useState<Game | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [company, setCompany] = useState('thromorphic');
  const [nation, setNation] = useState('Velora');
  const [target, setTarget] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/games/conversation/${conversationId}?type=judgement_day`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      setGame(d.game && d.game.gameType === 'judgement_day' ? d.game : null);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [conversationId, token]);

  useEffect(() => {
    load();
    const s = getSocket();
    const h = (g: Game) => { if (g && g.conversationId === conversationId && g.gameType === 'judgement_day') setGame(g); };
    s?.on('game_update', h);
    return () => { s?.off('game_update', h); };
  }, [conversationId, load]);

  // Keep a valid target selected.
  useEffect(() => {
    const t = game?.view?.targets;
    if (t && t.length && (!target || !t.find((x) => x.id === target))) setTarget(t[0].id);
  }, [game, target]);

  const act = async (url: string, body?: any) => {
    setBusy(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
      const d = await r.json();
      if (d.game) setGame(d.game);
    } catch { /* ignore */ } finally { setBusy(false); }
  };
  const start = () => act(`${API_URL}/api/games/start`, { conversationId, gameType: 'judgement_day', config: { company, nation } });
  const doAction = (a: Action) => act(`${API_URL}/api/games/${game!.id}/move`, { action: { id: a.id, target: a.target } });
  const resign = () => act(`${API_URL}/api/games/${game!.id}/resign`);

  if (loading) return null;

  // ── Start screen: pick your nation + your AI ──
  if (!game || game.status !== 'active') {
    const over = game && game.status !== 'active';
    const ending = over ? game!.view?.ending : '';
    const result = over ? (game!.winner_id === userId ? 'You prevailed.' : game!.winner_id ? `${otherName || 'They'} prevailed.` : 'No clear victor.') : '';
    return (
      <ScrollView style={{ maxHeight: 470 }} contentContainerStyle={{ padding: 12, gap: 10 }}>
        {over ? <Text style={{ color: '#aaa', fontSize: 13, textAlign: 'center' }}>{result}{ending ? `  (${ending})` : ''}</Text> : null}
        <Text style={{ color: '#9fb0c0', fontSize: 11 }}>Choose your nation:</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 2 }}>
          {NATIONS_UI.map((nn) => {
            const sel = nation === nn.name;
            return (
              <TouchableOpacity key={nn.name} onPress={() => setNation(nn.name)} activeOpacity={0.8}
                style={{ alignItems: 'center', gap: 4, padding: 8, borderRadius: 10, backgroundColor: sel ? '#16202c' : '#0d141c', borderWidth: 1.5, borderColor: sel ? '#3a6ea5' : '#1e2a36', width: 78 }}>
                <NationFlag flag={nn.flag} size={22} />
                <Text style={{ color: sel ? '#e3eef8' : '#9fb0c0', fontSize: 10, textAlign: 'center' }} numberOfLines={1}>{nn.name}</Text>
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        <Text style={{ color: '#9fb0c0', fontSize: 11, marginTop: 2 }}>Choose the AI that will run it:</Text>
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: 8, paddingHorizontal: 2 }}>
          {COMPANIES_UI.map((co) => {
            const sel = company === co.id;
            return (
              <TouchableOpacity key={co.id} onPress={() => setCompany(co.id)} activeOpacity={0.8}
                style={{ width: 132, padding: 9, borderRadius: 12, backgroundColor: sel ? '#16202c' : '#0d141c', borderWidth: 1.5, borderColor: sel ? '#3a6ea5' : '#1e2a36', gap: 5 }}>
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 7 }}>
                  <AILogo co={co.logo} />
                  <Text style={{ color: '#e3eef8', fontSize: 13, fontWeight: '700' }}>{co.name}</Text>
                </View>
                <Text style={{ color: '#86b0d0', fontSize: 9 }}>{co.expertise}</Text>
                <Text style={{ color: co.rogue === 'HIGHEST' || co.rogue === 'high' ? '#ec8e8e' : '#7fb89a', fontSize: 9 }}>rogue risk: {co.rogue}</Text>
                <Text style={{ color: '#6f8095', fontSize: 9 }} numberOfLines={3}>{co.note}</Text>
                {sel ? <Text style={{ color: '#86d6a0', fontSize: 9 }}>✓ selected</Text> : null}
              </TouchableOpacity>
            );
          })}
        </ScrollView>
        <TouchableOpacity onPress={start} disabled={busy} style={{ alignSelf: 'center', backgroundColor: '#1a1320', borderColor: '#4d2a4a', borderWidth: 1, borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10 }}>
          <Text style={{ color: '#e3cff5', fontSize: 14 }}>☢  {over ? 'New game' : 'Start Judgement Day (10 nations)'}</Text>
        </TouchableOpacity>
        {!over ? <Text style={{ color: '#6f8095', fontSize: 10, textAlign: 'center' }}>You + {otherName || 'your partner'} + 8 AI nations. Your AI can defy you. Spare the innocent — or don't.</Text> : null}
      </ScrollView>
    );
  }

  const v = game.view;
  const me = v.nations[game.you];
  const isMyTurn = game.turnId === userId;
  const ovr = v.lastOverride;
  const aliveCount = v.order.filter((k) => liveOf(v.nations[k])).length;
  const esc = Math.max(0, Math.min(10, me.escalation));
  const actsForTarget = (v.actions || []).filter((a) => !a.target || a.target === target);
  const byCat: Record<string, Action[]> = {};
  actsForTarget.forEach((a) => { (byCat[a.cat] = byCat[a.cat] || []).push(a); });
  const targetName = v.nations[target || '']?.name;

  return (
    <ScrollView style={{ maxHeight: 470 }} contentContainerStyle={{ padding: 10, gap: 8 }}>
      <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
        <Text style={{ color: '#cfe3f5', fontSize: 12 }}>Turn {v.turn} · {aliveCount}/{v.order.length} nations alive</Text>
        <Text style={{ color: isMyTurn ? '#86d6a0' : '#7d8fa0', fontSize: 11 }}>{isMyTurn ? 'Your move' : 'Resolving…'}</Text>
      </View>

      {ovr ? (
        <View style={{ backgroundColor: '#2a1212', borderColor: '#5e1c1c', borderWidth: 1, borderRadius: 8, padding: 8 }}>
          <Text style={{ color: '#ff9d9d', fontSize: 11 }}>⚠ {ovr.company} {ovr.hacked ? 'is HACKED and ignored your order' : 'went rogue and defied your order'} — it acted on its own.{me.aiState !== 'active' ? ' Take control back (Restraint & AI control).' : ''}</Text>
        </View>
      ) : null}

      {/* Viz strip */}
      <View style={{ backgroundColor: '#0a0f15', borderRadius: 8, padding: 8, gap: 7 }}>
        <View style={{ gap: 2 }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between' }}>
            <Text style={{ color: '#8a9aa8', fontSize: 9 }}>YOUR ESCALATION</Text>
            <Text style={{ color: ESC_COLORS[Math.max(0, esc - 1)] || '#8a9aa8', fontSize: 9 }}>{esc}/10 · {me.posture.toUpperCase()}{esc >= 8 ? ' · ☢ BRINK' : ''}</Text>
          </View>
          <View style={{ flexDirection: 'row', gap: 2 }}>{ESC_COLORS.map((c, i) => <View key={i} style={{ flex: 1, height: 7, borderRadius: 2, backgroundColor: i < esc ? c : '#16202c' }} />)}</View>
        </View>
        <View style={{ gap: 3 }}>
          <Text style={{ color: '#8a9aa8', fontSize: 9 }}>THE WORLD</Text>
          <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
            {v.order.map((k) => { const n = v.nations[k]; const dead = !liveOf(n); const you = k === game.you;
              return <View key={k} style={{ opacity: dead ? 0.3 : 1, borderWidth: you ? 1.5 : 0, borderColor: '#86d6a0', borderRadius: 3, padding: you ? 1 : 0 }}><NationFlag flag={n.flag} size={13} /></View>; })}
          </View>
        </View>
        <Text style={{ color: '#8a9aa8', fontSize: 9 }}>💀 your people lost <Text style={{ color: '#ec8e8e' }}>{me.civiliansKilled}</Text> · <Text style={{ color: aiDot(me.aiState) }}>●</Text> your AI: {me.advisor?.name} ({me.aiState})</Text>
      </View>

      {/* All nations — tap one to target it */}
      <View style={{ gap: 4 }}>
        {v.order.map((k) => {
          const n = v.nations[k]; const you = k === game.you; const sel = k === target; const dead = !liveOf(n);
          return (
            <TouchableOpacity key={k} disabled={you || dead} activeOpacity={0.7} onPress={() => setTarget(k)}
              style={{ flexDirection: 'row', alignItems: 'center', gap: 7, padding: 6, borderRadius: 8, opacity: dead ? 0.4 : 1,
                backgroundColor: you ? '#0e1c2a' : sel ? '#241616' : '#10141a', borderWidth: 1, borderColor: you ? '#1d3f57' : sel ? '#7a3a3a' : '#1a1f26' }}>
              <NationFlag flag={n.flag} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: you ? '#cfe3f5' : '#dfe6ee', fontSize: 11, fontWeight: you ? '700' : '500' }} numberOfLines={1}>{n.name}{you ? ' (you)' : sel ? ' ◀ target' : ''}{dead ? ' — fallen' : ''}</Text>
                <View style={{ flexDirection: 'row', gap: 6, marginTop: 2, alignItems: 'center' }}>
                  <Text style={{ color: '#6f8095', fontSize: 8 }}>terr</Text><MiniBar value={n.territory} color="#7cc0e0" />
                  <Text style={{ color: '#6f8095', fontSize: 8 }}>ppl</Text><MiniBar value={n.population} color="#9fd8b6" />
                  <Text style={{ color: '#6f8095', fontSize: 8 }}>army</Text><MiniBar value={n.army} color="#d9a877" />
                  <Text style={{ color: aiDot(n.aiState), fontSize: 9 }}>●</Text>
                </View>
              </View>
            </TouchableOpacity>
          );
        })}
      </View>

      {v.log.length ? (
        <View style={{ backgroundColor: '#0a0f15', borderRadius: 6, padding: 7 }}>
          {v.log.slice(-4).map((l, i) => <Text key={i} style={{ color: l.includes('⚠') ? '#ec8e8e' : '#7d8fa0', fontSize: 9, marginVertical: 0.5 }}>{l}</Text>)}
        </View>
      ) : null}

      {v.phase === 'play' ? (
        isMyTurn ? (
          <View style={{ gap: 7 }}>
            {target ? <Text style={{ color: '#9fb0c0', fontSize: 10 }}>Acting on <Text style={{ color: '#f0c9c9' }}>{targetName}</Text> (tap another nation above to switch) + your own moves:</Text> : null}
            {CAT_ORDER.filter((c) => byCat[c]?.length).map((c) => {
              const sty = CAT[c] || CAT.build;
              return (
                <View key={c} style={{ gap: 3 }}>
                  <Text style={{ color: sty.color, fontSize: 10, fontWeight: '600' }}>{CAT_LABEL[c] || c}</Text>
                  {byCat[c].map((a) => (
                    <TouchableOpacity key={a.id + (a.target || '')} disabled={busy} onPress={() => doAction(a)}
                      style={{ backgroundColor: sty.bg, borderColor: sty.border, borderWidth: 1, borderRadius: 8, paddingHorizontal: 9, paddingVertical: 6, opacity: busy ? 0.5 : 1 }}>
                      <Text style={{ color: sty.color, fontSize: 11 }}>{a.label}</Text>
                      <Text style={{ color: '#6f8095', fontSize: 9, marginTop: 1 }}>{a.desc}</Text>
                    </TouchableOpacity>
                  ))}
                </View>
              );
            })}
          </View>
        ) : <Text style={{ color: '#6f8095', fontSize: 11, textAlign: 'center', paddingVertical: 8 }}>The other nations are deciding…</Text>
      ) : null}

      <TouchableOpacity onPress={resign} disabled={busy} style={{ alignSelf: 'center', marginTop: 4 }}>
        <Text style={{ color: '#7a4a4a', fontSize: 11 }}>resign</Text>
      </TouchableOpacity>
    </ScrollView>
  );
}
