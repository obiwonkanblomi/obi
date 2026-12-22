import { create } from 'zustand';

interface Notification {
  id: string;
  type: string;
  title: string;
  body: string;
  data: any;
  read: boolean;
  created_at: string;
}

interface NotificationStore {
  notifications: Notification[];
  unreadCount: number;
  unreadMessages: number;
  addNotification: (n: Notification) => void;
  setNotifications: (notifications: Notification[]) => void;
  setUnreadCount: (count: number) => void;
  setUnreadMessages: (count: number) => void;
  markAllRead: () => void;
  reset: () => void;
}

export const useNotificationStore = create<NotificationStore>((set) => ({
  notifications: [],
  unreadCount: 0,
  unreadMessages: 0,

  addNotification: (n) =>
    set((state) => ({
      notifications: [n, ...state.notifications],
      unreadCount: state.unreadCount + 1,
    })),

  setNotifications: (notifications) =>
    set({ notifications }),

  setUnreadCount: (count) =>
    set({ unreadCount: count }),

  setUnreadMessages: (count) =>
    set({ unreadMessages: count }),

  markAllRead: () =>
    set((state) => ({
      notifications: state.notifications.map(
        n => ({ ...n, read: true })
      ),
      unreadCount: 0,
    })),

  reset: () =>
    set({ notifications: [], unreadCount: 0, unreadMessages: 0 }),
}));
