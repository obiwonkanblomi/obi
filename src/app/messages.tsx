import { useState, useCallback, useRef } from 'react';
import { View, TouchableOpacity, FlatList, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';
import { Container } from '@/components/container';
import { useAuthStore } from '@/stores/auth';
import { useNotificationStore } from '@/stores/notifications';
import { API_URL, mediaUri } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PinModal } from '@/components/PinModal';



type Tab = 'direct' | 'email';

interface Conversation {
  id: string;
  other_username: string;
  other_display_name: string | null;
  other_avatar_url: string | null;
  last_message: string | null;
  last_message_at: string | null;
  last_sender_id: string | null;
  unread_count: number;
  updated_at: string;
}

function timeAgo(date: string) {
  const seconds = Math.floor((new Date().getTime() - new Date(date).getTime()) / 1000);
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
  return `${Math.floor(seconds / 86400)}d`;
}

function ConversationItem({ convo, currentUserId }: { convo: Conversation; currentUserId: string }) {
  const { accent } = useAccent();
  const { isFiltered } = useFilter();
  const isUnread = Number(convo.unread_count) > 0;
  const previewBase = convo.last_message
    ? (convo.last_sender_id === currentUserId ? `You: ${convo.last_message}` : convo.last_message)
    : 'No messages yet';
  const preview = convo.last_message && isFiltered ? filterText(previewBase) : previewBase;
  return (
    <TouchableOpacity
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
      onPress={() => router.push(`/conversation/${convo.id}` as any)}
    >
      <View style={{ width: 48, height: 48, borderRadius: 0, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        {convo.other_avatar_url ? (
          <Image source={{ uri: mediaUri(convo.other_avatar_url) }} style={{ width: 48, height: 48 }} />
        ) : (
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>{convo.other_username[0].toUpperCase()}</Text>
        )}
      </View>
      <View style={{ flex: 1 }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 2 }}>
          <Text style={{ fontWeight: '600', fontSize: 14, color: isUnread ? '#FFFFFF' : '#888888' }}>
            @{convo.other_username}
          </Text>
          {convo.last_message_at && (
            <Text style={{ color: '#444444', fontSize: 12 }}>{timeAgo(convo.last_message_at)}</Text>
          )}
        </View>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ fontSize: 14, flex: 1, marginRight: 8, color: isUnread ? '#FFFFFF' : '#666666' }} numberOfLines={1}>
            {preview}
          </Text>
          {isUnread && (
            <View style={{ minWidth: 20, height: 20, backgroundColor: accent, borderRadius: 0, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 4 }}>
              <Text style={{ fontSize: 10, color: '#000000', fontWeight: '700' }}>
                {convo.unread_count > 9 ? '9+' : convo.unread_count}
              </Text>
            </View>
          )}
        </View>
      </View>
    </TouchableOpacity>
  );
}

function DirectMessages() {
  const { token, user } = useAuthStore();
  const { setUnreadMessages } = useNotificationStore();
  const { isFiltered } = useFilter();
  const [conversations, setConversations] = useState<Conversation[]>([]);
  const [loading, setLoading]             = useState(true);
  const [search, setSearch]               = useState('');
  const [searching, setSearching]         = useState(false);
  const [searchResults, setSearchResults] = useState<any[]>([]);

  const loadConversations = useCallback(async () => {
    try {
      const response = await fetch(`${API_URL}/api/messages/conversations`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (response.ok) {
        setConversations(data.conversations);
        const total = data.conversations.reduce((sum: number, c: Conversation) => sum + Number(c.unread_count), 0);
        setUnreadMessages(total);
      }
    } catch (error) { console.error('Load conversations error:', error); }
    finally { setLoading(false); }
  }, [token]);

  useFocusEffect(useCallback(() => { loadConversations(); }, [loadConversations]));

  const handleSearch = async (text: string) => {
    setSearch(text);
    if (text.trim().length < 2) { setSearchResults([]); setSearching(false); return; }
    setSearching(true);
    try {
      const response = await fetch(`${API_URL}/api/users/search?q=${encodeURIComponent(text)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (response.ok) setSearchResults(data.users);
    } catch (error) { console.error('Search error:', error); }
    finally { setSearching(false); }
  };

  const startConversation = async (username: string) => {
    try {
      const response = await fetch(`${API_URL}/api/messages/conversations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ username }),
      });
      const data = await response.json();
      if (response.ok) { setSearch(''); setSearchResults([]); router.push(`/conversation/${data.conversationId}` as any); }
    } catch (error) { console.error('Start conversation error:', error); }
  };

  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
        <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8 }}>
          <Text style={{ color: '#444444' }}>🔍</Text>
          <TextInput
            style={{ flex: 1, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
            placeholder="Search people to message..."
            placeholderTextColor="#444444"
            value={search}
            onChangeText={handleSearch}
            autoCapitalize="none"
            autoCorrect={false}
          />
          {search.length > 0 && (
            <TouchableOpacity onPress={() => { setSearch(''); setSearchResults([]); }}>
              <Text style={{ color: '#666666' }}>✕</Text>
            </TouchableOpacity>
          )}
        </View>
      </View>

      {search.length > 1 ? (
        searching ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <ActivityIndicator color="#FFFFFF" />
          </View>
        ) : searchResults.length === 0 ? (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
            <Text style={{ color: '#666666', fontSize: 14 }}>No users found</Text>
          </View>
        ) : (
          <FlatList
            data={searchResults}
            keyExtractor={item => item.id}
            renderItem={({ item }) => (
              <TouchableOpacity
                style={{ flexDirection: 'row', alignItems: 'center', gap: 12, paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
                onPress={() => startConversation(item.username)}
              >
                <View style={{ width: 40, height: 40, borderRadius: 0, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center' }}>
                  <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{item.username[0].toUpperCase()}</Text>
                </View>
                <View style={{ flex: 1 }}>
                  <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>@{item.username}</Text>
                  {item.bio && <Text style={{ color: '#666666', fontSize: 12 }} numberOfLines={1}>{isFiltered ? filterText(item.bio) : item.bio}</Text>}
                </View>
                <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600' }}>Message</Text>
              </TouchableOpacity>
            )}
          />
        )
      ) : loading ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
          <ActivityIndicator color="#FFFFFF" />
        </View>
      ) : conversations.length === 0 ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32, gap: 12 }}>
          <Text style={{ fontSize: 32, color: '#333333' }}>✉</Text>
          <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 16 }}>No messages yet</Text>
          <Text style={{ color: '#444444', fontSize: 14, textAlign: 'center', lineHeight: 20 }}>
            Search for someone above to start a private conversation.
          </Text>
        </View>
      ) : (
        <FlatList
          data={conversations}
          keyExtractor={item => item.id}
          renderItem={({ item }) => <ConversationItem convo={item} currentUserId={user?.id || ''} />}
          onRefresh={loadConversations}
          refreshing={loading}
        />
      )}
    </View>
  );
}

function EmailTab() {
  const { accent } = useAccent();
  const { user } = useAuthStore();
  const hasObiEmail = !!user?.obiEmail;

  return (
    <View style={{ flex: 1 }}>
      <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
        <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>Obi Email</Text>
      </View>
      <View style={{ paddingHorizontal: 16, paddingVertical: 16, gap: 12 }}>
        {hasObiEmail ? (
          <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0, padding: 16 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8 }}>
              <View style={{ width: 6, height: 6, borderRadius: 0, backgroundColor: '#FFFFFF' }} />
              <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>{user?.obiEmail}</Text>
            </View>
            <Text style={{ color: '#666666', fontSize: 12, lineHeight: 16, marginBottom: 12 }}>
              Send and receive mail with other @obi.lat users.
            </Text>
            <TouchableOpacity
              style={{ backgroundColor: accent, borderRadius: 0, paddingVertical: 10, alignItems: 'center' }}
              onPress={() => router.push('/inbox' as any)}
            >
              <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Open Inbox</Text>
            </TouchableOpacity>
          </View>
        ) : (
          <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0, padding: 16 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14, marginBottom: 4 }}>You don't have an Obi email yet</Text>
            <Text style={{ color: '#666666', fontSize: 12, lineHeight: 16, marginBottom: 12 }}>Get a free @obi.lat email address.</Text>
            <TouchableOpacity style={{ backgroundColor: accent, borderRadius: 0, paddingVertical: 10, alignItems: 'center' }} onPress={() => {}}>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Get @obi.lat Email</Text>
            </TouchableOpacity>
          </View>
        )}



        <View style={{ backgroundColor: '#141414', borderRadius: 0, padding: 16, borderWidth: 1, borderColor: '#2A2A2A', borderLeftWidth: 2, borderLeftColor: '#FFFFFF', marginTop: 8 }}>
          <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600', marginBottom: 4 }}>🔒 Your emails stay private</Text>
          <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18 }}>
            Obi never reads, stores, or sells your email content. Connected accounts use OAuth — disconnect anytime from Settings.
          </Text>
        </View>
      </View>
    </View>
  );
}

export default function Messages() {
  const { accent } = useAccent();
  const [activeTab, setActiveTab] = useState<Tab>('direct');
  const [pinVisible, setPinVisible] = useState(false);
  const sessionUnlocked = useRef(false);

  useFocusEffect(useCallback(() => {
    if (sessionUnlocked.current) return;
    AsyncStorage.getItem('obi_pin_enabled').then(val => {
      if (val === 'true') setPinVisible(true);
    });
  }, []));

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{ paddingHorizontal: 16, paddingVertical: 16, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }} onPress={() => router.back()}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>Messages</Text>
        </View>

        <View style={{ marginHorizontal: 16, marginVertical: 12, flexDirection: 'row', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0, padding: 4 }}>
          <TouchableOpacity
            style={{ flex: 1, paddingVertical: 10, borderRadius: 0, alignItems: 'center', backgroundColor: activeTab === 'direct' ? accent : 'transparent' }}
            onPress={() => setActiveTab('direct')}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: activeTab === 'direct' ? '#FFFFFF' : '#666666' }}>Private Messages</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={{ flex: 1, paddingVertical: 10, borderRadius: 0, alignItems: 'center', backgroundColor: activeTab === 'email' ? accent : 'transparent' }}
            onPress={() => setActiveTab('email')}
          >
            <Text style={{ fontSize: 14, fontWeight: '600', color: activeTab === 'email' ? '#FFFFFF' : '#666666' }}>Email</Text>
          </TouchableOpacity>
        </View>

        {activeTab === 'direct' ? <DirectMessages /> : <EmailTab />}

        <PinModal
          visible={pinVisible}
          onSuccess={() => { sessionUnlocked.current = true; setPinVisible(false); }}
          onCancel={() => { setPinVisible(false); router.back(); }}
        />
      </Container>
    </SafeAreaView>
  );
}
