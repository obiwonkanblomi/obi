// Floating install-PWA button. Mounted globally so it surfaces on
// every screen the user visits.
//
// We always show the button on mobile web (until dismissed / already
// installed) and pick the right action at tap time:
//   1) Chrome / Edge / Android Chrome (HTTPS only): capture
//      `beforeinstallprompt` and call .prompt(). The browser only
//      fires that event on a secure context (localhost or https://),
//      so on a LAN-IP dev URL it never fires — in that case the
//      button still shows but opens fallback instructions.
//   2) iOS Safari (and Chrome iOS, which uses the Safari engine):
//      no programmatic API exists. The button opens a sheet with
//      "Tap Share → Add to Home Screen" instructions.
//   3) Fallback (Android Chrome over HTTP, or any other browser
//      where the event never fired): the button opens generic
//      "Browser menu → Add to Home Screen" instructions so the
//      user still has a manual path to install.

import { useEffect, useState, useCallback } from 'react';
import { View, TouchableOpacity, Modal, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import { useAccent } from '@/contexts/accent-context';

// Chrome's beforeinstallprompt event shape (not in lib.dom yet).
type BeforeInstallPromptEvent = Event & {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed' }>;
};

const DISMISS_KEY = 'obi_pwa_install_dismissed_v1';

export function InstallPWAButton() {
  const { accent } = useAccent();
  const [deferredPrompt, setDeferredPrompt] = useState<BeforeInstallPromptEvent | null>(null);
  const [helpKind, setHelpKind] = useState<'ios' | 'android' | null>(null);
  const [dismissed, setDismissed] = useState(false);
  const [standalone, setStandalone] = useState(false);
  const [isIOS, setIsIOS] = useState(false);

  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;

    // 1) Already running as an installed PWA — hide the button.
    const mq = window.matchMedia?.('(display-mode: standalone)');
    const checkStandalone = () =>
      mq?.matches ||
      // iOS Safari uses a non-standard navigator.standalone flag.
      (navigator as any).standalone === true;
    setStandalone(checkStandalone());
    mq?.addEventListener?.('change', () => setStandalone(checkStandalone()));

    // 2) Mobile platform detection. iOS includes Chrome / Firefox /
    //    Edge on iOS too — they all use the WebKit engine and have
    //    the same Add-to-Home-Screen flow as Safari. Android lumps
    //    every Android browser together; we'll switch on whether
    //    beforeinstallprompt actually fires to decide between native
    //    prompt vs. manual instructions.
    const ua = navigator.userAgent || '';
    setIsIOS(/iPhone|iPad|iPod/i.test(ua));

    // 3) Was the button explicitly dismissed before?
    try {
      if (localStorage.getItem(DISMISS_KEY) === '1') setDismissed(true);
    } catch {}

    // 4) Capture the Chrome / Android Chrome install prompt when the
    //    browser fires it. Without preventDefault() Chrome handles
    //    the prompt itself; we want to trigger it on our own button.
    const onBeforeInstall = (e: Event) => {
      e.preventDefault();
      setDeferredPrompt(e as BeforeInstallPromptEvent);
    };
    window.addEventListener('beforeinstallprompt', onBeforeInstall);

    // 5) Once installed, the browser fires 'appinstalled' — clear the
    //    stored prompt so the button vanishes.
    const onInstalled = () => { setDeferredPrompt(null); setStandalone(true); };
    window.addEventListener('appinstalled', onInstalled);

    return () => {
      window.removeEventListener('beforeinstallprompt', onBeforeInstall);
      window.removeEventListener('appinstalled', onInstalled);
    };
  }, []);

  const isMobileWeb =
    Platform.OS === 'web'
    && typeof navigator !== 'undefined'
    && /iPhone|iPad|iPod|Android/i.test(navigator.userAgent || '');

  // Show the button on any mobile web context until the user
  // dismisses it or the app installs. We no longer gate on
  // `deferredPrompt != null` — over an HTTP LAN URL that event never
  // fires, but the user can still install manually from the browser
  // menu, so the button doubles as a "how do I install this?" entry.
  const shouldShow =
    Platform.OS === 'web'
    && isMobileWeb
    && !standalone
    && !dismissed;

  const handleInstall = useCallback(async () => {
    if (deferredPrompt) {
      try {
        await deferredPrompt.prompt();
        const choice = await deferredPrompt.userChoice;
        if (choice.outcome === 'accepted') {
          setDeferredPrompt(null);
          setStandalone(true);
        }
        // On 'dismissed' we keep the button visible so the user can
        // retry — Chrome consumes the event though, so re-trigger
        // would only work after another beforeinstallprompt fires.
      } catch {}
      return;
    }
    // Fallback to manual instructions: iOS Safari steps for any
    // Apple device, Android browser-menu steps for everyone else.
    setHelpKind(isIOS ? 'ios' : 'android');
  }, [deferredPrompt, isIOS]);

  const handleDismiss = useCallback(() => {
    setDismissed(true);
    try { localStorage.setItem(DISMISS_KEY, '1'); } catch {}
  }, []);

  if (!shouldShow) return null;

  return (
    <>
      {/* Floating action — bottom-center above the tab bar (~80px
          gives clearance for the bottom safe-area + tab row). */}
      <View
        pointerEvents="box-none"
        style={{ position: 'absolute', left: 0, right: 0, bottom: 80, alignItems: 'center', zIndex: 9998 }}
      >
        <View
          style={{
            flexDirection: 'row', alignItems: 'center', gap: 6,
            backgroundColor: '#0A0A0A',
            borderWidth: 1, borderColor: accent,
          }}
        >
          <TouchableOpacity
            onPress={handleInstall}
            style={{ flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 14, paddingVertical: 10 }}
          >
            <Text style={{ color: accent, fontSize: 16, fontWeight: '700' }}>⇩</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700', letterSpacing: 0.5 }}>
              INSTALL OBI
            </Text>
          </TouchableOpacity>
          <TouchableOpacity onPress={handleDismiss} style={{ paddingHorizontal: 8, paddingVertical: 10, borderLeftWidth: 1, borderLeftColor: '#2A2A2A' }}>
            <Text style={{ color: '#666666', fontSize: 16, fontWeight: '700' }}>×</Text>
          </TouchableOpacity>
        </View>
      </View>

      {/* Manual install instructions modal — shown whenever the
          browser doesn't expose a programmatic install API (iOS
          Safari at all times; Android Chrome over HTTP, or in
          private-mode, or before its install heuristic fires). */}
      {helpKind && (
        <Modal visible={!!helpKind} transparent animationType="fade" onRequestClose={() => setHelpKind(null)}>
          <TouchableOpacity activeOpacity={1} onPress={() => setHelpKind(null)} style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.8)', alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24 }}>
            <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 24, maxWidth: 360, width: '100%' }}>
              <Text style={{ color: '#FFFFFF', fontSize: 16, fontWeight: '700', marginBottom: 14 }}>
                Add Obi to your Home Screen
              </Text>
              {helpKind === 'ios' ? (
                <>
                  <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
                    iOS doesn't let websites install themselves automatically — but it takes 3 taps:
                  </Text>
                  <View style={{ marginTop: 14, gap: 10 }}>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      1. Tap the <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Share</Text> button at the bottom of Safari (the square with an arrow pointing up)
                    </Text>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      2. Scroll down and pick <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Add to Home Screen</Text>
                    </Text>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      3. Tap <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Add</Text>
                    </Text>
                  </View>
                </>
              ) : (
                <>
                  <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
                    Your browser didn't surface the one-tap install prompt — this usually means the dev server is on plain HTTP (Chrome only auto-installs over HTTPS). Manual path:
                  </Text>
                  <View style={{ marginTop: 14, gap: 10 }}>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      1. Tap the <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>⋮</Text> menu in the top-right of Chrome
                    </Text>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      2. Pick <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Add to Home screen</Text> (or "Install app" if it's there)
                    </Text>
                    <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 20 }}>
                      3. Tap <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>Add</Text>
                    </Text>
                  </View>
                </>
              )}
              <Text style={{ color: '#555555', fontSize: 12, marginTop: 16, lineHeight: 18 }}>
                Obi will then live on your home screen and open without browser chrome — just like a native app, with no address bar in the way.
              </Text>
              <TouchableOpacity onPress={() => setHelpKind(null)} style={{ marginTop: 18, paddingVertical: 10, alignItems: 'center', backgroundColor: accent }}>
                <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13, letterSpacing: 0.5 }}>GOT IT</Text>
              </TouchableOpacity>
            </View>
          </TouchableOpacity>
        </Modal>
      )}
    </>
  );
}
