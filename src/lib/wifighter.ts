// WiFighter — the on-device matching engine.
//
// Right now this is a thin wrapper over the backend's pHash scan,
// but the verdict thresholds and the API surface live here so the
// device owns the "what counts as a match" boundary. When we ship
// client-side candidate-hash batch fetches (so the matching loop
// really does run on the phone), this is the file that gains the
// Hamming implementation. The /wifighter UI talks only to this
// module — never directly to the backend — so swapping the engine
// later won't touch the UI.

import { Platform } from 'react-native';
import { API_URL } from '@/config';

export type Match = {
  post_id: string;
  thief_id?: string;
  thief_username: string;
  thief_display_name: string | null;
  thief_avatar_url: string | null;
  caption: string | null;
  media_type: 'image' | 'video';
  created_at: string;
  distance: number;
  verdict: 'identical' | 'edited';
  // Present only on history entries (previously-decided pairs).
  action?: WiFighterAction;
  status?: 'pending' | 'executed' | 'dismissed';
  restricted?: boolean;
  decided_at?: string;
  // How the thief published the content — useful to see at a glance
  // whether they're claiming it openly or hiding behind a private
  // audience (Followers Only / Obi Only).
  thief_visibility?: string;
  thief_ownership_type?: string;
};

export type ProtectedPost = {
  id: string;
  caption: string | null;
  media_type: string;
  media_url: string | null;
  created_at: string;
  phash_image: string | null;
  phash_video: string | null;
};

export type WiFighterAction = 'leave_up' | 'followers_only' | 'take_down';

export const WIFIGHTER_INSTALLED_KEY = 'obi_wifighter_installed';

export async function listProtected(token: string): Promise<ProtectedPost[]> {
  const r = await fetch(`${API_URL}/api/wifighter/protected`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`Failed to load protected posts (${r.status})`);
  const d = await r.json();
  return d.posts || [];
}

export async function fetchHistory(token: string, postId: string): Promise<Match[]> {
  const r = await fetch(`${API_URL}/api/wifighter/history/${postId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`History load failed (${r.status})`);
  const d = await r.json();
  return d.history || [];
}

export async function scan(token: string, postId: string): Promise<{ matches: Match[]; history: Match[] }> {
  const r = await fetch(`${API_URL}/api/wifighter/scan/${postId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) throw new Error(`Scan failed (${r.status})`);
  const d = await r.json();
  return { matches: d.matches || [], history: d.history || [] };
}

export async function blockUser(token: string, username: string): Promise<void> {
  const r = await fetch(`${API_URL}/api/users/${encodeURIComponent(username)}/block`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `Block failed (${r.status})`);
  }
}

export async function downloadDossier(token: string, postId: string): Promise<void> {
  const r = await fetch(`${API_URL}/api/wifighter/dossier/${postId}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `Dossier failed (${r.status})`);
  }
  if (Platform.OS === 'web' && typeof window !== 'undefined' && typeof document !== 'undefined') {
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `wifighter-dossier-${postId.slice(0, 8)}.pdf`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    return;
  }
  // Native fallback would write to expo-file-system + Sharing.shareAsync —
  // not wired yet because the primary download surface today is web.
  throw new Error('PDF download from native not yet supported — open on web.');
}

export async function decide(
  token: string,
  originalPostId: string,
  matchedPostId: string,
  action: WiFighterAction,
): Promise<{ ok: boolean; autoExecuted: boolean; distance: number; verdict: string }> {
  const r = await fetch(`${API_URL}/api/wifighter/decide`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ originalPostId, matchedPostId, action }),
  });
  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    throw new Error(err.error || `Decide failed (${r.status})`);
  }
  return r.json();
}
