import { View, TouchableOpacity } from 'react-native';
import { router, usePathname } from 'expo-router';
import { StreetIcon, ExploreIcon, CreateIcon, ChannelsIcon, ProfileIcon, IconNotifDot } from '@/components/nav-icons';
import { useAccent } from '@/contexts/accent-context';
import { useActivityStore } from '@/stores/activity';

function TabDot({ focused }: { focused: boolean }) {
  const { accent } = useAccent();
  if (!focused) return null;
  return <View style={{ width: 4, height: 4, backgroundColor: accent, marginTop: 3 }} />;
}

export function BottomTabBar() {
  const pathname = usePathname();
  // Same new-activity dots the real tab bar shows (this mirror renders on
  // non-tab screens like /post/:id).
  const streetDot = useActivityStore(s => s.streetMain || s.streetPrivate);
  const channelsDot = useActivityStore(s => s.channelUsers.length > 0);
  const dotFor = (name: string) =>
    name === 'feed' ? streetDot : name === 'video' ? channelsDot : false;
  const tabs = [
    { name: 'feed',    route: '/(tabs)/feed',    Icon: StreetIcon },
    { name: 'explore', route: '/(tabs)/explore',  Icon: ExploreIcon },
    { name: 'create',  route: '/(tabs)/create',   Icon: CreateIcon,   noFocus: true },
    { name: 'video',   route: '/(tabs)/video',    Icon: ChannelsIcon },
    { name: 'profile', route: '/(tabs)/profile',  Icon: ProfileIcon },
  ];
  return (
    <View {...({ dataSet: { obiNav: 'true' } } as any)} style={{ backgroundColor: '#0A0A0A', borderTopColor: '#2A2A2A', borderTopWidth: 1, height: 64, paddingBottom: 8, paddingTop: 8, flexDirection: 'row', alignItems: 'center' }}>
      {tabs.map(({ name, route, Icon, noFocus }) => (
        <TouchableOpacity key={name} style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }} onPress={() => router.replace(route as any)}>
          {noFocus ? (
            <Icon focused={false} />
          ) : (
            <View style={{ alignItems: 'center' }}>
              <View>
                <Icon focused={pathname.includes(name)} />
                <IconNotifDot show={dotFor(name)} />
              </View>
              <TabDot focused={pathname.includes(name)} />
            </View>
          )}
        </TouchableOpacity>
      ))}
    </View>
  );
}
