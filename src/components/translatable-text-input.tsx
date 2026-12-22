// Drop-in TextInput that auto-translates its placeholder text against
// the i18n bundle. Most TextInputs across the app have static English
// placeholders ("Search people…", "Type a message…") that the global
// Text patch can't reach — placeholder is a prop, not a child.
//
// Behavior: if placeholder is a literal English string in the bundle,
// swap it on the way through. Re-renders on language flips via
// useUiLanguage().

import { TextInput as RNTextInput, type TextInputProps } from 'react-native';
import { forwardRef } from 'react';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';

export const TextInput = forwardRef<RNTextInput, TextInputProps>(function TextInput(
  props,
  ref,
) {
  useUiLanguage();
  const { placeholder, keyboardAppearance, ...rest } = props;
  const translated = typeof placeholder === 'string' ? autoTranslateEn(placeholder) : placeholder;
  // Default the iOS keyboard to its dark variant (black bg / white
  // keys) to match Obi's dark theme. Caller can still override by
  // passing keyboardAppearance="light" explicitly.
  return (
    <RNTextInput
      ref={ref}
      placeholder={translated}
      keyboardAppearance={keyboardAppearance ?? 'dark'}
      {...rest}
    />
  );
});
