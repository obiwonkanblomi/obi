import '../global.css';
// Import the invite-key service FIRST — it installs a global fetch
// patch on load that injects X-Invite-Key on every API request. Must
// run before any other module that might call fetch() at top-level.
import { loadInviteKey } from '@/services/invite-key';
// click-sound module is now a no-op shim — all audio removed per
// user request. Import kept so initClickSound() can still be called
// without changing the boot sequence (it just does nothing now).
import { initClickSound } from '@/services/click-sound';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Stack, router, usePathname } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Platform, View, Text as RNText, StyleSheet } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { useAuthStore } from '@/stores/auth';
import { FilterProvider } from '@/contexts/filter-context';
import { AccentProvider } from '@/contexts/accent-context';
import { ThemeProvider } from '@/contexts/theme-context';
import { UploadIndicator } from '@/components/upload-indicator';
import { InstallPWAButton } from '@/components/install-pwa-button';
import { setUiLanguage, useUiLanguage, LanguageProvider } from '@/lib/i18n';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { useNotificationStore } from '@/stores/notifications';
import { useActivityStore } from '@/stores/activity';
import { connectSocket, disconnectSocket } from '@/services/socket';
import { API_URL } from '@/config';
import { AppState } from 'react-native';
import { installPlaybackPersistence, loadPendingRestore } from '@/services/channels-playback';
import { useVideoStore } from '@/stores/videoStore';

// Global monospace override moved into ThemeProvider so it can swap
// between "square" (monospace) and "bubble" (system default) based
// on the user's chosen theme. See src/contexts/theme-context.tsx.

export default function RootLayout() {
  const { loadAuth, validateSession, user, isLoading, token } = useAuthStore();
  const {
    addNotification,
    setUnreadCount,
    setUnreadMessages,
    setNotifications,
    reset,
  } = useNotificationStore();
  const pathname = usePathname();
  // Subscribing the root to the UI-language store means flipping the
  // toggle re-renders the entire app tree. Every Text inside then
  // re-runs the patched render and picks up the new bundle, so the
  // change feels instantaneous instead of waiting for navigations.
  useUiLanguage();

  useEffect(() => {
    // Soft launch: hydrate the cached invite key from storage BEFORE
    // any auth/session fetch goes out, otherwise the very first
    // /api/auth/me call on a warm start lands without the header and
    // gets 403'd, logging the user out.
    loadInviteKey().finally(() => { loadAuth(); });
    // Restore the locally-saved UI language before any screen renders.
    // Covers non-authed visitors (welcome / signup pages) and avoids
    // the English flash on cold start for authed users while we wait
    // for /me/settings to come back.
    AsyncStorage.getItem('obi_ui_language').then(l => {
      if (l === 'en' || l === 'es') setUiLanguage(l);
    }).catch(() => {});

    // PWA + iOS bootstrap (web only). Several pieces:
    //   1) Inject <link rel="manifest"> into <head> — Expo's static
    //      output doesn't let us declare this from app.json, so we
    //      drop it in at runtime. Chrome / Safari pick it up before
    //      the `beforeinstallprompt` heuristic runs.
    //   2) Force the viewport meta with viewport-fit=cover. Expo's
    //      static build outputs its own DEFAULT viewport which is
    //      MISSING viewport-fit=cover. Without that, iOS PWA insets
    //      the page below the status bar instead of letting our
    //      content extend behind it — which surfaces as a black strip
    //      at the top of every screen (the source of the user's "is
    //      this a ghost top nav?" bug).
    //   3) Force iOS PWA meta tags so the installed app is
    //      recognized as a standalone web app and the status bar is
    //      drawn as a translucent overlay (not opaque, no inset).
    //   4) Register a no-op service worker. Chrome requires one (with
    //      a fetch handler) before it'll surface the install prompt
    //      via beforeinstallprompt.
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      if (!document.querySelector('link[rel="manifest"]')) {
        const link = document.createElement('link');
        link.rel = 'manifest';
        link.href = '/manifest.webmanifest';
        document.head.appendChild(link);
      }
      // Overwrite (don't merge) the viewport meta so viewport-fit=
      // cover lands. Default Expo viewport doesn't include it.
      // interactive-widget=overlays-content: when the soft keyboard
      // opens, the layout viewport stays the same size and the keyboard
      // slides over the bottom of the visual viewport — so position:
      // fixed/absolute chrome (top header, bottom tab bar) stays put
      // instead of being shoved upward as the page shrinks.
      let vp = document.querySelector('meta[name="viewport"]');
      if (!vp) {
        vp = document.createElement('meta');
        vp.setAttribute('name', 'viewport');
        document.head.appendChild(vp);
      }
      vp.setAttribute(
        'content',
        'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, interactive-widget=overlays-content'
      );
      // iOS standalone-web-app recognition + translucent status bar.
      const ensureMeta = (name: string, content: string) => {
        let m = document.querySelector(`meta[name="${name}"]`);
        if (!m) {
          m = document.createElement('meta');
          m.setAttribute('name', name);
          document.head.appendChild(m);
        }
        m.setAttribute('content', content);
      };
      ensureMeta('apple-mobile-web-app-capable', 'yes');
      ensureMeta('mobile-web-app-capable', 'yes');
      ensureMeta('apple-mobile-web-app-status-bar-style', 'black-translucent');
      ensureMeta('theme-color', '#000000');
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.register('/sw.js').catch(() => {});
      }
      // Capture what's playing on Channels at backgrounding so we can
      // restore it after iOS force-reloads the PWA on reopen.
      installPlaybackPersistence();
    }
  }, []);

  // Re-validate the session whenever the app returns to the
  // foreground, so an account deleted mid-session is logged
  // out everywhere instead of lingering on a ghost profile.
  // Also refresh the new-activity dots (street / channels tab icons) —
  // the natural "did anything happen while I was away?" moment.
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => {
      const tk = useAuthStore.getState().token;
      if (state === 'active' && tk) {
        validateSession();
        useActivityStore.getState().fetchDots(tk);
      }
    });
    return () => sub.remove();
  }, []);

  // New-activity dots: fetch once on sign-in and then on a slow,
  // visibility-gated interval (a hidden tab pays nothing). Dot-only —
  // one cheap EXISTS probe per surface, no counts, no per-post reads.
  useEffect(() => {
    if (!token || !user) return;
    const store = useActivityStore.getState();
    store.fetchDots(token);
    const iv = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      const tk = useAuthStore.getState().token;
      if (tk) useActivityStore.getState().fetchDots(tk);
    }, 120000);
    return () => { clearInterval(iv); useActivityStore.getState().reset(); };
  }, [token, user?.id]);

  // A tapped push notification, when Obi's already open (even backgrounded),
  // arrives here as a postMessage from the service worker (see public/sw.js)
  // instead of a real page navigation — so this is a client-side route change
  // only, no network request, no reload, nothing to fail on a bad connection.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === 'obi-notification-click' && typeof event.data.url === 'string') {
        router.push(event.data.url as any);
      }
    };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
  }, []);

  // (Audio prewarm listener removed — no sound output anywhere now.)

  const isAuthed = !!user;
  useEffect(() => {
    if (!isLoading) {
      if (user) {
        // /adam = Adam's installable chat app, /mind = his mission control (2026-09-05) — direct
        // destinations like /lab, never the feed landing.
        const isDeepLink = pathname.startsWith('/post/') || pathname.startsWith('/broadcast/') || pathname.startsWith('/live/') || pathname.startsWith('/lab') || pathname === '/adam' || pathname === '/mind';
        if (!isDeepLink) {
          // Load any saved Channels playback BEFORE we decide where to
          // land. This also stashes the restore intent for the Channels
          // screen to pick up (video restores when the user opens the
          // tab; music jumps there now).
          const restore = loadPendingRestore();
          if (restore) {
            // Seed the tune target so whenever Channels next focuses it
            // jumps to the saved channel/song. The matching card reads
            // the rest of the snapshot (track + playhead + resume) from
            // the playback service.
            useVideoStore.getState().setTargetVideoId(restore.snapshot.postId);
            useVideoStore.getState().setTargetSlot(restore.snapshot.slot);
          }
          AsyncStorage.getItem('obi_post_redirect').then(redirect => {
            if (redirect) {
              AsyncStorage.removeItem('obi_post_redirect');
              router.replace(redirect as any);
            } else if (restore?.autoResumeMusic) {
              // Fresh music was playing when we got backgrounded — go
              // straight back to Channels to resume it, not the feed.
              router.replace('/(tabs)/video');
            } else {
              router.replace('/(tabs)/feed');
            }
          });
        }
      } else {
        const isDeepLink = pathname.startsWith('/post/') || pathname.startsWith('/broadcast/') || pathname.startsWith('/u/') || pathname.startsWith('/live/') || pathname === '/public-feed' || pathname === '/games' || pathname === '/public-games';
        if (!isDeepLink) {
          reset();
          disconnectSocket();
          router.replace('/(auth)/welcome');
        }
      }
    }
    // Depend on auth PRESENCE, not the whole `user` object. This effect's
    // job is purely to react to sign-in / sign-out transitions. Keying it
    // off the full object meant any in-place mutation (e.g. syncing
    // avatarUrl, saving displayName/bio) re-fired it and bounced the user
    // back to the feed mid-session.
  }, [isLoading, isAuthed]);

  useEffect(() => {
    if (!token || !user) return;

    reset();

    const socket = connectSocket(token);

    socket.on('notification', (notification) => {
      addNotification(notification);
    });

    socket.on('new_message', () => {
      fetch(`${API_URL}/api/messages/unread-count`, {
        headers: { Authorization: `Bearer ${token}` },
      })
        .then(r => r.json())
        .then(data => setUnreadMessages(data.count || 0))
        .catch(() => {});
    });

    fetch(`${API_URL}/api/notifications/unread-count`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => setUnreadCount(data.count || 0))
      .catch(() => {});

    // Also pull the notification array on mount so the header can
    // derive per-type state (e.g. red bell for an unread wifighter_hit
    // vs accent for any other unread). The dropdown does the same
    // fetch on open; this just races it forward so the bell already
    // knows what's pending before the user clicks anything.
    fetch(`${API_URL}/api/notifications`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => { if (Array.isArray(data.notifications)) setNotifications(data.notifications); })
      .catch(() => {});

    // Pull the user's preferred UI language so labels (tabs, buttons,
    // settings sections, etc.) render in their language from first
    // render onward. The /me/settings call is already cheap; we just
    // care about preferred_language here.
    fetch(`${API_URL}/api/users/me/settings`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => {
        const lang = data?.settings?.preferred_language;
        if (lang === 'en' || lang === 'es') setUiLanguage(lang);
      })
      .catch(() => {});

    fetch(`${API_URL}/api/messages/unread-count`, {
      headers: { Authorization: `Bearer ${token}` },
    })
      .then(r => r.json())
      .then(data => setUnreadMessages(data.count || 0))
      .catch(() => {});

    return () => {
      socket.off('notification');
      socket.off('new_message');
    };
  }, [token, user?.id]);

  const isStaging = Platform.OS === 'web' && typeof window !== 'undefined' && window.location.hostname === 'test.obi.lat';

  return (
    <SafeAreaProvider>
      <LanguageProvider>
        <ThemeProvider>
          <AccentProvider>
            <FilterProvider>
              <StatusBar style="light" />
              <Stack screenOptions={{ headerShown: false }} />
              <UploadIndicator />
              <InstallPWAButton />
              {isStaging && (
                <View style={stagingBannerStyle}>
                  <RNText style={stagingBannerTextStyle}>⚠ STAGING — writes hit live data</RNText>
                </View>
              )}
              {/* Invite gating moved to the signup screen only — the app is
                  publicly browsable, and the key is required just to join. */}
            </FilterProvider>
          </AccentProvider>
        </ThemeProvider>
      </LanguageProvider>
    </SafeAreaProvider>
  );
}

const stagingBannerStyle: any = {
  position: 'fixed',
  top: 0,
  left: 0,
  right: 0,
  zIndex: 99999,
  backgroundColor: '#b45309',
  paddingVertical: 5,
  alignItems: 'center',
  pointerEvents: 'none',
};
const stagingBannerTextStyle = {
  color: '#fff',
  fontSize: 12,
  fontWeight: '700' as const,
  letterSpacing: 0.5,
};
