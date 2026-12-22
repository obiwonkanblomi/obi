import { useAccent } from '@/contexts/accent-context';
import { Tabs, router } from 'expo-router';
import { View, Platform } from 'react-native';
import { useEffect, useState } from 'react';
import { useAuthStore } from '@/stores/auth';
import { useActivityStore } from '@/stores/activity';
import {
  StreetIcon, ExploreIcon, CreateIcon,
  ChannelsIcon, ProfileIcon, IconNotifDot
} from '@/components/nav-icons';

// True when the tab bar should be hidden so the channels video
// viewer has full-bleed vertical room. Only fires for mobile web
// in landscape — desktop browsers are almost always wider than
// tall by aspect ratio but must still show the nav, so we gate on
// `(pointer: coarse)` (touch-primary devices) before checking
// orientation. Without that gate, every desktop browser would
// permanently hide the bar, which was the source of the
// "no bottom nav on desktop Edge" bug.
function useShouldHideTabBar() {
  const compute = () => {
    if (typeof window === 'undefined') return false;
    const isMobileTouch = window.matchMedia?.('(pointer: coarse)').matches ?? false;
    const isLandscape = window.innerWidth > window.innerHeight;
    return isMobileTouch && isLandscape;
  };
  const [hidden, setHidden] = useState(compute);
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const update = () => setHidden(compute());
    window.addEventListener('resize', update);
    window.addEventListener('orientationchange', update);
    return () => {
      window.removeEventListener('resize', update);
      window.removeEventListener('orientationchange', update);
    };
  }, []);
  return hidden;
}

function TabDot({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  if (!focused) return null;
  return (
    <View style={{
      width: 4, height: 4, borderRadius: 0,
      backgroundColor: accent, marginTop: 3,
    }} />
  );
}

// Hard-paint a black background BEHIND the tab bar. React Navigation's
// default tab-bar wrapper sometimes wins over our `tabBarStyle.background
// Color` on web (especially before hydration on first paint), which is
// the source of the "white nav bar on first channels visit" bug.
// tabBarBackground renders a separate View underneath the icon row, so
// the background is guaranteed regardless of what styling the bar's own
// wrapper does. Also covers the iOS safe-area strip via the negative
// `bottom: -200` extension.
function DarkTabBarBackground() {
  return (
    <View
      // touchAction: none stops vertical swipes that originate on
      // the tab bar from being interpreted as browser pull-to-show-
      // URL-bar / pull-to-refresh gestures, which on mobile web
      // surfaced as a "giant slide-up window" appearing when the
      // user scrolled upward starting from the nav bar. Native
      // taps on tab icons aren't affected.
      // @ts-ignore — RN Web style passthrough
      style={{
        position: 'absolute',
        top: 0, left: 0, right: 0,
        bottom: -200, // extend into home-indicator safe area
        backgroundColor: '#0A0A0A',
        touchAction: 'none',
      }}
    />
  );
}

export default function TabsLayout() {
  // The (tabs) group is authed-only. A logged-out visitor can otherwise be
  // routed here — e.g. via a stray authed link on a publicly-viewable screen
  // — and the tab screens render with no token/user and crash the whole app
  // (the "clicked channels and the site broke" bug). The root layout only
  // re-checks auth on sign-in/out transitions, not on navigation, so this is
  // the backstop. Gate on `token` (persisted; only null when truly logged
  // out) so a mid-session revalidation with a transient null user can't bounce
  // a signed-in user. loadAuth sets token before clearing isLoading, so a
  // logged-in cold start never trips this.
  const token = useAuthStore((s) => s.token);
  const user = useAuthStore((s) => s.user);
  // Follow-based new-activity dots on the Street / Channels tab icons.
  const streetDot = useActivityStore((s) => s.streetMain || s.streetPrivate);
  const channelsDot = useActivityStore((s) => s.channelUsers.length > 0);
  const authLoading = useAuthStore((s) => s.isLoading);
  const isStaging = Platform.OS === 'web' && typeof window !== 'undefined' && window.location.hostname === 'test.obi.lat';
  useEffect(() => {
    if (!authLoading && !token) router.replace('/(auth)/welcome');
    // Staging is admin-only — CF Access blocks at the edge, this is the in-app backstop.
    if (isStaging && !authLoading && user && !user.is_admin) router.replace('/(auth)/welcome');
  }, [authLoading, token, user?.is_admin]);

  // True only on mobile-touch web in landscape orientation —
  // desktop browsers (mouse-primary) always keep the bar visible
  // even though their windows are wider than tall by aspect ratio.
  const hideTabBarInLandscape = Platform.OS === 'web' && useShouldHideTabBar();

  // Render nothing while logged out (the effect above is redirecting) so no
  // authed tab screen mounts without a session.
  if (!authLoading && !token) return null;
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        // unmountOnBlur was removed in React Navigation v7 (which
        // expo-router uses) — silently ignored. freezeOnBlur is the
        // v7 replacement: it suspends rendering of inactive tab
        // screens (so any persistent timers / animations stop) and
        // is the most we can do at the screen-options level without
        // a custom navigator. Inactive tabs are still hidden by
        // React Navigation's display:none on the inactive screen
        // container, so their ObiHeader DOM is no longer visible.
        freezeOnBlur: true,
        tabBarBackground: () => <DarkTabBarBackground />,
        tabBarStyle: {
          backgroundColor: '#0A0A0A',
          borderTopColor: '#2A2A2A',
          borderTopWidth: 1,
          height: 64,
          paddingBottom: 8,
          paddingTop: 8,
          // Anchor the tab bar to the bottom of the viewport with
          // explicit CSS positioning. React Navigation's default
          // flex layout sometimes loses the bar's position when the
          // device rotates from portrait → landscape (it only
          // re-snaps on a full page refresh). Pinning it here keeps
          // it visible in both orientations without a refresh, and
          // the safe-area padding lets it flush against the iOS
          // home-indicator strip cleanly.
          // Keep the bar a flat 64px tall on web (PWA + browser).
          // The DarkTabBarBackground View extends 200px below the
          // bar to paint the iOS home-indicator strip dark — we
          // don't need to inflate the bar itself with safe-area
          // padding, and inflating it was making the channels
          // page's bottom reservation miss by ~30px on iOS PWA.
          // position: fixed anchors the bar to the layout viewport
          // rather than its container. With interactive-widget=
          // overlays-content set on the viewport meta, the layout
          // viewport doesn't shrink when the soft keyboard opens,
          // so the tab bar stays glued to the original bottom of
          // the page (the keyboard overlays it) instead of being
          // pulled upward by the dvh container shrinking.
          ...(Platform.OS === 'web' ? {
            position: 'fixed' as any,
            bottom: 0 as any,
            left: 0 as any,
            right: 0 as any,
            zIndex: 50,
          } : {}),
          // Hide the entire site nav bar in landscape on web —
          // gives the channels broadcast viewer a true full-bleed
          // video without our nav taking up vertical room. Restored
          // automatically when the user rotates back to portrait.
          ...(hideTabBarInLandscape ? { display: 'none' as any } : {}),
        },
        tabBarShowLabel: false,
      }}
    >
      <Tabs.Screen
        name="feed"
        options={{
          tabBarIcon: ({ focused }) => (
            <View style={{ alignItems: 'center' }}>
              <View>
                <StreetIcon focused={focused} />
                <IconNotifDot show={streetDot} />
              </View>
              <TabDot focused={focused} />
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="explore"
        options={{
          tabBarIcon: ({ focused }) => (
            <View style={{ alignItems: 'center' }}>
              <ExploreIcon focused={focused} />
              <TabDot focused={focused} />
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="create"
        options={{
          tabBarIcon: ({ focused }) => (
            <CreateIcon focused={focused} />
          ),
        }}
      />
      <Tabs.Screen
        name="video"
        options={{
          tabBarIcon: ({ focused }) => (
            <View style={{ alignItems: 'center' }}>
              <View>
                <ChannelsIcon focused={focused} />
                <IconNotifDot show={channelsDot} />
              </View>
              <TabDot focused={focused} />
            </View>
          ),
        }}
      />
      <Tabs.Screen
        name="notifications"
        options={{ href: null }}
      />
      <Tabs.Screen
        name="profile"
        options={{
          tabBarIcon: ({ focused }) => (
            <View style={{ alignItems: 'center' }}>
              <ProfileIcon focused={focused} />
              <TabDot focused={focused} />
            </View>
          ),
        }}
      />
    </Tabs>
  );
}
