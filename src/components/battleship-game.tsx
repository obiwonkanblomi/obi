// Battleship board for a DM conversation, on the generic games framework.
// SETUP: arrange your fleet (tap a ship then a cell to move it, rotate, or
// randomize) and ready up. PLAY: fire on enemy waters. Hidden info is enforced
// server-side. Live via the 'game_update' socket event. Plays a person or Adam.
import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, Dimensions } from 'react-native';
import { API_URL } from '@/config';
import { getSocket } from '@/services/socket';

const N = 10;
type LShip = { size: number; horizontal: boolean; cells: number[] };
type View = {
  size: number; phase: 'setup' | 'play' | 'over'; iAmReady: boolean; oppReady: boolean;
  myShips: { name: string; size: number; cells: number[] }[];
  incoming: Record<string, 'hit' | 'miss'>;
  shots: Record<string, 'hit' | 'miss' | 'sunk'>;
  myFleet: { name: string; sunk: boolean }[];
  oppFleet: { name: string; sunk: boolean }[];
};
type Game = { id: string; conversationId: string; gameType: string; you: string; turnId: string; status: string; winner_id: string | null; view: View };

const anchorOf = (cells: number[]) => Math.min(...cells);
const fitCells = (anchor: number, size: number, horizontal: boolean) => {
  if (horizontal) { if ((anchor % N) + size > N) return null; return Array.from({ length: size }, (_, k) => anchor + k); }
  if (Math.floor(anchor / N) + size > N) return null; return Array.from({ length: size }, (_, k) => anchor + k * N);
};
const FLEET_SIZES = [5, 4, 3, 3, 2];
function randomLayout(): LShip[] {
  const occ = new Set<number>(); const out: LShip[] = [];
  for (const size of FLEET_SIZES) {
    for (let g = 0; g < 800; g++) {
      const horizontal = Math.random() < 0.5;
      const anchor = Math.floor(Math.random() * N * N);
      const cells = fitCells(anchor, size, horizontal);
      if (cells && cells.every((c) => !occ.has(c))) { cells.forEach((c) => occ.add(c)); out.push({ size, horizontal, cells }); break; }
    }
  }
  return out;
}

export function BattleshipGame({ conversationId, token, userId, otherName }:
  { conversationId: string; token: string; userId: string; otherName?: string }) {
  const [game, setGame] = useState<Game | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [place, setPlace] = useState<LShip[] | null>(null);   // local fleet during setup
  const [sel, setSel] = useState<number | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/games/conversation/${conversationId}?type=battleship`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      setGame(d.game && d.game.gameType === 'battleship' ? d.game : null);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [conversationId, token]);

  useEffect(() => {
    load();
    const s = getSocket();
    const h = (g: Game) => { if (g && g.conversationId === conversationId && g.gameType === 'battleship') setGame(g); };
    s?.on('game_update', h);
    return () => { s?.off('game_update', h); };
  }, [conversationId, load]);

  // Seed the local placement fleet from the server's (random) layout when setup begins.
  useEffect(() => {
    if (game?.view?.phase === 'setup' && !game.view.iAmReady && place === null) {
      setPlace(game.view.myShips.map((s) => ({ size: s.size, horizontal: s.cells.length < 2 || s.cells[1] === s.cells[0] + 1, cells: [...s.cells] })));
    }
    if (game?.view?.phase !== 'setup' && place !== null) setPlace(null);
  }, [game, place]);

  const act = async (url: string, body?: any) => {
    setBusy(true);
    try {
      const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: body ? JSON.stringify(body) : undefined });
      const d = await r.json();
      if (d.game) setGame(d.game);
    } catch { /* ignore */ } finally { setBusy(false); }
  };
  const start = () => act(`${API_URL}/api/games/start`, { conversationId, gameType: 'battleship' });
  const fire = (cell: number) => act(`${API_URL}/api/games/${game!.id}/move`, { action: { type: 'fire', cell } });
  const ready = () => act(`${API_URL}/api/games/${game!.id}/move`, { action: { type: 'ready', ships: place!.map((s) => ({ cells: s.cells })) } });
  const resign = () => act(`${API_URL}/api/games/${game!.id}/resign`);

  const SQ = Math.floor(Math.min(Dimensions.get('window').width - 56, 300) / N);

  if (loading) return null;

  // ── No game / finished → start ──
  if (!game || game.status !== 'active') {
    const over = game && game.status !== 'active';
    const result = over ? (game!.winner_id === userId ? 'You won 🏆' : `${otherName || 'They'} won.`) : '';
    return (
      <View style={{ padding: 12, alignItems: 'center', gap: 8 }}>
        {over ? <Text style={{ color: '#aaa', fontSize: 13 }}>{result}</Text> : null}
        <TouchableOpacity onPress={start} disabled={busy} style={{ backgroundColor: '#13233a', borderColor: '#26445f', borderWidth: 1, borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10 }}>
          <Text style={{ color: '#cfe3f5', fontSize: 14 }}>🚢  {over ? 'New game' : `Start Battleship with ${otherName || 'them'}`}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const v = game.view;

  // ── SETUP: arrange the fleet ──
  if (v.phase === 'setup') {
    if (v.iAmReady) {
      return <View style={{ padding: 16, alignItems: 'center', gap: 6 }}>
        <Text style={{ color: '#cfe3f5', fontSize: 14 }}>Fleet ready ✓</Text>
        <Text style={{ color: '#7d97b0', fontSize: 12 }}>Waiting for {otherName || 'them'} to set up…</Text>
      </View>;
    }
    const fleet = place || [];
    const cellShip: Record<number, number> = {};
    fleet.forEach((s, i) => s.cells.forEach((c) => { cellShip[c] = i; }));

    const tap = (idx: number) => {
      if (cellShip[idx] !== undefined) { setSel(cellShip[idx]); return; }
      if (sel === null) return;
      const ship = fleet[sel];
      const cells = fitCells(idx, ship.size, ship.horizontal);
      if (!cells) return;
      if (cells.some((c) => cellShip[c] !== undefined && cellShip[c] !== sel)) return;   // overlap
      const next = fleet.map((s, i) => i === sel ? { ...s, cells } : s); setPlace(next);
    };
    const rotate = () => {
      if (sel === null) return;
      const ship = fleet[sel]; const a = anchorOf(ship.cells);
      const cells = fitCells(a, ship.size, !ship.horizontal);
      if (!cells) return;
      if (cells.some((c) => cellShip[c] !== undefined && cellShip[c] !== sel)) return;
      setPlace(fleet.map((s, i) => i === sel ? { ...s, horizontal: !s.horizontal, cells } : s));
    };

    return (
      <View style={{ padding: 10, alignItems: 'center', gap: 8 }}>
        <Text style={{ color: '#cfe3f5', fontSize: 13 }}>Place your fleet — tap a ship, then a square to move it</Text>
        <View style={{ borderWidth: 1, borderColor: '#26445f', borderRadius: 6, overflow: 'hidden' }}>
          {[...Array(N).keys()].map((r) => (
            <View key={r} style={{ flexDirection: 'row' }}>
              {[...Array(N).keys()].map((c) => {
                const idx = r * N + c; const shipIdx = cellShip[idx];
                const selected = shipIdx === sel;
                return (
                  <TouchableOpacity key={c} activeOpacity={0.7} onPress={() => tap(idx)}
                    style={{ width: SQ, height: SQ, borderWidth: 0.5, borderColor: '#0a1a2a',
                      backgroundColor: shipIdx !== undefined ? (selected ? '#5a7d4a' : '#3a4654') : '#0e2438' }} />
                );
              })}
            </View>
          ))}
        </View>
        <View style={{ flexDirection: 'row', gap: 14, alignItems: 'center' }}>
          <TouchableOpacity onPress={rotate} disabled={sel === null} style={{ opacity: sel === null ? 0.4 : 1 }}>
            <Text style={{ color: '#cfe3f5', fontSize: 13 }}>⟳ rotate</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={() => { setPlace(randomLayout()); setSel(null); }}>
            <Text style={{ color: '#6fa8d8', fontSize: 13 }}>⟲ randomize</Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={ready} disabled={busy} style={{ backgroundColor: '#1f3a26', borderColor: '#3a6b46', borderWidth: 1, borderRadius: 10, paddingHorizontal: 14, paddingVertical: 6 }}>
            <Text style={{ color: '#b6e3c0', fontSize: 13 }}>Ready ✓</Text>
          </TouchableOpacity>
        </View>
        {v.oppReady ? <Text style={{ color: '#7d97b0', fontSize: 11 }}>{otherName || 'They'} are ready and waiting.</Text> : null}
      </View>
    );
  }

  // ── PLAY: fire on enemy waters ──
  const isMyTurn = game.turnId === userId;
  const myShipCells = new Set<number>();
  v.myShips.forEach((s) => s.cells.forEach((c) => myShipCells.add(c)));

  const Cell = ({ idx, enemy }: { idx: number; enemy: boolean }) => {
    let bg = '#0e2438'; let mark = '';
    if (enemy) {
      const r = v.shots[idx];
      if (r === 'hit') { bg = '#7a2b22'; mark = '✕'; }
      else if (r === 'sunk') { bg = '#591f19'; mark = '✕'; }
      else if (r === 'miss') { bg = '#11304a'; mark = '·'; }
    } else {
      if (myShipCells.has(idx)) bg = '#3a4654';
      const r = v.incoming[idx];
      if (r === 'hit') { bg = '#7a2b22'; mark = '✕'; }
      else if (r === 'miss') { bg = '#11304a'; mark = '·'; }
    }
    const tappable = enemy && isMyTurn && !busy && !v.shots[idx];
    return (
      <TouchableOpacity disabled={!tappable} activeOpacity={0.7} onPress={() => tappable && fire(idx)}
        style={{ width: SQ, height: SQ, alignItems: 'center', justifyContent: 'center', backgroundColor: bg, borderWidth: 0.5, borderColor: '#0a1a2a' }}>
        {mark ? <Text style={{ color: mark === '·' ? '#5b7da0' : '#ffd9d0', fontSize: SQ * 0.55, lineHeight: SQ }}>{mark}</Text> : null}
      </TouchableOpacity>
    );
  };
  const Board = ({ enemy }: { enemy: boolean }) => (
    <View style={{ borderWidth: 1, borderColor: '#26445f', borderRadius: 6, overflow: 'hidden' }}>
      {[...Array(N).keys()].map((r) => (
        <View key={r} style={{ flexDirection: 'row' }}>{[...Array(N).keys()].map((c) => <Cell key={c} idx={r * N + c} enemy={enemy} />)}</View>
      ))}
    </View>
  );
  const sunk = (f: { sunk: boolean }[]) => f.filter((x) => x.sunk).length;

  return (
    <View style={{ padding: 10, alignItems: 'center', gap: 10 }}>
      <Text style={{ color: '#cfe3f5', fontSize: 13 }}>{isMyTurn ? 'Your shot — tap enemy waters' : `Waiting on ${otherName || 'them'}…`}</Text>
      <View style={{ alignItems: 'center', gap: 3 }}>
        <Text style={{ color: '#7d97b0', fontSize: 11 }}>ENEMY WATERS  ·  {sunk(v.oppFleet)}/{v.oppFleet.length} sunk</Text>
        <Board enemy />
      </View>
      <View style={{ alignItems: 'center', gap: 3 }}>
        <Text style={{ color: '#7d97b0', fontSize: 11 }}>YOUR FLEET  ·  {sunk(v.myFleet)}/{v.myFleet.length} lost</Text>
        <Board enemy={false} />
      </View>
      <TouchableOpacity onPress={resign} disabled={busy}><Text style={{ color: '#7a4a4a', fontSize: 12 }}>resign</Text></TouchableOpacity>
    </View>
  );
}
