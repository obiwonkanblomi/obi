import { useAccent } from '@/contexts/accent-context';
import { View, ActivityIndicator } from 'react-native';

export default function Index() {
  const { accent } = useAccent();
  return (
    <View className="flex-1 bg-[#0A0A0A] items-center justify-center">
      <ActivityIndicator color={accent} size="large" />
    </View>
  );
}
