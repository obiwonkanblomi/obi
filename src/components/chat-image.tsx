// A chat/message image shown at its TRUE aspect ratio inside a bounded box,
// never upscaled — so a tall/wide image isn't center-cropped into a square, and
// a small pixel-art sprite stays crisp instead of being blown up and blurred.
//
// Replaces the old fixed-size `width/height + resizeMode="cover"` renders (which
// squared everything). expo-image's onLoad hands us the natural pixel size, from
// which we fit the image within maxW × maxH.
//
// Before onLoad we don't yet know the aspect, so the box starts at a neutral
// placeholder size. To keep that from "popping" (wrong-size box → correct size +
// image appearing all at once), the container stays at opacity 0 until the image
// loads, then the correctly-sized image fades in — the resize happens while it's
// invisible, so all the viewer sees is a smooth fade to the right dimensions.
import { useRef, useState } from 'react';
import { Animated, Platform } from 'react-native';
import { Image } from '@/components/cached-image';

export function ChatImage({ uri, maxW = 240, maxH = 340, style, alignSelf }: {
  uri: string;
  maxW?: number;
  maxH?: number;
  style?: any;
  alignSelf?: 'flex-start' | 'flex-end';
}) {
  const [nat, setNat] = useState<{ w: number; h: number } | null>(null);
  const opacity = useRef(new Animated.Value(0)).current;
  // Placeholder box until the natural size loads (kept invisible via opacity).
  let box = { width: maxW, height: Math.round(maxW * 0.66) };
  if (nat && nat.w > 0 && nat.h > 0) {
    const scale = Math.min(maxW / nat.w, maxH / nat.h, 1);   // the trailing 1 = never upscale
    box = { width: Math.max(1, Math.round(nat.w * scale)), height: Math.max(1, Math.round(nat.h * scale)) };
  }
  return (
    <Animated.View
      style={[{ ...box, opacity, backgroundColor: '#141414', overflow: 'hidden' }, alignSelf ? { alignSelf } : null, style]}
    >
      <Image
        source={{ uri }}
        onLoad={(e: any) => {
          const s = e?.source || e?.nativeEvent?.source || {};
          if (s.width && s.height) setNat({ w: s.width, h: s.height });
          Animated.timing(opacity, { toValue: 1, duration: 220, useNativeDriver: Platform.OS !== 'web' }).start();
        }}
        style={{ width: '100%', height: '100%' }}
        resizeMode="contain"
      />
    </Animated.View>
  );
}
