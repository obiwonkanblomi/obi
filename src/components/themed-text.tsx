import { Platform, StyleSheet, type TextProps } from 'react-native';
import { Text } from '@/components/translatable-text';

import { Fonts, ThemeColor } from '@/constants/theme';
import { useTheme } from '@/hooks/use-theme';

export type ThemedTextProps = TextProps & {
  type?: 'default' | 'title' | 'small' | 'smallBold' | 'subtitle' | 'link' | 'linkPrimary' | 'code';
  themeColor?: ThemeColor;
};

export function ThemedText({ style, type = 'default', themeColor, ...rest }: ThemedTextProps) {
  const theme = useTheme();

  return (
    <Text
      style={[
        { color: theme[themeColor ?? 'text'] },
        type === 'default' && styles.default,
        type === 'title' && styles.title,
        type === 'small' && styles.small,
        type === 'smallBold' && styles.smallBold,
        type === 'subtitle' && styles.subtitle,
        type === 'link' && styles.link,
        type === 'linkPrimary' && styles.linkPrimary,
        type === 'code' && styles.code,
        style,
      ]}
      {...rest}
    />
  );
}

const mono = Fonts.mono;

const styles = StyleSheet.create({
  small: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '500',
    fontFamily: mono,
  },
  smallBold: {
    fontSize: 14,
    lineHeight: 20,
    fontWeight: '700',
    fontFamily: mono,
  },
  default: {
    fontSize: 16,
    lineHeight: 24,
    fontWeight: '500',
    fontFamily: mono,
  },
  title: {
    fontSize: 48,
    fontWeight: '600',
    lineHeight: 52,
    fontFamily: mono,
  },
  subtitle: {
    fontSize: 32,
    lineHeight: 44,
    fontWeight: '600',
    fontFamily: mono,
  },
  link: {
    lineHeight: 30,
    fontSize: 14,
    fontFamily: mono,
  },
  linkPrimary: {
    lineHeight: 30,
    fontSize: 14,
    color: '#FFFFFF',
    fontFamily: mono,
    textDecorationLine: 'underline',
  },
  code: {
    fontFamily: mono,
    fontWeight: Platform.select({ android: '700' }) ?? '500',
    fontSize: 12,
  },
});
