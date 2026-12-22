// Drop-in replacement for react-native's <Text>. Translates any
// literal English string child against the i18n bundle on render,
// and re-renders automatically when the user flips their language.
// Anything dynamic (composed children, interpolated strings, JSX)
// passes through unchanged.

import { Text as RNText, type TextProps } from 'react-native';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';

export function Text(props: TextProps) {
  // Subscribe so a language flip re-renders this Text. Cheap — just
  // registers a listener on a module-level Set.
  useUiLanguage();
  const { children, ...rest } = props;
  if (typeof children === 'string') {
    return <RNText {...rest}>{autoTranslateEn(children)}</RNText>;
  }
  if (Array.isArray(children)) {
    // Composite children: only translate string slots; pass elements
    // through unchanged so nested Texts still get their own pass.
    const mapped = children.map((c, i) =>
      typeof c === 'string' ? autoTranslateEn(c) : c
    );
    return <RNText {...rest}>{mapped}</RNText>;
  }
  return <RNText {...rest}>{children}</RNText>;
}
