// Chess board for a DM conversation. Renders the live game from its FEN, lets
// you tap-to-move on your turn, and updates in real time via the 'chess_update'
// socket event. Works for playing another person or Adam. Authoritative rules
// live on the server; chess.js here is just for rendering + legal-move hints.
import React, { useEffect, useState, useCallback } from 'react';
import { View, Text, TouchableOpacity, Dimensions } from 'react-native';
import { Chess } from 'chess.js';
import { API_URL } from '@/config';
import { getSocket } from '@/services/socket';

// Use ONE set of (solid) glyphs for both colors so the pieces match as a set;
// white vs black is shown by fill color + a contrasting outline. The U+FE0E
// text-presentation selector forces monochrome TEXT rendering — without it these
// solid glyphs emoji-render as black and ignore the color (white pieces show
// black).
const TEXT_SEL = String.fromCharCode(0xFE0E);   // text-presentation selector — defeats emoji rendering so color applies
const GLYPH = {
  p: "\u265F"+TEXT_SEL, n: "\u265E"+TEXT_SEL, b: "\u265D"+TEXT_SEL, r: "\u265C"+TEXT_SEL, q: "\u265B"+TEXT_SEL, k: "\u265A"+TEXT_SEL,
};
const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];

type Game = {
  id: string; conversationId: string; white_id: string; black_id: string;
  fen: string; status: string; winner_id: string | null; turnId: string;
  lastMove?: string | null; isGameOver?: boolean; inCheck?: boolean;
};

export function ChessGame({ conversationId, token, userId, otherName }:
  { conversationId: string; token: string; userId: string; otherName?: string }) {
  const [game, setGame] = useState<Game | null>(null);
  const [loading, setLoading] = useState(true);
  const [sel, setSel] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const r = await fetch(`${API_URL}/api/chess/conversation/${conversationId}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      setGame(d.game || null);
    } catch { /* ignore */ } finally { setLoading(false); }
  }, [conversationId, token]);

  useEffect(() => {
    load();
    const s = getSocket();
    const h = (g: Game) => { if (g && g.conversationId === conversationId) { setGame(g); setSel(null); } };
    s?.on('chess_update', h);
    return () => { s?.off('chess_update', h); };
  }, [conversationId, load]);

  const start = async () => {
    setBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/chess/start`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ conversationId }) });
      const d = await r.json();
      if (d.game) setGame(d.game);
    } catch { /* ignore */ } finally { setBusy(false); }
  };

  const sendMove = async (from: string, to: string, promotion?: string) => {
    if (!game) return;
    setBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/chess/${game.id}/move`, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify({ move: promotion ? { from, to, promotion } : { from, to } }) });
      const d = await r.json();
      if (d.game) setGame(d.game);
    } catch { /* ignore */ } finally { setSel(null); setBusy(false); }
  };

  const resign = async () => {
    if (!game) return;
    setBusy(true);
    try {
      const r = await fetch(`${API_URL}/api/chess/${game.id}/resign`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (d.game) setGame(d.game);
    } catch { /* ignore */ } finally { setBusy(false); }
  };

  if (loading) return null;

  // No game yet (or finished) → offer to (re)start.
  if (!game || game.status !== 'active') {
    const over = game && game.status !== 'active';
    let result = '';
    if (over) {
      result = game!.status === 'draw' ? 'Draw.'
        : game!.winner_id === userId ? 'You won 🏆' : `${otherName || 'They'} won.`;
    }
    return (
      <View style={{ padding: 12, alignItems: 'center', gap: 8 }}>
        {over ? <Text style={{ color: '#aaa', fontSize: 13 }}>{result}</Text> : null}
        <TouchableOpacity onPress={start} disabled={busy} style={{ backgroundColor: '#1f1f1f', borderColor: '#333', borderWidth: 1, borderRadius: 12, paddingHorizontal: 16, paddingVertical: 10 }}>
          <Text style={{ color: '#eee', fontSize: 14 }}>♟  {over ? 'New game' : `Start chess with ${otherName || 'them'}`}</Text>
        </TouchableOpacity>
      </View>
    );
  }

  const chess = new Chess(game.fen);
  const myColor = userId === game.white_id ? 'w' : 'b';
  const flip = myColor === 'b';
  const isMyTurn = game.turnId === userId;
  const board = chess.board();   // board[0] = rank 8
  const targets = sel ? chess.moves({ square: sel as any, verbose: true }).map((m: any) => m.to) : [];

  const SQ = Math.floor(Math.min(Dimensions.get('window').width - 40, 340) / 8);

  const onTap = (square: string, piece: any) => {
    if (!isMyTurn || busy) return;
    if (sel) {
      if (targets.includes(square)) {
        const moving = chess.get(sel as any);
        const promo = moving?.type === 'p' && (square[1] === '8' || square[1] === '1') ? 'q' : undefined;
        sendMove(sel, square, promo);
      } else if (piece && piece.color === myColor) { setSel(square); }
      else { setSel(null); }
    } else if (piece && piece.color === myColor) { setSel(square); }
  };

  const rows = [0, 1, 2, 3, 4, 5, 6, 7];
  const statusText = game.status === 'active'
    ? (isMyTurn ? (game.inCheck ? 'Your move — you’re in check' : 'Your move') : `${otherName || 'Their'} move…`)
    : '';

  return (
    <View style={{ padding: 8, alignItems: 'center' }}>
      <View style={{ borderRadius: 8, overflow: 'hidden', borderWidth: 1, borderColor: '#333' }}>
        {rows.map((dr) => (
          <View key={dr} style={{ flexDirection: 'row' }}>
            {rows.map((dc) => {
              const ri = flip ? 7 - dr : dr;
              const ci = flip ? 7 - dc : dc;
              const square = FILES[ci] + (8 - ri);
              const piece = board[ri][ci];
              const dark = (ri + ci) % 2 === 1;
              const selected = sel === square;
              const isTarget = targets.includes(square);
              return (
                <TouchableOpacity key={dc} activeOpacity={0.8} onPress={() => onTap(square, piece)}
                  style={{ width: SQ, height: SQ, alignItems: 'center', justifyContent: 'center',
                    backgroundColor: selected ? '#5b6e3f' : dark ? '#6b7a8f' : '#cdd4dc' }}>
                  {piece ? (
                    <Text style={{
                      fontSize: SQ * 0.72, lineHeight: SQ,
                      color: piece.color === 'w' ? '#f7f7f4' : '#15171b',
                      textShadowColor: piece.color === 'w' ? 'rgba(0,0,0,0.6)' : 'rgba(255,255,255,0.45)',
                      textShadowOffset: { width: 0, height: 0.5 }, textShadowRadius: 1.5,
                    }}>
                      {GLYPH[piece.type]}
                    </Text>
                  ) : isTarget ? (
                    <View style={{ width: SQ * 0.28, height: SQ * 0.28, borderRadius: SQ, backgroundColor: 'rgba(91,110,63,0.7)' }} />
                  ) : null}
                  {isTarget && piece ? (
                    <View style={{ position: 'absolute', inset: 0, borderWidth: 3, borderColor: 'rgba(91,110,63,0.8)' }} />
                  ) : null}
                </TouchableOpacity>
              );
            })}
          </View>
        ))}
      </View>
      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', width: SQ * 8, marginTop: 8 }}>
        <Text style={{ color: '#aaa', fontSize: 13 }}>{statusText}{game.lastMove ? `   ·   last: ${game.lastMove}` : ''}</Text>
        <TouchableOpacity onPress={resign} disabled={busy}><Text style={{ color: '#7a4a4a', fontSize: 12 }}>resign</Text></TouchableOpacity>
      </View>
    </View>
  );
}
