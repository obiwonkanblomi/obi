import { View, Platform } from 'react-native';

export function Container({
  children,
  style,
}: {
  children: React.ReactNode;
  style?: any;
}) {
  return (
    <View
      style={[
        { width: '100%', flex: 1 },
        Platform.OS === 'web' && {
          maxWidth: 620,
          alignSelf: 'center',
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}
