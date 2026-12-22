// Brand marks for the Lab's model list — a colored badge + an evocative glyph,
// matching the AILogo style from the Judgement Day game. These are ORIGINAL,
// stylized marks (maker's signature color + a simple glyph), NOT reproductions of
// anyone's official logo. To use a maker's real logo instead, see LOGO_ASSETS.
import { useSyncExternalStore, useEffect } from 'react';
import { View, Text, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Image as ExpoImage } from 'expo-image';   // renders webp on iOS/Android (RN's Image doesn't reliably on iOS)
import { useAuthStore } from '@/stores/auth';
import { mediaUri } from '@/config';
import { subscribe, getVersion, getLogos, getBusy, ensureLoaded, uploadLogo, resetLogo } from '@/components/modelLogoStore';

// ── Optional official logos (drop-in) ─────────────────────────────────────────
// To use a maker's REAL logo instead of the stylized badge, grab their official
// asset (their GitHub repo / brand kit), drop the PNG in assets/logos/, and add
// ONE line here keyed by the brand key below, e.g.:
//   qwen: require('../../assets/logos/qwen.png'),
// Anything not listed keeps its badge. (PNG works out of the box; SVG needs
// react-native-svg-transformer wired into metro.config.)
const LOGO_ASSETS: Record<string, any> = {
  // qwen: require('../../assets/logos/qwen.png'),
};

type Brand = { key: string; label: string; bg: string; ink: string; glyph: string };

export const BRANDS: Record<string, Brand> = {
  qwen:      { key: 'qwen',      label: 'Qwen',      bg: '#6A5CFF', ink: '#FFFFFF', glyph: 'Q' },
  gemma:     { key: 'gemma',     label: 'Gemma',     bg: '#FFFFFF', ink: '#4285F4', glyph: 'G' },
  llama:     { key: 'llama',     label: 'Llama',     bg: '#FFFFFF', ink: '#0866FF', glyph: '∞' },
  gptoss:    { key: 'gptoss',    label: 'GPT-OSS',   bg: '#10A37F', ink: '#FFFFFF', glyph: 'AI' },
  nvidia:    { key: 'nvidia',    label: 'Nemotron',  bg: '#0B0B0B', ink: '#76B900', glyph: 'N' },
  deepseek:  { key: 'deepseek',  label: 'DeepSeek',  bg: '#0B1F3A', ink: '#4D8FD6', glyph: '🐋' },
  mistral:   { key: 'mistral',   label: 'Mistral',   bg: '#FA520F', ink: '#FFFFFF', glyph: 'M' },
  phi:       { key: 'phi',       label: 'Phi',       bg: '#2563EB', ink: '#FFFFFF', glyph: 'φ' },
  liquid:    { key: 'liquid',    label: 'LFM',       bg: '#12B0A6', ink: '#FFFFFF', glyph: '≈' },
  llava:     { key: 'llava',     label: 'LLaVA',     bg: '#8B5CF6', ink: '#FFFFFF', glyph: 'Lv' },
  moondream: { key: 'moondream', label: 'Moondream', bg: '#1B1B3A', ink: '#C7D2FE', glyph: '🌙' },
  nomic:     { key: 'nomic',     label: 'Nomic',     bg: '#14B8A6', ink: '#FFFFFF', glyph: 'No' },
  generic:   { key: 'generic',   label: 'Model',     bg: '#2C2C2C', ink: '#BFBFBF', glyph: '▚' },
};

// Map an Ollama model name to its family. Order matters where names overlap
// (llava before llama; embed → nomic).
export function brandFor(name: string): Brand {
  const n = (name || '').toLowerCase();
  if (/qwen/.test(n)) return BRANDS.qwen;
  if (/llava/.test(n)) return BRANDS.llava;
  if (/gemma|gemini/.test(n)) return BRANDS.gemma;
  if (/llama/.test(n)) return BRANDS.llama;
  if (/gpt|openai/.test(n)) return BRANDS.gptoss;
  if (/nemotron|nvidia/.test(n)) return BRANDS.nvidia;
  if (/deepseek/.test(n)) return BRANDS.deepseek;
  if (/mistral|mixtral/.test(n)) return BRANDS.mistral;
  if (/phi/.test(n)) return BRANDS.phi;
  if (/lfm|liquid/.test(n)) return BRANDS.liquid;
  if (/moondream/.test(n)) return BRANDS.moondream;
  if (/nomic|embed/.test(n)) return BRANDS.nomic;
  return BRANDS.generic;
}

// `editable`: tap to upload a custom logo for this brand (square-cropped from the
// device), long-press to reset to the badge. Custom (uploaded) > dropped-in asset >
// badge. Custom logos self-load from the store (no provider needed).
// Lookup: a per-model logo (keyed by exact model name) wins over a family logo
// (keyed by brand), which wins over a dropped-in asset, which wins over the badge.
// `editKey` sets the upload/reset target — defaults to the exact model name
// (per-model); the logos panel passes a brand key for family-wide logos.
export function ModelLogo({ name, size = 18, editable = false, editKey }: { name: string; size?: number; editable?: boolean; editKey?: string }) {
  const { token } = useAuthStore();
  useSyncExternalStore(subscribe, getVersion, getVersion);   // re-render when the logo store changes
  useEffect(() => { ensureLoaded(token); }, [token]);

  const b = brandFor(name);
  const radius = Math.round(size * 0.26);
  const logos = getLogos();
  const custom = logos[name.toLowerCase()] || logos[b.key];   // per-model logo wins, then the family logo
  const key = editKey ?? name.toLowerCase();                  // upload/reset target (per-model by default)
  const asset = LOGO_ASSETS[b.key];
  const busy = getBusy() === key;

  let inner;
  if (custom) {
    const uri = mediaUri(custom);   // adds the API base + ?t= auth token (like avatars); manual URLs 401 → blank
    inner = <ExpoImage source={{ uri }} style={{ width: size, height: size, borderRadius: radius }} contentFit="cover" />;
  } else if (asset) {
    inner = <ExpoImage source={asset} style={{ width: size, height: size, borderRadius: Math.round(size * 0.22) }} contentFit="contain" />;
  } else {
    const multi = b.glyph.length > 1;
    inner = (
      <View style={{ width: size, height: size, borderRadius: radius, backgroundColor: b.bg, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#ffffff18' }}>
        <Text style={{ color: b.ink, fontSize: Math.round(size * (multi ? 0.42 : 0.52)), fontWeight: '800', lineHeight: size }}>{b.glyph}</Text>
      </View>
    );
  }
  if (!editable) return inner;

  return (
    <TouchableOpacity activeOpacity={0.7} onPress={() => uploadLogo(key, token)} onLongPress={() => logos[key] && resetLogo(key, token)} style={{ width: size, height: size }}>
      {inner}
      {busy ? (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, borderRadius: radius, backgroundColor: '#000000AA', alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator size="small" color="#4ADE80" />
        </View>
      ) : size >= 32 ? (
        <View style={{ position: 'absolute', right: -2, bottom: -2, width: Math.round(size * 0.4), height: Math.round(size * 0.4), borderRadius: 999, backgroundColor: '#111', borderWidth: 1, borderColor: '#333', alignItems: 'center', justifyContent: 'center' }}>
          <Text style={{ color: '#EEE', fontSize: Math.round(size * 0.2) }}>✎</Text>
        </View>
      ) : null}
    </TouchableOpacity>
  );
}
