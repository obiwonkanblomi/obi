import { useCallback, useState } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';
import { Container } from '@/components/container';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { API_URL } from '@/config';
import { useFilter } from '@/contexts/filter-context';
import { useAccent } from '@/contexts/accent-context';
import { filterText } from '@/hooks/use-filtered-text';

// Every WiFighter notification (hit, takedown, admin scanner
// decision, thief appeal, plus any future wifighter_* type) gets
// the red treatment so the user can't miss them in a busy
// notifications list. startsWith() over an explicit allowlist so
// new types don't have to be added in two places.
function isWiFighterType(type: string) {
  return type.startsWith('wifighter');
}

function NotificationIcon({ type }: { type: string }) {
  const icons: Record<string, string> = {
    like: '♥',
    comment: '💬',
    follow: '👤',
    follow_request: '👤',
    follow_request_approved: '✓',
    crawler_match: '🔍',
    dmca: '⚖️',
    wifighter:          '⚠',
    wifighter_hit:      '⚠',
    wifighter_takedown: '⛔',
    wifighter_appeal:   '⚖️',
  };
  const isHit = isWiFighterType(type);
  return (
    <View
      className="w-10 h-10 rounded-full border items-center justify-center"
      style={isHit
        ? { backgroundColor: 'rgba(220,38,38,0.18)', borderColor: '#DC2626' }
        : { backgroundColor: '#141414', borderColor: '#2A2A2A' }}
    >
      <Text style={{ fontSize: type === 'like' ? 14 : 16, color: isHit ? '#DC2626' : undefined, fontWeight: isHit ? '900' : undefined }}>
        {icons[type] || '🔔'}
      </Text>
    </View>
  );
}

function timeAgo(date: string) {
  const seconds = Math.floor(
    (new Date().getTime() - new Date(date).getTime()) / 1000
  );
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export default function Notifications() {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const { isFiltered } = useFilter();
  const {
    notifications,
    setNotifications,
    setUnreadCount,
    markAllRead,
  } = useNotificationStore();
  // Tracks in-flight Accept/Decline calls per requester so the buttons
  // can spinner and disable themselves while the round trip happens.
  const [reqBusy, setReqBusy] = useState<Record<string, 'approve' | 'reject' | null>>({});
  // Locally hidden requester IDs (acted on this session) so we can drop
  // the row immediately without waiting for the next /notifications fetch.
  const [hiddenRequesters, setHiddenRequesters] = useState<Record<string, true>>({});

  const handleFollowRequest = async (requesterId: string, action: 'approve' | 'reject') => {
    if (!requesterId) return;
    setReqBusy(prev => ({ ...prev, [requesterId]: action }));
    try {
      const r = await fetch(
        `${API_URL}/api/users/me/follow-requests/${requesterId}/${action}`,
        { method: 'POST', headers: { Authorization: `Bearer ${token}` } }
      );
      if (r.ok) {
        setHiddenRequesters(prev => ({ ...prev, [requesterId]: true }));
      }
    } catch (e) { console.error('Follow request action error:', e); }
    finally {
      setReqBusy(prev => ({ ...prev, [requesterId]: null }));
    }
  };

  useFocusEffect(
    useCallback(() => {
      const loadThenRead = async () => {
        try {
          const response = await fetch(
            `${API_URL}/api/notifications`,
            { headers: { Authorization: `Bearer ${token}` } }
          );
          const data = await response.json();
          if (response.ok) {
            setNotifications(data.notifications);
          }
        } catch (error) {
          console.error('Load notifications error:', error);
        }

        try {
          await fetch(`${API_URL}/api/notifications/read-all`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${token}` },
          });
          markAllRead();
          setUnreadCount(0);
        } catch (error) {
          console.error('Mark read error:', error);
        }
      };

      loadThenRead();
    }, [token])
  );

  return (
    <SafeAreaView className="flex-1 bg-[#0A0A0A]">
      <Container>
        <View className="px-4 py-4 flex-row items-center
          justify-between border-b border-[#1A1A1A]">
          <View className="flex-row items-center gap-3">
            <TouchableOpacity
              className="w-8 h-8 items-center justify-center"
              onPress={() => router.back()}
            >
              <Text className="text-white text-xl">←</Text>
            </TouchableOpacity>
            <Text className="text-white font-bold text-lg">
              Notifications
            </Text>
          </View>
        </View>

        {notifications.length === 0 ? (
          <View className="flex-1 items-center justify-center
            px-8 gap-3">
            <Text style={{ fontSize: 36 }}>🔔</Text>
            <Text className="text-white font-semibold text-base">
              You're all caught up
            </Text>
            <Text className="text-[#444444] text-sm text-center
              leading-5">
              Notifications appear here when someone likes or
              comments on your posts, follows you, or when the
              crawler detects unauthorized use of your content.
            </Text>
          </View>
        ) : (
          <FlatList
            data={notifications}
            keyExtractor={item => item.id}
            renderItem={({ item }) => {
              const isRequest = item.type === 'follow_request';
              const isWiFighter = isWiFighterType(item.type);
              const isHit = item.type === 'wifighter_hit';
              const isTakedown = item.type === 'wifighter_takedown';
              const requesterId: string | undefined = item.data?.userId;
              const hidden = isRequest && requesterId && hiddenRequesters[requesterId];
              if (hidden) return null;
              const busy = isRequest && requesterId ? reqBusy[requesterId] : null;
              // Only the two user-facing WiFighter types route somewhere
              // useful. Admin-side wifighter / wifighter_appeal don't
              // open a screen — they're informational — so they stay
              // non-tappable. They still get the red styling below.
              const postId = item.data?.postId || item.data?.post_id;
              const actor = item.data?.username || item.body?.match(/@([\w.]+)/)?.[1];
              const opensPost = (item.type === 'like' || item.type === 'comment') && postId;
              const opensProfile = item.type === 'follow' && actor;
              const tappable = isHit || isTakedown || opensPost || opensProfile;
              const RowComp: any = tappable ? TouchableOpacity : View;
              const navTarget = isTakedown
                ? `/wifighter-notice?postId=${item.data?.matchedPostId}`
                : isHit
                  ? `/wifighter?postId=${item.data?.originalPostId}`
                  : opensPost
                    ? `/post/${postId}`
                    : `/user/${actor}`;
              const rowProps: any = tappable ? {
                onPress: () => router.push(navTarget as any),
                activeOpacity: 0.7,
              } : {};
              return (
                <RowComp
                  {...rowProps}
                  className={`flex-row items-start gap-3 px-4
                    py-4 border-b border-[#1A1A1A]
                    ${!item.read ? 'bg-[#141414]' : ''}`}
                  style={isWiFighter ? { borderLeftWidth: 4, borderLeftColor: '#DC2626' } : undefined}
                >
                  <NotificationIcon type={item.type} />
                  <View className="flex-1">
                    <Text
                      className="text-white font-semibold text-sm"
                      style={isWiFighter ? { color: '#DC2626', fontSize: 13, letterSpacing: 1.5, fontWeight: '900' } : undefined}
                    >
                      {item.title}
                    </Text>
                    {item.body && (
                      <Text className="text-[#666666] text-sm mt-0.5
                        leading-5">
                        {isFiltered ? filterText(item.body) : item.body}
                      </Text>
                    )}
                    <Text className="text-[#444444] text-xs mt-1">
                      {timeAgo(item.created_at)}
                    </Text>
                    {isRequest && requesterId && (
                      <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                        <TouchableOpacity
                          onPress={() => handleFollowRequest(requesterId, 'approve')}
                          disabled={!!busy}
                          style={{
                            paddingHorizontal: 14, paddingVertical: 8,
                            backgroundColor: '#FFFFFF', borderWidth: 1, borderColor: '#FFFFFF',
                            opacity: busy ? 0.6 : 1,
                          }}
                        >
                          {busy === 'approve'
                            ? <ActivityIndicator size="small" color="#0A0A0A" />
                            : <Text style={{ color: '#0A0A0A', fontSize: 13, fontWeight: '700' }}>Accept</Text>}
                        </TouchableOpacity>
                        <TouchableOpacity
                          onPress={() => handleFollowRequest(requesterId, 'reject')}
                          disabled={!!busy}
                          style={{
                            paddingHorizontal: 14, paddingVertical: 8,
                            backgroundColor: 'transparent', borderWidth: 1, borderColor: '#2A2A2A',
                            opacity: busy ? 0.6 : 1,
                          }}
                        >
                          {busy === 'reject'
                            ? <ActivityIndicator size="small" color="#888" />
                            : <Text style={{ color: '#888888', fontSize: 13, fontWeight: '600' }}>Decline</Text>}
                        </TouchableOpacity>
                      </View>
                    )}
                  </View>
                  {!item.read && (
                    <View className="w-2 h-2 rounded-full mt-1.5" style={{ backgroundColor: accent }} />
                  )}
                </RowComp>
              );
            }}
          />
        )}
      </Container>
    </SafeAreaView>
  );
}
