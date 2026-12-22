// Obi Games — a gallery of playable browser games (Doom/UZDoom .pk3s). Tap a
// card to play it in the cross-origin-isolated player (live-origin.obi.lat).
// Admins get an upload flow that PUTs the .pk3 straight to R2 (bypassing the
// tunnel's size cap), then the backend normalizes + publishes it.
import { useEffect, useState, useCallback } from 'react';
import {
  View, TouchableOpacity, FlatList, ActivityIndicator, ScrollView,
  Platform, Linking, useWindowDimensions, TextInput,
} from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { API_URL, mediaUri } from '@/config';
import { GamesIcon, TrophyIcon } from '@/components/nav-icons';
import { useAccent } from '@/contexts/accent-context';
import { useAuthStore } from '@/stores/auth';

interface Game {
  id: string; title: string; description: string; iwad: string;
  coverUrl: string | null; creator: { username: string; displayName: string } | null;
  playCount: number; bytes: number | null; playUrl: string; createdAt: string;
}

const BG = '#0A0A0A';
const CARD = '#141821';

function fmtMB(n: number | null) { return n ? `${Math.round(n / 1048576)} MB` : ''; }
function fmtTime(sec: number) { sec = sec | 0; const m = (sec / 60) | 0, s = sec % 60; return `${m}:${s < 10 ? '0' : ''}${s}`; }

// Web file picker → returns a File (upload is web-first; native TODO).
function pickFile(accept: string): Promise<File | null> {
  return new Promise((resolve) => {
    if (Platform.OS !== 'web') { resolve(null); return; }
    const inp = document.createElement('input');
    inp.type = 'file'; inp.accept = accept;
    inp.onchange = () => resolve(inp.files && inp.files[0] ? inp.files[0] : null);
    inp.click();
  });
}

// Direct PUT to a presigned R2 URL with progress. Content-Type MUST match the
// type the backend presigned with.
function putR2(url: string, file: File, contentType: string, onProgress?: (p: number) => void): Promise<void> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url, true);
    xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => { if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total); };
    xhr.onload = () => (xhr.status >= 200 && xhr.status < 300) ? resolve() : reject(new Error('upload HTTP ' + xhr.status));
    xhr.onerror = () => reject(new Error('upload failed'));
    xhr.send(file);
  });
}

function GameCard({ game, width, accent, onPlay, onEdit, onBoard }: { game: Game; width: number; accent: string; onPlay: (g: Game) => void; onEdit?: (g: Game) => void; onBoard?: (g: Game) => void }) {
  return (
    <TouchableOpacity onPress={() => onPlay(game)} activeOpacity={0.85}
      style={{ width, backgroundColor: CARD, borderRadius: 12, overflow: 'hidden', margin: 8, borderWidth: 1, borderColor: '#232a36' }}>
      <View style={{ width: '100%', aspectRatio: 16 / 9, backgroundColor: '#0d1017', alignItems: 'center', justifyContent: 'center' }}>
        {game.coverUrl
          ? <Image source={{ uri: mediaUri(game.coverUrl) }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
          : <GamesIcon color="#33465e" size={40} />}
        {onEdit && (
          <TouchableOpacity onPress={() => onEdit(game)}
            style={{ position: 'absolute', left: 8, top: 8, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 16, paddingHorizontal: 10, paddingVertical: 5, borderWidth: 1, borderColor: '#3a4658' }}>
            <Text style={{ color: '#cfe', fontSize: 11, fontWeight: '700' }}>✎ Edit</Text>
          </TouchableOpacity>
        )}
        {onBoard && (
          <TouchableOpacity onPress={() => onBoard(game)}
            style={{ position: 'absolute', right: 8, top: 8, backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: 16, paddingHorizontal: 9, paddingVertical: 5, borderWidth: 1, borderColor: '#3a4658' }}>
            <TrophyIcon color={accent} size={15} />
          </TouchableOpacity>
        )}
        <View style={{ position: 'absolute', right: 8, bottom: 8, backgroundColor: accent, borderRadius: 20, paddingHorizontal: 12, paddingVertical: 5 }}>
          <Text style={{ color: '#031018', fontWeight: '800', fontSize: 12 }}>▶ PLAY</Text>
        </View>
      </View>
      <View style={{ padding: 12 }}>
        <Text numberOfLines={1} style={{ color: '#fff', fontWeight: '700', fontSize: 15 }}>{game.title}</Text>
        {!!game.description && <Text numberOfLines={2} style={{ color: '#9aa7b8', fontSize: 12, marginTop: 4 }}>{game.description}</Text>}
        <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 8, gap: 8 }}>
          <Text style={{ color: '#6b7a8d', fontSize: 11 }}>{game.creator ? '@' + game.creator.username : ''}</Text>
          <View style={{ flex: 1 }} />
          <Text style={{ color: '#6b7a8d', fontSize: 11 }}>{fmtMB(game.bytes)} · {game.playCount} plays</Text>
        </View>
      </View>
    </TouchableOpacity>
  );
}

function Field({ label, children }: any) {
  return (<View style={{ marginBottom: 14 }}>
    <Text style={{ color: '#9aa7b8', fontSize: 12, marginBottom: 6 }}>{label}</Text>
    {children}
  </View>);
}

function UploadModal({ token, accent, onClose, onDone }: { token: string | null; accent: string; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState('');
  const [description, setDescription] = useState('');
  const [iwad, setIwad] = useState<'freedoom2' | 'freedoom1'>('freedoom2');
  const [visibility, setVisibility] = useState('public');
  const [pk3, setPk3] = useState<File | null>(null);
  const [cover, setCover] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');

  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  async function submit() {
    setErr('');
    if (!title.trim()) return setErr('Title required');
    if (!pk3) return setErr('Pick a .pk3 file');
    setBusy(true);
    try {
      // 1. presign + PUT the pk3 straight to R2
      setStatus('Preparing upload…');
      const p = await fetch(`${API_URL}/api/arcade/presign`, { method: 'POST', headers: auth, body: '{}' }).then((r) => r.json());
      if (!p.uploadUrl) throw new Error(p.error || 'presign failed');
      setStatus(`Uploading ${Math.round((pk3.size) / 1048576)} MB…`);
      await putR2(p.uploadUrl, pk3, 'application/octet-stream', setProgress);

      // 2. optional cover
      let coverKey: string | null = null;
      if (cover) {
        setStatus('Uploading cover…');
        const cp = await fetch(`${API_URL}/api/arcade/presign`, { method: 'POST', headers: auth, body: JSON.stringify({ kind: 'cover', contentType: cover.type || 'image/png' }) }).then((r) => r.json());
        if (cp.uploadUrl) { await putR2(cp.uploadUrl, cover, cover.type || 'image/png'); coverKey = cp.key; }
      }

      // 3. finalize → normalize + publish
      setStatus('Processing (normalizing audio)…');
      const f = await fetch(`${API_URL}/api/arcade/finalize`, {
        method: 'POST', headers: auth,
        body: JSON.stringify({ rawKey: p.key, title, description, iwad, visibility, coverKey }),
      }).then((r) => r.json());
      if (!f.id) throw new Error(f.error || 'finalize failed');
      setStatus('Published ✓');
      onDone();
    } catch (e: any) { setErr(String(e.message || e)); setBusy(false); }
  }

  return (
    <View style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.7)', alignItems: 'center', justifyContent: 'center', padding: 16 } as any}>
      <View style={{ width: '100%', maxWidth: 480, backgroundColor: '#12161f', borderRadius: 16, borderWidth: 1, borderColor: '#2a3342', maxHeight: '90%' }}>
        <ScrollView contentContainerStyle={{ padding: 20 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 16 }}>
            <Text style={{ color: '#fff', fontSize: 18, fontWeight: '800', flex: 1 }}>Publish a game</Text>
            <TouchableOpacity onPress={onClose}><Text style={{ color: '#9aa7b8', fontSize: 22 }}>✕</Text></TouchableOpacity>
          </View>

          <Field label="Title">
            <TextInput value={title} onChangeText={setTitle} placeholder="Aliens: The Game" placeholderTextColor="#5b6a7d"
              style={{ backgroundColor: '#0b0e14', borderWidth: 1, borderColor: '#2a3342', borderRadius: 8, padding: 10, color: '#fff', fontSize: 14 }} />
          </Field>
          <Field label="Description">
            <TextInput value={description} onChangeText={setDescription} multiline placeholder="Short blurb…" placeholderTextColor="#5b6a7d"
              style={{ backgroundColor: '#0b0e14', borderWidth: 1, borderColor: '#2a3342', borderRadius: 8, padding: 10, color: '#fff', fontSize: 14, minHeight: 60 }} />
          </Field>
          <Field label="Base game (IWAD)">
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {(['freedoom2', 'freedoom1'] as const).map((v) => (
                <TouchableOpacity key={v} onPress={() => setIwad(v)} style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: iwad === v ? accent : '#0b0e14', borderWidth: 1, borderColor: iwad === v ? accent : '#2a3342' }}>
                  <Text style={{ color: iwad === v ? '#031018' : '#9aa7b8', fontWeight: '700', fontSize: 12 }}>{v === 'freedoom2' ? 'Freedoom Phase 2' : 'Freedoom Phase 1'}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </Field>

          <Field label={`Game file (.pk3)${pk3 ? ` — ${pk3.name} (${Math.round(pk3.size / 1048576)} MB)` : ''}`}>
            <TouchableOpacity onPress={async () => setPk3(await pickFile('.pk3,.wad,.ipk3'))} style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderStyle: 'dashed', borderColor: '#3a4658', alignItems: 'center' } as any}>
              <Text style={{ color: pk3 ? '#9fe' : '#7a8aa0', fontSize: 13 }}>{pk3 ? '✓ ' + pk3.name : 'Choose .pk3'}</Text>
            </TouchableOpacity>
          </Field>
          <Field label={`Cover image (optional)${cover ? ` — ${cover.name}` : ''}`}>
            <TouchableOpacity onPress={async () => setCover(await pickFile('image/*'))} style={{ padding: 10, borderRadius: 8, borderWidth: 1, borderStyle: 'dashed', borderColor: '#3a4658', alignItems: 'center' } as any}>
              <Text style={{ color: cover ? '#9fe' : '#7a8aa0', fontSize: 13 }}>{cover ? '✓ ' + cover.name : 'Choose image'}</Text>
            </TouchableOpacity>
          </Field>

          {busy ? (
            <View style={{ marginTop: 8 }}>
              <Text style={{ color: '#9fe', fontSize: 13, marginBottom: 8 }}>{status}</Text>
              <View style={{ height: 8, backgroundColor: '#0b0e14', borderRadius: 6, overflow: 'hidden' }}>
                <View style={{ height: '100%', width: `${Math.round(progress * 100)}%`, backgroundColor: accent }} />
              </View>
            </View>
          ) : (
            <TouchableOpacity onPress={submit} style={{ marginTop: 8, backgroundColor: accent, borderRadius: 10, padding: 14, alignItems: 'center' }}>
              <Text style={{ color: '#031018', fontWeight: '800' }}>Publish</Text>
            </TouchableOpacity>
          )}
          {!!err && <Text style={{ color: '#ff6b6b', marginTop: 10, fontSize: 13 }}>{err}</Text>}
          <Text style={{ color: '#5b6a7d', fontSize: 11, marginTop: 12 }}>The file is uploaded directly, then Obi normalizes its audio for the browser and publishes it.</Text>
        </ScrollView>
      </View>
    </View>
  );
}

// Edit an existing game — info + title card. Admin, web-first (uses the file
// picker + direct-to-R2 cover upload, then PATCH /api/arcade/:id).
function EditModal({ game, token, accent, onClose, onDone }: { game: Game; token: string | null; accent: string; onClose: () => void; onDone: () => void }) {
  const [title, setTitle] = useState(game.title);
  const [description, setDescription] = useState(game.description || '');
  const [iwad, setIwad] = useState<'freedoom2' | 'freedoom1'>(game.iwad === 'freedoom1' ? 'freedoom1' : 'freedoom2');
  const [cover, setCover] = useState<File | null>(null);
  const [pk3, setPk3] = useState<File | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [status, setStatus] = useState('');
  const [err, setErr] = useState('');
  const [confirmDel, setConfirmDel] = useState(false);

  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` };

  async function save() {
    setErr('');
    if (!title.trim()) return setErr('Title required');
    setBusy(true);
    try {
      let coverKey: string | null = null;
      if (cover) {
        setStatus('Uploading title card…');
        const cp = await fetch(`${API_URL}/api/arcade/presign`, { method: 'POST', headers: auth, body: JSON.stringify({ kind: 'cover', contentType: cover.type || 'image/png' }) }).then((r) => r.json());
        if (!cp.uploadUrl) throw new Error(cp.error || 'presign failed');
        await putR2(cp.uploadUrl, cover, cover.type || 'image/png');
        coverKey = cp.key;
      }
      let pk3RawKey: string | null = null;
      if (pk3) {
        setStatus(`Uploading game file (${Math.round(pk3.size / 1048576)} MB)…`);
        const pp = await fetch(`${API_URL}/api/arcade/presign`, { method: 'POST', headers: auth, body: '{}' }).then((res) => res.json());
        if (!pp.uploadUrl) throw new Error(pp.error || 'presign failed');
        await putR2(pp.uploadUrl, pk3, 'application/octet-stream', setProgress);
        pk3RawKey = pp.key;
      }
      setStatus(pk3 ? 'Processing (normalizing audio)…' : 'Saving…');
      const body: any = { title: title.trim(), description, iwad };
      if (coverKey) body.coverKey = coverKey;
      if (pk3RawKey) body.pk3RawKey = pk3RawKey;
      const r = await fetch(`${API_URL}/api/arcade/${game.id}`, { method: 'PATCH', headers: auth, body: JSON.stringify(body) }).then((res) => res.json());
      if (!r.game) throw new Error(r.error || 'update failed');
      onDone();
    } catch (e: any) { setErr(String(e.message || e)); setBusy(false); }
  }

  async function del() {
    setBusy(true); setStatus('Deleting…'); setErr('');
    try {
      const r = await fetch(`${API_URL}/api/arcade/${game.id}`, { method: 'DELETE', headers: auth }).then((res) => res.json());
      if (!r.ok) throw new Error(r.error || 'delete failed');
      onDone();
    } catch (e: any) { setErr(String(e.message || e)); setBusy(false); }
  }

  const currentCover = cover ? null : (game.coverUrl ? mediaUri(game.coverUrl) : null);

  return (
    <View style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.7)', alignItems: 'center', justifyContent: 'center', padding: 16 } as any}>
      <View style={{ width: '100%', maxWidth: 480, backgroundColor: '#12161f', borderRadius: 16, borderWidth: 1, borderColor: '#2a3342', maxHeight: '90%' }}>
        <ScrollView contentContainerStyle={{ padding: 20 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', marginBottom: 16 }}>
            <Text style={{ color: '#fff', fontSize: 18, fontWeight: '800', flex: 1 }}>Edit game</Text>
            <TouchableOpacity onPress={onClose}><Text style={{ color: '#9aa7b8', fontSize: 22 }}>✕</Text></TouchableOpacity>
          </View>

          <Field label="Title card">
            <View style={{ aspectRatio: 16 / 9, backgroundColor: '#0b0e14', borderRadius: 8, borderWidth: 1, borderColor: '#2a3342', overflow: 'hidden', alignItems: 'center', justifyContent: 'center' }}>
              {currentCover
                ? <Image source={{ uri: currentCover }} style={{ width: '100%', height: '100%' }} resizeMode="contain" />
                : <Text style={{ color: cover ? '#9fe' : '#5b6a7d', fontSize: 13 }}>{cover ? '✓ ' + cover.name + ' (will replace)' : 'No title card yet'}</Text>}
            </View>
            <TouchableOpacity onPress={async () => setCover(await pickFile('image/*'))} style={{ marginTop: 8, padding: 10, borderRadius: 8, borderWidth: 1, borderStyle: 'dashed', borderColor: '#3a4658', alignItems: 'center' } as any}>
              <Text style={{ color: '#7a8aa0', fontSize: 13 }}>{cover ? 'Choose a different image' : 'Choose title-card image'}</Text>
            </TouchableOpacity>
          </Field>

          <Field label="Title">
            <TextInput value={title} onChangeText={setTitle} placeholderTextColor="#5b6a7d"
              style={{ backgroundColor: '#0b0e14', borderWidth: 1, borderColor: '#2a3342', borderRadius: 8, padding: 10, color: '#fff', fontSize: 14 }} />
          </Field>
          <Field label="Description">
            <TextInput value={description} onChangeText={setDescription} multiline placeholderTextColor="#5b6a7d"
              style={{ backgroundColor: '#0b0e14', borderWidth: 1, borderColor: '#2a3342', borderRadius: 8, padding: 10, color: '#fff', fontSize: 14, minHeight: 60 }} />
          </Field>
          <Field label="Base game (IWAD)">
            <View style={{ flexDirection: 'row', gap: 8 }}>
              {(['freedoom2', 'freedoom1'] as const).map((v) => (
                <TouchableOpacity key={v} onPress={() => setIwad(v)} style={{ paddingHorizontal: 14, paddingVertical: 8, borderRadius: 8, backgroundColor: iwad === v ? accent : '#0b0e14', borderWidth: 1, borderColor: iwad === v ? accent : '#2a3342' }}>
                  <Text style={{ color: iwad === v ? '#031018' : '#9aa7b8', fontWeight: '700', fontSize: 12 }}>{v === 'freedoom2' ? 'Freedoom Phase 2' : 'Freedoom Phase 1'}</Text>
                </TouchableOpacity>
              ))}
            </View>
          </Field>

          <Field label="Game file (.pk3)">
            <TouchableOpacity onPress={async () => setPk3(await pickFile('.pk3,.wad,.ipk3'))} style={{ padding: 12, borderRadius: 8, borderWidth: 1, borderStyle: 'dashed', borderColor: pk3 ? '#3a6' : '#3a4658', alignItems: 'center' } as any}>
              <Text style={{ color: pk3 ? '#9fe' : '#7a8aa0', fontSize: 13 }}>{pk3 ? '✓ ' + pk3.name + ' — will re-normalize & replace' : 'Replace game file to push an update (optional)'}</Text>
            </TouchableOpacity>
          </Field>

          {busy ? (
            <View style={{ marginTop: 8 }}>
              <Text style={{ color: '#9fe', fontSize: 13, marginBottom: 8 }}>{status}</Text>
              {progress > 0 && progress < 1 && (
                <View style={{ height: 8, backgroundColor: '#0b0e14', borderRadius: 6, overflow: 'hidden' }}>
                  <View style={{ height: '100%', width: `${Math.round(progress * 100)}%`, backgroundColor: accent }} />
                </View>
              )}
            </View>
          ) : (
            <TouchableOpacity onPress={save} style={{ marginTop: 8, backgroundColor: accent, borderRadius: 10, padding: 14, alignItems: 'center' }}>
              <Text style={{ color: '#031018', fontWeight: '800' }}>Save changes</Text>
            </TouchableOpacity>
          )}
          {!!err && <Text style={{ color: '#ff6b6b', marginTop: 10, fontSize: 13 }}>{err}</Text>}

          {!busy && (
            <TouchableOpacity onPress={() => (confirmDel ? del() : setConfirmDel(true))} style={{ marginTop: 16, alignItems: 'center' }}>
              <Text style={{ color: confirmDel ? '#ff6b6b' : '#5b6a7d', fontSize: 12, fontWeight: confirmDel ? '800' : '400' }}>
                {confirmDel ? 'Tap again to permanently delete this game' : 'Delete game'}
              </Text>
            </TouchableOpacity>
          )}
        </ScrollView>
      </View>
    </View>
  );
}

// Leaderboard for a game — public read of /api/arcade/:id/scores.
export function LeaderboardModal({ game, accent, onClose }: { game: Game; accent: string; onClose: () => void }) {
  const [scores, setScores] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    fetch(`${API_URL}/api/arcade/${game.id}/scores`).then((r) => r.json())
      .then((d) => { if (alive) setScores(d.scores || []); }).catch(() => {}).finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [game.id]);
  return (
    <View style={{ position: 'absolute', inset: 0, backgroundColor: 'rgba(0,0,0,0.7)', alignItems: 'center', justifyContent: 'center', padding: 16 } as any}>
      <View style={{ width: '100%', maxWidth: 440, backgroundColor: '#12161f', borderRadius: 16, borderWidth: 1, borderColor: '#2a3342', maxHeight: '85%' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', padding: 18, borderBottomWidth: 1, borderBottomColor: '#232a36' }}>
          <TrophyIcon color={accent} size={20} />
          <Text style={{ color: '#fff', fontSize: 17, fontWeight: '800', flex: 1, marginLeft: 8 }} numberOfLines={1}>{game.title}</Text>
          <TouchableOpacity onPress={onClose}><Text style={{ color: '#9aa7b8', fontSize: 22 }}>✕</Text></TouchableOpacity>
        </View>
        {loading ? (
          <View style={{ padding: 40, alignItems: 'center' }}><ActivityIndicator color={accent} /></View>
        ) : scores.length === 0 ? (
          <View style={{ padding: 40, alignItems: 'center' }}><Text style={{ color: '#5b6a7d' }}>No scores yet — be the first!</Text></View>
        ) : (
          <ScrollView contentContainerStyle={{ padding: 12 }}>
            {scores.map((s, i) => (
              <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 9, paddingHorizontal: 8, borderBottomWidth: 1, borderBottomColor: '#1a2029' }}>
                <Text style={{ width: 28, textAlign: 'right', color: i < 3 ? accent : '#6b7a8d', fontWeight: '800', fontSize: 13 }}>{s.rank}</Text>
                <Text style={{ flex: 1, color: s.isMember ? '#9fe' : '#fff', fontWeight: '700', fontSize: 14 }} numberOfLines={1}>{s.isMember ? '@' : ''}{s.name}</Text>
                <Text style={{ color: '#9aa7b8', fontSize: 12 }}>{fmtTime(s.time)}</Text>
                <Text style={{ color: '#cfe3f5', fontWeight: '700', fontSize: 13, width: 84, textAlign: 'right' }}>{Number(s.score).toLocaleString()}</Text>
              </View>
            ))}
          </ScrollView>
        )}
      </View>
    </View>
  );
}

export default function GamesScreen() {
  const { accent } = useAccent();
  const user = useAuthStore((s) => s.user);
  const token = useAuthStore((s) => s.token);
  const { width } = useWindowDimensions();
  const [games, setGames] = useState<Game[]>([]);
  const [loading, setLoading] = useState(true);
  const [showUpload, setShowUpload] = useState(false);
  const [editing, setEditing] = useState<Game | null>(null);
  const [boardGame, setBoardGame] = useState<Game | null>(null);
  const canManage = !!user?.is_admin && Platform.OS === 'web';

  // Larger, fewer columns so cards read as a proper gallery on desktop (a lone
  // small card in a wide empty area looked out of proportion).
  const cols = Math.max(1, Math.min(3, Math.floor(width / 380)));
  const cardW = Math.floor((Math.min(width, 1320) - 16) / cols) - 16;

  const load = useCallback(async () => {
    setLoading(true);
    try { const r = await fetch(`${API_URL}/api/arcade`); const d = await r.json(); setGames(d.games || []); }
    catch (_) {} finally { setLoading(false); }
  }, []);
  useEffect(() => { load(); }, [load]);

  const openGame = async (g: Game) => {
    if (Platform.OS !== 'web') { Linking.openURL(g.playUrl); return; }
    // Open the tab synchronously (so it isn't popup-blocked), then — if signed
    // in — mint a score token and navigate the tab to the player with ?st= so
    // leaderboard scores attribute to the username.
    const w = window.open('', '_blank');
    let url = g.playUrl;
    if (token) {
      try {
        const r = await fetch(`${API_URL}/api/arcade/${g.id}/score-token`, { method: 'POST', headers: { Authorization: `Bearer ${token}` } });
        const d = await r.json();
        if (d.token) {
          url += (url.includes('?') ? '&' : '?') + 'st=' + encodeURIComponent(d.token);
          if (user?.username) url += '&un=' + encodeURIComponent(user.username);
        }
      } catch (_) {}
    }
    if (w) w.location.href = url; else window.open(url, '_blank');
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: BG }}>
      <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16, paddingVertical: 12, gap: 12 }}>
        <TouchableOpacity onPress={() => { if (router.canGoBack()) router.back(); else router.replace((user ? '/(tabs)/feed' : '/public-feed') as any); }}><Text style={{ color: '#9fe', fontSize: 15 }}>‹ Back</Text></TouchableOpacity>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
          <GamesIcon color="#fff" size={22} />
          <Text style={{ color: '#fff', fontSize: 20, fontWeight: '800' }}>Games</Text>
        </View>
        <View style={{ flex: 1 }} />
        {user?.is_admin && Platform.OS === 'web' && (
          <TouchableOpacity onPress={() => setShowUpload(true)} style={{ backgroundColor: accent, borderRadius: 8, paddingHorizontal: 14, paddingVertical: 8 }}>
            <Text style={{ color: '#031018', fontWeight: '800', fontSize: 13 }}>＋ Upload</Text>
          </TouchableOpacity>
        )}
      </View>

      {loading ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}><ActivityIndicator color={accent} /></View>
      ) : games.length === 0 ? (
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: 24 }}>
          <View style={{ marginBottom: 8 }}><GamesIcon color="#5b6a7d" size={44} /></View>
          <Text style={{ color: '#9aa7b8' }}>No games yet.</Text>
        </View>
      ) : (
        <FlatList
          key={cols}
          data={games}
          keyExtractor={(g) => g.id}
          numColumns={cols}
          contentContainerStyle={{ padding: 8, alignItems: cols === 1 ? 'stretch' : 'center' }}
          columnWrapperStyle={cols > 1 ? { justifyContent: 'center' } : undefined}
          renderItem={({ item }) => <GameCard game={item} width={cardW} accent={accent} onPlay={openGame} onEdit={canManage ? setEditing : undefined} onBoard={setBoardGame} />}
          refreshing={loading}
          onRefresh={load}
        />
      )}

      {showUpload && canManage && <UploadModal token={token} accent={accent} onClose={() => setShowUpload(false)} onDone={() => { setShowUpload(false); load(); }} />}
      {editing && canManage && <EditModal game={editing} token={token} accent={accent} onClose={() => setEditing(null)} onDone={() => { setEditing(null); load(); }} />}
      {boardGame && <LeaderboardModal game={boardGame} accent={accent} onClose={() => setBoardGame(null)} />}
    </SafeAreaView>
  );
}
