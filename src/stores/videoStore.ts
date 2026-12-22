import { create } from 'zustand';

interface VideoStore {
  targetVideoId: string | null;
  setTargetVideoId: (id: string | null) => void;
  // Channel slot to tune to. Set alongside targetVideoId by the Guide so
  // the feed can locate the right channel even when that slot is still a
  // lazy placeholder (whose row id is synthetic, not the real post id).
  targetSlot: number | null;
  setTargetSlot: (slot: number | null) => void;
}

export const useVideoStore = create<VideoStore>((set) => ({
  targetVideoId: null,
  setTargetVideoId: (id) => set({ targetVideoId: id }),
  targetSlot: null,
  setTargetSlot: (slot) => set({ targetSlot: slot }),
}));
