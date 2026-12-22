import { useState, useEffect, useRef } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Animated } from 'react-native';
import { Text } from '@/components/translatable-text';
import Svg, { Rect, Circle, Line } from 'react-native-svg';
import { PostCard } from '@/components/PostCard';
import type { Post } from '@/components/PostCard';
import { API_URL } from '@/config';

export function BulletinIcon({ color = '#FFFFFF', size = 22 }: { color?: string; size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 24 24" fill="none" strokeWidth={1.5} strokeLinecap="round" strokeLinejoin="round">
      <Rect x={2} y={5} width={20} height={16} stroke={color} />
      <Line x1={2} y1={9} x2={22} y2={9} stroke={color} />
      <Circle cx={7} cy={7} r={1.5} fill={color} />
      <Circle cx={17} cy={7} r={1.5} fill={color} />
      <Line x1={6} y1={13} x2={18} y2={13} stroke={color} />
      <Line x1={6} y1={17} x2={14} y2={17} stroke={color} />
    </Svg>
  );
}

interface BulletinSheetProps {
  visible: boolean;
  onClose: () => void;
  username: string;
  currentUsername: string;
  token: string;
}

export function BulletinSheet({ visible, onClose, username, currentUsername, token }: BulletinSheetProps) {
  const [posts, setPosts]     = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const slideAnim             = useRef(new Animated.Value(700)).current;

  useEffect(() => {
    if (!visible) return;
    Animated.spring(slideAnim, { toValue: 0, useNativeDriver: true, tension: 65, friction: 11 }).start();
    setLoading(true);
    // Logged-out viewers (no token) read the public bulletin endpoint, which
    // returns only PUBLIC pins for a public account. Signed-in viewers use the
    // authed endpoint (also sees obi_only / their own followers pins).
    const url = token
      ? `${API_URL}/api/bulletin/${username}`
      : `${API_URL}/api/bulletin/public/${username}`;
    fetch(url, token ? { headers: { Authorization: `Bearer ${token}` } } : {})
      .then(r => r.json())
      .then(d => setPosts(d.posts || []))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [visible, username]);

  const handleClose = () => {
    Animated.timing(slideAnim, { toValue: 700, duration: 200, useNativeDriver: true }).start(() => onClose());
  };

  const handleDelete = (id: string) => {
    setPosts(prev => prev.filter(p => p.id !== id));
  };

  if (!visible) return null;

  return (
    <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, zIndex: 200 }}>
      <TouchableOpacity
        style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)' }}
        onPress={handleClose} activeOpacity={1}
      />
      <Animated.View style={{
        position: 'absolute', left: 0, right: 0, bottom: 0,
        height: '80%', backgroundColor: '#0A0A0A',
        borderTopWidth: 1, borderTopColor: '#2A2A2A',
        transform: [{ translateY: slideAnim }],
      }}>
        <View style={{ alignItems: 'center', paddingVertical: 12 }}>
          <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A' }} />
        </View>

        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, marginBottom: 4 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
            <BulletinIcon color="#FFFFFF" size={18} />
            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 15 }}>
              {username === currentUsername ? 'My Bulletin' : `@${username}'s Bulletin`}
            </Text>
          </View>
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
            {username === currentUsername && (
              <Text style={{ color: '#444444', fontSize: 11 }}>{posts.length}/3 pinned</Text>
            )}
            <TouchableOpacity onPress={handleClose}>
              <Text style={{ color: '#666666', fontSize: 20 }}>✕</Text>
            </TouchableOpacity>
          </View>
        </View>

        {username === currentUsername && (
          <Text style={{ color: '#444444', fontSize: 11, paddingHorizontal: 16, marginBottom: 12 }}>
            Pin up to 3 posts — yours or anyone's public content
          </Text>
        )}

        {loading ? (
          <ActivityIndicator color="#FFFFFF" style={{ marginTop: 40 }} />
        ) : posts.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 12 }}>
            <BulletinIcon color="#333333" size={40} />
            <Text style={{ color: '#444444', fontSize: 14, textAlign: 'center', lineHeight: 22 }}>
              {username === currentUsername
                ? 'Nothing pinned yet.\nTap ··· on any post and select Pin to Bulletin.'
                : `@${username} hasn't pinned anything yet.`}
            </Text>
          </View>
        ) : (
          <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            {posts.map(post => (
              <PostCard
                key={post.id}
                post={post}
                currentUsername={currentUsername}
                onDelete={handleDelete}
              />
            ))}
            <View style={{ height: 40 }} />
          </ScrollView>
        )}
      </Animated.View>
    </View>
  );
}
