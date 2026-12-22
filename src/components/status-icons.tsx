// Animated status icons for Adam's live presence in a DM:
//   • ThinkingBrain  — thinking / articulating (a phosphor dot tracing a brain)
//   • ReadingGlasses — reading (search / links / books)
//   • GeneratingBrush— generating (image / voice)
// All draw in the viewer's accent + a CRT phosphor glow, matching Obi.
import { useEffect, useMemo, useRef } from 'react';
import { Animated, Easing } from 'react-native';
import Svg, { Path, Circle, Rect, Line } from 'react-native-svg';

const AnimatedCircle = Animated.createAnimatedComponent(Circle);

// ── Brain (side view, outline — matches brain.jpg) ───────────────────────────
// Lateral brain facing left: scalloped lobed top, frontal lobe, temporal lobe,
// and a downward brain-stem spout near bottom-center. The glowing dot is sampled
// along this outline so the light hugs it; the gyri folds are drawn inside.
const mid = (p: number[], q: number[]): [number, number] => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];
const OUTLINE: [number, number][] = [[10, 27], [11, 20], [15, 15], [20, 16], [25, 13], [31, 12.5], [37, 13], [43, 15], [48, 18], [52, 24], [53, 30], [51, 35], [46, 39], [40, 41], [35, 41.5], [32, 41], [31.5, 46], [30, 50], [27.5, 49], [28, 43], [23, 42.5], [17, 41], [12, 37], [10, 32]];

// Smooth closed outline (quadratic via midpoints).
const BRAIN_D = (() => {
  const [sx, sy] = mid(OUTLINE[OUTLINE.length - 1], OUTLINE[0]);
  let d = `M ${sx} ${sy} `;
  for (let i = 0; i < OUTLINE.length; i++) {
    const c = OUTLINE[i], n = OUTLINE[(i + 1) % OUTLINE.length];
    const [mx, my] = mid(c, n);
    d += `Q ${c[0]} ${c[1]} ${mx} ${my} `;
  }
  return d + 'Z';
})();

// Dot waypoints: sample each quadratic of the smoothed outline so the light
// rides exactly on the drawn curve (3 samples/segment for smooth motion).
const RIDE: [number, number][] = (() => {
  const out: [number, number][] = [];
  const n = OUTLINE.length;
  for (let i = 0; i < n; i++) {
    const p0 = mid(OUTLINE[(i - 1 + n) % n], OUTLINE[i]);
    const c = OUTLINE[i];
    const p2 = mid(OUTLINE[i], OUTLINE[(i + 1) % n]);
    for (let s = 0; s < 3; s++) {
      const t = s / 3, u = 1 - t;
      out.push([u * u * p0[0] + 2 * u * t * c[0] + t * t * p2[0], u * u * p0[1] + 2 * u * t * c[1] + t * t * p2[1]]);
    }
  }
  return out;
})();
const N = RIDE.length;

export function ThinkingBrain({ size = 26 }: { size?: number }) {
  const accent = '#ffffff';   // white
  const t = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.timing(t, {
      toValue: 1, duration: 2600, easing: Easing.linear, useNativeDriver: false,
    }));
    loop.start();
    return () => loop.stop();
  }, []);

  // A point riding the brain, optionally lagging `lag` waypoints (for the trail)
  // and offset `dx` px (for the chromatic-aberration fringe).
  const ride = useMemo(() => {
    const inputRange = RIDE.map((_, i) => i / N).concat(1);
    return (axis: 0 | 1, lag = 0, dx = 0) => t.interpolate({
      inputRange,
      outputRange: RIDE.map((_, i) => RIDE[(i - lag + N) % N][axis] + (axis === 0 ? dx : 0))
        .concat(RIDE[(-lag + N) % N][axis] + (axis === 0 ? dx : 0)),
    });
  }, [t]);

  const x = ride(0), y = ride(1);
  return (
    <Svg width={size} height={size} viewBox="0 0 64 64">
      {/* brain outline */}
      <Path d={BRAIN_D} stroke={accent} strokeOpacity={0.55} strokeWidth={2.3} fill="none" strokeLinejoin="round" />
      {/* gyri folds (side view) — sulci sweeps + curls */}
      <Path d="M14 26 c6 -5 14 -6 22 -3 c5 2 10 1 14 -2" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M20 18 c3 3 3 7 1 10 c-1 2 0 4 2 5" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M30 14 c1 5 -1 9 -2 13 c-1 2 0 4 1 6" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M40 16 c2 3 1 7 -1 10" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" />
      <Path d="M16 33 c8 -3 16 -2 23 1 c4 1 7 0 9 -2" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" strokeLinejoin="round" />
      <Path d="M25 37 c4 -2 9 -1 12 1" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" />
      <Path d="M45 27 c-2 3 -4 5 -3 8" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" />
      <Path d="M14 30 c3 -1 6 0 8 2" stroke={accent} strokeOpacity={0.42} strokeWidth={1.4} fill="none" strokeLinecap="round" />
      {/* fading trail behind the light */}
      <AnimatedCircle cx={ride(0, 7)} cy={ride(1, 7)} r={2} fill={accent} fillOpacity={0.16} />
      <AnimatedCircle cx={ride(0, 4)} cy={ride(1, 4)} r={2.4} fill={accent} fillOpacity={0.3} />
      {/* accent phosphor glow */}
      <AnimatedCircle cx={x} cy={y} r={5} fill={accent} fillOpacity={0.22} />
      <AnimatedCircle cx={x} cy={y} r={3} fill={accent} fillOpacity={0.5} />
      {/* chromatic fringe (CRT) — faint red/blue offset cores */}
      <AnimatedCircle cx={ride(0, 0, -0.8)} cy={y} r={1.7} fill="#ff4d6d" fillOpacity={0.55} />
      <AnimatedCircle cx={ride(0, 0, 0.8)} cy={y} r={1.7} fill="#4dd2ff" fillOpacity={0.55} />
      {/* bright phosphor core */}
      <AnimatedCircle cx={x} cy={y} r={1.7} fill="#eaf4ff" />
    </Svg>
  );
}

// Subtle "alive" wrapper — opacity breathe (and optional rotate wiggle).
function useBreathe(wiggle = false) {
  const v = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    const loop = Animated.loop(Animated.sequence([
      Animated.timing(v, { toValue: 1, duration: 1100, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
      Animated.timing(v, { toValue: 0, duration: 1100, easing: Easing.inOut(Easing.ease), useNativeDriver: true }),
    ]));
    loop.start();
    return () => loop.stop();
  }, []);
  return wiggle
    ? { transform: [{ rotate: v.interpolate({ inputRange: [0, 1], outputRange: ['-9deg', '9deg'] }) }] }
    : { opacity: v.interpolate({ inputRange: [0, 1], outputRange: [0.55, 1] }) };
}

export function ReadingGlasses({ size = 26 }: { size?: number }) {
  const accent = '#ffffff';   // white
  const style = useBreathe();
  return (
    <Animated.View style={style}>
      <Svg width={size} height={size} viewBox="0 0 64 64">
        <Circle cx={21} cy={36} r={9} stroke={accent} strokeWidth={2.4} fill="none" />
        <Circle cx={43} cy={36} r={9} stroke={accent} strokeWidth={2.4} fill="none" />
        {/* bridge */}
        <Path d="M30 34 Q32 31 34 34" stroke={accent} strokeWidth={2.4} fill="none" strokeLinecap="round" />
        {/* temple arms up to the "ears" */}
        <Line x1={12} y1={31} x2={6} y2={24} stroke={accent} strokeWidth={2.4} strokeLinecap="round" />
        <Line x1={52} y1={31} x2={58} y2={24} stroke={accent} strokeWidth={2.4} strokeLinecap="round" />
        {/* a little phosphor glint on a lens */}
        <Circle cx={18} cy={33} r={1.6} fill="#eaf4ff" fillOpacity={0.85} />
      </Svg>
    </Animated.View>
  );
}

export function GeneratingBrush({ size = 26 }: { size?: number }) {
  const accent = '#ffffff';   // white
  const style = useBreathe(true);   // gentle painting wiggle
  return (
    <Animated.View style={style}>
      <Svg width={size} height={size} viewBox="0 0 64 64">
        {/* handle */}
        <Line x1={44} y1={12} x2={28} y2={28} stroke={accent} strokeWidth={3} strokeLinecap="round" />
        {/* ferrule */}
        <Rect x={20.5} y={28.5} width={9} height={6} rx={1.5} transform="rotate(45 25 31.5)" stroke={accent} strokeWidth={2} fill="none" />
        {/* bristles */}
        <Path d="M22 34 L14 50 L26 44 Z" fill={accent} fillOpacity={0.5} stroke={accent} strokeWidth={1.6} strokeLinejoin="round" />
        {/* a dab of phosphor paint */}
        <Circle cx={15} cy={50} r={2.2} fill="#eaf4ff" />
      </Svg>
    </Animated.View>
  );
}
