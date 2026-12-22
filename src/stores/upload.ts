// Global background-upload state. When the user taps Post on something
// that requires a long-running upload, we hand off here instead of
// blocking the create screen: the actual file uploads + post creation
// run via XHR with onprogress events, the create screen navigates
// away, and the floating <UploadIndicator /> renders the progress
// circle from this store on whatever screen the user moves to.
//
// Implementation notes:
//   • XHR is used (not fetch) because browsers don't expose
//     upload progress on fetch().
//   • Files are uploaded SEQUENTIALLY so the progress bar moves
//     monotonically.
//   • The store survives screen unmounts because it lives in a module
//     singleton via zustand.
//   • Three upload modes are supported (mode discriminator on the
//     task): street-files (zipped attachments), channel-video
//     (transcoded video), and channel-album (artwork + tracks).
//   • isUploading() reports whether ANY task is in-flight — used to
//     block starting a second upload while one is already running.

import { create } from 'zustand';
import * as tus from 'tus-js-client';
import { API_URL } from '@/config';
import { Platform } from 'react-native';
import { getInviteKey } from '@/services/invite-key';

type FilePayload = {
  // On web: the underlying File object (so XHR streams it directly).
  webFile?: any;
  // On native: the cache URI we got from DocumentPicker / picker.
  nativeUri?: string;
  name: string;
  size: number;
  mimeType: string;
};

type StreetPostPayload = {
  caption: string | null;
  visibility: string;
  ownershipType: string;
  perjuryAgreed: boolean;
  attributionSource: string | null;
  isSensitive: boolean;
  mediaUrl: string | null;
  mediaType: string;
  mediaItems: Array<{ url: string; type: string }>;
  postToChannels: boolean;
};

type ChannelVideoPayload = {
  caption: string | null;
  visibility: string;
  ownershipType: string;
  crawlerEnabled: boolean;
  perjuryAgreed: boolean;
  isSensitive: boolean;
  // false → a STREET video post (not a channel broadcast). Defaults to true so
  // the existing channel-video callers are unchanged.
  postToChannels?: boolean;
};

type TrackMeta = {
  title: string;
  visibility: string;
  ownership: string;
  perjury: boolean;
};

type ChannelAlbumPayload = {
  caption: string | null;
  albumTitle: string | null;
  // 'private' makes the whole album a stash (owner-only) and exempts it
  // from the music-channel cap. Omitted/undefined → obi_only.
  visibility?: string;
  // Artwork file is files[0]; track files are files[1..N], in the
  // same order as this `tracks` array. Each entry carries the
  // metadata required by /api/posts/album.
  tracks: TrackMeta[];
};

type AnyPayload = StreetPostPayload | ChannelVideoPayload | ChannelAlbumPayload;

export type UploadTask = {
  id: string;
  mode: 'street-files' | 'channel-video' | 'channel-album';
  label: string; // shown beneath the indicator when needed; currently unused
  files: FilePayload[];
  payload: AnyPayload;
  status: 'queued' | 'uploading' | 'posting' | 'done' | 'error';
  progress: number; // 0..1 across all files
  bytesSent: number;
  bytesTotal: number;
  error?: string;
};

type UploadState = {
  tasks: UploadTask[];
  startUpload: (token: string, files: FilePayload[], post: StreetPostPayload) => string;
  startChannelVideoUpload: (token: string, videoFile: FilePayload, post: ChannelVideoPayload) => string;
  // A street-post video: same Bunny/tus upload as a channel broadcast, but the
  // post lands on the street feed (postToChannels: false) — so street videos get
  // Bunny transcoding + adaptive HLS + no 100 MB tunnel cap.
  startStreetVideoUpload: (token: string, videoFile: FilePayload, post: ChannelVideoPayload) => string;
  startChannelAlbumUpload: (
    token: string,
    artwork: FilePayload,
    trackFiles: FilePayload[],
    payload: ChannelAlbumPayload,
  ) => string;
  isUploading: () => boolean;
  dismissTask: (id: string) => void;
  cancelTask: (id: string) => void;
};

const xhrControllers = new Map<string, XMLHttpRequest[]>();
// Resumable (tus) uploads to Cloudflare Stream, keyed by task id, so
// cancelTask can abort an in-flight movie upload like it aborts XHRs.
const tusUploads = new Map<string, tus.Upload>();

function buildXhr(
  url: string, token: string, body: any,
  onProgress: (loaded: number, total: number) => void,
): { xhr: XMLHttpRequest; done: Promise<any> } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<any>((resolve, reject) => {
    xhr.open('POST', url, true);
    xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    // The invite-key fetch monkey-patch (services/invite-key.ts) only
    // wraps window.fetch — it never sees XHR. These uploads go straight
    // to our gated API, so attach X-Invite-Key by hand or the soft-launch
    // gate 403s every upload. (buildPutXhr deliberately omits it: it
    // targets R2, which isn't gated, and any extra header would break the
    // presigned PUT signature.)
    const inviteKey = getInviteKey();
    if (inviteKey) xhr.setRequestHeader('X-Invite-Key', inviteKey);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try { resolve(JSON.parse(xhr.responseText)); }
        catch { resolve(xhr.responseText); }
      } else {
        reject(new Error(`HTTP ${xhr.status}: ${xhr.responseText?.slice(0, 200)}`));
      }
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.onabort = () => reject(new Error('Aborted'));
    xhr.send(body);
  });
  return { xhr, done };
}

// Direct-PUT to a presigned URL (e.g. R2). No Authorization header —
// the URL is the auth, and adding extra headers would break the signed
// signature. Body is the raw file/blob, not FormData.
function buildPutXhr(
  url: string, body: any, contentType: string | undefined,
  onProgress: (loaded: number, total: number) => void,
): { xhr: XMLHttpRequest; done: Promise<void> } {
  const xhr = new XMLHttpRequest();
  const done = new Promise<void>((resolve, reject) => {
    xhr.open('PUT', url, true);
    if (contentType) xhr.setRequestHeader('Content-Type', contentType);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded, e.total);
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve();
      else reject(new Error(`Upload failed: HTTP ${xhr.status} ${xhr.responseText?.slice(0, 200)}`));
    };
    xhr.onerror = () => reject(new Error('Network error'));
    xhr.onabort = () => reject(new Error('Aborted'));
    xhr.send(body);
  });
  return { xhr, done };
}

// Files at or under this go through /api/upload/file (bundled into a .obi
// container); larger ones upload straight to R2 via presigned PUT, bypassing
// Cloudflare's ~100 MB tunnel body cap.
const MULTIPART_SAFE_BYTES = 90 * 1024 * 1024;

function appendFile(form: FormData, f: FilePayload, field = 'file') {
  if (Platform.OS === 'web' && f.webFile) {
    form.append(field, f.webFile, f.name);
  } else if (f.nativeUri) {
    form.append(field, { uri: f.nativeUri, name: f.name, type: f.mimeType } as any);
  }
}

export const useUploadStore = create<UploadState>((set, get) => ({
  tasks: [],

  // Any task that hasn't reached done / error is "in-flight" for
  // gating-purposes — so the create screen can refuse a second
  // upload while one is still running.
  isUploading() {
    return get().tasks.some(t =>
      t.status === 'queued' || t.status === 'uploading' || t.status === 'posting'
    );
  },

  startUpload(token, files, post) {
    const id = Math.random().toString(36).slice(2);
    const total = files.reduce((s, f) => s + (f.size || 0), 0);
    const task: UploadTask = {
      id,
      mode: 'street-files',
      label: 'Street post',
      files,
      payload: post,
      status: 'queued',
      progress: 0,
      bytesSent: 0,
      bytesTotal: total,
    };
    set(s => ({ tasks: [...s.tasks, task] }));

    (async () => {
      const update = (patch: Partial<UploadTask>) => set(s => ({
        tasks: s.tasks.map(t => t.id === id ? { ...t, ...patch } : t),
      }));
      update({ status: 'uploading' });

      try {
        // Small files bundle into one .obi container via /api/upload/file.
        // Files over the tunnel-safe size upload STRAIGHT to R2 (presigned PUT,
        // stored raw), bypassing Cloudflare's ~100 MB cap. Records from both are
        // registered as post_files. (Native keeps the bundle path.)
        const isWeb = Platform.OS === 'web';
        const smallFiles = isWeb ? files.filter(f => (f.size || 0) <= MULTIPART_SAFE_BYTES) : files;
        const largeFiles = isWeb ? files.filter(f => (f.size || 0) > MULTIPART_SAFE_BYTES) : [];
        const records: Array<{ url: string; name: string; size: number; mime_type?: string }> = [];
        const xhrs: XMLHttpRequest[] = [];
        let baseSent = 0;
        const onChunk = (loaded: number) => update({
          bytesSent: baseSent + loaded,
          progress: total > 0 ? Math.min(1, (baseSent + loaded) / total) : 0,
        });

        if (smallFiles.length) {
          const form = new FormData();
          for (const f of smallFiles) appendFile(form, f);
          const { xhr, done } = buildXhr(`${API_URL}/api/upload/file`, token, form, onChunk);
          xhrs.push(xhr); xhrControllers.set(id, xhrs);
          const uploadResp = await done;
          records.push({ url: uploadResp.url, name: uploadResp.name, size: uploadResp.size, mime_type: uploadResp.mime_type });
          baseSent += smallFiles.reduce((s, f) => s + (f.size || 0), 0);
        }

        for (const f of largeFiles) {
          const ext = (f.name?.split('.').pop() || 'bin').toLowerCase();
          const presignRes = await fetch(`${API_URL}/api/upload/presign`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({ contentType: f.mimeType || 'application/octet-stream', ext }),
          });
          if (!presignRes.ok) throw new Error('Could not start the large-file upload');
          const { uploadUrl, mediaUrl } = await presignRes.json();
          const { xhr, done } = buildPutXhr(uploadUrl, f.webFile, f.mimeType, onChunk);
          xhrs.push(xhr); xhrControllers.set(id, xhrs);
          await done;
          records.push({ url: mediaUrl, name: f.name, size: f.size, mime_type: f.mimeType });
          baseSent += (f.size || 0);
        }

        update({ status: 'posting', progress: 1 });
        const postRes = await fetch(`${API_URL}/api/posts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({ ...post, files: records }),
        });
        if (!postRes.ok) {
          const errData = await postRes.json().catch(() => ({}));
          throw new Error(errData.error || `Post create failed (HTTP ${postRes.status})`);
        }

        update({ status: 'done', progress: 1 });
        // Brief delay lets the user see the ✓ tick and gives React
        // time to drop the beforeunload guard (which keys off the
        // store's in-flight state) before we reload.
        setTimeout(() => {
          if (Platform.OS === 'web' && typeof window !== 'undefined') {
            window.location.reload();
          } else {
            get().dismissTask(id);
          }
        }, 1500);
      } catch (e: any) {
        update({ status: 'error', error: e?.message || 'Upload failed' });
      } finally {
        xhrControllers.delete(id);
      }
    })();

    return id;
  },

  // Channel video upload — uses the direct-to-R2 path so the file
  // bypasses both our backend and Cloudflare's 100 MB tunnel cap.
  // Flow: (1) POST /api/upload/presign → get a short-lived signed PUT
  // URL + media key. (2) PUT the raw file directly to R2. (3) POST
  // /api/posts with the returned mediaUrl. Backend never sees the
  // bytes; no ffmpeg transcoding (originals stored as-is).
  startChannelVideoUpload(token, videoFile, post) {
    const id = Math.random().toString(36).slice(2);
    const total = videoFile.size || 0;
    const task: UploadTask = {
      id,
      mode: 'channel-video',
      label: post.postToChannels === false ? 'Video post' : 'Channel broadcast',
      files: [videoFile],
      payload: post,
      status: 'queued',
      progress: 0,
      bytesSent: 0,
      bytesTotal: total,
    };
    set(s => ({ tasks: [...s.tasks, task] }));

    (async () => {
      const update = (patch: Partial<UploadTask>) => set(s => ({
        tasks: s.tasks.map(t => t.id === id ? { ...t, ...patch } : t),
      }));
      update({ status: 'uploading' });

      try {
        const fileBody = videoFile.webFile;

        // Web: upload straight to the video provider via resumable tus.
        // The provider (Bunny or Cloudflare Stream) transcodes to adaptive
        // HLS and serves from its CDN, so the bytes never touch our VPS/
        // tunnel and playback is smooth at any connection. Native keeps the
        // R2 direct-PUT path below.
        if (Platform.OS === 'web' && fileBody) {
          // (1) Mint the upload target + video id. The backend picks the
          // provider; the response shape differs:
          //   bunny → { provider, uid, uploadURL (fixed tus endpoint),
          //             headers (signed), metadata }
          //   cf    → { provider, uid, uploadURL (one-time resume URL) }
          const createRes = await fetch(`${API_URL}/api/upload/stream/create`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            // Privacy: do NOT send the device filename — it would be stored
            // in the provider's metadata. The post id is the identifier.
            body: JSON.stringify({ uploadLength: total }),
          });
          if (!createRes.ok) {
            const e = await createRes.json().catch(() => ({}));
            throw new Error(e.error || `Failed to start video upload (HTTP ${createRes.status})`);
          }
          const { provider, uid, uploadURL, headers: tusHeaders, metadata } = await createRes.json();
          const isBunny = provider === 'bunny';

          // (2) Resumable upload directly to the provider (with progress).
          await new Promise<void>((resolve, reject) => {
            const opts: any = {
              chunkSize: 50 * 1024 * 1024,   // CF requires a chunkSize (multiple of 256 KiB); fine for Bunny too
              retryDelays: [0, 3000, 5000, 10000, 20000],
              removeFingerprintOnSuccess: true,
              onError: (err: any) => reject(err instanceof Error ? err : new Error(String(err))),
              onProgress: (sent: number, totalBytes: number) => {
                update({ bytesSent: sent, progress: totalBytes > 0 ? Math.min(1, sent / totalBytes) : 0 });
              },
              onSuccess: () => resolve(),
            };
            if (isBunny) {
              // Bunny: POST to the fixed tus endpoint to create the upload,
              // authorized by the signed headers; the video object already
              // exists server-side (tied via the VideoId header). Metadata
              // needs filetype (+ title) for Bunny to accept the upload.
              opts.endpoint = uploadURL;
              opts.headers = tusHeaders;
              opts.metadata = { ...(metadata || {}), filetype: videoFile.mimeType };
            } else {
              // Cloudflare: resume the one-time upload URL minted server-side.
              opts.uploadUrl = uploadURL;
              opts.metadata = { filetype: videoFile.mimeType };
            }
            const upload = new tus.Upload(fileBody, opts);
            tusUploads.set(id, upload);
            upload.start();
          });
          tusUploads.delete(id);

          // (3) Create the post referencing the video. The provider is
          // still transcoding at this point; the player shows "processing"
          // until /stream-url reports it ready. Post the uid under the
          // provider-specific field so the backend dispatches correctly.
          update({ status: 'posting', progress: 1 });
          const postRes = await fetch(`${API_URL}/api/posts`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
            body: JSON.stringify({
              caption: post.caption,
              mediaType: 'video',
              ...(isBunny ? { bunnyUid: uid } : { streamUid: uid }),
              ownershipType: post.ownershipType,
              crawlerEnabled: post.crawlerEnabled,
              shareable: false,
              perjuryAgreed: post.perjuryAgreed,
              postToChannels: post.postToChannels !== false,
              visibility: post.visibility,
              isSensitive: post.isSensitive,
              durationSeconds: null,
              mediaBytes: total,
            }),
          });
          if (!postRes.ok) {
            const errData = await postRes.json().catch(() => ({}));
            throw new Error(errData.error || `Broadcast failed (HTTP ${postRes.status})`);
          }

          update({ status: 'done', progress: 1 });
          setTimeout(() => {
            if (typeof window !== 'undefined') window.location.reload();
            else get().dismissTask(id);
          }, 1500);
          return;
        }

        if (!fileBody) {
          throw new Error('No file body available for upload');
        }

        // (1) Ask the backend for a presigned R2 PUT URL.
        const presignRes = await fetch(`${API_URL}/api/upload/presign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            contentType: videoFile.mimeType,
            ext: (videoFile.name?.split('.').pop() || 'mp4').toLowerCase(),
          }),
        });
        if (!presignRes.ok) {
          const e = await presignRes.json().catch(() => ({}));
          throw new Error(e.error || `Failed to get upload URL (HTTP ${presignRes.status})`);
        }
        const { uploadUrl, mediaUrl } = await presignRes.json();

        // (2) PUT the file directly to R2.
        const { xhr, done } = buildPutXhr(
          uploadUrl, fileBody, videoFile.mimeType,
          (loaded) => {
            update({
              bytesSent: loaded,
              progress: total > 0 ? Math.min(1, loaded / total) : 0,
            });
          },
        );
        xhrControllers.set(id, [xhr]);
        await done;

        // (3) Tell the backend about the new post.
        update({ status: 'posting', progress: 1 });
        const postRes = await fetch(`${API_URL}/api/posts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            caption: post.caption,
            mediaUrl: mediaUrl,
            mediaType: 'video',
            mediaItems: [{ url: mediaUrl, type: 'video' }],
            ownershipType: post.ownershipType,
            crawlerEnabled: post.crawlerEnabled,
            shareable: false,
            perjuryAgreed: post.perjuryAgreed,
            postToChannels: post.postToChannels !== false,
            visibility: post.visibility,
            isSensitive: post.isSensitive,
            // No transcode = no probed duration. The channel-time cap
            // (10 GB / 4 h) will under-count until a follow-up wires
            // up client-side or async duration extraction.
            durationSeconds: null,
            mediaBytes: total,
          }),
        });
        if (!postRes.ok) {
          const errData = await postRes.json().catch(() => ({}));
          throw new Error(errData.error || `Broadcast failed (HTTP ${postRes.status})`);
        }

        update({ status: 'done', progress: 1 });
        // Brief delay lets the user see the ✓ tick and gives React
        // time to drop the beforeunload guard (which keys off the
        // store's in-flight state) before we reload.
        setTimeout(() => {
          if (Platform.OS === 'web' && typeof window !== 'undefined') {
            window.location.reload();
          } else {
            get().dismissTask(id);
          }
        }, 1500);
      } catch (e: any) {
        update({ status: 'error', error: e?.message || 'Upload failed' });
      } finally {
        xhrControllers.delete(id);
        tusUploads.delete(id);
      }
    })();

    return id;
  },

  // Street-post video — identical Bunny/tus pipeline as a channel broadcast,
  // just flagged so the post lands on the street feed instead of a channel.
  startStreetVideoUpload(token, videoFile, post) {
    return get().startChannelVideoUpload(token, videoFile, { ...post, postToChannels: false });
  },

  // Channel album upload — artwork first (as image), then each track
  // (as audio). Progress is summed across all files and divided by
  // the combined byte total, so the ring fills monotonically across
  // a multi-track upload.
  startChannelAlbumUpload(token, artwork, trackFiles, payload) {
    const id = Math.random().toString(36).slice(2);
    const allFiles = [artwork, ...trackFiles];
    const total = allFiles.reduce((s, f) => s + (f.size || 0), 0);
    const task: UploadTask = {
      id,
      mode: 'channel-album',
      label: 'Album upload',
      files: allFiles,
      payload,
      status: 'queued',
      progress: 0,
      bytesSent: 0,
      bytesTotal: total,
    };
    set(s => ({ tasks: [...s.tasks, task] }));

    (async () => {
      const update = (patch: Partial<UploadTask>) => set(s => ({
        tasks: s.tasks.map(t => t.id === id ? { ...t, ...patch } : t),
      }));
      update({ status: 'uploading' });
      const xhrs: XMLHttpRequest[] = [];
      xhrControllers.set(id, xhrs);

      let bytesBefore = 0;

      // Inlined per-file uploader so we can advance bytesBefore as
      // each file completes, keeping the ring monotonic across the
      // whole album.
      const uploadOne = async (file: FilePayload) => {
        const form = new FormData();
        appendFile(form, file);
        const { xhr, done } = buildXhr(
          `${API_URL}/api/upload`, token, form,
          (loaded) => {
            update({
              bytesSent: bytesBefore + loaded,
              progress: total > 0 ? Math.min(1, (bytesBefore + loaded) / total) : 0,
            });
          },
        );
        xhrs.push(xhr);
        const resp = await done;
        bytesBefore += file.size || 0;
        return resp;
      };

      // Tracks PUT straight to R2 (like channel video) so the audio
      // bypasses BOTH Cloudflare's tunnel body cap AND the backend's
      // synchronous AAC transcode — the two things that were hanging
      // music uploads. The backend transcodes to AAC in the background
      // after the album post is created (MP3/M4A play as-is meanwhile).
      // Native has no webFile to PUT, so it falls back to the MinIO path.
      const uploadTrackR2 = async (file: FilePayload) => {
        const presignRes = await fetch(`${API_URL}/api/upload/presign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            contentType: file.mimeType,
            ext: (file.name?.split('.').pop() || 'mp3').toLowerCase(),
          }),
        });
        if (!presignRes.ok) {
          const e = await presignRes.json().catch(() => ({}));
          throw new Error(e.error || `Failed to get upload URL (HTTP ${presignRes.status})`);
        }
        const { uploadUrl, mediaUrl } = await presignRes.json();
        const { xhr, done } = buildPutXhr(
          uploadUrl, file.webFile, file.mimeType,
          (loaded) => {
            update({
              bytesSent: bytesBefore + loaded,
              progress: total > 0 ? Math.min(1, (bytesBefore + loaded) / total) : 0,
            });
          },
        );
        xhrs.push(xhr);
        await done;
        bytesBefore += file.size || 0;
        // Duration is probed server-side after the background transcode;
        // bytes is the original (stored for the per-channel stream cap).
        return { url: mediaUrl, duration_seconds: null, bytes: file.size || null };
      };

      try {
        const artResp = await uploadOne(artwork);
        const trackUploads: any[] = [];
        for (let i = 0; i < trackFiles.length; i++) {
          const file = trackFiles[i];
          const audioResp = file.webFile
            ? await uploadTrackR2(file)
            : await uploadOne(file);
          const meta = payload.tracks[i];
          trackUploads.push({
            title: meta.title,
            audioUrl: audioResp.url,
            visibility: meta.visibility,
            ownershipType: meta.ownership,
            perjuryAgreed: meta.perjury,
            crawlerEnabled: meta.ownership === 'original',
            durationSeconds: audioResp.duration_seconds || null,
            bytes: audioResp.bytes || null,
          });
        }

        update({ status: 'posting', progress: 1 });
        const postRes = await fetch(`${API_URL}/api/posts/album`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            caption: payload.caption,
            albumTitle: payload.albumTitle,
            artworkUrl: artResp.url,
            visibility: payload.visibility,
            tracks: trackUploads,
          }),
        });
        if (!postRes.ok) {
          const errData = await postRes.json().catch(() => ({}));
          throw new Error(errData.error || `Album post failed (HTTP ${postRes.status})`);
        }

        update({ status: 'done', progress: 1 });
        // Brief delay lets the user see the ✓ tick and gives React
        // time to drop the beforeunload guard (which keys off the
        // store's in-flight state) before we reload.
        setTimeout(() => {
          if (Platform.OS === 'web' && typeof window !== 'undefined') {
            window.location.reload();
          } else {
            get().dismissTask(id);
          }
        }, 1500);
      } catch (e: any) {
        update({ status: 'error', error: e?.message || 'Upload failed' });
      } finally {
        xhrControllers.delete(id);
      }
    })();

    return id;
  },

  dismissTask(id) {
    set(s => ({ tasks: s.tasks.filter(t => t.id !== id) }));
  },

  cancelTask(id) {
    const xhrs = xhrControllers.get(id) || [];
    for (const x of xhrs) { try { x.abort(); } catch {} }
    xhrControllers.delete(id);
    const up = tusUploads.get(id);
    if (up) { try { up.abort(); } catch {} tusUploads.delete(id); }
    set(s => ({ tasks: s.tasks.map(t => t.id === id ? { ...t, status: 'error', error: 'Cancelled' } : t) }));
  },
}));
