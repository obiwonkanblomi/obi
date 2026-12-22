import { useState, useEffect } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator, Modal, Platform } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { Container } from '@/components/container';
import { useAuthStore } from '@/stores/auth';
import { RecoveryKeyInput } from '@/components/recovery-key-input';
import { API_URL } from '@/config';
import { useAccent, ACCENT_COLORS } from '@/contexts/accent-context';
import { useTheme } from '@/contexts/theme-context';
// click-sound import removed — all in-app audio + settings toggle gone.
import { setUiLanguage, t, useUiLanguage } from '@/lib/i18n';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { PinSetupModal } from '@/components/PinSetupModal';

import { LEGAL, legalText } from '@/lib/legal';

interface UserSettings {
  profilePublic: boolean;
  defaultPostProtection: boolean;
  notifyCopyright: boolean;
  notifyFollowers: boolean;
  notifyMessages: boolean;
  requiresFollowApproval: boolean;
  allowAdamFollow: boolean;
  // TRUE when an administrator has forced the account to
  // followers-only via shadow-ban. While locked the user cannot
  // flip profilePublic back on themselves.
  profilePublicLocked: boolean;
}

function Toggle({ value, onToggle, loading }: {
  value: boolean; onToggle: () => void; loading?: boolean;
}) {
  const { accent } = useAccent();
  return (
    <TouchableOpacity
      onPress={onToggle}
      disabled={loading}
      style={{
        width: 44, height: 24, borderRadius: 0,
        borderWidth: 1,
        borderColor: value ? accent : '#2A2A2A',
        backgroundColor: value ? accent : '#141414',
        justifyContent: 'center',
        paddingHorizontal: 3,
        alignItems: value ? 'flex-end' : 'flex-start',
        opacity: loading ? 0.5 : 1,
      }}
    >
      <View style={{
        width: 16, height: 16, borderRadius: 0,
        backgroundColor: '#FFFFFF',
      }} />
    </TouchableOpacity>
  );
}

function SectionHeader({ label }: { label: string }) {
  return (
    <View style={{ paddingHorizontal: 16, paddingTop: 24, paddingBottom: 8 }}>
      <Text style={{
        color: '#444444', fontSize: 11,
        textTransform: 'uppercase', letterSpacing: 1,
      }}>
        {label}
      </Text>
    </View>
  );
}

export default function Settings() {
  const { accent, setAccent } = useAccent();
  const { mode: themeMode, setMode: setThemeMode, isBubble } = useTheme();
  const { user, token, logout } = useAuthStore();

  const [settings, setSettings] = useState<UserSettings>({
    profilePublic: true,
    defaultPostProtection: true,
    notifyCopyright: true,
    notifyFollowers: true,
    notifyMessages: true,
    requiresFollowApproval: false,
    allowAdamFollow: false,
    profilePublicLocked: false,
  });
  const [defaultVisibility, setDefaultVisibility] = useState('obi_only');
  const [showVisibilityDropdown, setShowVisibilityDropdown] = useState(false);
  const [preferredLanguage, setPreferredLanguage] = useState<'en' | 'es'>('en');
  const [loadingSettings, setLoadingSettings] = useState(true);
  const [togglingKey, setTogglingKey]         = useState<string | null>(null);

  // Change password
  const [showChangePw, setShowChangePw]     = useState(false);
  const [recoveryKeyInput, setRecoveryKeyInput] = useState('');
  const [currentPw, setCurrentPw]           = useState('');
  const [newPw, setNewPw]                   = useState('');
  const [confirmPw, setConfirmPw]           = useState('');
  const [pwLoading, setPwLoading]           = useState(false);
  const [pwError, setPwError]               = useState('');
  const [pwSuccess, setPwSuccess]           = useState('');
  const [showCurrentPw, setShowCurrentPw]   = useState(false);
  const [showNewPw, setShowNewPw]           = useState(false);

  // Delete account
  const [showDelete, setShowDelete]   = useState(false);
  const [deletePw, setDeletePw]       = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const [showDeletePw, setShowDeletePw] = useState(false);

  // Legal modal
  const [legalModal, setLegalModal] = useState<null | 'terms' | 'privacy' | 'rights'>(null);

  // PIN lock
  const [pinEnabled, setPinEnabled] = useState(false);

  // (Click sound state removed — all in-app audio gone.)
  const [showPinSetup, setShowPinSetup] = useState(false);
  const [pinSetupMode, setPinSetupMode] = useState<'setup' | 'change' | 'disable'>('setup');

  // CRT screen filter — scanlines + vignette over every video on
  // the site (channels, post detail, feed). Default ON because the
  // CRT look is part of the brand identity; users can opt out.
  // Read by <CrtFrame> via the same AsyncStorage key.
  const [crtEnabled, setCrtEnabled] = useState(true);

  useEffect(() => {
    loadSettings();
    AsyncStorage.getItem('obi_pin_enabled').then(val => setPinEnabled(val === 'true'));
    AsyncStorage.getItem('obi_crt_filter').then(en => setCrtEnabled(en !== 'false'));
  }, []);

  const loadSettings = async () => {
    try {
      const res = await fetch(`${API_URL}/api/users/me/settings`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (res.ok && data.settings) {
        setSettings({
          profilePublic: data.settings.profile_public,
          defaultPostProtection: data.settings.default_post_protection,
          notifyCopyright: data.settings.notify_copyright,
          notifyFollowers: data.settings.notify_followers,
          notifyMessages: data.settings.notify_messages,
          requiresFollowApproval: !!data.settings.requires_follow_approval,
          allowAdamFollow: !!data.settings.allow_adam_follow,
          profilePublicLocked: !!data.settings.profile_public_locked,
        });
        if (data.settings.default_visibility) {
          setDefaultVisibility(data.settings.default_visibility);
        }
        if (data.settings.preferred_language === 'en' || data.settings.preferred_language === 'es') {
          setPreferredLanguage(data.settings.preferred_language);
          setUiLanguage(data.settings.preferred_language);
        }
      }
    } catch (e) {}
    finally { setLoadingSettings(false); }
  };

  const toggleSetting = async (key: keyof UserSettings, apiKey: string) => {
    // The admin-locked profilePublic toggle is rendered as disabled,
    // but defend the click handler too in case state lagged.
    if (key === 'profilePublic' && settings.profilePublicLocked) return;
    const newVal = !settings[key];
    setTogglingKey(key);
    setSettings(prev => ({ ...prev, [key]: newVal }));
    try {
      const res = await fetch(`${API_URL}/api/users/me/settings`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ [apiKey]: newVal }),
      });
      if (!res.ok) {
        // Revert on rejection (admin lock returns 403 with code).
        setSettings(prev => ({ ...prev, [key]: !newVal }));
      }
    } catch {
      setSettings(prev => ({ ...prev, [key]: !newVal }));
    } finally {
      setTogglingKey(null);
    }
  };

  const handleChangePassword = async () => {
    setPwError('');
    if (!newPw || !confirmPw) { setPwError('New password is required'); return; }
    if (newPw !== confirmPw) { setPwError('New passwords do not match'); return; }
    if (newPw.length < 8) { setPwError('New password must be at least 8 characters'); return; }
    if (!recoveryKeyInput.trim()) { setPwError('Recovery key is required'); return; }
    setPwLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/auth/recover`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: user?.email || user?.obiEmail,
          recoveryKey: recoveryKeyInput.trim(),
          newPassword: newPw,
        }),
      });
      const data = await res.json();
      if (!res.ok) { setPwError(data.error || 'Failed'); return; }
      setPwSuccess('Password changed successfully');
      setNewPw(''); setConfirmPw(''); setRecoveryKeyInput('');
      setTimeout(() => { setShowChangePw(false); setPwSuccess(''); }, 2000);
    } catch { setPwError('Connection error'); }
    finally { setPwLoading(false); }
  };

  const handleDeleteAccount = async () => {
    setDeleteError('');
    if (!deletePw) { setDeleteError('Password required'); return; }
    setDeleteLoading(true);
    try {
      const res = await fetch(`${API_URL}/api/users/me`, {
        method: 'DELETE',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ password: deletePw }),
      });
      const data = await res.json();
      if (!res.ok) { setDeleteError(data.error || 'Failed'); return; }
      logout();
    } catch { setDeleteError('Connection error'); }
    finally { setDeleteLoading(false); }
  };

  const legalContent = {
    terms: { title: LEGAL.terms.title, body: legalText(LEGAL.terms) },
    privacy: { title: LEGAL.privacy.title, body: legalText(LEGAL.privacy) },
    rights: { title: LEGAL.rights.title, body: legalText(LEGAL.rights) },
  };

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
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 18 }}>Settings</Text>
        </View>

        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>

          {/* ── ACCOUNT ── */}
          <SectionHeader label="Account" />

          {/* Username */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
          }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>Username</Text>
            <Text style={{ color: '#444444', fontSize: 14 }}>@{user?.username}</Text>
          </View>

          {/* Obi Email */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
          }}>
            <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>Obi Email</Text>
            <Text style={{ color: '#444444', fontSize: 14 }}>{user?.obiEmail || 'None'}</Text>
          </View>

          {/* Change Password */}
          <TouchableOpacity
            style={{
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: showChangePw ? 0 : 1,
              borderBottomColor: '#1A1A1A',
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
            }}
            onPress={() => {
              setShowChangePw(!showChangePw);
              setPwError(''); setPwSuccess('');
              setNewPw(''); setConfirmPw(''); setRecoveryKeyInput('');
            }}
          >
            <View>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Change Password
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Update your account password
              </Text>
            </View>
            <Text style={{ color: '#444444', fontSize: 14 }}>
              {showChangePw ? '↑' : '›'}
            </Text>
          </TouchableOpacity>

          {showChangePw && (
            <View style={{
              marginHorizontal: 16, marginBottom: 16,
              backgroundColor: '#141414', borderWidth: 1,
              borderColor: '#2A2A2A', borderRadius: 0, padding: 16, gap: 12,
            }}>
              {/* Security notice */}
              <View style={{
                backgroundColor: '#0A0A0A', borderWidth: 1,
                borderColor: '#2A2A2A', borderRadius: 0,
                padding: 12, borderLeftWidth: 2, borderLeftColor: accent,
              }}>
                <Text style={{ color: '#888888', fontSize: 12, lineHeight: 18 }}>
                  Your Recovery Key is required to change your password. This protects your account even if someone else knows your current password.
                </Text>
              </View>

              {/* New password */}
              <View style={{ gap: 6 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  New Password
                </Text>
                <View style={{
                  flexDirection: 'row', alignItems: 'center',
                  backgroundColor: '#0A0A0A', borderWidth: 1,
                  borderColor: '#2A2A2A', borderRadius: 0, paddingHorizontal: 12,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 12, color: '#FFFFFF', fontSize: 14 }}
                    placeholder="New password (min. 8 characters)"
                    placeholderTextColor="#333333"
                    value={newPw}
                    onChangeText={t => { setNewPw(t); setPwError(''); }}
                    secureTextEntry={!showNewPw}
                  />
                  <TouchableOpacity onPress={() => setShowNewPw(!showNewPw)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>{showNewPw ? 'HIDE' : 'SHOW'}</Text>
                  </TouchableOpacity>
                </View>
              </View>

              {/* Confirm password */}
              <View style={{ gap: 6 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  Confirm New Password
                </Text>
                <TextInput
                  style={{
                    backgroundColor: '#0A0A0A', borderWidth: 1,
                    borderColor: '#2A2A2A', borderRadius: 0,
                    paddingHorizontal: 12, paddingVertical: 12,
                    color: '#FFFFFF', fontSize: 14,
                  }}
                  placeholder="Confirm new password"
                  placeholderTextColor="#333333"
                  value={confirmPw}
                  onChangeText={t => { setConfirmPw(t); setPwError(''); }}
                  secureTextEntry
                />
              </View>

              {/* Recovery key */}
              <View style={{ gap: 6 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  Recovery Key
                </Text>
                <RecoveryKeyInput
                  value={recoveryKeyInput}
                  onChange={v => { setRecoveryKeyInput(v); setPwError(''); }}
                />
              </View>

              {pwError ? (
                <Text style={{ color: '#f87171', fontSize: 12 }}>{pwError}</Text>
              ) : null}
              {pwSuccess ? (
                <Text style={{ color: '#4ade80', fontSize: 12 }}>{pwSuccess}</Text>
              ) : null}

              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity
                  style={{
                    flex: 1, borderWidth: 1, borderColor: '#2A2A2A',
                    borderRadius: 0, paddingVertical: 12, alignItems: 'center',
                  }}
                  onPress={() => setShowChangePw(false)}
                >
                  <Text style={{ color: '#666666', fontSize: 14 }}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1, backgroundColor: accent,
                    borderRadius: 0, paddingVertical: 12, alignItems: 'center',
                  }}
                  onPress={handleChangePassword}
                  disabled={pwLoading}
                >
                  {pwLoading
                    ? <ActivityIndicator color="#FFFFFF" size="small" />
                    : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>
                        Update
                      </Text>
                  }
                </TouchableOpacity>
              </View>
            </View>
          )}

          {/* ── PRIVACY ── */}
          <SectionHeader label="Appearance" />
          <View style={{ paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <Text style={{ color: '#888888', fontSize: 12, marginBottom: 14 }}>Accent Color</Text>
            <View style={{ flexDirection: 'row', gap: 12, flexWrap: 'wrap' }}>
              {ACCENT_COLORS.map(col => (
                <TouchableOpacity
                  key={col.id}
                  onPress={() => setAccent(col.hex)}
                  style={{ alignItems: 'center', gap: 6 }}
                >
                  <View style={{
                    width: 44, height: 44,
                    backgroundColor: col.hex,
                    borderWidth: accent === col.hex ? 3 : 1,
                    borderColor: accent === col.hex ? '#FFFFFF' : '#2A2A2A',
                  }} />
                  <Text style={{ color: accent === col.hex ? '#FFFFFF' : '#555555', fontSize: 11 }}>
                    {col.label}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>
          </View>

          <View style={{ paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <Text style={{ color: '#888888', fontSize: 12, marginBottom: 14 }}>Theme</Text>
            <View style={{ flexDirection: 'row', gap: 10 }}>
              {([
                { id: 'square', label: 'Squared · Mono', sub: 'sharp corners, monospace type' },
                { id: 'bubble', label: 'Bubbled · Soft', sub: 'rounded corners, system type' },
              ] as const).map(opt => {
                const selected = themeMode === opt.id;
                return (
                  <TouchableOpacity
                    key={opt.id}
                    onPress={() => setThemeMode(opt.id)}
                    style={{
                      flex: 1,
                      backgroundColor: selected ? '#141414' : 'transparent',
                      borderWidth: 1,
                      borderColor: selected ? accent : '#2A2A2A',
                      borderRadius: opt.id === 'bubble' ? 12 : 0,
                      padding: 14,
                      gap: 6,
                    }}
                  >
                    <Text style={{
                      color: selected ? '#FFFFFF' : '#888888',
                      fontWeight: '700',
                      fontSize: 13,
                      fontFamily: opt.id === 'bubble' ? undefined : 'ui-monospace',
                    }}>
                      {opt.label}
                    </Text>
                    <Text style={{ color: '#555555', fontSize: 11, lineHeight: 14 }}>{opt.sub}</Text>
                  </TouchableOpacity>
                );
              })}
            </View>
            <Text style={{ color: '#444444', fontSize: 11, marginTop: 10, lineHeight: 15 }}>
              Switching themes takes full effect after you move between screens once.
            </Text>
          </View>

          <SectionHeader label="Privacy" />

          {/* Default Post Protection */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
          }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Default Post Protection
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Auto-enable copyright protection on new posts
              </Text>
            </View>
            {loadingSettings ? (
              <ActivityIndicator size="small" color="#444444" />
            ) : (
              <Toggle
                value={settings.defaultPostProtection}
                onToggle={() => toggleSetting('defaultPostProtection', 'defaultPostProtection')}
                loading={togglingKey === 'defaultPostProtection'}
              />
            )}
          </View>

          {/* ── PRIVACY ── */}
          {/* Bio is edited from the Profile tab; this is the
              account-level privacy section the user toggles between
              public and followers-only here. */}
          <SectionHeader label="Privacy" />

          {/* Profile Visibility — public ↔ followers-only.
              Admin shadow-ban locks the toggle to private; the row
              renders disabled with an explanatory hint. */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            opacity: settings.profilePublicLocked ? 0.7 : 1,
          }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Profile Visibility
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                {settings.profilePublicLocked
                  ? 'Locked by an administrator — your profile is followers-only.'
                  : settings.profilePublic
                    ? 'Public — anyone can find and view your profile.'
                    : 'Followers-only — only people you approve can see your posts.'}
              </Text>
            </View>
            {loadingSettings ? (
              <ActivityIndicator size="small" color="#444444" />
            ) : (
              <Toggle
                value={settings.profilePublic}
                onToggle={() => toggleSetting('profilePublic', 'profilePublic')}
                loading={togglingKey === 'profilePublic' || settings.profilePublicLocked}
              />
            )}
          </View>

          {/* Require approval to follow */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
          }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Require approval to follow
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                {settings.requiresFollowApproval
                  ? 'New followers must wait until you accept.'
                  : 'Anyone can follow you without asking.'}
              </Text>
            </View>
            {loadingSettings ? (
              <ActivityIndicator size="small" color="#444444" />
            ) : (
              <Toggle
                value={settings.requiresFollowApproval}
                onToggle={() => toggleSetting('requiresFollowApproval', 'requiresFollowApproval')}
                loading={togglingKey === 'requiresFollowApproval'}
              />
            )}
          </View>

          {/* Let Adam (the platform AI) follow you — opt-in */}
          <View style={{
            flexDirection: 'row', alignItems: 'center',
            justifyContent: 'space-between',
            paddingHorizontal: 16, paddingVertical: 16,
            borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
          }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Let Adam follow you
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                {settings.allowAdamFollow
                  ? '@adam, our resident AI, can follow you. Turn off anytime.'
                  : '@adam (our AI) will never follow you unless you allow it.'}
              </Text>
            </View>
            {loadingSettings ? (
              <ActivityIndicator size="small" color="#444444" />
            ) : (
              <Toggle
                value={settings.allowAdamFollow}
                onToggle={() => toggleSetting('allowAdamFollow', 'allowAdamFollow')}
                loading={togglingKey === 'allowAdamFollow'}
              />
            )}
          </View>

          {/* Inbox */}
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}
            onPress={() => router.push('/inbox' as any)}
          >
            <View>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Inbox
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Send and receive @obi.lat email
              </Text>
            </View>
            <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
          </TouchableOpacity>

          {/* Data Export */}
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}
            onPress={() => router.push('/data-card' as any)}
          >
            <View>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Data Export
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Download all your Obi data and certificates
              </Text>
            </View>
            <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
          </TouchableOpacity>

          {/* Default Visibility */}
          <View style={{ borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <TouchableOpacity
              style={{
                flexDirection: 'row', alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 16, paddingVertical: 16,
              }}
              onPress={() => setShowVisibilityDropdown(!showVisibilityDropdown)}
            >
              <View style={{ flex: 1, marginRight: 16 }}>
                <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                  Default Post Visibility
                </Text>
                <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                  Default visibility when creating a new post
                </Text>
              </View>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
                <Text style={{ color: '#444444', fontSize: 13 }}>
                  {loadingSettings ? '...' : defaultVisibility === 'public' ? 'Public' : defaultVisibility === 'obi_only' ? 'Obi.lat Only' : 'Followers Only'}
                </Text>
                <Text style={{ color: '#444444', fontSize: 14 }}>
                  {showVisibilityDropdown ? '↑' : '↓'}
                </Text>
              </View>
            </TouchableOpacity>
            {showVisibilityDropdown && (
              <View style={{ marginHorizontal: 16, marginBottom: 12, borderWidth: 1, borderColor: '#2A2A2A', borderRadius: 0 }}>
                {[
                  { value: 'public', label: 'Public', sub: 'Visible to everyone' },
                  { value: 'obi_only', label: 'Obi.lat Only', sub: 'Logged-in Obi users only' },
                  { value: 'followers', label: 'Followers Only', sub: 'Only your followers' },
                ].filter(o => o.value !== defaultVisibility).map((option, index, arr) => (
                  <TouchableOpacity
                    key={option.value}
                    style={{
                      paddingHorizontal: 16, paddingVertical: 12,
                      borderBottomWidth: index < arr.length - 1 ? 1 : 0,
                      borderBottomColor: '#1A1A1A',
                      flexDirection: 'row', alignItems: 'center',
                      justifyContent: 'space-between',
                      backgroundColor: defaultVisibility === option.value ? '#1A1A1A' : 'transparent',
                    }}
                    onPress={async () => {
                      setDefaultVisibility(option.value);
                      setShowVisibilityDropdown(false);
                      try {
                        await fetch(`${API_URL}/api/users/me/settings`, {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                          body: JSON.stringify({ defaultVisibility: option.value }),
                        });
                      } catch {}
                    }}
                  >
                    <View>
                      <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: defaultVisibility === option.value ? '700' : '400' }}>
                        {option.label}
                      </Text>
                      <Text style={{ color: '#555555', fontSize: 12, marginTop: 2 }}>{option.sub}</Text>
                    </View>

                  </TouchableOpacity>
                ))}
              </View>
            )}
          </View>

          {/* ── LANGUAGE ── */}
          <SectionHeader label="Language" />
          <View style={{ marginBottom: 16 }}>
            <View style={{ paddingHorizontal: 16, paddingVertical: 12 }}>
              <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>Translate posts & messages</Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Show content in your language. Tap "See original" on any translated post to see what was actually written.
              </Text>
            </View>
            <View style={{ flexDirection: 'row', marginHorizontal: 16, marginBottom: 12, borderWidth: 1, borderColor: '#2A2A2A' }}>
              {([
                { value: 'en' as const, label: 'English' },
                { value: 'es' as const, label: 'Español' },
              ]).map((opt, i) => {
                const active = preferredLanguage === opt.value;
                return (
                  <TouchableOpacity
                    key={opt.value}
                    style={{
                      flex: 1, paddingVertical: 12, alignItems: 'center',
                      backgroundColor: active ? accent : 'transparent',
                      borderLeftWidth: i === 0 ? 0 : 1, borderLeftColor: '#2A2A2A',
                    }}
                    onPress={async () => {
                      if (preferredLanguage === opt.value) return;
                      setPreferredLanguage(opt.value);
                      setUiLanguage(opt.value);
                      // Persist locally + remotely BEFORE reloading.
                      try { await AsyncStorage.setItem('obi_ui_language', opt.value); } catch {}
                      try {
                        await fetch(`${API_URL}/api/users/me/settings`, {
                          method: 'PUT',
                          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
                          body: JSON.stringify({ preferredLanguage: opt.value }),
                        });
                      } catch {}
                      // Hard reload so every screen / Text remounts
                      // with the new language already in scope.
                      if (Platform.OS === 'web' && typeof window !== 'undefined') {
                        setTimeout(() => { try { window.location.reload(); } catch {} }, 50);
                      } else {
                        try {
                          // eslint-disable-next-line @typescript-eslint/no-var-requires
                          const { DevSettings } = require('react-native');
                          if (DevSettings?.reload) { setTimeout(() => DevSettings.reload(), 50); return; }
                        } catch {}
                        try {
                          // eslint-disable-next-line @typescript-eslint/no-var-requires
                          const Updates = require('expo-updates');
                          if (Updates?.reloadAsync) setTimeout(() => Updates.reloadAsync().catch(() => {}), 50);
                        } catch {}
                      }
                    }}
                  >
                    <Text style={{ color: active ? '#FFFFFF' : '#888888', fontSize: 13, fontWeight: active ? '700' : '500' }}>
                      {opt.label}
                    </Text>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>

          {/* ── NOTIFICATIONS ── */}
          <SectionHeader label="Notifications" />

          {[
            { label: 'Copyright Alerts', sub: 'Notify when crawler finds unauthorized copies', key: 'notifyCopyright' as keyof UserSettings, apiKey: 'notifyCopyright' },
            { label: 'New Followers', sub: 'Notify when someone follows you', key: 'notifyFollowers' as keyof UserSettings, apiKey: 'notifyFollowers' },
            { label: 'Messages', sub: 'Notify on new private messages', key: 'notifyMessages' as keyof UserSettings, apiKey: 'notifyMessages' },
          ].map(item => (
            <View key={item.key} style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}>
              <View style={{ flex: 1, marginRight: 16 }}>
                <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                  {item.label}
                </Text>
                <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                  {item.sub}
                </Text>
              </View>
              {loadingSettings ? (
                <ActivityIndicator size="small" color="#444444" />
              ) : (
                <Toggle
                  value={settings[item.key]}
                  onToggle={() => toggleSetting(item.key, item.apiKey)}
                  loading={togglingKey === item.key}
                />
              )}
            </View>
          ))}



          {/* ── LEGAL ── */}
          <SectionHeader label="Legal" />

          {[
            { label: 'Terms of Service', key: 'terms' as const },
            { label: 'Privacy Policy', key: 'privacy' as const },
            { label: 'Your Rights', sub: 'How Obi protects your content', key: 'rights' as const },
          ].map(item => (
            <TouchableOpacity
              key={item.key}
              style={{
                flexDirection: 'row', alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 16, paddingVertical: 16,
                borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
              }}
              onPress={() => setLegalModal(item.key)}
            >
              <View>
                <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                  {item.label}
                </Text>
                {item.sub && (
                  <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                    {item.sub}
                  </Text>
                )}
              </View>
              <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
            </TouchableOpacity>
          ))}


          {/* ── SOUND & FEEDBACK ── */}
          <SectionHeader label="Sound & Feedback" />

          {/* Click Sound toggle removed — all in-app audio (click +
              CRT static) was removed per user request. */}

          {/* CRT screen effect — scanlines + vignette over the
              Channels video. Off by default. Read by WebVideoFeed
              from the same AsyncStorage key on next mount. */}
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>CRT Screen Effect</Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>Scanlines + vignette over every video on Obi</Text>
            </View>
            <Toggle
              value={crtEnabled}
              onToggle={() => {
                const next = !crtEnabled;
                setCrtEnabled(next);
                AsyncStorage.setItem('obi_crt_filter', next ? 'true' : 'false').catch(() => {});
              }}
            />
          </View>



          {/* ── RECOVERY & SECURITY ── */}
          <SectionHeader label="Recovery & Security" />

          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <View style={{ flex: 1, marginRight: 16 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>Messages PIN Lock</Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>Require a 3-digit PIN to access Messages</Text>
            </View>
            <Toggle
              value={pinEnabled}
              onToggle={() => {
                setPinSetupMode(pinEnabled ? 'disable' : 'setup');
                setShowPinSetup(true);
              }}
            />
          </View>

          {pinEnabled && (
            <TouchableOpacity
              style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
              onPress={() => { setPinSetupMode('change'); setShowPinSetup(true); }}
            >
              <View>
                <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>Change PIN</Text>
                <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>Update your Messages PIN</Text>
              </View>
              <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
            </TouchableOpacity>
          )}

          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}
            onPress={() => router.push('/linked-accounts' as any)}
          >
            <View>
              <Text style={{ color: '#FFFFFF', fontWeight: '500', fontSize: 14 }}>
                Linked Accounts
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Other accounts you own — crawler will skip these
              </Text>
            </View>
            <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
          </TouchableOpacity>

          {/* ── DANGER ZONE ── */}
          <SectionHeader label="Danger Zone" />

          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}
            onPress={logout}
          >
            <Text style={{ color: '#f87171', fontWeight: '500', fontSize: 14 }}>
              Sign Out
            </Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center',
              justifyContent: 'space-between',
              paddingHorizontal: 16, paddingVertical: 16,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}
            onPress={() => setShowDelete(true)}
          >
            <View>
              <Text style={{ color: '#f87171', fontWeight: '500', fontSize: 14 }}>
                Delete Account
              </Text>
              <Text style={{ color: '#444444', fontSize: 12, marginTop: 2 }}>
                Permanently delete your account and all data
              </Text>
            </View>
            <Text style={{ color: '#444444', fontSize: 14 }}>›</Text>
          </TouchableOpacity>

          <View style={{ height: 40 }} />
        </ScrollView>

        {/* ── Legal Modal ── */}
        <Modal
          visible={legalModal !== null}
          transparent
          animationType="slide"
          onRequestClose={() => setLegalModal(null)}
        >
          <View style={{
            flex: 1, backgroundColor: 'rgba(0,0,0,0.9)',
            justifyContent: 'flex-end',
          }}>
            <View style={{
              backgroundColor: '#0A0A0A', borderTopWidth: 1,
              borderTopColor: '#2A2A2A', maxHeight: '80%',
            }}>
              <View style={{
                flexDirection: 'row', alignItems: 'center',
                justifyContent: 'space-between',
                paddingHorizontal: 20, paddingVertical: 16,
                borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
              }}>
                <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>
                  {legalModal ? legalContent[legalModal].title : ''}
                </Text>
                <TouchableOpacity onPress={() => setLegalModal(null)}>
                  <Text style={{ color: '#666666', fontSize: 20 }}>✕</Text>
                </TouchableOpacity>
              </View>
              <ScrollView style={{ padding: 20 }}>
                <Text style={{
                  color: '#AAAAAA', fontSize: 13,
                  lineHeight: 22,
                }}>
                  {legalModal ? legalContent[legalModal].body : ''}
                </Text>
                <View style={{ height: 40 }} />
              </ScrollView>
            </View>
          </View>
        </Modal>

        {/* ── Delete Account Modal ── */}
        <Modal
          visible={showDelete}
          transparent
          animationType="fade"
          onRequestClose={() => setShowDelete(false)}
        >
          <View style={{
            flex: 1, backgroundColor: 'rgba(0,0,0,0.85)',
            alignItems: 'center', justifyContent: 'center', padding: 32,
          }}>
            <View style={{
              backgroundColor: '#141414', borderWidth: 1,
              borderColor: '#2A2A2A', borderRadius: 0,
              padding: 24, width: '100%', maxWidth: 400, gap: 16,
            }}>
              <Text style={{ color: '#f87171', fontSize: 20, fontWeight: '700' }}>
                Delete Account
              </Text>
              <Text style={{ color: '#666666', fontSize: 14, lineHeight: 22 }}>
                This is permanent and cannot be undone. Your posts, certificates, and all data will be deleted. Your ownership certificates exist on any PDFs you have already downloaded.
              </Text>

              <View style={{
                backgroundColor: '#1A0A0A', borderWidth: 1,
                borderColor: '#3A1A1A', borderRadius: 0, padding: 12,
                borderLeftWidth: 2, borderLeftColor: '#f87171',
              }}>
                <Text style={{ color: '#f87171', fontSize: 12, fontWeight: '700' }}>
                  ⚠ This cannot be reversed
                </Text>
              </View>

              <View style={{ gap: 6 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                  Confirm with your password
                </Text>
                <View style={{
                  flexDirection: 'row', alignItems: 'center',
                  backgroundColor: '#0A0A0A', borderWidth: 1,
                  borderColor: '#2A2A2A', borderRadius: 0, paddingHorizontal: 12,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 14, color: '#FFFFFF', fontSize: 14 }}
                    placeholder="Your password"
                    placeholderTextColor="#333333"
                    value={deletePw}
                    onChangeText={t => { setDeletePw(t); setDeleteError(''); }}
                    secureTextEntry={!showDeletePw}
                  />
                  <TouchableOpacity onPress={() => setShowDeletePw(!showDeletePw)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>{showDeletePw ? 'HIDE' : 'SHOW'}</Text>
                  </TouchableOpacity>
                </View>
                {deleteError ? (
                  <Text style={{ color: '#f87171', fontSize: 12 }}>{deleteError}</Text>
                ) : null}
              </View>

              <View style={{ flexDirection: 'row', gap: 10 }}>
                <TouchableOpacity
                  style={{
                    flex: 1, borderWidth: 1, borderColor: '#2A2A2A',
                    borderRadius: 0, paddingVertical: 14, alignItems: 'center',
                  }}
                  onPress={() => {
                    setShowDelete(false);
                    setDeletePw('');
                    setDeleteError('');
                  }}
                >
                  <Text style={{ color: '#FFFFFF', fontSize: 14 }}>Cancel</Text>
                </TouchableOpacity>
                <TouchableOpacity
                  style={{
                    flex: 1, backgroundColor: 'rgba(127,29,29,0.6)',
                    borderWidth: 1, borderColor: 'rgba(248,113,113,0.4)',
                    borderRadius: 0, paddingVertical: 14, alignItems: 'center',
                  }}
                  onPress={handleDeleteAccount}
                  disabled={deleteLoading}
                >
                  {deleteLoading
                    ? <ActivityIndicator color="#f87171" size="small" />
                    : <Text style={{ color: '#f87171', fontWeight: '700', fontSize: 14 }}>
                        Delete Forever
                      </Text>
                  }
                </TouchableOpacity>
              </View>
            </View>
          </View>
        </Modal>

        <PinSetupModal
          visible={showPinSetup}
          mode={pinSetupMode}
          onSuccess={() => { setShowPinSetup(false); setPinEnabled(pinSetupMode !== 'disable'); }}
          onCancel={() => setShowPinSetup(false)}
        />

      </Container>
    </SafeAreaView>
  );
}
