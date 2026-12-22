import { useState, useCallback, useEffect } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, FlatList } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';
import { Container } from '@/components/container';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { useTheme } from '@/contexts/theme-context';
import { useFilter } from '@/contexts/filter-context';
import { filterText } from '@/hooks/use-filtered-text';
import { API_URL } from '@/config';

type Folder = 'inbox' | 'sent' | 'spam' | 'trash';

interface EmailRow {
  id: string;
  subject: string;
  subject_color: string | null;
  body: string;
  created_at: string;
  folder: Folder;
  read_at: string | null;
  sender_id: string;
  recipient_id: string;
  sender_username: string | null;
  sender_display_name: string | null;
  recipient_username: string | null;
  recipient_display_name: string | null;
}

interface FullEmail extends EmailRow {
  sender_obi_email?: string | null;
  recipient_obi_email?: string | null;
}

interface FolderCounts {
  inbox: { total: number; unread: number };
  sent: { total: number; unread: number };
  spam: { total: number; unread: number };
  trash: { total: number; unread: number };
}

const FOLDERS: Array<{ id: Folder; label: string; icon: string }> = [
  { id: 'inbox', label: 'Inbox', icon: '✉' },
  { id: 'sent',  label: 'Sent',  icon: '➤' },
  { id: 'spam',  label: 'Spam',  icon: '⚠' },
  { id: 'trash', label: 'Trash', icon: '🗑' },
];

function timeAgo(date: string) {
  const s = Math.floor((Date.now() - new Date(date).getTime()) / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export default function Inbox() {
  const { token, user } = useAuthStore();
  const { accent } = useAccent();
  const { circleRadius } = useTheme();
  const { isFiltered } = useFilter();
  const [folder, setFolder] = useState<Folder>('inbox');
  const [emails, setEmails] = useState<EmailRow[]>([]);
  const [counts, setCounts] = useState<FolderCounts>({
    inbox: { total: 0, unread: 0 }, sent: { total: 0, unread: 0 },
    spam: { total: 0, unread: 0 },  trash: { total: 0, unread: 0 },
  });
  const [loading, setLoading] = useState(true);
  const [openEmail, setOpenEmail] = useState<FullEmail | null>(null);
  const [composeOpen, setComposeOpen] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [listRes, countRes] = await Promise.all([
        fetch(`${API_URL}/api/emails/folder/${folder}`, { headers: { Authorization: `Bearer ${token}` } }),
        fetch(`${API_URL}/api/emails/folder-counts`, { headers: { Authorization: `Bearer ${token}` } }),
      ]);
      if (listRes.ok)  setEmails((await listRes.json()).emails || []);
      if (countRes.ok) setCounts((await countRes.json()).counts);
    } catch (e) { console.error('Inbox load:', e); }
    finally { setLoading(false); }
  }, [folder, token]);

  useFocusEffect(useCallback(() => { load(); }, [load]));
  useEffect(() => { load(); }, [load]);

  const openEmailRow = async (id: string) => {
    try {
      const r = await fetch(`${API_URL}/api/emails/${id}`, { headers: { Authorization: `Bearer ${token}` } });
      const d = await r.json();
      if (r.ok) {
        setOpenEmail(d.email);
        // Reflect the read flip in the local list + counts.
        setEmails(prev => prev.map(e => e.id === id ? { ...e, read_at: e.read_at || new Date().toISOString() } : e));
        if (folder === 'inbox') setCounts(c => ({ ...c, inbox: { ...c.inbox, unread: Math.max(0, c.inbox.unread - 1) } }));
      }
    } catch (e) { console.error('Open email:', e); }
  };

  const moveTo = async (id: string, target: Folder) => {
    try {
      await fetch(`${API_URL}/api/emails/${id}/folder`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ folder: target }),
      });
      setOpenEmail(null);
      load();
    } catch (e) { console.error('Move:', e); }
  };

  // ── Compose state ──
  const [composeTo, setComposeTo] = useState('');
  const [composeSubject, setComposeSubject] = useState('');
  const [composeBody, setComposeBody] = useState('');
  const [composing, setComposing] = useState(false);
  const [composeError, setComposeError] = useState('');

  const submitCompose = async () => {
    setComposeError('');
    if (!composeTo.trim() || !composeSubject.trim()) {
      setComposeError('Recipient and subject are required');
      return;
    }
    setComposing(true);
    try {
      const r = await fetch(`${API_URL}/api/emails`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: composeTo.trim(), subject: composeSubject.trim(), body: composeBody }),
      });
      const d = await r.json();
      if (!r.ok) { setComposeError(d.error || 'Failed to send'); return; }
      setComposeTo(''); setComposeSubject(''); setComposeBody('');
      setComposeOpen(false);
      // Pivot to the Sent folder so the user sees their just-sent message.
      setFolder('sent');
    } catch { setComposeError('Connection error'); }
    finally { setComposing(false); }
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        {/* Header */}
        <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          <TouchableOpacity style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }} onPress={() => router.back()}>
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <View style={{ flex: 1 }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>Inbox</Text>
            {user?.obiEmail && <Text style={{ color: '#666666', fontSize: 11 }}>{user.obiEmail}</Text>}
          </View>
          <TouchableOpacity
            style={{
              paddingHorizontal: 12, paddingVertical: 8,
              backgroundColor: accent,
              borderRadius: circleRadius,
            }}
            onPress={() => setComposeOpen(true)}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700' }}>Compose</Text>
          </TouchableOpacity>
        </View>

        <View style={{ flex: 1, flexDirection: 'row' }}>
          {/* Sidebar */}
          <View style={{ width: 80, borderRightWidth: 1, borderRightColor: '#1A1A1A', paddingTop: 8 }}>
            {FOLDERS.map(f => {
              const active = folder === f.id;
              const c = counts[f.id];
              return (
                <TouchableOpacity
                  key={f.id}
                  onPress={() => { setFolder(f.id); setOpenEmail(null); }}
                  style={{
                    alignItems: 'center', paddingVertical: 14, gap: 4,
                    backgroundColor: active ? '#141414' : 'transparent',
                    borderLeftWidth: 2, borderLeftColor: active ? accent : 'transparent',
                  }}
                >
                  <Text style={{ fontSize: 18, color: active ? '#FFFFFF' : '#666666' }}>{f.icon}</Text>
                  <Text style={{ color: active ? '#FFFFFF' : '#666666', fontSize: 10, fontWeight: '600' }}>{f.label}</Text>
                  {c.unread > 0 && f.id !== 'sent' && (
                    <View style={{
                      paddingHorizontal: 5, paddingVertical: 1,
                      backgroundColor: accent, borderRadius: circleRadius,
                      minWidth: 16, alignItems: 'center',
                    }}>
                      <Text style={{ color: '#FFFFFF', fontSize: 9, fontWeight: '700' }}>{c.unread}</Text>
                    </View>
                  )}
                </TouchableOpacity>
              );
            })}
          </View>

          {/* List or detail */}
          <View style={{ flex: 1 }}>
            {loading ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <ActivityIndicator color="#FFFFFF" />
              </View>
            ) : emails.length === 0 ? (
              <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 24, gap: 8 }}>
                <Text style={{ fontSize: 32, color: '#444444' }}>{FOLDERS.find(f => f.id === folder)?.icon}</Text>
                <Text style={{ color: '#666666', fontSize: 14 }}>No mail in {FOLDERS.find(f => f.id === folder)?.label}.</Text>
              </View>
            ) : (
              <FlatList
                data={emails}
                keyExtractor={item => item.id}
                renderItem={({ item }) => {
                  const isUnread = !item.read_at && folder === 'inbox';
                  // For Sent folder, the "other party" is the recipient;
                  // for everything else it's the sender.
                  const otherUsername = folder === 'sent' ? item.recipient_username : item.sender_username;
                  const otherName = folder === 'sent' ? item.recipient_display_name : item.sender_display_name;
                  const subjectColor = item.subject_color || (isUnread ? '#FFFFFF' : '#888888');
                  const isBig = !!item.subject_color && item.subject_color.toLowerCase() === '#dc2626';
                  return (
                    <TouchableOpacity
                      onPress={() => openEmailRow(item.id)}
                      style={{
                        paddingHorizontal: 14, paddingVertical: 12,
                        borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
                        backgroundColor: isUnread ? '#141414' : 'transparent',
                        gap: 4,
                      }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                        <Text style={{ color: isUnread ? '#FFFFFF' : '#888888', fontSize: 13, fontWeight: '600' }}>
                          {folder === 'sent' ? `To: @${otherUsername || '?'}` : `@${otherUsername || '?'}`}
                          {otherName ? `  ·  ${otherName}` : ''}
                        </Text>
                        <Text style={{ color: '#555555', fontSize: 11 }}>{timeAgo(item.created_at)}</Text>
                      </View>
                      <Text style={{
                        color: subjectColor,
                        fontSize: isBig ? 16 : 14,
                        fontWeight: isBig ? '800' : (isUnread ? '700' : '500'),
                        letterSpacing: isBig ? 0.6 : 0,
                      }} numberOfLines={1}>
                        {isFiltered ? filterText(item.subject) : item.subject}
                      </Text>
                      {item.body ? (
                        <Text style={{ color: '#555555', fontSize: 12 }} numberOfLines={1}>
                          {isFiltered ? filterText(item.body) : item.body}
                        </Text>
                      ) : null}
                    </TouchableOpacity>
                  );
                }}
              />
            )}
          </View>
        </View>

        {/* Detail overlay */}
        {openEmail && (
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#0A0A0A' }}>
            <SafeAreaView style={{ flex: 1 }}>
              <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
                <TouchableOpacity style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }} onPress={() => setOpenEmail(null)}>
                  <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
                </TouchableOpacity>
                <Text style={{ color: '#666666', fontSize: 12, flex: 1 }}>{folder.toUpperCase()}</Text>
                {folder !== 'trash' && (
                  <TouchableOpacity onPress={() => moveTo(openEmail.id, 'trash')} style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
                    <Text style={{ color: '#888888', fontSize: 12 }}>Delete</Text>
                  </TouchableOpacity>
                )}
                {folder === 'inbox' && (
                  <TouchableOpacity onPress={() => moveTo(openEmail.id, 'spam')} style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
                    <Text style={{ color: '#888888', fontSize: 12 }}>Spam</Text>
                  </TouchableOpacity>
                )}
                {(folder === 'spam' || folder === 'trash') && (
                  <TouchableOpacity onPress={() => moveTo(openEmail.id, 'inbox')} style={{ paddingHorizontal: 10, paddingVertical: 6 }}>
                    <Text style={{ color: accent, fontSize: 12, fontWeight: '700' }}>Restore</Text>
                  </TouchableOpacity>
                )}
              </View>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 20, gap: 12 }}>
                <Text style={{
                  color: openEmail.subject_color || '#FFFFFF',
                  fontSize: openEmail.subject_color?.toLowerCase() === '#dc2626' ? 24 : 18,
                  fontWeight: openEmail.subject_color?.toLowerCase() === '#dc2626' ? '900' : '700',
                  letterSpacing: openEmail.subject_color?.toLowerCase() === '#dc2626' ? 1 : 0,
                }}>
                  {isFiltered ? filterText(openEmail.subject) : openEmail.subject}
                </Text>
                <View style={{ gap: 2 }}>
                  <Text style={{ color: '#888888', fontSize: 12 }}>
                    From: @{openEmail.sender_username}{openEmail.sender_obi_email ? `  ·  ${openEmail.sender_obi_email}` : ''}
                  </Text>
                  <Text style={{ color: '#888888', fontSize: 12 }}>
                    To: @{openEmail.recipient_username}{openEmail.recipient_obi_email ? `  ·  ${openEmail.recipient_obi_email}` : ''}
                  </Text>
                  <Text style={{ color: '#555555', fontSize: 11 }}>{new Date(openEmail.created_at).toLocaleString()}</Text>
                </View>
                <View style={{ height: 1, backgroundColor: '#1A1A1A', marginVertical: 8 }} />
                <Text style={{ color: '#DDDDDD', fontSize: 14, lineHeight: 22 }}>
                  {openEmail.body ? (isFiltered ? filterText(openEmail.body) : openEmail.body) : '(no body)'}
                </Text>
              </ScrollView>
            </SafeAreaView>
          </View>
        )}

        {/* Compose overlay */}
        {composeOpen && (
          <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: '#0A0A0A' }}>
            <SafeAreaView style={{ flex: 1 }}>
              <View style={{ paddingHorizontal: 16, paddingVertical: 14, flexDirection: 'row', alignItems: 'center', gap: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
                <TouchableOpacity style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }} onPress={() => { setComposeOpen(false); setComposeError(''); }}>
                  <Text style={{ color: '#FFFFFF', fontSize: 20 }}>✕</Text>
                </TouchableOpacity>
                <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16, flex: 1 }}>New email</Text>
                <TouchableOpacity
                  onPress={submitCompose}
                  disabled={composing}
                  style={{ paddingHorizontal: 14, paddingVertical: 8, backgroundColor: accent, borderRadius: circleRadius, opacity: composing ? 0.6 : 1 }}
                >
                  {composing
                    ? <ActivityIndicator size="small" color="#FFFFFF" />
                    : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>Send</Text>}
                </TouchableOpacity>
              </View>
              <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>To</Text>
                  <TextInput
                    value={composeTo}
                    onChangeText={setComposeTo}
                    placeholder="username or username@obi.lat"
                    placeholderTextColor="#333333"
                    autoCapitalize="none"
                    autoCorrect={false}
                    style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
                  />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Subject</Text>
                  <TextInput
                    value={composeSubject}
                    onChangeText={setComposeSubject}
                    placeholder="What's it about?"
                    placeholderTextColor="#333333"
                    style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
                  />
                </View>
                <View style={{ gap: 6 }}>
                  <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Message</Text>
                  <TextInput
                    value={composeBody}
                    onChangeText={setComposeBody}
                    multiline
                    placeholder="Write your message…"
                    placeholderTextColor="#333333"
                    style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 14, paddingVertical: 12, color: '#FFFFFF', fontSize: 14, minHeight: 180, textAlignVertical: 'top' }}
                  />
                </View>
                {composeError ? (
                  <Text style={{ color: '#F87171', fontSize: 13 }}>{composeError}</Text>
                ) : null}
              </ScrollView>
            </SafeAreaView>
          </View>
        )}
      </Container>
    </SafeAreaView>
  );
}
