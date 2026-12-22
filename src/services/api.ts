import { Platform } from 'react-native';
import { API_URL } from '@/config';

export const api = {
  signup: async (username: string, email: string, password: string) => {
    const response = await fetch(`${API_URL}/api/auth/signup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, email, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Signup failed');
    return data;
  },

  signin: async (email: string, password: string) => {
    const response = await fetch(`${API_URL}/api/auth/signin`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Signin failed');
    return data;
  },

  verifyPassword: async (password: string, token: string) => {
    const response = await fetch(`${API_URL}/api/auth/verify-password`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${token}`,
      },
      body: JSON.stringify({ password }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Verification failed');
    return data;
  },

  // opts lets a caller pass an explicit filename/type — needed for drag-and-dropped
  // files, whose blob: URLs carry no extension for the ext-based derivation to read.
  uploadMedia: async (uri: string, token: string, opts?: { name?: string; type?: string }) => {
    const filename = opts?.name || uri.split('/').pop() || 'image.jpg';
    const ext = filename.split('.').pop()?.toLowerCase() || 'jpg';
    const MIME: Record<string, string> = {
      mp4: 'video/mp4', mov: 'video/quicktime',
      pdf: 'application/pdf', epub: 'application/epub+zip', txt: 'text/plain', md: 'text/markdown',
      csv: 'text/csv', tsv: 'text/tab-separated-values',
    };
    const type = opts?.type || MIME[ext] || `image/${ext}`;

    const formData = new FormData();

    if (Platform.OS === 'web') {
      const fetched = await fetch(uri);
      const blob = await fetched.blob();
      const file = new File([blob], filename, { type: blob.type || type });
      formData.append('file', file);
    } else {
      formData.append('file', { uri, name: filename, type } as any);
    }

    const response = await fetch(`${API_URL}/api/upload`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}` },
      body: formData,
    });

    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Upload failed');
    return data;
  },

  // ── Live streaming ────────────────────────────────────────────────────────
  live: {
    // Get-or-create the creator's persistent ingest endpoint. `streamKey` is
    // returned ONLY on first provision (shown once); later calls return it null.
    provisionInput: async (token: string) => {
      const res = await fetch(`${API_URL}/api/live/input`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not set up live input');
      return data as {
        provisioned: boolean;
        streamPath: string;
        ingest: { rtmps: { server: string; streamPath: string }; whip: string | null } | null;
        streamKey: string | null;
        note?: string;
      };
    },

    // Rotate the stream key (returns a new key, shown once).
    rotateKey: async (token: string) => {
      const res = await fetch(`${API_URL}/api/live/rotate`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not rotate key');
      return data as { streamPath: string; ingest: any; streamKey: string };
    },

    // Arm a broadcast: creates the post row (is_live flips true when the
    // encoder connects). Returns the postId to open the live viewer screen.
    startBroadcast: async (
      token: string,
      opts: {
        caption?: string; visibility?: string; postToChannels?: boolean;
        ownershipType?: 'original' | 'free_use'; linkUrl?: string; linkLabel?: string;
        guestEnabled?: boolean; guestCode?: string;
      } = {}
    ) => {
      const res = await fetch(`${API_URL}/api/live/start`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(opts),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not start broadcast');
      return data as { postId: string; status: string };
    },

    // Edit a broadcast's settings before/during the stream (link button,
    // Protected/Fair Use, guest-share). Any subset of fields.
    updateSettings: async (
      token: string,
      postId: string,
      opts: {
        linkUrl?: string; linkLabel?: string;
        ownershipType?: 'original' | 'free_use';
        guestEnabled?: boolean; guestCode?: string;
      }
    ) => {
      const res = await fetch(`${API_URL}/api/live/${postId}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify(opts),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not update settings');
      return data as { ok: boolean };
    },

    // Currently-live broadcasts, for the LIVE pill across the app.
    active: async () => {
      const res = await fetch(`${API_URL}/api/live/active`);
      const data = await res.json().catch(() => ({ live: [] }));
      return (data.live || []) as { userId: string; postId: string; username: string }[];
    },

    // Redeem a per-stream guest code (non-members). Returns a guest token +
    // display name + the site invite key to seed (so signup needs no 2nd code).
    guestPass: async (postId: string, code: string) => {
      const res = await fetch(`${API_URL}/api/live/guest-pass`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postId, code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Could not join the stream');
      return data as { token: string; name: string; inviteKey: string };
    },
  },
};
