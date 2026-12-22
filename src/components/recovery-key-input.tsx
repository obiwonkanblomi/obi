import { useRef, useState } from 'react';
import { View, TextInput as RNTextInput } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { useAccent } from '@/contexts/accent-context';

interface Props {
  value: string;
  onChange: (value: string) => void;
}

export function RecoveryKeyInput({ value, onChange }: Props) {
  const { accent } = useAccent();
  const init = (v: string) => {
    const p = v.split('-');
    return [p[0]||'', p[1]||'', p[2]||'', p[3]||'', p[4]||''];
  };

  const [parts, setParts] = useState(init(value));
  const refs = [
    useRef<RNTextInput>(null),
    useRef<RNTextInput>(null),
    useRef<RNTextInput>(null),
    useRef<RNTextInput>(null),
    useRef<RNTextInput>(null),
  ];

  const commit = (newParts: string[]) => {
    setParts(newParts);
    onChange(newParts.join('-'));
  };

  const handleChange = (i: number, text: string) => {
    const upper = text.toUpperCase();

    // Handle paste or entry with separators
    if (upper.includes(' ') || upper.includes('-')) {
      const tokens = upper.split(/[\s-]+/).filter(Boolean);
      if (tokens.length > 1) {
        const newParts = [...parts];
        tokens.forEach((t, offset) => {
          if (i + offset < 5) newParts[i + offset] = t;
        });
        commit(newParts);
        refs[Math.min(i + tokens.length, 4)]?.current?.focus();
        return;
      }
      // Trailing separator — advance to next box
      const word = upper.replace(/[\s-]/g, '');
      const newParts = [...parts];
      newParts[i] = word;
      commit(newParts);
      if (i < 4) refs[i + 1]?.current?.focus();
      return;
    }

    const newParts = [...parts];
    newParts[i] = upper;
    commit(newParts);

    if (i === 4 && upper.length >= 4) refs[4]?.current?.blur();
  };

  const handleKey = (i: number, key: string) => {
    if (key === 'Backspace' && parts[i] === '' && i > 0) {
      refs[i - 1]?.current?.focus();
    }
  };

  return (
    <View>
      <View style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
      }}>
        {parts.map((part, i) => (
          <View key={i} style={{
            flexDirection: 'row',
            alignItems: 'center',
            flex: i === 4 ? 0.7 : 1,
          }}>
            <TextInput
              ref={refs[i]}
              value={part}
              onChangeText={t => handleChange(i, t)}
              onKeyPress={({ nativeEvent: { key } }) => handleKey(i, key)}
              autoCapitalize="characters"
              autoCorrect={false}
              spellCheck={false}
              keyboardType={i === 4 ? 'numeric' : 'default'}
              maxLength={i === 4 ? 4 : 9}
              placeholder={i === 4 ? '0000' : 'WORD'}
              placeholderTextColor="#333333"
              style={{
                flex: 1,
                backgroundColor: '#0A0A0A',
                borderWidth: 1,
                borderColor: part.length > 0 ? accent : '#2A2A2A',
                borderRadius: 0,
                paddingHorizontal: 4,
                paddingVertical: 12,
                color: '#FFFFFF',
                fontSize: 12,
                fontWeight: '700',
                textAlign: 'center',
                letterSpacing: 0.5,
                minWidth: i === 4 ? 44 : 52,
              }}
            />
            {i < 4 && (
              <Text style={{
                color: '#333333',
                fontSize: 16,
                marginHorizontal: 2,
                flexShrink: 0,
              }}>
                -
              </Text>
            )}
          </View>
        ))}
      </View>
      <Text style={{ color: '#444444', fontSize: 11, marginTop: 6 }}>
        Type each word · space to advance · backspace to go back
      </Text>
    </View>
  );
}
