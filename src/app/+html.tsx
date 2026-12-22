import { ScrollViewStyleReset } from 'expo-router/html';
import { type PropsWithChildren } from 'react';

// Custom root HTML for web. Expo Router wraps every web page in this
// shell during static rendering (dev server AND export), so this is the
// ONLY reliable place to put the PWA / iOS-standalone tags: iOS reads
// `apple-mobile-web-app-capable` from the served HTML at "Add to Home
// Screen" time and ignores a tag injected later by JS. (The `web.meta`
// block in app.json is legacy Expo-Webpack config that Expo Router does
// not use, which is why those tags never reached the page.)
//
// Runs only in Node during render — no hooks, browser APIs, or global
// CSS imports here.
export default function Root({ children }: PropsWithChildren) {
  return (
    <html lang="en">
      <head>
        <meta charSet="utf-8" />
        <meta httpEquiv="X-UA-Compatible" content="IE=edge" />
        {/* viewport-fit=cover → iPhone safe-area insets in the installed
            PWA. interactive-widget=overlays-content → the soft keyboard
            overlays the bottom of the visual viewport instead of
            resizing the layout viewport; the channels tab-bar and the
            DM input keyboard handling both depend on this value. */}
        <meta
          name="viewport"
          content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, interactive-widget=overlays-content"
        />
        {/* PWA / iOS standalone — these MUST be static (see note above)
            so a fresh "Add to Home Screen" launches without Safari
            chrome. The manifest already declares display: standalone. */}
        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content="Obi" />
        <meta name="theme-color" content="#000000" />
        {/* Identity for crawlers and link previews. Route-level <Head> tags
            are NOT prerendered by the static export, so anything that must
            appear in served HTML has to live here. */}
        <title>Obi — your content, provably yours</title>
        <meta
          name="description"
          content="Obi is a privacy-first platform for adult creators: cryptographic fingerprints, timestamped ownership certificates and DMCA protection for everything you publish."
        />
        <link rel="canonical" href="https://obi.lat/" />
        <meta name="robots" content="index, follow" />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content="Obi" />
        <meta property="og:title" content="Obi — your content, provably yours" />
        <meta
          property="og:description"
          content="Fingerprint, timestamp and protect what you publish. Privacy-first, 18+."
        />
        <meta property="og:url" content="https://obi.lat/" />
        <meta property="og:image" content="https://obi.lat/icon-512.png" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="Obi — your content, provably yours" />
        <meta
          name="twitter:description"
          content="Fingerprint, timestamp and protect what you publish. Privacy-first, 18+."
        />
        <meta name="twitter:image" content="https://obi.lat/icon-512.png" />

        <link rel="manifest" href="/manifest.webmanifest" />
        <link rel="apple-touch-icon" href="/icon-192.png" />

        {/* Full-screen RN-Web parity: resets body scroll. */}
        <ScrollViewStyleReset />
      </head>
      <body>{children}</body>
    </html>
  );
}
