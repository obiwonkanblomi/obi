import { LOGO_URI } from '@/assets/logoData';
import { EYE_OPEN_URI, EYE_CLOSED_URI } from '@/assets/eyeData';
import { useRef, useState, useCallback, useEffect } from 'react';
import { View, TouchableOpacity, Animated, ScrollView, PanResponder, Platform } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { useFilter } from '@/contexts/filter-context';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';
import { useNotificationStore } from '@/stores/notifications';
import { API_URL, mediaUri } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { GamesIcon } from '@/components/nav-icons';

function timeAgo(date: string) {
  const seconds = Math.floor(
    (new Date().getTime() - new Date(date).getTime()) / 1000
  );
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function NotifIcon({ type, accent = '#3D8EFF' }: { type: string; accent?: string }) {
  const map: Record<string, { symbol: string; color: string }> = {
    like:           { symbol: '♥', color: '#FFFFFF' },
    comment:        { symbol: '◻', color: '#FFFFFF' },
    follow:         { symbol: '◉', color: '#FFFFFF' },
    crawler_match:  { symbol: '◈', color: '#FFFFFF' },
    dmca:           { symbol: '⊡', color: '#FFFFFF' },
    share:          { symbol: '⇗', color: accent },
    bulletin:       { symbol: '◫', color: accent },
    wifighter_hit:  { symbol: '⚠', color: '#DC2626' },
  };
  const cfg = map[type] || { symbol: '●', color: '#FFFFFF' };
  const isHit = type === 'wifighter_hit';
  return (
    <View style={{
      width: 32, height: 32, borderRadius: 0,
      backgroundColor: isHit ? 'rgba(220,38,38,0.18)' : '#1A1A1A',
      borderWidth: 1,
      borderColor: isHit ? '#DC2626' : '#2A2A2A',
      alignItems: 'center',
      justifyContent: 'center', flexShrink: 0,
    }}>
      <Text style={{ fontSize: 13, color: cfg.color, fontWeight: isHit ? '900' : undefined }}>
        {cfg.symbol}
      </Text>
    </View>
  );
}

export function ObiHeader({ showNotifications = false }: {
  showNotifications?: boolean;
}) {
  useUiLanguage();  // re-render on language flip
  const { user, logout, token } = useAuthStore();
  const {
    unreadCount, notifications, unreadMessages,
    setNotifications, setUnreadCount, markAllRead,
  } = useNotificationStore();

  const { accent } = useAccent();
  const { isFiltered, toggleFilter } = useFilter();
  const [menuOpen, setMenuOpen]       = useState(false);
  const [notifOpen, setNotifOpen]     = useState(false);
  const [postBubble, setPostBubble]   = useState<any>(null);
  const [bubbleLoading, setBubbleLoading] = useState(false);
  const bubbleAnim = useRef(new Animated.Value(600)).current;

  const lastTap        = useRef(0);
  const singleTapTimer = useRef<ReturnType<typeof setTimeout>>();
  const autoCloseTimer = useRef<ReturnType<typeof setTimeout>>();

  const mOpacity = useRef(new Animated.Value(0)).current;
  const mY       = useRef(new Animated.Value(-10)).current;
  const nOpacity = useRef(new Animated.Value(0)).current;
  const nY       = useRef(new Animated.Value(-10)).current;

  const animIn = (o: Animated.Value, y: Animated.Value) =>
    Animated.parallel([
      Animated.timing(o, { toValue: 1, duration: 150, useNativeDriver: true }),
      Animated.timing(y, { toValue: 0, duration: 150, useNativeDriver: true }),
    ]).start();

  const animOut = (o: Animated.Value, y: Animated.Value, cb: () => void) =>
    Animated.parallel([
      Animated.timing(o, { toValue: 0, duration: 100, useNativeDriver: true }),
      Animated.timing(y, { toValue: -10, duration: 100, useNativeDriver: true }),
    ]).start(cb);

  const openMenu  = () => { setMenuOpen(true);  animIn(mOpacity, mY); };
  const closeMenu = () => animOut(mOpacity, mY, () => setMenuOpen(false));

  const scheduleClose = () => {
    if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
    autoCloseTimer.current = setTimeout(closeNotif, 5000);
  };

  const closeNotif = () => {
    if (autoCloseTimer.current) clearTimeout(autoCloseTimer.current);
    animOut(nOpacity, nY, () => setNotifOpen(false));
  };

  const openPostBubble = async (postId: string) => {
    setBubbleLoading(true);
    try {
      const r = await fetch(API_URL + '/api/posts/' + postId + '/single', {
        headers: { Authorization: 'Bearer ' + token },
      });
      const d = await r.json();
      if (r.ok) {
        setPostBubble(d.post);
        Animated.spring(bubbleAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
      }
    } catch {}
    finally { setBubbleLoading(false); }
  };

  const closePostBubble = () => {
    Animated.timing(bubbleAnim, { toValue: 600, duration: 200, useNativeDriver: true }).start(() => {
      setPostBubble(null);
      closeNotif();
    });
  };

  const openNotif = async () => {
    setNotifOpen(true);
    animIn(nOpacity, nY);
    scheduleClose();
    try {
      const res = await fetch(`${API_URL}/api/notifications`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (res.ok && data.notifications?.length > 0) {
        setNotifications(data.notifications);
      }
    } catch (e) {}
    try {
      await fetch(`${API_URL}/api/notifications/read-all`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}` },
      });
      markAllRead();
      setUnreadCount(0);
    } catch (e) {}
  };

  // Pull-down-to-refresh on the header's center area. Tracks the
  // drag offset, snaps back if released early, and hard-reloads the
  // app if the user crosses the threshold. PanResponder for native;
  // direct DOM pointer-event listeners for web (RN Web's
  // PanResponder doesn't consistently claim mouse drags).
  const REFRESH_THRESHOLD = 70;
  const pullY = useRef(new Animated.Value(0)).current;
  const triggered = useRef(false);
  const webPullRef = useRef<any>(null);

  const hardReload = () => {
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      try { window.location.reload(); } catch {}
      return;
    }
    try {
      const { DevSettings } = require('react-native');
      if (DevSettings && typeof DevSettings.reload === 'function') {
        DevSettings.reload();
        return;
      }
    } catch {}
    try {
      const Updates = require('expo-updates');
      if (Updates?.reloadAsync) Updates.reloadAsync().catch(() => {});
    } catch {}
  };

  const settlePull = (dy: number) => {
    if (dy >= REFRESH_THRESHOLD && !triggered.current) {
      triggered.current = true;
      Animated.timing(pullY, { toValue: 16, duration: 80, useNativeDriver: Platform.OS !== 'web' }).start(hardReload);
    } else {
      Animated.spring(pullY, { toValue: 0, useNativeDriver: Platform.OS !== 'web', tension: 80, friction: 9 }).start();
    }
  };

  const movePull = (dy: number) => {
    if (dy <= 0) { pullY.setValue(0); return; }
    // Rubber-band past the threshold so the arming feels tactile.
    const clamped = dy <= REFRESH_THRESHOLD
      ? dy
      : REFRESH_THRESHOLD + (dy - REFRESH_THRESHOLD) * 0.35;
    pullY.setValue(clamped);
  };

  const pullResponder = useRef(
    PanResponder.create({
      onStartShouldSetPanResponder: () => false,
      onMoveShouldSetPanResponder: (_e, g) => g.dy > 6 && Math.abs(g.dy) > Math.abs(g.dx),
      onPanResponderGrant: () => { triggered.current = false; },
      onPanResponderMove: (_e, g) => movePull(g.dy),
      onPanResponderRelease: (_e, g) => settlePull(g.dy),
      onPanResponderTerminate: () => settlePull(0),
    })
  ).current;

  // Web: attach pointer events directly to the underlying DOM node.
  // We don't rely on PanResponder here because RN Web's mouse handling
  // is unreliable for drags that start without a clear scroll target.
  useEffect(() => {
    if (Platform.OS !== 'web') return;
    const el: HTMLElement | null = webPullRef.current;
    if (!el) return;
    let startY: number | null = null;
    let activePointerId: number | null = null;
    const onDown = (e: PointerEvent) => {
      startY = e.clientY;
      activePointerId = e.pointerId;
      triggered.current = false;
      try { el.setPointerCapture(e.pointerId); } catch {}
    };
    const onMove = (e: PointerEvent) => {
      if (startY == null) return;
      movePull(e.clientY - startY);
    };
    const finish = (e: PointerEvent) => {
      if (startY == null) return;
      const dy = e.clientY - startY;
      startY = null;
      if (activePointerId != null) {
        try { el.releasePointerCapture(activePointerId); } catch {}
        activePointerId = null;
      }
      settlePull(dy);
    };
    el.addEventListener('pointerdown', onDown);
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    return () => {
      el.removeEventListener('pointerdown', onDown);
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', finish);
      el.removeEventListener('pointercancel', finish);
    };
  }, []);

  const handleLogoPress = () => {
    const now = Date.now();
    if (now - lastTap.current < 300) {
      if (singleTapTimer.current) clearTimeout(singleTapTimer.current);
      closeMenu();
      router.replace('/(tabs)/feed');
    } else {
      singleTapTimer.current = setTimeout(() => {
        menuOpen ? closeMenu() : openMenu();
      }, 300);
    }
    lastTap.current = now;
  };

  const handleNotifPress = (notif: any) => {
    scheduleClose();
    const username =
      notif.data?.username ||
      notif.body?.match(/@([\w.]+)/)?.[1];
    if (notif.type === 'follow' && username) {
      closeNotif();
      setTimeout(() => router.push(`/user/${username}` as any), 150);
    } else if (notif.type === 'like' || notif.type === 'comment') {
      const postId = notif.data?.postId || notif.data?.post_id;
      closeNotif();
      setTimeout(() => {
        if (postId) router.push(`/post/${postId}` as any);
        else router.replace('/(tabs)/feed');
      }, 150);
    } else if (notif.type === 'share') {
      const postId = notif.data?.post_id;
      if (postId) openPostBubble(postId);
    } else if (notif.type === 'wifighter_hit') {
      const postId = notif.data?.originalPostId;
      if (postId) {
        closeNotif();
        setTimeout(() => router.push(`/wifighter?postId=${postId}` as any), 150);
      }
    } else {
      scheduleClose();
    }
  };

  const MenuItem = ({
    symbol, iconSource, icon, label, sublabel, onPress, danger = false,
  }: {
    // A line-art icon NODE (preferred — matches nav-icons), OR an image
    // source (custom PNG, e.g. WiFighter), OR a unicode glyph. First wins.
    symbol?: string;
    iconSource?: any;
    icon?: any;
    label: string; sublabel?: string;
    onPress: () => void; danger?: boolean;
  }) => (
    <TouchableOpacity
      style={{
        flexDirection: 'row', alignItems: 'center',
        gap: 12, paddingHorizontal: 16, paddingVertical: 12,
        borderBottomWidth: 1, borderBottomColor: '#2A2A2A',
      }}
      onPress={onPress}
    >
      <View style={{
        width: 32, height: 32, backgroundColor: '#1A1A1A',
        borderWidth: 1, borderColor: '#2A2A2A',
        borderRadius: 0, alignItems: 'center', justifyContent: 'center',
        overflow: 'hidden',
      }}>
        {icon ? icon : iconSource ? (
          <Image source={iconSource} style={{ width: 24, height: 24 }} resizeMode="contain" />
        ) : (
          <Text style={{ fontSize: 14, color: danger ? '#f87171' : '#FFFFFF' }}>
            {symbol}
          </Text>
        )}
      </View>
      <View style={{ flex: 1 }}>
        <Text style={{
          fontSize: 14, fontWeight: '500',
          color: danger ? '#f87171' : '#FFFFFF',
        }}>
          {label}
        </Text>
        {sublabel && (
          <Text style={{ fontSize: 11, color: '#444444', marginTop: 2 }}>
            {sublabel}
          </Text>
        )}
      </View>
    </TouchableOpacity>
  );

  return (
    <>
    <View {...({ dataSet: { obiNav: 'true' } } as any)} style={{ zIndex: 50 }}>
      {/* Header bar */}
      <View {...({ dataSet: { obiNav: 'true' } } as any)} style={{
        paddingHorizontal: 16, paddingVertical: 16,
        flexDirection: 'row', alignItems: 'center',
        justifyContent: 'space-between',
        borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
          <TouchableOpacity
            onPress={handleLogoPress}
            activeOpacity={0.7}
          >
            <Image
              source={{ uri: LOGO_URI }}
              style={{ width: 80, height: 32 }}
              resizeMode="contain"
            />
          </TouchableOpacity>
          <TouchableOpacity
            onPress={toggleFilter}
            {...({ dataSet: { obiBubbleOk: 'circle' } } as any)}
            style={{
              width: 28, height: 28,
              alignItems: 'center', justifyContent: 'center',
              borderWidth: 1,
              borderColor: isFiltered ? '#2A2A2A' : '#FF6B35',
              borderRadius: 0,
              backgroundColor: isFiltered ? 'transparent' : 'rgba(255,107,53,0.1)',
              padding: 4,
            }}
          >
            <Image
              source={{ uri: isFiltered ? EYE_CLOSED_URI : EYE_OPEN_URI }}
              style={{ width: 16, height: 16 }}
              resizeMode="contain"
            />
          </TouchableOpacity>
        </View>

        {/* Pull-down zone — drag straight down past the threshold to
            hard-reload the app. Sits in the empty middle of the bar so
            taps still land on logo / eye / messages on either side.
            zIndex keeps it above the row siblings on web. */}
        <View
          ref={webPullRef}
          {...(Platform.OS === 'web' ? {} : pullResponder.panHandlers)}
          style={{
            position: 'absolute',
            top: 0, bottom: 0,
            left: '32%', right: '32%',
            alignItems: 'center', justifyContent: 'center',
            zIndex: 10,
            // @ts-ignore — RN Web only props
            ...(Platform.OS === 'web' ? { cursor: 'ns-resize', touchAction: 'none', userSelect: 'none' } : {}),
          }}
        >
          <Animated.View
            pointerEvents="none"
            style={{
              width: 32, height: 3, backgroundColor: '#3A3A3A',
              transform: [{ translateY: pullY }],
              // Hidden at rest. Fades in only once the user is
              // actively dragging the indicator down.
              opacity: pullY.interpolate({
                inputRange: [0, 1, REFRESH_THRESHOLD],
                outputRange: [0, 0.4, 1],
                extrapolate: 'clamp',
              }),
            }}
          />
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
          <Text style={{ color: '#444444', fontSize: 13 }}>
            @{user?.username}
          </Text>

          {showNotifications && (() => {
            // Red bell specifically when an unread wifighter_hit is
            // pending — that gives the spec'd "red notification on the
            // site icon" so the creator immediately sees there's theft
            // to act on. Other unread types fall back to the user's
            // accent color.
            const hasUnreadHit = notifications.some(n => !n.read && n.type === 'wifighter_hit');
            const bellColor = hasUnreadHit ? '#DC2626'
              : unreadCount > 0 ? accent
              : '#555555';
            return (
              <TouchableOpacity
                style={{ width: 32, height: 32,
                  alignItems: 'center', justifyContent: 'center' }}
                onPress={() => notifOpen ? closeNotif() : openNotif()}
              >
                <Text style={{ fontSize: 15, color: bellColor }}>
                  {unreadCount > 0 ? '◉' : '◎'}
                </Text>
              </TouchableOpacity>
            );
          })()}

          <TouchableOpacity
            onPress={() => router.push('/messages' as any)}
            style={{ position: 'relative' }}
          >
            <View
              {...({ dataSet: { obiBubbleOk: 'circle' } } as any)}
              style={{
                backgroundColor: '#141414', borderWidth: 1,
                borderColor: '#2A2A2A', borderRadius: 0,
                paddingHorizontal: 12, paddingVertical: 6,
                flexDirection: 'row', alignItems: 'center', gap: 6,
              }}
            >
              <Text style={{ fontSize: 12, color: '#FFFFFF' }}>✉</Text>
              <Text style={{
                fontSize: 11, color: '#888888',
                fontWeight: '600', letterSpacing: 0.3,
              }}>MSG</Text>
            </View>
            {unreadMessages > 0 && (
              <View
                {...({ dataSet: { obiBubbleOk: 'circle' } } as any)}
                style={{
                  position: 'absolute', top: -4, right: -4,
                  minWidth: 16, height: 16,
                  backgroundColor: '#FFFFFF', borderRadius: 0,
                  alignItems: 'center', justifyContent: 'center',
                  paddingHorizontal: 4,
                }}
              >
                <Text style={{
                  fontSize: 9, color: '#000000', fontWeight: '700',
                }}>
                  {unreadMessages > 9 ? '9+' : unreadMessages}
                </Text>
              </View>
            )}
          </TouchableOpacity>
        </View>
      </View>

      {/* Notification dropdown */}
      {notifOpen && (
        <>
          <TouchableOpacity
            style={{
              position: 'absolute', top: 60,
              bottom: -2000, left: -1000, right: -1000, zIndex: 40,
            }}
            onPress={closeNotif}
            activeOpacity={1}
          />
          <Animated.View style={{
            opacity: nOpacity,
            transform: [{ translateY: nY }],
            position: 'absolute', top: 60, right: 16,
            zIndex: 50, width: 300,
            shadowColor: '#000', shadowOpacity: 0.6,
            shadowRadius: 24, shadowOffset: { width: 0, height: 8 },
          }}>
            <TouchableOpacity activeOpacity={1} onPress={scheduleClose} onScrollCapture={scheduleClose}>
              <View style={{
                backgroundColor: '#141414', borderWidth: 1,
                borderColor: '#2A2A2A', borderRadius: 0, overflow: 'hidden',
              }}>
                <View style={{
                  flexDirection: 'row', alignItems: 'center',
                  justifyContent: 'space-between',
                  paddingHorizontal: 16, paddingVertical: 12,
                  borderBottomWidth: 1, borderBottomColor: '#2A2A2A',
                }}>
                  <Text style={{
                    color: '#FFFFFF', fontWeight: '700', fontSize: 14,
                  }}>
                    Notifications
                  </Text>
                  <View style={{
                    flexDirection: 'row', alignItems: 'center', gap: 4,
                  }}>
                    <View style={{
                      width: 6, height: 6, borderRadius: 0,
                      backgroundColor: '#FFFFFF',
                    }} />
                    <Text style={{ color: '#444444', fontSize: 11 }}>
                      closes in 3s
                    </Text>
                  </View>
                </View>

                {notifications.length === 0 ? (
                  <View style={{
                    paddingHorizontal: 16, paddingVertical: 24,
                    alignItems: 'center', gap: 8,
                  }}>
                    <Text style={{ fontSize: 20, color: '#555555' }}>◎</Text>
                    <Text style={{ color: '#666666', fontSize: 13 }}>
                      No notifications yet
                    </Text>
                  </View>
                ) : (
                  <ScrollView style={{ maxHeight: 320 }} onScroll={scheduleClose} scrollEventThrottle={100}>
                    {notifications.slice(0, 10).map(notif => {
                      const isHit = notif.type === 'wifighter_hit';
                      return (
                      <TouchableOpacity
                        key={notif.id}
                        style={{
                          flexDirection: 'row', alignItems: 'flex-start',
                          gap: 10, paddingHorizontal: 16, paddingVertical: 12,
                          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
                          borderLeftWidth: isHit ? 4 : 0,
                          borderLeftColor: isHit ? '#DC2626' : 'transparent',
                          backgroundColor: !notif.read ? '#1A1A1A' : 'transparent',
                        }}
                        onPress={() => { scheduleClose(); handleNotifPress(notif); }}
                        activeOpacity={0.7}
                      >
                        <NotifIcon type={notif.type} accent={accent} />
                        <View style={{ flex: 1 }}>
                          <Text style={{
                            color: isHit ? '#DC2626' : '#FFFFFF', fontSize: 12,
                            fontWeight: isHit ? '900' : '600', lineHeight: 16,
                            letterSpacing: isHit ? 1.5 : undefined,
                          }}>
                            {notif.title}
                          </Text>
                          {notif.body && (
                            <Text style={{
                              color: '#666666', fontSize: 12,
                              marginTop: 2, lineHeight: 16,
                            }} numberOfLines={2}>
                              {notif.body}
                            </Text>
                          )}
                          <Text style={{
                            color: '#444444', fontSize: 11, marginTop: 4,
                          }}>
                            {timeAgo(notif.created_at)}
                          </Text>
                        </View>
                        {!notif.read && (
                          <View style={{
                            width: 6, height: 6, borderRadius: 0,
                            backgroundColor: '#FFFFFF', marginTop: 4,
                            flexShrink: 0,
                          }} />
                        )}
                      </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>
            </TouchableOpacity>
          </Animated.View>
        </>
      )}

      {/* OBI menu dropdown */}
      {menuOpen && (
        <>
          <TouchableOpacity
            style={{
              position: 'absolute', top: 60,
              bottom: -2000, left: -1000, right: -1000, zIndex: 40,
            }}
            onPress={closeMenu}
            activeOpacity={1}
          />
          <Animated.View style={{
            opacity: mOpacity,
            transform: [{ translateY: mY }],
            position: 'absolute', top: 60, left: 16,
            zIndex: 50, minWidth: 220,
            shadowColor: '#000', shadowOpacity: 0.6,
            shadowRadius: 24, shadowOffset: { width: 0, height: 8 },
          }}>
            <View style={{
              backgroundColor: '#141414', borderWidth: 1,
              borderColor: '#2A2A2A', borderRadius: 0, overflow: 'hidden',
            }}>
              <View style={{
                paddingHorizontal: 16, paddingVertical: 12,
                borderBottomWidth: 1, borderBottomColor: '#2A2A2A',
              }}>
                <Text style={{
                  color: '#FFFFFF', fontWeight: '700', fontSize: 14,
                }}>
                  @{user?.username}
                </Text>
                <Text style={{ color: '#888888', fontSize: 12, marginTop: 2 }}>
                  {user?.obiEmail}
                </Text>
              </View>

              <MenuItem
                symbol="▤"
                label={autoTranslateEn('Digital Data Card')}
                sublabel={autoTranslateEn('Your content & certificates')}
                onPress={() => { closeMenu(); router.push('/data-card' as any); }}
              />
              <MenuItem
                icon={<GamesIcon color="#FFFFFF" size={18} />}
                label={autoTranslateEn('Games')}
                onPress={() => { closeMenu(); router.push('/games' as any); }}
              />
              <MenuItem
                iconSource={require('../../assets/WiFighter_Icon.png')}
                label={autoTranslateEn('WiFighter')}
                onPress={() => { closeMenu(); router.push('/wifighter' as any); }}
              />
              {user?.is_admin && (
                <MenuItem
                  symbol="🧪"
                  label={autoTranslateEn('Test Site')}
                  sublabel={autoTranslateEn('Staging environment')}
                  onPress={() => { closeMenu(); if (typeof window !== 'undefined') window.open('https://test.obi.lat', '_blank'); }}
                />
              )}
              {user?.is_admin && (
                <MenuItem
                  symbol="⚗"
                  label={autoTranslateEn('Lab')}
                  sublabel={autoTranslateEn('Models & Adam')}
                  onPress={() => { closeMenu(); router.push('/lab' as any); }}
                />
              )}
              <MenuItem
                symbol="⚙"
                label={autoTranslateEn('Settings')}
                onPress={() => { closeMenu(); router.push('/settings' as any); }}
              />
              <View style={{ borderTopWidth: 1, borderTopColor: '#2A2A2A' }}>
                <MenuItem
                  symbol="⊳"
                  label={autoTranslateEn('Sign Out')}
                  danger
                  onPress={() => { closeMenu(); logout(); }}
                />
              </View>
            </View>
          </Animated.View>
        </>
      )}
    </View>
      {(postBubble || bubbleLoading) && (
        <View style={{ position: 'absolute' as any, top: 0, left: 0, right: 0, bottom: 0, zIndex: 999 }}>
          <TouchableOpacity
            style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
            onPress={closePostBubble} activeOpacity={1}
          />
          <Animated.View style={{
            position: 'absolute', left: 0, right: 0, bottom: 0,
            height: '85%', backgroundColor: '#0A0A0A',
            borderTopWidth: 1, borderTopColor: '#2A2A2A',
            transform: [{ translateY: bubbleAnim }],
          }}>
            <View style={{ alignItems: 'center', paddingVertical: 12 }}>
              <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
            </View>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 8 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>Shared post</Text>
              <TouchableOpacity onPress={closePostBubble}>
                <Text style={{ color: '#666666', fontSize: 20 }}>✕</Text>
              </TouchableOpacity>
            </View>
            {bubbleLoading ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <Text style={{ color: '#555555', fontSize: 14 }}>Loading...</Text>
              </View>
            ) : postBubble ? (
              <ScrollView style={{ flex: 1 }}>
                <View style={{ borderTopWidth: 1, borderTopColor: '#1A1A1A' }}>
                  <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{postBubble.username}</Text>
                    <Text style={{ color: '#444444', fontSize: 12 }}>{postBubble.created_at ? new Date(postBubble.created_at).toLocaleDateString() : ''}</Text>
                  </View>
                  {postBubble.caption ? (
                    <Text style={{ color: '#FFFFFF', fontSize: 15, lineHeight: 22, paddingHorizontal: 16, paddingBottom: 16 }}>{postBubble.caption}</Text>
                  ) : null}
                  {postBubble.media_url && postBubble.media_type === 'image' && (
                    <View style={{ marginHorizontal: 16, marginBottom: 16, aspectRatio: 1, overflow: 'hidden', backgroundColor: '#141414' }}>
                      <Image source={{ uri: mediaUri(postBubble.media_url) }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
                    </View>
                  )}
                  {postBubble.media_url && postBubble.media_type === 'video' && typeof window !== 'undefined' && (
                    <View style={{ marginHorizontal: 16, marginBottom: 16, aspectRatio: 16/9, backgroundColor: '#0A0A0A', overflow: 'hidden' }}>
                      <video src={mediaUri(postBubble.media_url)} style={{ width: '100%', height: '100%', objectFit: 'contain' }} controls playsInline />
                    </View>
                  )}
                </View>
              </ScrollView>
            ) : null}
          </Animated.View>
        </View>
      )}
    </>
  );
}
