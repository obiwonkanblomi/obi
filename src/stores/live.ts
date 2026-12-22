import { create } from 'zustand';
import { api } from '@/services/api';

// App-wide "who's live right now" map (userId -> live postId), so any username
// in the UI can show a tappable LIVE pill. Polls a cheap endpoint every ~45s.
// Self-starting (idempotent) the first time any LivePill mounts.

interface LiveStore {
  liveByUsername: Record<string, string>; // username -> live postId
  refresh: () => Promise<void>;
  start: () => void;
  stop: () => void;
}

let _timer: ReturnType<typeof setInterval> | null = null;

export const useLiveStore = create<LiveStore>((set, get) => ({
  liveByUsername: {},
  refresh: async () => {
    try {
      const list = await api.live.active();
      const map: Record<string, string> = {};
      for (const b of list) if (b.username) map[b.username] = b.postId;
      set({ liveByUsername: map });
    } catch { /* keep the last known map on a transient failure */ }
  },
  start: () => {
    if (_timer) return;
    get().refresh();
    _timer = setInterval(() => get().refresh(), 45000);
    if ((_timer as any)?.unref) (_timer as any).unref();
  },
  stop: () => { if (_timer) { clearInterval(_timer); _timer = null; } },
}));
