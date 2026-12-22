// Live presence bubble for a conversation peer (esp. Adam) — the "saw your
// message / is thinking / is articulating / …" indicator with animated phase
// icons. Shared by the DM screen and the Lab so both read identically.
import { useRef, useEffect } from 'react';
import { View, Text, Animated } from 'react-native';
import { ThinkingBrain, ReadingGlasses, GeneratingBrush } from '@/components/status-icons';

export type PeerStatus = 'idle' | 'seen' | 'thinking' | 'searching' | 'remembering' | 'checking' | 'reading' | 'watching' | 'generating' | 'writing' | 'gut' | 'articulating' | 'typing';

// What each live phase reads like to the other person, in Adam's lifecycle
// order: he sees the message → thinks → (searches / remembers / reads /
// watches / checks / creates if he reaches for a tool) → puts it into words
// → types it out.
export const STATUS_LABEL: Record<Exclude<PeerStatus, 'idle'>, string> = {
  seen: 'saw your message',
  thinking: 'is thinking',
  searching: 'is searching the web',
  remembering: 'is searching his memory',
  checking: 'is checking',
  reading: 'is reading',
  watching: 'is watching',
  generating: 'is generating',
  writing: 'is writing',
  gut: 'is checking his gut',
  articulating: 'is articulating',
  typing: 'is typing',
};

// Shows the current phase label + animated dots ('seen' shows just a calm label).
export function PeerIndicator({ status, name }: { status: Exclude<PeerStatus, 'idle'>; name: string }) {
  const dots = useRef([0, 1, 2].map(() => new Animated.Value(0.3))).current;
  useEffect(() => {
    const anims = dots.map((v, i) => Animated.loop(Animated.sequence([
      Animated.delay(i * 160),
      Animated.timing(v, { toValue: 1, duration: 320, useNativeDriver: true }),
      Animated.timing(v, { toValue: 0.3, duration: 320, useNativeDriver: true }),
    ])));
    anims.forEach(a => a.start());
    return () => anims.forEach(a => a.stop());
  }, []);
  // Animated phase icons: the brain shows when he's reasoning ('thinking') or
  // digging through his own memory ('remembering'); glasses when his eyes are
  // on text ('reading', and 'searching' the web); brush (generating image/
  // voice). Casual composing ('articulating') and other phases keep the calm
  // dots; 'seen' is just a label.
  const Icon = status === 'thinking' || status === 'remembering' ? ThinkingBrain
    : status === 'reading' || status === 'searching' ? ReadingGlasses
    : status === 'generating' ? GeneratingBrush
    : null;
  const showDots = !Icon && status !== 'seen';
  return (
    <View className="px-4 mb-2 flex-row justify-start">
      <View className="bg-[#141414] border border-[#2A2A2A] rounded-2xl rounded-tl-sm px-4 py-3 flex-row items-center gap-2">
        {Icon && <Icon size={22} />}
        <Text style={{ color: '#888888', fontSize: 13 }}>{name} {STATUS_LABEL[status]}</Text>
        {showDots && (
          <View className="flex-row items-center gap-1">
            {dots.map((v, i) => (
              <Animated.View key={i} style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: '#888888', opacity: v }} />
            ))}
          </View>
        )}
      </View>
    </View>
  );
}
