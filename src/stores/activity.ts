import { create } from 'zustand';
import { API_URL } from '@/config';

// New-activity dots (no counts, no per-post tracking — see the backend's
// /api/posts/activity/dots). Drives:
//   • the dot on the Street tab icon (main OR private has something new)
//   • the per-street dots on the feed's Main / Private tabs
//   • the dot on the Channels (TV) tab icon
//   • the per-channel dots in the Channel Guide (channelUsers = creators
//     with a fresh broadcast)
// Refreshed by the root layout on login/foreground and on a slow
// visibility-gated interval; cleared optimistically when the user visits
// the surface (the server marker advances via the existing seen POSTs).
interface ActivityStore {
  streetMain: boolean;
  streetPrivate: boolean;
  channelUsers: string[];
  fetchDots: (token: string) => Promise<void>;
  clearStreet: (street: 'main' | 'private') => void;
  clearChannels: () => void;
  reset: () => void;
}

export const useActivityStore = create<ActivityStore>((set) => ({
  streetMain: false,
  streetPrivate: false,
  channelUsers: [],

  fetchDots: async (token) => {
    if (!token) return;
    try {
      const r = await fetch(`${API_URL}/api/posts/activity/dots`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const d = await r.json();
      if (r.ok && d.street) {
        set({
          streetMain: !!d.street.main,
          streetPrivate: !!d.street.private,
          channelUsers: Array.isArray(d.channels?.users) ? d.channels.users : [],
        });
      }
    } catch {}
  },

  clearStreet: (street) =>
    set(street === 'main' ? { streetMain: false } : { streetPrivate: false }),

  clearChannels: () => set({ channelUsers: [] }),

  reset: () => set({ streetMain: false, streetPrivate: false, channelUsers: [] }),
}));
