import { useState, useCallback } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { useFocusEffect, router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { ObiHeader } from '@/components/obi-header';
import { Container } from '@/components/container';
import { API_URL, mediaUri } from '@/config';
import { autoTranslateEn, useUiLanguage } from '@/lib/i18n';
import { useAccent } from '@/contexts/accent-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { playClick } from '@/services/click-sound';

interface ObiUser {
  id: string;
  username: string;
  display_name: string | null;
  avatar_url: string | null;
  bio: string | null;
  post_count: number;
  follower_count: number;
  is_following: boolean;
}

function UserCard({
  user,
  onFollowToggle,
}: {
  user: ObiUser;
  onFollowToggle: (username: string, following: boolean) => void;
}) {
  const [loading, setLoading] = useState(false);
  const { token } = useAuthStore();
  const { isFiltered } = useFilter();
  const { accent } = useAccent();

  const avatarUrl = mediaUri(user.avatar_url) ?? null;

  const handleFollow = async () => {
    setLoading(true);
    try {
      const method = user.is_following ? 'DELETE' : 'POST';
      const response = await fetch(`${API_URL}/api/follows/${user.username}`, {
        method,
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) { onFollowToggle(user.username, !user.is_following); playClick(); }
    } catch (error) {
      console.error('Follow error:', error);
    } finally {
      setLoading(false);
    }
  };

  return (
    <TouchableOpacity
      style={{
        flexDirection: 'row', alignItems: 'center',
        paddingHorizontal: 16, paddingVertical: 12,
        borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
      }}
      onPress={() => router.push(`/user/${user.username}`)}
    >
      <View style={{
        width: 44, height: 44, borderRadius: 0,
        backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
        alignItems: 'center', justifyContent: 'center',
        overflow: 'hidden', marginRight: 12,
      }}>
        {avatarUrl ? (
          <Image source={{ uri: avatarUrl }} style={{ width: 44, height: 44 }} resizeMode="cover" />
        ) : (
          <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>
            {user.username[0].toUpperCase()}
          </Text>
        )}
      </View>

      <View style={{ flex: 1 }}>
        <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>
          {user.display_name || `@${user.username}`}
        </Text>
        {user.display_name && (
          <Text style={{ color: '#666666', fontSize: 12 }}>@{user.username}</Text>
        )}
        {user.bio && (
          <Text style={{ color: '#666666', fontSize: 12, marginTop: 2 }} numberOfLines={1}>
            {isFiltered ? filterText(user.bio) : user.bio}
          </Text>
        )}
        <View style={{ flexDirection: 'row', gap: 12, marginTop: 4 }}>
          <Text style={{ color: '#444444', fontSize: 12 }}>{user.follower_count} {autoTranslateEn('followers')}</Text>
          <Text style={{ color: '#444444', fontSize: 12 }}>{user.post_count} {autoTranslateEn('posts')}</Text>
        </View>
      </View>

      <TouchableOpacity
        style={{
          paddingHorizontal: 16, paddingVertical: 8,
          borderRadius: 0, borderWidth: 1, marginLeft: 12,
          borderColor: user.is_following ? '#2A2A2A' : accent,
          backgroundColor: user.is_following ? 'transparent' : accent,
        }}
        onPress={(e) => { e.stopPropagation(); handleFollow(); }}
        disabled={loading}
      >
        {loading ? (
          <ActivityIndicator size="small" color={user.is_following ? '#666' : '#000'} />
        ) : (
          <Text style={{
            fontSize: 13, fontWeight: '600',
            color: user.is_following ? '#666666' : '#FFFFFF',
          }}>
            {user.is_following ? 'Following' : 'Follow'}
          </Text>
        )}
      </TouchableOpacity>
    </TouchableOpacity>
  );
}

export default function Explore() {
  useUiLanguage();
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const [search, setSearch]               = useState('');
  const [users, setUsers]                 = useState<ObiUser[]>([]);
  const [suggested, setSuggested]         = useState<ObiUser[]>([]);
  const [loading, setLoading]             = useState(false);
  const [loadingSuggested, setLoadingSuggested] = useState(true);
  const [searched, setSearched]           = useState(false);

  const loadSuggested = useCallback(async () => {
    setLoadingSuggested(true);
    try {
      const response = await fetch(`${API_URL}/api/users/suggested`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (response.ok) setSuggested(data.users);
    } catch (error) {
      console.error('Suggested error:', error);
    } finally {
      setLoadingSuggested(false);
    }
  }, [token]);

  useFocusEffect(
    useCallback(() => {
      setSearch(''); setUsers([]); setSearched(false);
      loadSuggested();
    }, [loadSuggested])
  );

  const handleSearch = async (text: string) => {
    setSearch(text);
    if (text.trim().length < 2) { setUsers([]); setSearched(false); return; }
    setLoading(true);
    setSearched(true);
    try {
      const response = await fetch(
        `${API_URL}/api/users/search?q=${encodeURIComponent(text)}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      const data = await response.json();
      if (response.ok) setUsers(data.users);
    } catch (error) {
      console.error('Search error:', error);
    } finally {
      setLoading(false);
    }
  };

  const handleFollowToggle = (username: string, nowFollowing: boolean, list: 'search' | 'suggested') => {
    const update = (u: ObiUser) =>
      u.username === username
        ? { ...u, is_following: nowFollowing, follower_count: u.follower_count + (nowFollowing ? 1 : -1) }
        : u;
    if (list === 'search') setUsers(prev => prev.map(update));
    else setSuggested(prev => prev.map(update));
  };

  const displayUsers = searched ? users : suggested;
  const listLoading  = searched ? loading : loadingSuggested;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <ObiHeader />

        <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <View style={{
            backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
            borderRadius: 0, flexDirection: 'row', alignItems: 'center',
            paddingHorizontal: 12, gap: 8,
          }}>
            <Text style={{ color: '#444444' }}>🔍</Text>
            <TextInput
              style={{ flex: 1, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
              placeholder="Search people..."
              placeholderTextColor="#444444"
              value={search}
              onChangeText={handleSearch}
              autoCapitalize="none"
              autoCorrect={false}
            />
            {search.length > 0 && (
              <TouchableOpacity onPress={() => { setSearch(''); setUsers([]); setSearched(false); }}>
                <Text style={{ color: '#666666', fontSize: 14 }}>✕</Text>
              </TouchableOpacity>
            )}
          </View>
        </View>

        {!searched && (
          <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
            <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
              Suggested People
            </Text>
          </View>
        )}

        {listLoading ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        ) : displayUsers.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600' }}>
              {searched ? 'No users found' : 'No suggestions yet'}
            </Text>
            <Text style={{ color: '#444444', fontSize: 14, marginTop: 8, textAlign: 'center' }}>
              {searched ? 'Try a different search term.' : 'More people will appear as Obi grows.'}
            </Text>
          </View>
        ) : (
          <FlatList
            data={displayUsers}
            keyExtractor={item => item.id}
            renderItem={({ item }) => (
              <UserCard
                user={item}
                onFollowToggle={(username, following) =>
                  handleFollowToggle(username, following, searched ? 'search' : 'suggested')
                }
              />
            )}
          />
        )}
      </Container>
    </SafeAreaView>
  );
}
