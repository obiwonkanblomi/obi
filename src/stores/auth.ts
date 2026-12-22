import { create } from 'zustand';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { API_URL, setAuthToken } from '@/config';

interface User {
  id: string;
  username: string;
  email: string;
  obiEmail: string;
  displayName?: string;
  bio?: string;
  avatarUrl?: string;
  // Set when the seeded admin (or any user upgraded via create-admin.js)
  // logs in. The 3-dot post menu and user profile show admin-only
  // moderation actions when this is true.
  is_admin?: boolean;
}

interface AuthStore {
  user: User | null;
  token: string | null;
  refreshToken: string | null;
  isLoading: boolean;
  setAuth: (user: User, token: string, refreshToken: string) => Promise<void>;
  updateUser: (updates: Partial<User>) => Promise<void>;
  refreshAccessToken: () => Promise<string | null>;
  validateSession: () => Promise<boolean>;
  logout: () => Promise<void>;
  loadAuth: () => Promise<void>;
}

export const useAuthStore = create<AuthStore>((set, get) => ({
  user: null,
  token: null,
  refreshToken: null,
  isLoading: true,

  setAuth: async (user, token, refreshToken) => {
    await AsyncStorage.multiSet([
      ['obi_token', token],
      ['obi_refresh_token', refreshToken],
      ['obi_user', JSON.stringify(user)],
    ]);
    setAuthToken(token); // mirror into config.ts for mediaUri()
    set({ user, token, refreshToken });
  },

  updateUser: async (updates) => {
    const updated = { ...get().user, ...updates } as User;
    await AsyncStorage.setItem('obi_user', JSON.stringify(updated));
    set({ user: updated });
  },

  refreshAccessToken: async () => {
    try {
      const { refreshToken } = get();
      if (!refreshToken) return null;

      const response = await fetch(`${API_URL}/api/auth/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ refreshToken }),
      });

      if (!response.ok) {
        await get().logout();
        return null;
      }

      const data = await response.json();
      await AsyncStorage.multiSet([
        ['obi_token', data.accessToken],
        ['obi_refresh_token', data.refreshToken],
        ['obi_user', JSON.stringify(data.user)],
      ]);

      setAuthToken(data.accessToken); // keep mediaUri() in sync after refresh
      set({
        token: data.accessToken,
        refreshToken: data.refreshToken,
        user: data.user,
      });

      return data.accessToken;
    } catch (error) {
      console.error('Token refresh error:', error);
      return null;
    }
  },

  // Verifies the current token is still valid server-side.
  // Returns false (and fully logs out) if the account was deleted
  // or the session is otherwise hard-invalid. Network/5xx errors
  // keep the cached session so offline use still works.
  validateSession: async () => {
    const { token } = get();
    if (!token) return false;
    try {
      const res = await fetch(`${API_URL}/api/users/me`, {
        headers: { Authorization: `Bearer ${token}` },
      });

      if (res.status === 401) {
        let code: string | undefined;
        try { code = (await res.json())?.code; } catch {}

        if (code === 'TOKEN_EXPIRED') {
          // Access token expired — try the refresh token.
          // refreshAccessToken() logs out by itself if refresh fails
          // (e.g. account deleted → refresh token revoked/gone).
          const newToken = await get().refreshAccessToken();
          return !!newToken;
        }

        // ACCOUNT_DELETED or otherwise invalid token → hard logout.
        await get().logout();
        return false;
      }

      // 2xx — refresh the cached user so changes like is_admin
      // promotions (or display-name edits made elsewhere) propagate
      // to the running session. Failure is silent: keep the session
      // and let the next call pick up the new fields.
      if (res.ok) {
        try {
          const data = await res.json();
          if (data?.user) {
            await AsyncStorage.setItem('obi_user', JSON.stringify(data.user));
            set({ user: data.user });
          }
        } catch {}
      }
      return true;
    } catch {
      // Network error / server unreachable → don't punish the user.
      return true;
    }
  },

  logout: async () => {
    try {
      const { refreshToken } = get();
      if (refreshToken) {
        await fetch(`${API_URL}/api/auth/signout`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refreshToken }),
        });
      }
    } catch (error) {
      console.error('Logout error:', error);
    }
    await AsyncStorage.multiRemove([
      'obi_token', 'obi_refresh_token', 'obi_user',
      // Reset the cosmetic prefs that were tied to the previous
      // account so the welcome / sign-in flow comes back up in the
      // brand's default look (blue accent), not whatever the last
      // user had configured.
      'obi_accent',
    ]);
    setAuthToken(null); // clear mediaUri()'s token so post-logout fetches are anonymous
    // Screen-data cache (profile/feed) belongs to the account that just
    // left — the next sign-in must not see it flash by.
    try {
      const { clearDataCache } = require('@/lib/data-cache');
      clearDataCache();
    } catch {}
    set({ user: null, token: null, refreshToken: null });
  },

  loadAuth: async () => {
    try {
      const [[, token], [, refreshToken], [, userStr]] =
        await AsyncStorage.multiGet([
          'obi_token', 'obi_refresh_token', 'obi_user'
        ]);

      if (token && userStr) {
        // Restore from storage and let the app render IMMEDIATELY —
        // validateSession() runs in the background instead of blocking
        // first paint behind a full network round-trip (it logs out by
        // itself if the account turned out to be deleted; the rare
        // ghost-profile flash costs far less than every cold start
        // paying an RTT before anything renders).
        setAuthToken(token); // mediaUri() needs the token on cold-start too
        set({ user: JSON.parse(userStr), token, refreshToken, isLoading: false });
        get().validateSession().catch(() => {});
      } else {
        set({ isLoading: false });
      }
    } catch {
      set({ isLoading: false });
    }
  },
}));
