// useLiveRoom — subscribe to a live broadcast's Socket.IO room for chat,
// hearts, and viewer count. Mirrors the backend in src/sockets/live.js.
//
// The socket itself is connected + authenticated once at app boot
// (services/socket.ts connectSocket); here we just join/leave the per-post
// room and wire the events. Re-joins automatically after a reconnect.

import { useEffect, useRef, useState, useCallback } from 'react';
import { getSocket, connectGuestSocket } from '@/services/socket';

export interface LiveChatMessage {
  id: string; // local key (server messages aren't persisted / have no id)
  userId: string | null;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  guest?: boolean;
  text: string;
  ts: number;
}

const MAX_MESSAGES = 200; // cap the in-memory log so a long stream can't bloat

export function useLiveRoom(postId: string | null | undefined, guestToken?: string) {
  const [messages, setMessages] = useState<LiveChatMessage[]>([]);
  const [viewerCount, setViewerCount] = useState(0);
  const [heartTick, setHeartTick] = useState(0); // bump → drives a heart animation
  const [error, setError] = useState<string | null>(null);
  const seq = useRef(0);

  useEffect(() => {
    if (!postId) return;
    // Members reuse the app socket; a guest (no app socket) opens one on demand.
    const socket = getSocket() || (guestToken ? connectGuestSocket() : null);
    if (!socket) return;

    const onChat = (m: any) => {
      if (m?.postId !== postId) return;
      setMessages((prev) => {
        const next = [...prev, { ...m, id: `${m.ts}-${seq.current++}` } as LiveChatMessage];
        return next.length > MAX_MESSAGES ? next.slice(-MAX_MESSAGES) : next;
      });
    };
    const onViewers = (v: any) => { if (v?.postId === postId) setViewerCount(v.count || 0); };
    const onHeart = (h: any) => { if (h?.postId === postId) setHeartTick((t) => t + 1); };
    const onError = (e: any) => setError(e?.message || 'Live error');

    socket.on('live:chat', onChat);
    socket.on('live:viewers', onViewers);
    socket.on('live:heart', onHeart);
    socket.on('live:error', onError);

    const join = () => socket.emit('live:join', { postId, guestToken });
    join();
    socket.on('connect', join); // room membership is per-connection → re-join

    return () => {
      socket.emit('live:leave', { postId });
      socket.off('live:chat', onChat);
      socket.off('live:viewers', onViewers);
      socket.off('live:heart', onHeart);
      socket.off('live:error', onError);
      socket.off('connect', join);
    };
  }, [postId, guestToken]);

  const sendChat = useCallback((text: string) => {
    const socket = getSocket();
    const clean = (text || '').trim();
    if (socket && postId && clean) socket.emit('live:chat', { postId, text: clean });
  }, [postId]);

  const sendHeart = useCallback(() => {
    const socket = getSocket();
    if (socket && postId) {
      socket.emit('live:heart', { postId });
      setHeartTick((t) => t + 1); // optimistic local heart
    }
  }, [postId]);

  return { messages, viewerCount, heartTick, error, sendChat, sendHeart };
}
