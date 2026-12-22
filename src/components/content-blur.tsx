import { useState } from 'react';
import { View, TouchableOpacity, StyleSheet } from 'react-native';
import { Text } from '@/components/translatable-text';
import { useFilter } from '@/contexts/filter-context';
import { useAccent } from '@/contexts/accent-context';

interface ContentBlurProps {
  sensitive: boolean;
  sensitiveScore?: number;
  children: React.ReactNode;
  label?: string;
}

export function ContentBlur({
  sensitive,
  sensitiveScore = 0,
  children,
  label = 'Sensitive content',
}: ContentBlurProps) {
  const { isFiltered } = useFilter();
  const { accent } = useAccent();
  const [revealed, setRevealed] = useState(false);

  // Show blur if:
  // Filter is ON AND (manually marked sensitive OR score > 0.7)
  const shouldBlur = isFiltered && !revealed &&
    (sensitive || sensitiveScore > 0.7);

  if (!shouldBlur) return <>{children}</>;

  return (
    <View style={styles.container}>
      {/* Blurred content behind overlay */}
      <View style={styles.blurred} pointerEvents="none">
        {children}
      </View>

      {/* Overlay */}
      <View style={styles.overlay}>
        <Text style={styles.icon}>⚠</Text>
        <Text style={styles.label}>{label}</Text>
        <Text style={styles.sub}>
          This content may not be suitable{'\n'}for all audiences
        </Text>
        <TouchableOpacity
          style={[styles.button, { borderColor: accent }]}
          onPress={() => setRevealed(true)}
        >
          <Text style={[styles.buttonText, { color: accent }]}>TAP TO VIEW</Text>
        </TouchableOpacity>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    position: 'relative',
    overflow: 'hidden',
  },
  blurred: {
    opacity: 0.05,
    transform: [{ scale: 1.1 }],
  },
  overlay: {
    position: 'absolute',
    top: 0, left: 0, right: 0, bottom: 0,
    backgroundColor: 'rgba(10,10,10,0.92)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  icon: {
    fontSize: 28,
    marginBottom: 10,
  },
  label: {
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '700',
    marginBottom: 6,
    letterSpacing: 0.5,
  },
  sub: {
    color: '#666666',
    fontSize: 12,
    textAlign: 'center',
    lineHeight: 18,
    marginBottom: 16,
  },
  button: {
    backgroundColor: 'transparent',
    borderWidth: 1,
    borderColor: '#3D8EFF',
    paddingHorizontal: 20,
    paddingVertical: 10,
  },
  buttonText: {
    color: '#3D8EFF',
    fontSize: 12,
    fontWeight: '700',
    letterSpacing: 1,
  },
});
