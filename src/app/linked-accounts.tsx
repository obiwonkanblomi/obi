import { useState, useEffect } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';

const PLATFORMS = [
  { id: 'obi',       label: 'Obi',       symbol: '⊡' },
  { id: 'instagram', label: 'Instagram', symbol: '◈' },
  { id: 'twitter',   label: 'X/Twitter', symbol: '◉' },
  { id: 'tiktok',    label: 'TikTok',    symbol: '▶' },
  { id: 'youtube',   label: 'YouTube',   symbol: '▷' },
  { id: 'facebook',  label: 'Facebook',  symbol: '◻' },
  { id: 'pinterest', label: 'Pinterest', symbol: '◎' },
  { id: 'other',     label: 'Other',     symbol: '○' },
];

interface LinkedAccount {
  id: string;
  platform: string;
  username: string;
  url: string | null;
}

export default function LinkedAccounts() {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const [accounts, setAccounts]         = useState<LinkedAccount[]>([]);
  const [loading, setLoading]           = useState(true);
  const [showForm, setShowForm]         = useState(false);
  const [platform, setPlatform]         = useState('instagram');
  const [username, setUsername]         = useState('');
  const [url, setUrl]                   = useState('');
  const [saving, setSaving]             = useState(false);
  const [error, setError]               = useState('');
  const [removing, setRemoving]         = useState<string | null>(null);

  useEffect(() => {
    loadAccounts();
  }, []);

  const loadAccounts = async () => {
    try {
      const response = await fetch(`${API_URL}/api/linked-accounts`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await response.json();
      if (response.ok) setAccounts(data.accounts);
    } catch (e) { console.error(e); }
    finally { setLoading(false); }
  };

  const handleAdd = async () => {
    if (!username.trim()) { setError('Username is required'); return; }
    setSaving(true);
    setError('');
    try {
      const response = await fetch(`${API_URL}/api/linked-accounts`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ platform, username: username.trim(), url: url.trim() || null }),
      });
      const data = await response.json();
      if (!response.ok) { setError(data.error || 'Failed to add'); return; }
      setAccounts(prev => [...prev, data.account]);
      setUsername(''); setUrl(''); setShowForm(false);
    } catch { setError('Connection error'); }
    finally { setSaving(false); }
  };

  const handleRemove = async (id: string) => {
    setRemoving(id);
    try {
      const response = await fetch(`${API_URL}/api/linked-accounts/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (response.ok) setAccounts(prev => prev.filter(a => a.id !== id));
    } catch { console.error('Remove error'); }
    finally { setRemoving(null); }
  };

  const platformLabel = (id: string) =>
    PLATFORMS.find(p => p.id === id)?.label || id;
  const platformSymbol = (id: string) =>
    PLATFORMS.find(p => p.id === id)?.symbol || '○';

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{
          paddingHorizontal: 16, paddingVertical: 16,
          flexDirection: 'row', alignItems: 'center', gap: 12,
          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity
            style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
            onPress={() => router.back()}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>
            Linked Accounts
          </Text>
        </View>

        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>

          {/* Explainer */}
          <View style={{
            margin: 16, backgroundColor: '#141414', borderWidth: 1,
            borderColor: '#2A2A2A', borderRadius: 0, padding: 16,
            borderLeftWidth: 2, borderLeftColor: '#FFFFFF',
          }}>
            <Text style={{
              color: '#FFFFFF', fontSize: 13,
              fontWeight: '600', marginBottom: 6,
            }}>
              Why link accounts?
            </Text>
            <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18 }}>
              If you post the same content on multiple platforms under
              different usernames, the Obi crawler might flag your own
              posts as unauthorized copies. Add those accounts here and
              the crawler will skip them automatically.
            </Text>
          </View>

          {/* Account list */}
          {loading ? (
            <View style={{ padding: 40, alignItems: 'center' }}>
              <ActivityIndicator color="#FFFFFF" />
            </View>
          ) : accounts.length === 0 && !showForm ? (
            <View style={{
              padding: 40, alignItems: 'center', gap: 8,
            }}>
              <Text style={{ color: '#444444', fontSize: 24 }}>○</Text>
              <Text style={{ color: '#666666', fontSize: 14 }}>
                No linked accounts yet
              </Text>
            </View>
          ) : (
            <View style={{ paddingHorizontal: 16, gap: 8, marginBottom: 8 }}>
              {accounts.map(account => (
                <View key={account.id} style={{
                  backgroundColor: '#141414', borderWidth: 1,
                  borderColor: '#2A2A2A', borderRadius: 0,
                  paddingHorizontal: 16, paddingVertical: 14,
                  flexDirection: 'row', alignItems: 'center', gap: 12,
                }}>
                  <Text style={{ fontSize: 18, color: '#FFFFFF', width: 24, textAlign: 'center' }}>
                    {platformSymbol(account.platform)}
                  </Text>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>
                      @{account.username}
                    </Text>
                    <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                      {platformLabel(account.platform)}
                      {account.url ? ` · ${account.url}` : ''}
                    </Text>
                  </View>
                  <TouchableOpacity
                    onPress={() => handleRemove(account.id)}
                    disabled={removing === account.id}
                    style={{
                      width: 28, height: 28, alignItems: 'center',
                      justifyContent: 'center', backgroundColor: '#0A0A0A',
                      borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0,
                    }}
                  >
                    {removing === account.id
                      ? <ActivityIndicator size="small" color="#666" />
                      : <Text style={{ color: '#666666', fontSize: 12 }}>✕</Text>
                    }
                  </TouchableOpacity>
                </View>
              ))}
            </View>
          )}

          {/* Add form */}
          {showForm ? (
            <View style={{
              margin: 16, backgroundColor: '#141414', borderWidth: 1,
              borderColor: '#2A2A2A', borderRadius: 0, padding: 16, gap: 14,
            }}>
              <Text style={{
                color: '#FFFFFF', fontWeight: '700', fontSize: 16,
                marginBottom: 4,
              }}>
                Add Account
              </Text>

              {/* Platform picker */}
              <View style={{ gap: 8 }}>
                <Text style={{
                  color: '#555555', fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: 0.8,
                }}>
                  Platform
                </Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {PLATFORMS.map(p => (
                    <TouchableOpacity
                      key={p.id}
                      onPress={() => setPlatform(p.id)}
                      style={{
                        paddingHorizontal: 12, paddingVertical: 8,
                        borderRadius: 0, borderWidth: 1,
                        backgroundColor: platform === p.id ? accent : '#0A0A0A',
                        borderColor: platform === p.id ? '#FFFFFF' : '#2A2A2A',
                      }}
                    >
                      <Text style={{
                        fontSize: 12, fontWeight: '600',
                        color: platform === p.id ? '#FFFFFF' : '#666666',
                      }}>
                        {p.label}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>
              </View>

              {/* Username */}
              <View style={{ gap: 8 }}>
                <Text style={{
                  color: '#555555', fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: 0.8,
                }}>
                  Username
                </Text>
                <TextInput
                  style={{
                    backgroundColor: '#0A0A0A', borderWidth: 1,
                    borderColor: '#2A2A2A', borderRadius: 0,
                    paddingHorizontal: 16, paddingVertical: 14,
                    color: '#FFFFFF', fontSize: 15,
                  }}
                  placeholder="@yourname"
                  placeholderTextColor="#333333"
                  value={username}
                  onChangeText={t => { setUsername(t); setError(''); }}
                  autoCapitalize="none"
                  autoCorrect={false}
                />
              </View>

              {/* URL (optional) */}
              <View style={{ gap: 8 }}>
                <Text style={{
                  color: '#555555', fontSize: 11,
                  textTransform: 'uppercase', letterSpacing: 0.8,
                }}>
                  Profile URL (optional)
                </Text>
                <TextInput
                  style={{
                    backgroundColor: '#0A0A0A', borderWidth: 1,
                    borderColor: '#2A2A2A', borderRadius: 0,
                    paddingHorizontal: 16, paddingVertical: 14,
                    color: '#FFFFFF', fontSize: 15,
                  }}
                  placeholder="https://instagram.com/yourname"
                  placeholderTextColor="#333333"
                  value={url}
                  onChangeText={setUrl}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                />
              </View>

              {error ? (
                <View style={{
                  backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1,
                  borderColor: 'rgba(127,0,0,0.4)', borderRadius: 0, padding: 12,
                }}>
                  <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
                </View>
              ) : null}

              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity
                  style={{
                    flex: 1, borderWidth: 1, borderColor: '#2A2A2A',
                    borderRadius: 0, paddingVertical: 14, alignItems: 'center',
                  }}
                  onPress={() => { setShowForm(false); setUsername(''); setUrl(''); setError(''); }}
                >
                  <Text style={{ color: '#666666', fontSize: 14 }}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1, backgroundColor: accent, borderRadius: 0,
                    paddingVertical: 14, alignItems: 'center',
                  }}
                  onPress={handleAdd}
                  disabled={saving}
                >
                  {saving
                    ? <ActivityIndicator color="#000" />
                    : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Add Account</Text>
                  }
                </TouchableOpacity>
              </View>
            </View>
          ) : (
            <TouchableOpacity
              style={{
                margin: 16, borderWidth: 1, borderColor: '#2A2A2A',
                borderRadius: 0, paddingVertical: 16, alignItems: 'center',
                flexDirection: 'row', justifyContent: 'center', gap: 8,
              }}
              onPress={() => setShowForm(true)}
            >
              <Text style={{ color: '#FFFFFF', fontSize: 16 }}>+</Text>
              <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>
                Link an Account
              </Text>
            </TouchableOpacity>
          )}

          <View style={{ height: 40 }} />
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}
