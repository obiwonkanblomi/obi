import { View } from 'react-native';
import Svg, { Path, Circle, Rect, Line } from 'react-native-svg';
import { useAccent } from '@/contexts/accent-context';

const INactive = '#555555';

export function HomeIcon({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  const color = focused ? accent : INactive;
  return (
    <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M3 9.5L12 3l9 6.5V20a1 1 0 01-1 1H14v-5h-4v5H4a1 1 0 01-1-1V9.5z" stroke={color} fill="none" />
    </Svg>
  );
}

export function ExploreIcon({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  const color = focused ? accent : INactive;
  return (
    <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round">
      <Circle cx={11} cy={11} r={7} stroke={color} />
      <Line x1={16.5} y1={16.5} x2={21} y2={21} stroke={color} />
    </Svg>
  );
}

export function CreateIcon({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  return (
    <View style={{ width: 44, height: 44, borderRadius: 14, backgroundColor: focused ? accent : '#1A1A1A', borderWidth: 1, borderColor: focused ? accent : '#2A2A2A', alignItems: 'center', justifyContent: 'center' }}>
      <Svg width={20} height={20} viewBox="0 0 24 24" fill="none" strokeWidth={2} strokeLinecap="round">
        <Line x1={12} y1={5} x2={12} y2={19} stroke="#FFFFFF" />
        <Line x1={5} y1={12} x2={19} y2={12} stroke="#FFFFFF" />
      </Svg>
    </View>
  );
}

export function ChannelsIcon({ focused, size, color: colorProp }: { focused?: boolean; size?: number; color?: string }) {
  const { accent } = useAccent();
  // Reusable outside the tab bar: pass `color` for a fixed tint (e.g. the
  // "My Broadcast" button / rebroadcast tags) and `size` to scale it down,
  // preserving the 26:22 aspect. Tab-bar callers still just pass `focused`.
  const color = colorProp ?? (focused ? accent : INactive);
  const w = size ?? 26;
  const h = size != null ? Math.round((size * 22) / 26) : 22;
  return (
    <Svg width={w} height={h} viewBox="0 0 26 22" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={1} y={5} width={24} height={16} rx={2} stroke={color} />
      <Rect x={4} y={8} width={18} height={10} rx={1} stroke={color} />
      <Line x1={9} y1={5} x2={5} y2={1} stroke={color} />
      <Line x1={17} y1={5} x2={21} y2={1} stroke={color} />
      <Circle cx={5} cy={1} r={0.8} fill={color} />
      <Circle cx={21} cy={1} r={0.8} fill={color} />
    </Svg>
  );
}

// Line-art gamepad — matches the 1.5-stroke, accent-tinted set. Reusable like
// ChannelsIcon: pass `focused` in the tab bar, or a fixed `color`/`size`
// elsewhere (menu row, welcome screen, gallery placeholders).
export function GamesIcon({ focused, size, color: colorProp }: { focused?: boolean; size?: number; color?: string }) {
  const { accent } = useAccent();
  const color = colorProp ?? (focused ? accent : INactive);
  const s = size ?? 24;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M17.32 5H6.68a4 4 0 0 0-3.978 3.59c-.006.052-.01.101-.017.152C2.604 9.416 2 14.456 2 16a3 3 0 0 0 3 3c1 0 1.5-.5 2-1l1.414-1.414A2 2 0 0 1 9.828 16h4.344a2 2 0 0 1 1.414.586L17 18c.5.5 1 1 2 1a3 3 0 0 0 3-3c0-1.545-.604-6.584-.685-7.258A4 4 0 0 0 17.32 5z" stroke={color} />
      <Line x1={6} y1={11} x2={10} y2={11} stroke={color} />
      <Line x1={8} y1={9} x2={8} y2={13} stroke={color} />
      <Circle cx={15} cy={12} r={0.9} fill={color} />
      <Circle cx={18} cy={10} r={0.9} fill={color} />
    </Svg>
  );
}

// Line-art trophy — matches the 1.5-stroke set. Reusable like the others via
// focused / size / color.
export function TrophyIcon({ focused, size, color: colorProp }: { focused?: boolean; size?: number; color?: string }) {
  const { accent } = useAccent();
  const color = colorProp ?? (focused ? accent : INactive);
  const s = size ?? 24;
  return (
    <Svg width={s} height={s} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Path d="M6 9H4.5a2.5 2.5 0 0 1 0-5H6" stroke={color} />
      <Path d="M18 9h1.5a2.5 2.5 0 0 0 0-5H18" stroke={color} />
      <Path d="M4 22h16" stroke={color} />
      <Path d="M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22" stroke={color} />
      <Path d="M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22" stroke={color} />
      <Path d="M18 2H6v7a6 6 0 0 0 12 0V2Z" stroke={color} />
    </Svg>
  );
}

export function ProfileIcon({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  const color = focused ? accent : INactive;
  return (
    <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Circle cx={12} cy={8} r={4} stroke={color} />
      <Path d="M4 20c0-4 3.6-7 8-7s8 3 8 7" stroke={color} />
    </Svg>
  );
}

export function StreetIcon({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  const color = focused ? accent : INactive;
  return (
    <Svg width={24} height={24} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Line x1={4} y1={22} x2={11} y2={4} stroke={color} />
      <Line x1={20} y1={22} x2={13} y2={4} stroke={color} />
      <Line x1={12} y1={20} x2={12} y2={16} stroke={color} />
      <Line x1={12} y1={13} x2={12} y2={10} stroke={color} />
      <Line x1={12} y1={8} x2={12} y2={6} stroke={color} />
    </Svg>
  );
}

// New-activity dot pinned to the top-right corner of a tab icon —
// accent-colored, no number, with a dark ring so it reads against any
// icon. Shown when someone the user follows posted to that surface since
// their last visit (see stores/activity.ts). Wrap the icon in a plain
// <View> and render this as its sibling.
export function IconNotifDot({ show }: { show: boolean }) {
  const { accent } = useAccent();
  if (!show) return null;
  return (
    <View style={{
      position: 'absolute', top: -3, right: -7,
      width: 10, height: 10, borderRadius: 5,
      backgroundColor: accent,
      borderWidth: 2, borderColor: '#0A0A0A',
    }} />
  );
}
