// Drop-in replacement for react-native's <Image>, backed by expo-image.
//
// What you get over the stock RN <Image>:
//   1. NATIVE ONLY: disk + memory cache via cachePolicy. On WEB (the
//      PWA — i.e. production Obi) expo-image renders a plain <img> and
//      cachePolicy is a NO-OP unless source.headers is set, which we
//      never do. Web image caching is therefore governed entirely by
//      the HTTP Cache-Control headers on /api/media (see backend
//      upload.js + r2.js window-stable presigning) — don't assume this
//      component caches anything on web.
//   2. The legacy `resizeMode` prop is shimmed to expo-image's
//      `contentFit`, so swapping `import { Image } from 'react-native'`
//      for this module is a one-line change in every call site.
//
// Anything beyond resizeMode is forwarded straight to expo-image, so
// new code can use contentFit / placeholder / transition / etc.

import { Image as ExpoImage, type ImageProps as ExpoImageProps } from 'expo-image';
import type { ImageResizeMode } from 'react-native';

type Props = Omit<ExpoImageProps, 'contentFit'> & {
  resizeMode?: ImageResizeMode;
  contentFit?: ExpoImageProps['contentFit'];
};

const RESIZE_TO_FIT: Record<string, ExpoImageProps['contentFit']> = {
  cover: 'cover',
  contain: 'contain',
  stretch: 'fill',
  center: 'none',
  // RN's "repeat" has no exact expo-image equivalent; cover is the
  // closest visual fallback and is rarely used anyway.
  repeat: 'cover',
};

export function Image({ resizeMode, contentFit, ...rest }: Props) {
  const fit = contentFit ?? (resizeMode ? RESIZE_TO_FIT[resizeMode] : undefined);
  return (
    <ExpoImage
      cachePolicy="memory-disk"
      {...rest}
      contentFit={fit}
    />
  );
}
