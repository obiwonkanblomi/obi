import { View } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { ObiHeader } from '@/components/obi-header';

export default function Notifications() {
  return (
    <SafeAreaView className="flex-1 bg-[#0A0A0A]">
      <ObiHeader />
      <View className="flex-1 items-center justify-center">
        <Text className="text-[#666666] text-sm">No notifications yet</Text>
      </View>
    </SafeAreaView>
  );
}
