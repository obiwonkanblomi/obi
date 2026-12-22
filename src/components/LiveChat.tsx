import { useEffect, useRef, useState } from 'react';
import { View, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { TextInput } from '@/components/translatable-text-input';
import { useLiveRoom } from '@/hooks/use-live-room';
import { useAccent } from '@/contexts/accent-context';

// Live chat + viewer count panel for a broadcast. Drives off useLiveRoom (the
// Socket.IO room in src/sockets/live.js). Chat is ephemeral — messages exist
// only for the session, exactly like the backend (nothing persisted).
//
//   • viewer count badge (👁) updates as people join/leave
//   • ephemeral message list, auto-scrolls to the newest
//   • send box (logged-in only) + a ♥ button that floats a heart to the room

export function LiveChat({ postId, canChat = true, guestToken }: { postId: string; canChat?: boolean; guestToken?: string }) {
  const { messages, viewerCount, heartTick, error, sendChat, sendHeart } = useLiveRoom(postId, guestToken);
  const { accent } = useAccent();
  const [text, setText] = useState('');
  const scrollRef = useRef<ScrollView>(null);
  const [heartPulse, setHeartPulse] = useState(false);

  // Auto-scroll to the latest message.
  useEffect(() => {
    const t = setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 30);
    return () => clearTimeout(t);
  }, [messages.length]);

  // Brief heart pulse whenever anyone (incl. us) sends one.
  useEffect(() => {
    if (!heartTick) return;
    setHeartPulse(true);
    const t = setTimeout(() => setHeartPulse(false), 600);
    return () => clearTimeout(t);
  }, [heartTick]);

  const onSend = () => {
    const t = text.trim();
    if (!t) return;
    sendChat(t);
    setText('');
  };

  return (
    <View style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      {/* Header: viewer count + heart */}
      <View style={{
        flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
        paddingHorizontal: 16, paddingVertical: 10, borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
      }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 6 }}>
          <Text style={{ color: '#888888', fontSize: 13 }}>👁</Text>
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>
            {viewerCount.toLocaleString()}
          </Text>
          <Text style={{ color: '#555555', fontSize: 13 }}>watching</Text>
        </View>
        <Text style={{ fontSize: 18, color: '#FFFFFF', opacity: heartPulse ? 1 : 0.4 }}>♡</Text>
      </View>

      {/* Messages */}
      <ScrollView
        ref={scrollRef}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingHorizontal: 16, paddingVertical: 12, gap: 8 }}
        showsVerticalScrollIndicator={false}
      >
        {messages.length === 0 ? (
          <Text style={{ color: '#444444', fontSize: 13, textAlign: 'center', marginTop: 24 }}>
            No messages yet. Say hi 👋
          </Text>
        ) : (
          messages.map((m) => (
            <View key={m.id} style={{ flexDirection: 'row', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
              <Text style={{ color: m.guest ? '#7FA8C9' : '#888888', fontSize: 13, fontWeight: '700' }}>
                {m.displayName || (m.username ? `@${m.username}` : 'someone')}
              </Text>
              {m.guest ? (
                <Text style={{ color: '#4A6070', fontSize: 9, fontWeight: '800', letterSpacing: 0.5 }}>GUEST</Text>
              ) : null}
              <Text style={{ color: '#DDDDDD', fontSize: 13, flexShrink: 1 }}>{m.text}</Text>
            </View>
          ))
        )}
      </ScrollView>

      {error ? (
        <Text style={{ color: '#E0245E', fontSize: 12, paddingHorizontal: 16, paddingBottom: 4 }}>
          {error}
        </Text>
      ) : null}

      {/* Composer */}
      {canChat ? (
        <View style={{
          flexDirection: 'row', alignItems: 'center', gap: 8,
          paddingHorizontal: 12, paddingVertical: 10, borderTopWidth: 1, borderTopColor: '#1A1A1A',
        }}>
          <TextInput
            value={text}
            onChangeText={setText}
            placeholder="Say something…"
            placeholderTextColor="#555555"
            onSubmitEditing={onSend}
            returnKeyType="send"
            maxLength={500}
            style={{
              flex: 1, color: '#FFFFFF', backgroundColor: '#141414', borderRadius: 20,
              paddingHorizontal: 14, paddingVertical: 8, fontSize: 14,
            }}
          />
          <TouchableOpacity
            onPress={sendHeart}
            style={{ width: 38, height: 38, alignItems: 'center', justifyContent: 'center' }}
          >
            <Text style={{ fontSize: 20, color: '#FFFFFF' }}>♡</Text>
          </TouchableOpacity>
          <TouchableOpacity
            onPress={onSend}
            disabled={!text.trim()}
            style={{
              paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20,
              backgroundColor: text.trim() ? accent : '#1A1A1A',
            }}
          >
            <Text style={{ color: text.trim() ? '#FFFFFF' : '#555555', fontSize: 14, fontWeight: '700' }}>
              Send
            </Text>
          </TouchableOpacity>
        </View>
      ) : (
        <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: 1, borderTopColor: '#1A1A1A' }}>
          <Text style={{ color: '#555555', fontSize: 13, textAlign: 'center' }}>
            Sign in to join the chat.
          </Text>
        </View>
      )}
    </View>
  );
}
