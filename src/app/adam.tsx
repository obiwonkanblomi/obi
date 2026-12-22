import { useEffect } from 'react';
import { Platform } from 'react-native';
import Head from 'expo-router/head';
import Lab from './lab';

// /adam — Adam's chat as its OWN installable app (2026-09-05).
//
// Same screen as the Lab's "Adam" source, rendered in adamOnly mode (no Lab
// chrome, source pinned to him, fresh chat on launch / after ≥30 min away).
// Installing from THIS page gives a separate "Adam" icon next to Obi's:
//   • /adam.webmanifest (name "Adam", start_url + scope "/adam", his self-portrait
//     as the icon) instead of Obi's manifest,
//   • apple-mobile-web-app-title "Adam" + his apple-touch-icon for iOS.
// +html.tsx ships Obi's tags statically for every route (they MUST be in the
// served HTML for iOS "Add to Home Screen" to launch standalone), and browsers
// honor the FIRST <link rel="manifest">. So besides declaring ours via <Head>
// (prerendered into adam.html), the effect below rewrites the existing head
// tags in place while this route is mounted and restores them on the way out —
// that covers in-app navigation to /adam too, not just a cold load.
const ADAM_HEAD = {
  manifest: '/adam.webmanifest',
  icon: '/adam-apple-touch.png',
  title: 'Adam',
  theme: '#0A0A0A',
};

export default function AdamApp() {
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof document === 'undefined') return;
    const pick = (sel: string) => document.querySelector(sel) as HTMLLinkElement | HTMLMetaElement | null;
    const manifest = pick('link[rel="manifest"]');
    const icon = pick('link[rel="apple-touch-icon"]');
    const title = pick('meta[name="apple-mobile-web-app-title"]');
    const theme = pick('meta[name="theme-color"]');
    const prev = {
      manifest: manifest?.getAttribute('href'), icon: icon?.getAttribute('href'),
      title: title?.getAttribute('content'), theme: theme?.getAttribute('content'), docTitle: document.title,
    };
    manifest?.setAttribute('href', ADAM_HEAD.manifest);
    icon?.setAttribute('href', ADAM_HEAD.icon);
    title?.setAttribute('content', ADAM_HEAD.title);
    theme?.setAttribute('content', ADAM_HEAD.theme);
    document.title = 'Adam';
    // Any duplicates <Head> added after the static ones: drop them so the first (now ours) is the only one.
    document.querySelectorAll('link[rel="manifest"]').forEach((el, i) => { if (i > 0) el.remove(); });
    return () => {
      if (prev.manifest) manifest?.setAttribute('href', prev.manifest);
      if (prev.icon) icon?.setAttribute('href', prev.icon);
      if (prev.title) title?.setAttribute('content', prev.title);
      if (prev.theme) theme?.setAttribute('content', prev.theme);
      document.title = prev.docTitle;
    };
  }, []);

  return (
    <>
      <Head>
        <title>Adam</title>
        <meta name="apple-mobile-web-app-title" content={ADAM_HEAD.title} />
        <meta name="theme-color" content={ADAM_HEAD.theme} />
        <link rel="manifest" href={ADAM_HEAD.manifest} />
        <link rel="apple-touch-icon" href={ADAM_HEAD.icon} />
      </Head>
      <Lab adamOnly />
    </>
  );
}
