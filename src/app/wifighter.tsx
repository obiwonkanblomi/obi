import { useState, useEffect, useCallback, useMemo } from 'react';
import { View, TouchableOpacity, ScrollView, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, useLocalSearchParams } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Container } from '@/components/container';
import { LOGO_URI } from '@/assets/logoData';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { mediaUri } from '@/config';
import {
  listProtected, scan, decide, downloadDossier, blockUser, fetchHistory,
  WIFIGHTER_INSTALLED_KEY,
  type ProtectedPost, type Match, type WiFighterAction,
} from '@/lib/wifighter';

// WiFighter — the in-Obi content-theft scanner.
//
// Three view states share this screen:
//   1. Install gate (first-time only, AsyncStorage flag)
//   2. List of viewer's protected posts
//   3. Detail view for one selected protected post: full post info,
//      "Run WiFighter Scan" button, and scan results (matches with
//      per-match action buttons) once a scan has completed.
//
// Only ONE scan can be in flight at a time per device — `isScanning`
// is page-level state, the Run Scan button disables when true, and
// the list view shows an inline "scan in progress" hint so the user
// knows they have to wait before picking a different post. Manual
// scans do NOT create notifications; that's reserved for the nightly
// push job (jobs/wifighter-nightly.js). Matches show in this UI only.

export default function WiFighter() {
  const { accent } = useAccent();
  const { token } = useAuthStore() as any;
  const params = useLocalSearchParams<{ postId?: string }>();

  const [installed, setInstalled] = useState<boolean | null>(null);
  const [installing, setInstalling] = useState(false);
  const [protectedPosts, setProtectedPosts] = useState<ProtectedPost[]>([]);
  const [loadingProtected, setLoadingProtected] = useState(false);
  const [selectedPostId, setSelectedPostId] = useState<string | null>(null);
  const [scanResult, setScanResult] = useState<{ matches: Match[]; history: Match[] } | null>(null);
  const [isScanning, setIsScanning] = useState(false);
  const [scanError, setScanError] = useState<string | null>(null);
  const [isDownloadingDossier, setIsDownloadingDossier] = useState(false);
  // Per-thief block state. One block applies across every card for
  // that thief (a thief can have multiple matched posts on the same
  // original), so we lift this to the page rather than tracking it
  // inside each MatchCard.
  const [blockedThieves, setBlockedThieves] = useState<Set<string>>(new Set());
  const [blockingThief, setBlockingThief] = useState<string | null>(null);

  const handleBlockThief = useCallback(async (username: string) => {
    if (!token || blockedThieves.has(username) || blockingThief) return;
    setBlockingThief(username);
    setScanError(null);
    try {
      await blockUser(token, username);
      setBlockedThieves(prev => new Set([...prev, username]));
    } catch (e: any) {
      setScanError(e?.message || 'Block failed');
    } finally {
      setBlockingThief(null);
    }
  }, [token, blockedThieves, blockingThief]);

  const handleDownloadDossier = useCallback(async () => {
    if (!selectedPostId || !token || isDownloadingDossier) return;
    setIsDownloadingDossier(true);
    setScanError(null);
    try {
      await downloadDossier(token, selectedPostId);
    } catch (e: any) {
      setScanError(e?.message || 'Download failed');
    } finally {
      setIsDownloadingDossier(false);
    }
  }, [selectedPostId, token, isDownloadingDossier]);

  useEffect(() => {
    AsyncStorage.getItem(WIFIGHTER_INSTALLED_KEY).then(v => setInstalled(v === '1'));
  }, []);

  useEffect(() => {
    if (!installed || !token) return;
    setLoadingProtected(true);
    listProtected(token)
      .then(setProtectedPosts)
      .catch(() => setProtectedPosts([]))
      .finally(() => setLoadingProtected(false));
  }, [installed, token]);

  // Deep-link: ?postId=X from the PostCard WF badge OR from a nightly
  // hit notification → land on the detail view for that post. The user
  // explicitly taps Run Scan from there; we no longer auto-scan on
  // arrival (the explicit-button flow is what the user asked for).
  useEffect(() => {
    if (!installed || !token || !params.postId) return;
    setSelectedPostId(String(params.postId));
    setScanResult(null);
    setScanError(null);
  }, [installed, token, params.postId]);

  // Auto-load history whenever a post is selected. This is the cheap
  // query (just past decisions, no Hamming work) and gives the user
  // a persistent audit trail without having to remember to re-scan.
  // The Run Scan button still does the active matching for NEW hits.
  useEffect(() => {
    if (!installed || !token || !selectedPostId) return;
    fetchHistory(token, selectedPostId)
      .then(history => {
        setScanResult(prev => prev
          ? { ...prev, history }
          : { matches: [], history });
      })
      .catch(() => {});
  }, [installed, token, selectedPostId]);

  const selectedPost = useMemo(
    () => protectedPosts.find(p => p.id === selectedPostId) || null,
    [protectedPosts, selectedPostId]
  );

  const handleInstall = useCallback(async () => {
    setInstalling(true);
    await new Promise(r => setTimeout(r, 1200));
    await AsyncStorage.setItem(WIFIGHTER_INSTALLED_KEY, '1');
    setInstalled(true);
    setInstalling(false);
  }, []);

  const handleRunScan = useCallback(async () => {
    if (!selectedPostId || !token || isScanning) return;
    setIsScanning(true);
    setScanError(null);
    setScanResult(null);
    try {
      const result = await scan(token, selectedPostId);
      setScanResult(result);
    } catch (e: any) {
      setScanError(e?.message || 'Scan failed');
    } finally {
      setIsScanning(false);
    }
  }, [selectedPostId, token, isScanning]);

  const handleDecide = useCallback(async (matchedPostId: string, action: WiFighterAction) => {
    if (!selectedPostId || !scanResult || !token) return;
    setScanError(null);
    // Snapshot the match so we can roll it back into the matches list
    // if the /decide call fails.
    const moved = scanResult.matches.find(m => m.post_id === matchedPostId);
    if (!moved) return;
    const decidedMatch: Match = {
      ...moved,
      action,
      status: action === 'take_down' ? 'executed' : 'pending',
      decided_at: new Date().toISOString(),
    };
    // Optimistic: move the card from matches → history so it stays
    // visible with a status banner (audit trail + profile nav still
    // works) instead of disappearing.
    setScanResult(s => s ? {
      matches: s.matches.filter(m => m.post_id !== matchedPostId),
      history: [decidedMatch, ...s.history],
    } : s);
    try {
      await decide(token, selectedPostId, matchedPostId, action);
    } catch (e: any) {
      setScanError(e?.message || 'Action failed');
      // Rollback — put the card back into the actionable matches list.
      setScanResult(s => s ? {
        matches: [moved, ...s.matches],
        history: s.history.filter(h => h.post_id !== matchedPostId),
      } : s);
    }
  }, [selectedPostId, scanResult, token]);

  const goBack = useCallback(() => {
    if (selectedPostId) {
      setSelectedPostId(null);
      setScanResult(null);
      setScanError(null);
    } else {
      router.back();
    }
  }, [selectedPostId]);

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{
          paddingHorizontal: 16, paddingVertical: 14,
          flexDirection: 'row', alignItems: 'center', gap: 12,
          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity
            style={{ width: 32, height: 32, alignItems: 'center', justifyContent: 'center' }}
            onPress={goBack}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>
            {selectedPostId ? 'Protected post' : 'WiFighter'}
          </Text>
        </View>

        {installed === false && (
          <View style={{ flex: 1, paddingHorizontal: 24, justifyContent: 'center', alignItems: 'center', gap: 16 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 16 }}>
              <Image source={{ uri: LOGO_URI }} style={{ width: 80, height: 64 }} resizeMode="contain" />
              <Image source={require('../../assets/WiFighter_Icon.png')} style={{ width: 64, height: 64 }} resizeMode="contain" />
            </View>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', textAlign: 'center' }}>
              Install WiFighter on this device
            </Text>
            <Text style={{ color: '#888888', fontSize: 13, lineHeight: 19, textAlign: 'center' }}>
              WiFighter scans Obi for stolen reuploads of your protected
              content. The engine runs on your phone — install once and
              use it whenever you want.
            </Text>
            <TouchableOpacity
              disabled={installing}
              onPress={handleInstall}
              style={{
                backgroundColor: installing ? '#141414' : accent,
                paddingHorizontal: 24, paddingVertical: 14,
                borderWidth: installing ? 1 : 0, borderColor: '#2A2A2A',
                marginTop: 12, minWidth: 200, alignItems: 'center',
              }}
            >
              {installing
                ? <ActivityIndicator color={accent} />
                : <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700', letterSpacing: 1 }}>INSTALL</Text>}
            </TouchableOpacity>
          </View>
        )}

        {/* Logo row — list view only; the detail view gives the post
            its own breathing room without competing with branding. */}
        {installed && !selectedPostId && (
          <View style={{
            flexDirection: 'row', alignItems: 'center', justifyContent: 'center',
            gap: 12, paddingTop: 16, paddingBottom: 8,
          }}>
            <Image source={{ uri: LOGO_URI }} style={{ width: 60, height: 48 }} resizeMode="contain" />
            <Image source={require('../../assets/WiFighter_Icon.png')} style={{ width: 48, height: 48 }} resizeMode="contain" />
          </View>
        )}

        {installed && !selectedPostId && (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 12 }}>
            <Text style={{ color: '#888888', fontSize: 11, letterSpacing: 1, textTransform: 'uppercase' }}>
              Your protected posts
            </Text>
            {isScanning && (
              <View style={{
                padding: 12, backgroundColor: '#1A1A1A',
                borderWidth: 1, borderColor: accent,
                flexDirection: 'row', alignItems: 'center', gap: 10,
              }}>
                <ActivityIndicator color={accent} size="small" />
                <Text style={{ color: accent, fontSize: 11, letterSpacing: 1, fontWeight: '700', flex: 1 }}>
                  SCAN IN PROGRESS — only one runs at a time
                </Text>
              </View>
            )}
            {loadingProtected ? (
              <View style={{ paddingVertical: 40, alignItems: 'center' }}>
                <ActivityIndicator color={accent} />
              </View>
            ) : protectedPosts.length === 0 ? (
              <View style={{ paddingVertical: 40, alignItems: 'center' }}>
                <Text style={{ color: '#666666', fontSize: 13, textAlign: 'center' }}>
                  No protected posts yet. Mark a post as "original" when you create it to make it scannable.
                </Text>
              </View>
            ) : (
              protectedPosts.map(p => (
                <TouchableOpacity
                  key={p.id}
                  onPress={() => {
                    setSelectedPostId(p.id);
                    setScanResult(null);
                    setScanError(null);
                  }}
                  style={{
                    flexDirection: 'row', alignItems: 'center', gap: 12,
                    backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 12,
                  }}
                >
                  <View style={{ width: 56, height: 56, backgroundColor: '#0A0A0A', overflow: 'hidden' }}>
                    {p.media_url ? (
                      <Image source={{ uri: mediaUri(p.media_url) || undefined }} style={{ width: 56, height: 56 }} resizeMode="cover" />
                    ) : (
                      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ color: '#444444', fontSize: 20 }}>·</Text>
                      </View>
                    )}
                  </View>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={2}>
                      {p.caption || `Untitled ${p.media_type}`}
                    </Text>
                    <Text style={{ color: '#666666', fontSize: 11 }}>
                      Tap to open & scan
                    </Text>
                  </View>
                  <Text style={{ color: accent, fontSize: 18 }}>›</Text>
                </TouchableOpacity>
              ))
            )}
          </ScrollView>
        )}

        {installed && selectedPostId && (
          <ScrollView style={{ flex: 1 }} contentContainerStyle={{ padding: 16, gap: 16 }}>
            {selectedPost ? (
              <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 12, gap: 10 }}>
                <View style={{ flexDirection: 'row', gap: 12 }}>
                  <View style={{ width: 80, height: 80, backgroundColor: '#0A0A0A', overflow: 'hidden', flexShrink: 0 }}>
                    {selectedPost.media_url ? (
                      <Image source={{ uri: mediaUri(selectedPost.media_url) || undefined }} style={{ width: 80, height: 80 }} resizeMode="cover" />
                    ) : (
                      <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                        <Text style={{ color: '#444444', fontSize: 24 }}>·</Text>
                      </View>
                    )}
                  </View>
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }} numberOfLines={3}>
                      {selectedPost.caption || `Untitled ${selectedPost.media_type}`}
                    </Text>
                    <Text style={{ color: '#888888', fontSize: 11 }}>
                      {selectedPost.media_type} · posted {new Date(selectedPost.created_at).toLocaleDateString()}
                    </Text>
                    <Text style={{ color: '#444444', fontSize: 10, fontFamily: 'ui-monospace' }} numberOfLines={1}>
                      pHash {(selectedPost.phash_image || selectedPost.phash_video || '').slice(0, 16)}…
                    </Text>
                  </View>
                </View>
              </View>
            ) : (
              <View style={{ paddingVertical: 24, alignItems: 'center' }}>
                <Text style={{ color: '#666666', fontSize: 13 }}>Loading post…</Text>
              </View>
            )}

            <TouchableOpacity
              disabled={isScanning || !selectedPost}
              onPress={handleRunScan}
              style={{
                backgroundColor: isScanning ? '#141414' : accent,
                borderWidth: isScanning ? 1 : 0, borderColor: '#2A2A2A',
                paddingVertical: 16, alignItems: 'center', justifyContent: 'center',
                flexDirection: 'row', gap: 10,
              }}
            >
              {isScanning ? (
                <>
                  <ActivityIndicator color={accent} size="small" />
                  <Text style={{ color: accent, fontSize: 13, fontWeight: '700', letterSpacing: 1.5 }}>
                    SCANNING OBI…
                  </Text>
                </>
              ) : (
                <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700', letterSpacing: 1.5 }}>
                  RUN WIFIGHTER SCAN
                </Text>
              )}
            </TouchableOpacity>

            {!isScanning && !scanResult && !scanError && (
              <Text style={{ color: '#555555', fontSize: 11, textAlign: 'center', lineHeight: 16 }}>
                Tap above to scan Obi for reuploads of this post. Only one scan can run at a time.
              </Text>
            )}

            {scanError && (
              <View style={{ padding: 16, backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)' }}>
                <Text style={{ color: '#f87171', fontSize: 13 }}>{scanError}</Text>
              </View>
            )}

            {scanResult && scanResult.matches.length === 0 && scanResult.history.length === 0 && (
              <View style={{ paddingVertical: 30, alignItems: 'center', gap: 6 }}>
                <Text style={{ color: '#22c55e', fontSize: 14, fontWeight: '700' }}>No matches found</Text>
                <Text style={{ color: '#666666', fontSize: 12 }}>Your content appears to be unique on Obi.</Text>
              </View>
            )}

            {scanResult && scanResult.matches.length === 0 && scanResult.history.length > 0 && (
              <View style={{ paddingVertical: 20, alignItems: 'center', gap: 4 }}>
                <Text style={{ color: '#22c55e', fontSize: 13, fontWeight: '700' }}>No NEW matches</Text>
                <Text style={{ color: '#666666', fontSize: 11 }}>See past decisions below.</Text>
              </View>
            )}

            {scanResult && scanResult.matches.length > 0 && (
              <>
                <Text style={{ color: '#888888', fontSize: 11, letterSpacing: 1, textTransform: 'uppercase' }}>
                  {scanResult.matches.length} NEW match{scanResult.matches.length === 1 ? '' : 'es'} on Obi
                </Text>
                {scanResult.matches.map(m => (
                  <MatchCard
                    key={m.post_id}
                    match={m}
                    isBlocked={blockedThieves.has(m.thief_username)}
                    isBlocking={blockingThief === m.thief_username}
                    onDecide={(action) => handleDecide(m.post_id, action)}
                    onBlock={() => handleBlockThief(m.thief_username)}
                  />
                ))}
              </>
            )}

            {scanResult && scanResult.history.length > 0 && (
              <>
                <Text style={{
                  color: '#888888', fontSize: 11, letterSpacing: 1,
                  textTransform: 'uppercase', marginTop: 8,
                  borderTopWidth: 1, borderTopColor: '#1A1A1A', paddingTop: 16,
                }}>
                  Previously acted on ({scanResult.history.length})
                </Text>
                <Text style={{ color: '#555555', fontSize: 11, lineHeight: 16 }}>
                  Tap a card to view the thief's profile and check for repeat infringements.
                </Text>
                {scanResult.history.map(m => (
                  <MatchCard
                    key={m.post_id}
                    match={m}
                    isBlocked={blockedThieves.has(m.thief_username)}
                    isBlocking={blockingThief === m.thief_username}
                    onBlock={() => handleBlockThief(m.thief_username)}
                  />
                ))}
              </>
            )}

            {scanResult && (scanResult.matches.length > 0 || scanResult.history.length > 0) && (
              <TouchableOpacity
                disabled={isDownloadingDossier}
                onPress={handleDownloadDossier}
                style={{
                  marginTop: 12, paddingVertical: 14,
                  borderWidth: 1, borderColor: '#2A2A2A',
                  backgroundColor: isDownloadingDossier ? '#0F0F0F' : '#141414',
                  alignItems: 'center', justifyContent: 'center',
                  flexDirection: 'row', gap: 10,
                }}
              >
                {isDownloadingDossier ? (
                  <>
                    <ActivityIndicator color={accent} size="small" />
                    <Text style={{ color: accent, fontSize: 12, fontWeight: '700', letterSpacing: 1.5 }}>
                      GENERATING PDF…
                    </Text>
                  </>
                ) : (
                  <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '700', letterSpacing: 1.5 }}>
                    DOWNLOAD PDF DOSSIER
                  </Text>
                )}
              </TouchableOpacity>
            )}
          </ScrollView>
        )}
      </Container>
    </SafeAreaView>
  );
}

function MatchCard({ match, onDecide, isBlocked, isBlocking, onBlock }: {
  match: Match;
  // When omitted, the card renders in read-only "decided" mode with a
  // status banner instead of action buttons. The header still routes
  // to the thief's profile either way so the user can investigate.
  onDecide?: (action: WiFighterAction) => void;
  isBlocked?: boolean;
  isBlocking?: boolean;
  onBlock?: () => void;
}) {
  const verdictColor = match.verdict === 'identical' ? '#22c55e' : '#eab308';
  const isDecided = !!match.action;
  return (
    <View style={{
      backgroundColor: '#141414', borderWidth: 1,
      borderColor: isDecided ? '#1A1A1A' : '#2A2A2A',
      opacity: isDecided ? 0.85 : 1,
    }}>
      <TouchableOpacity
        onPress={() => router.push(`/user/${match.thief_username}` as any)}
        style={{
          flexDirection: 'row', alignItems: 'center', gap: 10,
          padding: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}
      >
        <View style={{ width: 36, height: 36, backgroundColor: '#1A1A1A', overflow: 'hidden' }}>
          {match.thief_avatar_url ? (
            <Image source={{ uri: mediaUri(match.thief_avatar_url) || undefined }} style={{ width: 36, height: 36 }} resizeMode="cover" />
          ) : (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>{match.thief_username[0]?.toUpperCase()}</Text>
            </View>
          )}
        </View>
        <View style={{ flex: 1 }}>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 13 }}>@{match.thief_username}</Text>
          <Text style={{ color: '#666666', fontSize: 11 }} numberOfLines={1}>
            {match.caption || `Untitled ${match.media_type}`}
          </Text>
        </View>
        <Text style={{ color: verdictColor, fontSize: 11, fontWeight: '700', letterSpacing: 1 }}>
          {match.verdict.toUpperCase()}
        </Text>
      </TouchableOpacity>

      {(match.thief_visibility || match.thief_ownership_type) && (
        <View style={{
          paddingHorizontal: 12, paddingTop: 8, paddingBottom: 4,
          flexDirection: 'row', gap: 6, flexWrap: 'wrap',
        }}>
          {match.thief_visibility && (
            <ClaimBadge text={visibilityLabel(match.thief_visibility)} kind="visibility" value={match.thief_visibility} />
          )}
          {match.thief_ownership_type && (
            <ClaimBadge text={ownershipLabel(match.thief_ownership_type)} kind="ownership" value={match.thief_ownership_type} />
          )}
        </View>
      )}

      <View style={{
        paddingHorizontal: 12, paddingVertical: 8,
        flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
      }}>
        <Text style={{ color: '#888888', fontSize: 11, flex: 1 }} numberOfLines={1}>
          Hamming distance {match.distance} · posted {new Date(match.created_at).toLocaleDateString()}
        </Text>
        {onBlock && (
          isBlocked ? (
            <Text style={{ color: '#DC2626', fontSize: 10, fontWeight: '800', letterSpacing: 1 }}>
              ✓ BLOCKED
            </Text>
          ) : (
            <TouchableOpacity
              disabled={isBlocking}
              onPress={onBlock}
              style={{
                paddingHorizontal: 10, paddingVertical: 4,
                borderWidth: 1, borderColor: '#2A2A2A',
                backgroundColor: '#0F0F0F',
              }}
            >
              {isBlocking
                ? <ActivityIndicator color="#888888" size="small" />
                : <Text style={{ color: '#888888', fontSize: 10, fontWeight: '700', letterSpacing: 1 }}>BLOCK @{match.thief_username.length > 12 ? match.thief_username.slice(0, 12) + '…' : match.thief_username}</Text>}
            </TouchableOpacity>
          )
        )}
      </View>

      {isDecided ? (
        <DecidedBanner action={match.action!} status={match.status} decidedAt={match.decided_at} />
      ) : (
        <View style={{ flexDirection: 'row', borderTopWidth: 1, borderTopColor: '#1A1A1A' }}>
          <ActionButton label="Leave up" disabled={false} onPress={() => onDecide?.('leave_up')} />
          <ActionButton label="Followers only" disabled={false} onPress={() => onDecide?.('followers_only')} />
          <ActionButton label="TAKE DOWN" disabled={false} onPress={() => onDecide?.('take_down')} dangerColor="#DC2626" />
        </View>
      )}
    </View>
  );
}

function visibilityLabel(v: string): string {
  return ({
    public: 'PUBLIC',
    followers: 'FOLLOWERS ONLY',
    obi_only: 'OBI ONLY',
    private: 'PRIVATE',
  } as Record<string, string>)[v] || v.toUpperCase();
}

function ownershipLabel(o: string): string {
  return ({
    original: 'CLAIMS ORIGINAL',
    free_use: 'FAIR USE',
    attributed: 'ATTRIBUTED',
    repost: 'REPOST',
  } as Record<string, string>)[o] || o.toUpperCase();
}

// Color the badges by severity from the rightful creator's POV:
// red (most concerning) = thief claimed your work as their original,
// or is broadcasting publicly. Amber = hidden behind a private
// audience. Gray = neutral.
function ClaimBadge({ text, kind, value }: { text: string; kind: 'visibility' | 'ownership'; value: string }) {
  let color = '#888888';
  let bg = '#0F0F0F';
  let border = '#2A2A2A';
  if (kind === 'ownership' && value === 'original') {
    color = '#DC2626'; bg = 'rgba(220,38,38,0.10)'; border = '#DC2626';
  } else if (kind === 'visibility' && value === 'public') {
    color = '#DC2626'; bg = 'rgba(220,38,38,0.10)'; border = '#DC2626';
  } else if (kind === 'visibility' && (value === 'followers' || value === 'private')) {
    color = '#eab308'; bg = 'rgba(234,179,8,0.10)'; border = 'rgba(234,179,8,0.4)';
  } else if (kind === 'ownership' && value === 'attributed') {
    color = '#22c55e'; bg = 'rgba(34,197,94,0.10)'; border = 'rgba(34,197,94,0.4)';
  }
  return (
    <View style={{
      paddingHorizontal: 8, paddingVertical: 3,
      borderWidth: 1, borderColor: border, backgroundColor: bg,
    }}>
      <Text style={{ color, fontSize: 9, fontWeight: '800', letterSpacing: 0.8 }}>{text}</Text>
    </View>
  );
}

function DecidedBanner({ action, status, decidedAt }: {
  action: WiFighterAction;
  status?: 'pending' | 'executed' | 'dismissed';
  decidedAt?: string;
}) {
  const cfg = action === 'take_down' ? {
    bg: 'rgba(220,38,38,0.15)', border: '#DC2626', color: '#DC2626',
    label: status === 'executed' ? 'REMOVED' : 'TAKEDOWN REQUESTED',
  } : action === 'followers_only' ? {
    bg: 'rgba(234,179,8,0.10)', border: 'rgba(234,179,8,0.4)', color: '#eab308',
    label: 'FOLLOWERS-ONLY · ADMIN REVIEW',
  } : {
    bg: '#0F0F0F', border: '#2A2A2A', color: '#888888',
    label: 'LEFT UP · NOTED FOR RECORD',
  };
  return (
    <View style={{
      paddingVertical: 12, paddingHorizontal: 12,
      alignItems: 'center', justifyContent: 'center',
      backgroundColor: cfg.bg, borderTopWidth: 1, borderTopColor: cfg.border,
    }}>
      <Text style={{ color: cfg.color, fontSize: 11, fontWeight: '800', letterSpacing: 1.5 }}>
        {cfg.label}
      </Text>
      {decidedAt && (
        <Text style={{ color: '#555555', fontSize: 10, marginTop: 4 }}>
          {new Date(decidedAt).toLocaleString()}
        </Text>
      )}
    </View>
  );
}

function ActionButton({ label, disabled, onPress, dangerColor }: {
  label: string; disabled: boolean; onPress: () => void; dangerColor?: string;
}) {
  return (
    <TouchableOpacity
      disabled={disabled}
      onPress={onPress}
      style={{
        flex: 1, paddingVertical: 12, alignItems: 'center', justifyContent: 'center',
        borderRightWidth: 1, borderRightColor: '#1A1A1A',
        backgroundColor: disabled ? '#0A0A0A' : 'transparent',
      }}
    >
      <Text style={{
        color: disabled ? '#444444' : (dangerColor || '#FFFFFF'),
        fontSize: 11, fontWeight: '700', letterSpacing: 1,
      }}>
        {label.toUpperCase()}
      </Text>
    </TouchableOpacity>
  );
}
