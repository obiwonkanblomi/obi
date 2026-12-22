import { useAccent } from '@/contexts/accent-context';
import { View } from 'react-native';
import { Text } from '@/components/translatable-text';

export function CommentIcon({ active }: { active: boolean }) {
  const { accent } = useAccent();
  return (
    <View style={{
      width: 16, height: 16,
      borderWidth: 1.5,
      borderColor: active ? accent : '#555555',
      backgroundColor: active ? accent : 'transparent',
    }} />
  );
}

function ObiIcon({
  size = 16,
  color = '#FFFFFF',
  style,
}: {
  size?: number;
  color?: string;
  style?: any;
}) {
  return (
    <Text style={{ fontSize: size, color, ...style }}>
      {'\u25A0'}
    </Text>
  );
}

export function NotifTypeIcon({ type, size = 14 }: {
  type: string;
  size?: number;
}) {
  const { accent } = useAccent();
  const configs: Record<string, { symbol: string; color: string }> = {
    like: { symbol: '♥', color: '#FFFFFF' },
    comment: { symbol: '◻', color: '#FFFFFF' },
    follow: { symbol: '◉', color: '#FFFFFF' },
    crawler_match: { symbol: '◈', color: accent },
    dmca: { symbol: '⊡', color: '#FFFFFF' },
  };

  const config = configs[type] || { symbol: '●', color: '#FFFFFF' };

  return (
    <View style={{
      width: 32, height: 32,
      borderRadius: 16,
      backgroundColor: '#1A1A1A',
      borderWidth: 1,
      borderColor: '#2A2A2A',
      alignItems: 'center',
      justifyContent: 'center',
    }}>
      <Text style={{ fontSize: size, color: config.color }}>
        {config.symbol}
      </Text>
    </View>
  );
}

export function MenuIcon({ name }: { name: string }) {
  const { accent } = useAccent();
  const icons: Record<string, string> = {
    'data-card': '▣',
    settings: '⊞',
    signout: '⊳',
    home: '⌂',
    profile: '◉',
    messages: '✉',
    follow: '◈',
    shield: '◆',
  };
  return (
    <Text style={{ fontSize: 14, color: '#FFFFFF' }}>
      {icons[name] || '●'}
    </Text>
  );
}

export function TabIcon({
  label,
  focused,
  accentOnly = false,
}: {
  label: string;
  focused: boolean;
  accentOnly?: boolean;
}) {
  const { accent } = useAccent();
  return (
    <View style={{ alignItems: 'center', gap: 4 }}>
      <Text style={{
        fontSize: 11,
        fontWeight: '600',
        letterSpacing: 0.5,
        color: focused ? '#FFFFFF' : '#555555',
      }}>
        {label}
      </Text>
      <View style={{
        width: 4, height: 4, borderRadius: 2,
        backgroundColor: focused ? accent : 'transparent',
      }} />
    </View>
  );
}
