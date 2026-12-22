import { useState, useCallback, useRef, useEffect } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView, Platform, Modal, Pressable } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { router, useFocusEffect } from 'expo-router';

// Mirrors the constant used in video.tsx for the channels feed.
// The (tabs) layout's bar overlays content (PWA standalone keeps
// the floating bar visible), so any scroll content's last item
// needs this much breathing room below or it gets eaten by the bar.
const TAB_BAR_RESERVED = 64;
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import * as DocumentPicker from 'expo-document-picker';
// SDK 55 moved uploadAsync/getInfoAsync to the legacy FS entry. Used on
// native to stream a large file straight to R2 via a presigned PUT — the
// same direct-to-R2 path web already uses — so mobile uploads bypass
// Cloudflare's ~100 MB tunnel body cap instead of failing against it.
import * as FileSystem from 'expo-file-system/legacy';
import { useAuthStore } from '@/stores/auth';
import { useUploadStore } from '@/stores/upload';
import { Container } from '@/components/container';
import { openWebFilePicker, WebDropZone } from '@/components/web-upload';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';

type OwnershipType = 'original' | 'free_use';
type VisibilityType = 'public' | 'obi_only' | 'followers';
type TabType = 'street' | 'channels';
type BroadcastType = 'video' | 'music';

interface Track {
  id: string;
  title: string;
  audioUri: string | null;
  audioName: string | null;
  // Captured at pick time so the background-upload store can stream
  // the file via XHR — webFile holds the underlying File on web,
  // audioSize / audioMime fall back to the picker's reported values.
  audioFile?: any;
  audioSize?: number;
  audioMime?: string;
  visibility: VisibilityType;
  ownership: OwnershipType;
  perjury: boolean;
  showVisibilityDropdown: boolean;
}

const makeTrack = (id: string, defaultVisibility: VisibilityType = 'obi_only'): Track => ({
  id,
  title: '',
  audioUri: null,
  audioName: null,
  visibility: defaultVisibility,
  ownership: 'original',
  perjury: false,
  showVisibilityDropdown: false,
});

const VISIBILITY_OPTIONS: { value: VisibilityType; label: string; sub: string; symbol: string }[] = [
  { value: 'public',    label: 'Public Post',      sub: 'Visible to everyone, including non-Obi users',           symbol: '○' },
  { value: 'obi_only',  label: 'Obi Post',           sub: 'Visible to all logged-in Obi users only',                 symbol: '◎' },
  { value: 'followers', label: 'Followers Only Post', sub: 'Only your followers can see this on their Private Street', symbol: '◉' },
];

export default function Create() {
  const { accent } = useAccent();
  const { token } = useAuthStore();
  const scrollRef = useRef<ScrollView>(null);
  const insets = useSafeAreaInsets();

  const [activeTab, setActiveTab] = useState<TabType>('street');

  const [caption, setCaption]       = useState('');
  // `file` (web only) keeps the raw picked File so a large video can stream
  // straight to R2 from disk instead of being copied into the tab's memory.
  const [mediaItems, setMediaItems] = useState<{ uri: string; type: 'image' | 'video'; file?: any }[]>([]);
  // Holds the media URI currently open in the fullscreen preview
  // modal (tap a thumbnail in the upload box to set it; tap anywhere
  // in the modal or the close button to clear it). Only images get
  // the preview — videos still show their placeholder tile.
  const [previewUri, setPreviewUri] = useState<string | null>(null);
  // Street-post file attachments — up to 10 files, 1 GB total. Obi
  // can't introspect arbitrary file contents, so we surface a warning
  // both when uploading and when downloading.
  // A file row can either be "staged" (picked but not yet uploaded —
  // happens on the user's device until they press Post) or "uploaded"
  // (legacy path where we uploaded eagerly). New picks always stage so
  // the actual network upload happens through the background-upload
  // store on Post, not while blocking the create screen.
  type StagedFile = { webFile?: any; nativeUri?: string };
  type FileItem = {
    name: string;
    size: number;
    mime_type: string;
    // Set if the file has already been uploaded (URL on server).
    url?: string;
    // Set if the file is still on the user's device awaiting upload.
    staged?: StagedFile;
    is_obi?: boolean;
    entry_count?: number;
  };
  const [files, setFiles] = useState<FileItem[]>([]);
  const [showFileWarning, setShowFileWarning] = useState(false);
  const [uploadingFile, setUploadingFile] = useState(false);
  const FILE_TOTAL_CAP = 1024 * 1024 * 1024; // 1 GB
  // Cloudflare's zone caps proxied request bodies at 100 MB, and our site is
  // served via tunnel — so anything larger can't go through /api/upload. Files
  // over MULTIPART_SAFE_CAP instead upload STRAIGHT TO R2 via a presigned PUT
  // (bypassing the tunnel entirely), so the real per-file ceiling is now 1 GB.
  const MULTIPART_SAFE_CAP = 90 * 1024 * 1024;       // ≤ this → /api/upload (transcoded, fingerprinted)
  const PER_FILE_UPLOAD_CAP = 1024 * 1024 * 1024;    // hard ceiling (direct-to-R2 above the multipart cap)
  const TOO_BIG_MSG = (label: string) =>
    `${label} is too large — please keep files under 1 GB.`;

  const [broadcastType, setBroadcastType] = useState<BroadcastType>('video');
  const [channelTitle, setChannelTitle]   = useState('');
  const [channelVideo, setChannelVideo]   = useState<{
    uri: string;
    type: 'video';
    name: string;
    size: number;
    mimeType: string;
    // Web only — the File picked from ImagePicker, used by the
    // background upload store for XHR streaming.
    webFile?: any;
  } | null>(null);

  const [albumTitle, setAlbumTitle]       = useState('');
  const [albumArtwork, setAlbumArtwork]   = useState<{
    uri: string; name: string; size: number; mimeType: string; webFile?: any;
  } | null>(null);
  const [tracks, setTracks]               = useState<Track[]>([makeTrack('1')]);
  const trackCounter                      = useRef(2);

  // Live "is anything still uploading" flag, so the Post button shows
  // a disabled state instead of letting the user start a second upload.
  const uploadTasks = useUploadStore(s => s.tasks);
  const hasInflightUpload = uploadTasks.some(
    t => t.status === 'queued' || t.status === 'uploading' || t.status === 'posting'
  );

  const [ownership, setOwnership]                   = useState<OwnershipType>('original');
  const [visibility, setVisibility]                 = useState<VisibilityType>('obi_only');
  const [isPrivate, setIsPrivate]                   = useState(false);
  const [showVisibilityDropdown, setShowVisibilityDropdown] = useState(false);
  const [perjury, setPerjury]                       = useState(false);
  const [uploading, setUploading]                   = useState(false);
  const [error, setError]                           = useState('');
  const [showOptions, setShowOptions]               = useState(false);
  // True while a freshly-picked/dropped file is being prepared for its box
  // (e.g. image orientation bake). On web the preview is an instant
  // createObjectURL, so this mostly flashes for image normalization — but
  // it gives the user feedback instead of a blank box (the old 30s movie
  // hang came from expo-image-picker reading the whole file first).
  const [preparing, setPreparing]                   = useState(false);

  const isProtected  = ownership === 'original';
  const isMusicPost  = activeTab === 'channels' && broadcastType === 'music';

  // Text-only street posts need 500 words to qualify for an Original /
  // Protected claim (matches the backend gate). Anything below is
  // forced to Fair Use so we don't issue a certificate that won't hold.
  //
  // Posts with file attachments are ALSO always Fair Use — we can't
  // inspect arbitrary file payloads, so we can't honestly fingerprint
  // them or issue a certificate. If the user wants a protected post,
  // they need to drop the attachments.
  const captionWords = caption.trim() ? caption.trim().split(/\s+/).length : 0;
  const isTextOnlyStreet =
    activeTab === 'street' &&
    mediaItems.length === 0 &&
    files.length === 0;
  const hasAttachedFiles = files.length > 0;
  const protectedLocked = (isTextOnlyStreet && captionWords < 500) || hasAttachedFiles;
  // Auto-downshift if the user types backwards under the threshold
  // or attaches a file while having Protected selected.
  useEffect(() => {
    if (protectedLocked && ownership === 'original') setOwnership('free_use');
  }, [protectedLocked, ownership]);

  useFocusEffect(
    useCallback(() => {
      fetch(`${API_URL}/api/users/me/settings`, {
        headers: { Authorization: `Bearer ${token}` },
      })
        .then(r => r.json())
        .then(data => {
          if (data.settings) {
            const defaultOwnership = data.settings.default_post_protection === false ? 'free_use' : 'original';
            const defaultVis       = (data.settings.default_visibility as VisibilityType) || 'obi_only';
            setOwnership(defaultOwnership);
            setVisibility(defaultVis);
            setTracks([makeTrack('1', defaultVis)]);
          }
        })
        .catch(() => {});
    }, [token])
  );

  const switchTab = (tab: TabType) => {
    setActiveTab(tab);
    setShowOptions(false);
    setError('');
    scrollRef.current?.scrollTo({ y: 0, animated: true });
  };

  const switchBroadcastType = (type: BroadcastType) => {
    setBroadcastType(type);
    setShowOptions(false);
    setError('');
  };

  // Stage web Files into mediaItems. Videos preview instantly via
  // createObjectURL; images are run through ImageManipulator so EXIF
  // orientation is baked into the pixels (the backend strips EXIF, which
  // is why portrait photos would otherwise upload sideways).
  const stageStreetMediaFiles = async (incoming: File[]) => {
    if (incoming.find(f => (f.size || 0) > PER_FILE_UPLOAD_CAP)) {
      setError(TOO_BIG_MSG('One of those files')); return;
    }
    setError('');
    setPreparing(true);
    try {
      const newItems = await Promise.all(incoming.slice(0, 10).map(async (file) => {
        if ((file.type || '').startsWith('video/')) {
          return { uri: URL.createObjectURL(file), type: 'video' as const, file };
        }
        try {
          const normalized = await ImageManipulator.manipulateAsync(
            URL.createObjectURL(file), [],
            { format: ImageManipulator.SaveFormat.JPEG, compress: 0.9 },
          );
          return { uri: normalized.uri, type: 'image' as const };
        } catch {
          return { uri: URL.createObjectURL(file), type: 'image' as const };
        }
      }));
      setMediaItems(prev => [...prev, ...newItems].slice(0, 10));
    } finally {
      setPreparing(false);
    }
  };

  const pickStreetMedia = async () => {
    if (Platform.OS === 'web') {
      const files = await openWebFilePicker('image/*,video/*', true);
      if (files.length) await stageStreetMediaFiles(files);
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.All,
      quality: 0.9, videoMaxDuration: 300,
      allowsMultipleSelection: true, selectionLimit: 10,
    });
    if (!result.canceled && result.assets.length > 0) {
      const oversized = result.assets.find(
        (a: any) => (a.fileSize ?? a.file?.size ?? 0) > PER_FILE_UPLOAD_CAP
      );
      if (oversized) {
        setError(TOO_BIG_MSG('One of those files'));
        return;
      }
      // Bake EXIF orientation into image pixels so portrait camera
      // captures (esp. selfies) don't upload sideways. Videos are
      // passed through unchanged — the manipulator is image-only.
      const newItems = await Promise.all(result.assets.map(async (asset) => {
        const isVideo = asset.type === 'video';
        if (isVideo) return { uri: asset.uri, type: 'video' as const };
        const normalized = await ImageManipulator.manipulateAsync(
          asset.uri, [],
          { format: ImageManipulator.SaveFormat.JPEG, compress: 0.9 },
        );
        return { uri: normalized.uri, type: 'image' as const };
      }));
      setMediaItems(prev => [...prev, ...newItems].slice(0, 10));
    }
  };

  // Open the picker after the user has acknowledged the upload
  // warning. Picks are STAGED locally only — the actual upload runs
  // in the background after the user presses Post (see handlePost).
  // That way they can keep browsing during a multi-hundred-MB upload
  // and see the floating progress ring instead of being pinned to
  // the create screen.
  // Stage web Files as attachments (the upload store streams f.staged.webFile
  // straight to /api/upload/file). Shared by the picker and drag-drop.
  const stageAttachFiles = (incoming: File[]) => {
    if (files.length >= 10) { setError('Limit reached: 10 attachments per post'); return; }
    const addBytes = incoming.reduce((s, a) => s + (a.size || 0), 0);
    const totalSoFar = files.reduce((s, f) => s + f.size, 0);
    if (totalSoFar + addBytes > FILE_TOTAL_CAP) { setError('Files exceed 1 GB total per post'); return; }
    const oversized = incoming.find(a => (a.size || 0) > PER_FILE_UPLOAD_CAP);
    if (oversized) { setError(TOO_BIG_MSG(`"${oversized.name || 'A file'}"`)); return; }
    const staged: FileItem[] = incoming.map(file => ({
      name: file.name || 'file',
      size: file.size || 0,
      mime_type: file.type || 'application/octet-stream',
      staged: { webFile: file },
    }));
    setFiles(prev => [...prev, ...staged].slice(0, 10));
    setError('');
  };

  const pickAndUploadFile = async () => {
    try {
      if (Platform.OS === 'web') {
        const files = await openWebFilePicker('*/*', true);
        if (files.length) stageAttachFiles(files);
        return;
      }
      const res = await DocumentPicker.getDocumentAsync({
        copyToCacheDirectory: true,
        multiple: true,
      });
      if (res.canceled || !res.assets || res.assets.length === 0) return;
      const assets = res.assets;
      const addBytes = assets.reduce((s, a) => s + (a.size || 0), 0);
      const totalSoFar = files.reduce((s, f) => s + f.size, 0);
      if (files.length >= 10) { setError('Limit reached: 10 attachments per post'); return; }
      if (totalSoFar + addBytes > FILE_TOTAL_CAP) {
        setError('Files exceed 1 GB total per post'); return;
      }
      const oversized = assets.find(a => (a.size || 0) > PER_FILE_UPLOAD_CAP);
      if (oversized) {
        setError(TOO_BIG_MSG(`"${oversized.name || 'A file'}"`)); return;
      }
      const staged: FileItem[] = assets.map((asset) => {
        const stagedRef: StagedFile = Platform.OS === 'web'
          ? { webFile: (asset as any).file }
          : { nativeUri: asset.uri };
        return {
          name: asset.name || 'file',
          size: asset.size || 0,
          mime_type: asset.mimeType || 'application/octet-stream',
          staged: stagedRef,
        };
      });
      setFiles(prev => [...prev, ...staged]);
    } catch (e: any) {
      setError(e?.message || 'Selection failed');
    }
  };

  const CHANNEL_VIDEO_CAP = 5 * 1024 * 1024 * 1024; // R2 single-PUT ceiling
  // Stage a web video File: instant preview via createObjectURL, raw File
  // kept as webFile for the direct-to-R2 upload. No file read → no hang.
  const stageChannelVideoFile = (file: File) => {
    if (!(file.type || '').startsWith('video/')) { setError('Please choose a video file.'); return; }
    if ((file.size || 0) > CHANNEL_VIDEO_CAP) { setError('Video exceeds 5 GB. Please pick a smaller file.'); return; }
    setError('');
    setChannelVideo({
      uri: URL.createObjectURL(file), type: 'video',
      name: file.name, size: file.size,
      mimeType: file.type || 'video/mp4', webFile: file,
    });
  };

  const pickChannelVideo = async () => {
    if (Platform.OS === 'web') {
      const [file] = await openWebFilePicker('video/*');
      if (file) stageChannelVideoFile(file);
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Videos,
      quality: 0.9, videoMaxDuration: 1800,
    });
    if (!result.canceled && result.assets.length > 0) {
      const asset: any = result.assets[0];
      const webFile = asset.file || undefined;
      const name = webFile?.name || asset.fileName || asset.uri.split('/').pop() || 'broadcast.mp4';
      const size = webFile?.size ?? asset.fileSize ?? 0;
      const mimeType = webFile?.type || asset.mimeType || 'video/mp4';
      // Channel videos go through the direct-to-R2 path (presigned PUT
      // URL), bypassing both our backend and Cloudflare's 100 MB tunnel
      // cap. The remaining ceiling is R2's single-PUT limit (~5 GB).
      if (size > CHANNEL_VIDEO_CAP) {
        setError('Video exceeds 5 GB. Please pick a smaller file.'); return;
      }
      setChannelVideo({ uri: asset.uri, type: 'video', name, size, mimeType, webFile });
    }
  };

  // Stage a web artwork File. The upload sends the raw webFile, so (unlike
  // the native path) there's no need to re-encode here — instant preview.
  const stageArtworkFile = (file: File) => {
    if (!(file.type || '').startsWith('image/')) { setError('Please choose an image file.'); return; }
    setError('');
    setAlbumArtwork({
      uri: URL.createObjectURL(file),
      name: file.name, size: file.size,
      mimeType: file.type || 'image/jpeg', webFile: file,
    });
  };

  const pickArtwork = async () => {
    if (Platform.OS === 'web') {
      const [file] = await openWebFilePicker('image/*');
      if (file) stageArtworkFile(file);
      return;
    }
    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      quality: 0.9,
      allowsMultipleSelection: false,
    });
    if (!result.canceled && result.assets.length > 0) {
      const asset: any = result.assets[0];
      const webFile = asset.file || undefined;
      const normalized = await ImageManipulator.manipulateAsync(
        asset.uri, [],
        { format: ImageManipulator.SaveFormat.JPEG, compress: 0.9 },
      );
      setAlbumArtwork({
        uri: normalized.uri,
        name: webFile?.name || asset.fileName || 'artwork.jpg',
        size: webFile?.size ?? asset.fileSize ?? 0,
        mimeType: webFile?.type || asset.mimeType || 'image/jpeg',
        webFile,
      });
    }
  };

  // Accepted audio types for both the web picker and drag-drop validation.
  const AUDIO_ACCEPT = 'audio/*,.mp3,.wav,.flac,.m4a,.aac,.ogg';
  const stageTrackAudioFile = (trackId: string, file: File) => {
    if ((file.size || 0) > PER_FILE_UPLOAD_CAP) { setError(TOO_BIG_MSG(`Track "${file.name}"`)); return; }
    setError('');
    updateTrack(trackId, {
      audioUri: URL.createObjectURL(file),
      audioName: file.name,
      audioFile: file,
      audioSize: file.size,
      audioMime: file.type || 'audio/mpeg',
    });
  };

  const pickAudio = async (trackId: string) => {
    if (Platform.OS === 'web') {
      const [file] = await openWebFilePicker(AUDIO_ACCEPT);
      if (file) stageTrackAudioFile(trackId, file);
      return;
    }
    const result = await DocumentPicker.getDocumentAsync({
      type: [
        'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav',
        'audio/flac', 'audio/x-flac', 'audio/aac', 'audio/ogg',
        'audio/m4a', 'audio/x-m4a', 'audio/mp4',
      ],
      copyToCacheDirectory: true,
    });
    if (!result.canceled && result.assets && result.assets.length > 0) {
      const asset: any = result.assets[0];
      const webFile = asset.file || undefined;
      const size = webFile?.size ?? asset.size ?? 0;
      if (size > PER_FILE_UPLOAD_CAP) {
        setError(TOO_BIG_MSG(`Track "${asset.name || 'audio file'}"`)); return;
      }
      updateTrack(trackId, {
        audioUri: asset.uri,
        audioName: asset.name,
        audioFile: webFile,
        audioSize: size,
        audioMime: webFile?.type || asset.mimeType || 'audio/mpeg',
      });
    }
  };

  const addTrack = () => {
    if (tracks.length >= 20) return;
    const id = String(trackCounter.current++);
    setTracks(prev => [...prev, makeTrack(id, visibility)]);
  };

  const removeTrack = (id: string) => {
    if (tracks.length <= 1) return;
    setTracks(prev => prev.filter(t => t.id !== id));
  };

  const updateTrack = (id: string, updates: Partial<Track>) => {
    setTracks(prev => prev.map(t => t.id === id ? { ...t, ...updates } : t));
  };

  const handleNext = () => {
    if (activeTab === 'street') {
      if (!caption.trim() && mediaItems.length === 0) {
        setError('Add a caption or media to post'); return;
      }
    } else if (broadcastType === 'video') {
      if (!channelVideo) {
        setError('Add a video to post to Channels'); return;
      }
    } else {
      if (!albumArtwork) {
        setError('Add artwork for your music'); return;
      }
      if (tracks.some(t => !t.title.trim())) {
        setError('Add a title for each track'); return;
      }
      if (tracks.some(t => !t.audioUri)) {
        setError('Upload an audio file for each track'); return;
      }
      if (tracks.length > 1 && !albumTitle.trim()) {
        setError('Add an album or EP title'); return;
      }
    }
    setError('');
    setShowOptions(true);
    setTimeout(() => scrollRef.current?.scrollToEnd({ animated: true }), 100);
  };

  // Large files (> the tunnel-safe cap) upload STRAIGHT to R2 via a presigned
  // PUT, bypassing Cloudflare's 100 MB body limit. This skips the server-side
  // transcode/fingerprint, so a large VIDEO should already be web-standard
  // (H.264 .mp4) to play everywhere — an iPhone HEVC clip should be exported to
  // mp4 first. (Same direct-to-R2 path channel videos use.)
  const uploadViaPresign = async (blob: Blob, filename: string, contentType: string) => {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const p = await fetch(`${API_URL}/api/upload/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contentType, ext }),
    }).then(r => r.json());
    if (!p.uploadUrl) throw new Error(p.error || 'Could not start the large-file upload');
    await new Promise<void>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', p.uploadUrl, true);
      xhr.setRequestHeader('Content-Type', contentType);
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300) ? resolve() : reject(new Error('upload HTTP ' + xhr.status));
      xhr.onerror = () => reject(new Error('upload failed'));
      xhr.send(blob);
    });
    return p.mediaUrl as string;
  };

  // Native counterpart of uploadViaPresign: React Native can't build a Blob
  // from a file:// URI, so we stream the file to the presigned R2 PUT with
  // expo-file-system. The Content-Type MUST match what the backend signed the
  // PUT with, or R2 rejects it (SignatureDoesNotMatch).
  const uploadViaPresignNative = async (uri: string, filename: string, contentType: string) => {
    const ext = (filename.split('.').pop() || '').toLowerCase();
    const p = await fetch(`${API_URL}/api/upload/presign`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ contentType, ext }),
    }).then(r => r.json());
    if (!p.uploadUrl) throw new Error(p.error || 'Could not start the large-file upload');
    const res = await FileSystem.uploadAsync(p.uploadUrl, uri, {
      httpMethod: 'PUT',
      uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
      headers: { 'Content-Type': contentType },
    });
    if (res.status < 200 || res.status >= 300) throw new Error('upload HTTP ' + res.status);
    return p.mediaUrl as string;
  };

  const uploadItem = async (item: { uri: string; type: 'image' | 'video'; file?: any }) => {
    const { uri, type } = item;
    const filename = item.file?.name || uri.split('/').pop() || 'upload.jpg';
    const ext      = filename.split('.').pop()?.toLowerCase() || 'jpg';
    const isVideo  = type === 'video' || ['mp4', 'mov', 'quicktime', 'm4v', 'webm'].includes(ext);
    const mimeType = isVideo ? 'video/mp4' : `image/${ext}`;
    const formData = new FormData();
    if (Platform.OS === 'web') {
      // Prefer the original disk-backed File retained at pick time. Sending it
      // straight to R2 streams from disk; the old fetch(uri).blob() copied the
      // entire video into the tab's JS heap, which a mobile browser jettisons
      // for a large (~500 MB) clip — so the upload silently vanished. Images
      // have no retained File (they run through ImageManipulator) and are small,
      // so they keep the blob-URL fetch.
      let blob: Blob;
      if (item.file) {
        blob = item.file as Blob;
      } else {
        const fetched = await fetch(uri);
        blob = await fetched.blob();
      }
      const blobType = blob.type || mimeType;
      const safeType = blobType.startsWith('video/') ? 'video/mp4' : blobType;
      // Too big for the tunnel → go straight to R2.
      if (blob.size > MULTIPART_SAFE_CAP) {
        const mediaUrl = await uploadViaPresign(blob, filename, safeType);
        return { url: mediaUrl, type: isVideo ? 'video' : 'image', durationSeconds: null };
      }
      formData.append('file', new File([blob], filename, { type: safeType }));
    } else {
      // Native large files can't traverse the ~100 MB Cloudflare tunnel, so
      // (mirroring the web branch above) anything over the multipart-safe cap
      // uploads STRAIGHT to R2 via a presigned PUT; smaller files keep the
      // server-side transcode/fingerprint path through /api/upload.
      const info = await FileSystem.getInfoAsync(uri);
      const size = info.exists ? info.size : 0;
      if (size > MULTIPART_SAFE_CAP) {
        const mediaUrl = await uploadViaPresignNative(uri, filename, mimeType);
        return { url: mediaUrl, type: isVideo ? 'video' : 'image', durationSeconds: null };
      }
      formData.append('file', { uri, name: filename, type: mimeType } as any);
    }
    const uploadRes  = await fetch(`${API_URL}/api/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: formData,
    });
    const uploadData = await uploadRes.json();
    if (!uploadRes.ok) throw new Error(uploadData.error || 'Upload failed');
    return {
      url: uploadData.url,
      type: uploadData.type,
      durationSeconds: uploadData.duration_seconds || null,
    };
  };

  const isPostDisabled = () => {
    if (isMusicPost) return tracks.some(t => t.ownership === 'original' && !t.perjury);
    return isProtected && !perjury;
  };

  const handlePost = async () => {
    if (isPostDisabled()) {
      setError(isMusicPost
        ? 'Confirm ownership for all protected tracks'
        : 'You must confirm the ownership declaration to protect your content');
      return;
    }
    // Only one background upload at a time. Lets the user know
    // there's still an in-flight task instead of silently queuing
    // a second upload that could starve bandwidth.
    if (useUploadStore.getState().isUploading()) {
      setError('An upload is already in progress — wait for it to finish before starting another.');
      return;
    }
    setUploading(true);
    setError('');
    try {
      // Channel checks BEFORE the (potentially huge) upload starts:
      //   • Video storage quota — applies to ALL videos incl. the private
      //     stash (private videos still consume storage). Music albums live
      //     on cheap R2, so they're not quota'd here.
      //   Publishing is NOT capped by broadcast count — you can upload as
      //   many videos/albums as your storage allows. What AIRS on your
      //   channel is the broadcast lineup (up to 10), curated separately in
      //   the lineup editor. So the only pre-upload gate here is storage.
      if (activeTab === 'channels') {
        try {
          const cap = await fetch(`${API_URL}/api/channels/capacity`, {
            headers: { Authorization: `Bearer ${token}` },
          }).then(r => r.json());

          if (broadcastType === 'video' && channelVideo && cap?.storage) {
            const GB = 1024 * 1024 * 1024;
            if (cap.storage.usedGb * GB + channelVideo.size > cap.storage.quotaGb * GB) {
              setError(`You're out of video storage (${cap.storage.usedGb} / ${cap.storage.quotaGb} GB used; this video is ${(channelVideo.size / GB).toFixed(1)} GB). Delete a video to free space.`);
              setUploading(false);
              return;
            }
          }
        } catch { /* network hiccup → fall through; the server still enforces storage */ }
      }

      if (activeTab === 'street') {
        const uploadedItems: { url: string; type: string }[] = [];
        for (const item of mediaItems) {
          const uploaded = await uploadItem(item);
          uploadedItems.push(uploaded);
        }
        const mediaUrl          = uploadedItems.length > 0 ? uploadedItems[0].url : null;
        const uploadedMediaType = uploadedItems.length > 0 ? uploadedItems[0].type : null;

        // If any file attachments are staged (picked but not yet
        // uploaded), hand off to the background upload store and
        // navigate away. The floating progress ring takes over from
        // here; the actual /api/upload/file + /api/posts calls happen
        // inside the store so the user can keep browsing.
        const stagedFiles = files.filter(f => f.staged);
        if (stagedFiles.length > 0) {
          useUploadStore.getState().startUpload(
            token!,
            stagedFiles.map(f => ({
              webFile: f.staged?.webFile,
              nativeUri: f.staged?.nativeUri,
              name: f.name,
              size: f.size,
              mimeType: f.mime_type,
            })),
            {
              caption: caption.trim() || null,
              mediaUrl,
              mediaType: uploadedMediaType || (mediaItems.length > 0 ? 'image' : 'text'),
              mediaItems: uploadedItems,
              ownershipType: ownership,
              perjuryAgreed: isProtected ? perjury : false,
              attributionSource: null,
              isSensitive: false,
              visibility: isPrivate ? 'private' : visibility,
              postToChannels: false,
            },
          );
          // Reset the create screen and navigate away — the post will
          // appear on the feed when the background upload finishes.
          setCaption('');
          setMediaItems([]);
          setFiles([]);
          setUploading(false);
          router.replace('/(tabs)/feed');
          return;
        }

        // No staged files: original sync path.
        const postRes = await fetch(`${API_URL}/api/posts`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            caption: caption.trim(),
            mediaUrl,
            mediaType: uploadedMediaType || (mediaItems.length > 0 ? 'image' : 'text'),
            mediaItems: uploadedItems,
            ownershipType: ownership,
            crawlerEnabled: isProtected,
            shareable: false,
            perjuryAgreed: isProtected ? perjury : false,
            postToChannels: false,
            visibility: isPrivate ? 'private' : visibility,
            isSensitive: false,
            files,
          }),
        });
        const postData = await postRes.json();
        if (!postRes.ok) throw new Error(postData.error || 'Post failed');

      } else if (broadcastType === 'video') {
        // Background upload: hand off the picked video to the store
        // (which streams via XHR for progress) and navigate away. The
        // floating ring shows progress on every screen. The eventual
        // /api/posts call happens inside the store.
        useUploadStore.getState().startChannelVideoUpload(
          token!,
          {
            webFile: channelVideo!.webFile,
            nativeUri: Platform.OS === 'web' ? undefined : channelVideo!.uri,
            name: channelVideo!.name,
            size: channelVideo!.size,
            mimeType: channelVideo!.mimeType,
          },
          {
            caption: channelTitle.trim() || null,
            visibility: isPrivate ? 'private' : visibility,
            ownershipType: ownership,
            crawlerEnabled: isProtected,
            perjuryAgreed: isProtected ? perjury : false,
            isSensitive: false,
          },
        );

      } else {
        // Album: artwork + each track go through the same store,
        // uploaded sequentially with combined-byte progress.
        useUploadStore.getState().startChannelAlbumUpload(
          token!,
          {
            webFile: albumArtwork!.webFile,
            nativeUri: Platform.OS === 'web' ? undefined : albumArtwork!.uri,
            name: albumArtwork!.name,
            size: albumArtwork!.size,
            mimeType: albumArtwork!.mimeType,
          },
          tracks.map(t => ({
            webFile: t.audioFile,
            nativeUri: Platform.OS === 'web' ? undefined : (t.audioUri || undefined),
            name: t.audioName || 'track.mp3',
            size: t.audioSize || 0,
            mimeType: t.audioMime || 'audio/mpeg',
          })),
          {
            caption: channelTitle.trim() || null,
            albumTitle: tracks.length > 1 ? albumTitle.trim() || null : null,
            // Private = whole album is a stash (owner-only); otherwise each
            // track keeps its own visibility.
            visibility: isPrivate ? 'private' : undefined,
            tracks: tracks.map(t => ({
              title: t.title,
              visibility: isPrivate ? 'private' : t.visibility,
              ownership: t.ownership,
              perjury: t.perjury,
            })),
          },
        );
      }

      setCaption('');
      setMediaItems([]);
      setFiles([]);
      setChannelTitle('');
      setChannelVideo(null);
      setAlbumTitle('');
      setAlbumArtwork(null);
      setTracks([makeTrack('1', visibility)]);
      trackCounter.current = 2;
      setPerjury(false);
      setIsPrivate(false);
      setShowOptions(false);
      router.replace(activeTab === 'channels' ? '/(tabs)/video' : '/(tabs)/feed');

    } catch (err: any) {
      setError(err.message || 'Something went wrong');
    } finally {
      setUploading(false);
    }
  };

  const Checkbox = ({ checked, onPress }: { checked: boolean; onPress: () => void }) => (
    <TouchableOpacity
      onPress={onPress}
      style={{
        width: 20, height: 20, borderWidth: 1.5,
        borderColor: checked ? accent : '#2A2A2A',
        backgroundColor: checked ? accent : 'transparent',
        alignItems: 'center', justifyContent: 'center',
        marginTop: 2, flexShrink: 0,
      }}
    >
      {checked && <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '700', lineHeight: 14 }}>✓</Text>}
    </TouchableOpacity>
  );

  const Radio = ({ selected }: { selected: boolean }) => (
    <View style={{
      width: 20, height: 20, borderWidth: 1.5,
      borderColor: selected ? '#FFFFFF' : '#2A2A2A',
      backgroundColor: 'transparent',
      alignItems: 'center', justifyContent: 'center',
      marginTop: 2, flexShrink: 0,
    }}>
      {selected && <View style={{ width: 8, height: 8, backgroundColor: accent }} />}
    </View>
  );

  const currentVisibility = VISIBILITY_OPTIONS.find(o => o.value === visibility);

  const buttonLabel = () => {
    if (hasInflightUpload) return 'Upload in progress…';
    if (isMusicPost) {
      if (isPrivate) return 'Save Album Privately';
      const allProtected = tracks.every(t => t.ownership === 'original');
      const allFair      = tracks.every(t => t.ownership === 'free_use');
      if (allProtected) return 'Publish & Protect Album';
      if (allFair)      return 'Post as Fair Use';
      return 'Publish Album';
    }
    if (isPrivate)   return 'Save Privately';
    if (isProtected) return 'Publish & Protect';
    return 'Post as Fair Use';
  };

  const TrackOptions = ({ track, index }: { track: Track; index: number }) => {
    const trackVis       = VISIBILITY_OPTIONS.find(o => o.value === track.visibility);
    const trackProtected = track.ownership === 'original';
    return (
      <View style={{ gap: 10, borderWidth: 1, borderColor: '#2A2A2A', padding: 14, backgroundColor: '#141414' }}>
        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
          <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
            Track {index + 1}
          </Text>
          <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600', flex: 1, textAlign: 'right', marginLeft: 8 }} numberOfLines={1}>
            {track.title || 'Untitled'}
          </Text>
        </View>

        <TouchableOpacity
          style={{
            backgroundColor: '#0A0A0A', borderWidth: 1,
            borderColor: track.showVisibilityDropdown ? accent : '#2A2A2A',
            paddingHorizontal: 12, paddingVertical: 11,
            flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
          }}
          onPress={() => updateTrack(track.id, { showVisibilityDropdown: !track.showVisibilityDropdown })}
        >
          <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8 }}>
            <Text style={{ color: '#888888', fontSize: 14 }}>{trackVis?.symbol}</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 13 }}>{trackVis?.label}</Text>
          </View>
          <Text style={{ color: '#444444', fontSize: 12 }}>{track.showVisibilityDropdown ? '↑' : '↓'}</Text>
        </TouchableOpacity>

        {track.showVisibilityDropdown && (
          <View style={{ backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: '#2A2A2A', marginTop: -10 }}>
            {VISIBILITY_OPTIONS.filter(o => o.value !== track.visibility).map(option => (
              <TouchableOpacity
                key={option.value}
                style={{ paddingHorizontal: 12, paddingVertical: 11, flexDirection: 'row', alignItems: 'center', gap: 8, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}
                onPress={() => updateTrack(track.id, { visibility: option.value, showVisibilityDropdown: false })}
              >
                <Text style={{ color: '#888888', fontSize: 14 }}>{option.symbol}</Text>
                <Text style={{ color: '#FFFFFF', fontSize: 13 }}>{option.label}</Text>
              </TouchableOpacity>
            ))}
          </View>
        )}

        <View style={{ flexDirection: 'row', gap: 8 }}>
          <TouchableOpacity
            style={{
              flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
              backgroundColor: trackProtected ? '#0D1A2E' : '#0A0A0A',
              borderWidth: 1, borderColor: trackProtected ? accent : '#2A2A2A',
              padding: 10,
            }}
            onPress={() => updateTrack(track.id, { ownership: 'original' })}
          >
            <Radio selected={trackProtected} />
            <Text style={{ color: trackProtected ? accent : '#555555', fontSize: 12, fontWeight: '600' }}>
              Publish & Protect
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={{
              flex: 1, flexDirection: 'row', alignItems: 'center', gap: 8,
              backgroundColor: !trackProtected ? '#141414' : '#0A0A0A',
              borderWidth: 1, borderColor: !trackProtected ? '#FFFFFF' : '#2A2A2A',
              padding: 10,
            }}
            onPress={() => updateTrack(track.id, { ownership: 'free_use', perjury: false })}
          >
            <Radio selected={!trackProtected} />
            <Text style={{ color: !trackProtected ? '#FFFFFF' : '#555555', fontSize: 12, fontWeight: '600' }}>
              Fair Use
            </Text>
          </TouchableOpacity>
        </View>

        {trackProtected && (
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'flex-start', gap: 10,
              backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: '#2A2A2A', padding: 12,
            }}
            onPress={() => updateTrack(track.id, { perjury: !track.perjury })}
          >
            <Checkbox checked={track.perjury} onPress={() => updateTrack(track.id, { perjury: !track.perjury })} />
            <Text style={{ color: '#666666', fontSize: 11, lineHeight: 16, flex: 1 }}>
              I declare under penalty of perjury that I am the original creator or authorized rights holder of this track.
            </Text>
          </TouchableOpacity>
        )}
      </View>
    );
  };

  const OptionsSection = () => {
    if (isMusicPost) {
      return (
        <View style={{ gap: 16 }}>
          <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
            Track Rights & Visibility
          </Text>
          {tracks.map((track, index) => (
            <TrackOptions key={track.id} track={track} index={index} />
          ))}
          <Text style={{ color: '#333333', fontSize: 11, textAlign: 'center' }}>
            Your linked accounts are exempt from the Obi crawler
          </Text>
          {/* Save the whole album privately — a stash that doesn't count
              against the music channel cap; rotate it on/off anytime. */}
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center', gap: 12,
              backgroundColor: isPrivate ? '#141414' : '#0A0A0A',
              borderWidth: 1, borderColor: isPrivate ? '#FFFFFF' : '#2A2A2A', padding: 16,
            }}
            onPress={() => setIsPrivate(!isPrivate)}
            activeOpacity={0.8}
          >
            <Checkbox checked={isPrivate} onPress={() => setIsPrivate(!isPrivate)} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13, marginBottom: 3 }}>Save as Private (stash)</Text>
              <Text style={{ color: '#555555', fontSize: 11, lineHeight: 16 }}>
                Only you can see it, and it won't count against your music channel. Make it public anytime to rotate it onto your channel.
              </Text>
            </View>
          </TouchableOpacity>
          {error ? (
            <View style={{ backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)', padding: 14 }}>
              <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
            </View>
          ) : null}
          <TouchableOpacity
            style={{
              paddingVertical: 16, alignItems: 'center',
              backgroundColor: isPostDisabled() ? '#141414' : accent,
              borderWidth: isPostDisabled() ? 1 : 0,
              borderColor: '#2A2A2A',
            }}
            onPress={handlePost}
            disabled={uploading || isPostDisabled() || hasInflightUpload}
          >
            {uploading
              ? <ActivityIndicator color={isPostDisabled() ? '#444' : '#FFFFFF'} />
              : <Text style={{ fontWeight: '700', fontSize: 16, color: (isPostDisabled() || hasInflightUpload) ? '#444444' : '#FFFFFF' }}>{buttonLabel()}</Text>
            }
          </TouchableOpacity>
        </View>
      );
    }

    return (
      <View style={{ gap: 16 }}>
        <View style={{ gap: 8 }}>
          <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
            Visibility
          </Text>
          {!isPrivate && (
            <View>
              <TouchableOpacity
                style={{
                  backgroundColor: '#141414', borderWidth: 1,
                  borderColor: showVisibilityDropdown ? accent : '#2A2A2A',
                  paddingHorizontal: 16, paddingVertical: 14,
                  flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                }}
                onPress={() => setShowVisibilityDropdown(!showVisibilityDropdown)}
              >
                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                  <Text style={{ color: '#888888', fontSize: 16 }}>{currentVisibility?.symbol}</Text>
                  <View>
                    <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>{currentVisibility?.label}</Text>
                    <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }}>{currentVisibility?.sub}</Text>
                  </View>
                </View>
                <Text style={{ color: '#444444', fontSize: 14 }}>{showVisibilityDropdown ? '↑' : '↓'}</Text>
              </TouchableOpacity>
              {showVisibilityDropdown && (
                <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderTopWidth: 0 }}>
                  {VISIBILITY_OPTIONS.filter(o => o.value !== visibility).map((option, index) => (
                    <TouchableOpacity
                      key={option.value}
                      style={{
                        paddingHorizontal: 16, paddingVertical: 14,
                        borderBottomWidth: index < VISIBILITY_OPTIONS.length - 2 ? 1 : 0,
                        borderBottomColor: '#1A1A1A',
                        flexDirection: 'row', alignItems: 'center',
                      }}
                      onPress={() => { setVisibility(option.value); setShowVisibilityDropdown(false); }}
                    >
                      <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10 }}>
                        <Text style={{ color: '#888888', fontSize: 16 }}>{option.symbol}</Text>
                        <View>
                          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>{option.label}</Text>
                          <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }}>{option.sub}</Text>
                        </View>
                      </View>
                    </TouchableOpacity>
                  ))}
                </View>
              )}
            </View>
          )}
          {visibility === 'followers' && !isPrivate && (
            <View style={{
              flexDirection: 'row', alignItems: 'center', gap: 8,
              backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 12,
            }}>
              <Text style={{ color: '#555555', fontSize: 12 }}>◉</Text>
              <Text style={{ color: '#555555', fontSize: 12, flex: 1, lineHeight: 16 }}>
                Private Street posts cannot be reposted or shared outside your followers circle.
              </Text>
            </View>
          )}
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'center', gap: 12,
              backgroundColor: isPrivate ? '#141414' : '#0A0A0A',
              borderWidth: 1, borderColor: isPrivate ? '#FFFFFF' : '#2A2A2A', padding: 16,
            }}
            onPress={() => { setIsPrivate(!isPrivate); setShowVisibilityDropdown(false); }}
            activeOpacity={0.8}
          >
            <Checkbox checked={isPrivate} onPress={() => { setIsPrivate(!isPrivate); setShowVisibilityDropdown(false); }} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 13, marginBottom: 3 }}>Save as Private</Text>
              <Text style={{ color: '#555555', fontSize: 11, lineHeight: 16 }}>
                Only you can see this. Content is still fingerprinted and certified.
              </Text>
            </View>
          </TouchableOpacity>
        </View>

        <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', overflow: 'hidden' }}>
          <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
            <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
              Content Rights
            </Text>
          </View>
          <TouchableOpacity
            style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 16, paddingVertical: 16, borderBottomWidth: 1, borderBottomColor: '#1A1A1A', opacity: protectedLocked ? 0.4 : 1 }}
            disabled={protectedLocked}
            onPress={() => { setOwnership('original'); setError(''); }}
          >
            <Radio selected={isProtected} />
            <View style={{ flex: 1 }}>
              <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 4 }}>
                <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Publish & Protect</Text>
                <View style={{
                  flexDirection: 'row', alignItems: 'center', gap: 4,
                  backgroundColor: '#0A0A0A', borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: 20, paddingHorizontal: 8, paddingVertical: 2,
                }}>
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
                  <Text style={{ color: accent, fontSize: 11 }}>Protected</Text>
                </View>
              </View>
              <Text style={{ color: '#666666', fontSize: 12, lineHeight: 16 }}>
                Fingerprinted and legally registered as yours. Certificate issued under penalty of perjury.
              </Text>
              {protectedLocked && (
                <Text style={{ color: '#FF8855', fontSize: 11, marginTop: 6, lineHeight: 15 }}>
                  {hasAttachedFiles
                    ? 'Posts with file attachments are always Fair Use — Obi can\'t inspect arbitrary file contents, so we can\'t issue a meaningful ownership certificate. Remove the attachments to publish protected.'
                    : `Text-only posts need 500+ words for a meaningful copyright claim. Currently ${captionWords} ${captionWords === 1 ? 'word' : 'words'} — add media or keep writing.`}
                </Text>
              )}
            </View>
          </TouchableOpacity>
          <TouchableOpacity
            style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, paddingHorizontal: 16, paddingVertical: 16 }}
            onPress={() => { setOwnership('free_use'); setPerjury(false); setError(''); }}
          >
            <Radio selected={!isProtected} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14, marginBottom: 2 }}>Post as Fair Use</Text>
              <Text style={{ color: '#666666', fontSize: 12, lineHeight: 16 }}>
                No ownership claimed. Anyone can share or use this content freely.
              </Text>
            </View>
          </TouchableOpacity>
        </View>

        {isProtected && (
          <TouchableOpacity
            style={{
              flexDirection: 'row', alignItems: 'flex-start', gap: 12,
              backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 16,
            }}
            onPress={() => { setPerjury(!perjury); setError(''); }}
          >
            <Checkbox checked={perjury} onPress={() => { setPerjury(!perjury); setError(''); }} />
            <View style={{ flex: 1 }}>
              <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 12, lineHeight: 18, marginBottom: 2 }}>
                I declare under penalty of perjury
              </Text>
              <Text style={{ color: '#666666', fontSize: 12, lineHeight: 16 }}>
                I am the original creator or authorized rights holder of this content.
                I understand this declaration has legal significance.
              </Text>
              <Text style={{ color: '#444444', fontSize: 11, lineHeight: 16, marginTop: 6 }}>
                The ownership certificate applies to the original unfiltered content.
                Content filtering is a viewer-side display preference only and does
                not alter the certified original.
              </Text>
            </View>
          </TouchableOpacity>
        )}

        <Text style={{ color: '#333333', fontSize: 11, textAlign: 'center' }}>
          Your linked accounts are exempt from the Obi crawler
        </Text>

        {error ? (
          <View style={{ backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)', padding: 14 }}>
            <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
          </View>
        ) : null}

        <TouchableOpacity
          style={{
            paddingVertical: 16, alignItems: 'center',
            backgroundColor: (isPostDisabled() || hasInflightUpload) ? '#141414' : accent,
            borderWidth: (isPostDisabled() || hasInflightUpload) ? 1 : 0,
            borderColor: '#2A2A2A',
          }}
          onPress={handlePost}
          disabled={uploading || isPostDisabled() || hasInflightUpload}
        >
          {uploading
            ? <ActivityIndicator color={isPostDisabled() ? '#444' : '#FFFFFF'} />
            : <Text style={{ fontWeight: '700', fontSize: 16, color: (isPostDisabled() || hasInflightUpload) ? '#444444' : '#FFFFFF' }}>{buttonLabel()}</Text>
          }
        </TouchableOpacity>
      </View>
    );
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{
          paddingHorizontal: 16, paddingVertical: 16,
          flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
          borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
        }}>
          <TouchableOpacity onPress={() => router.back()}>
            <Text style={{ color: '#666666', fontSize: 14 }}>Cancel</Text>
          </TouchableOpacity>
          <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>New Post</Text>
          <View style={{ width: 48 }} />
        </View>

        <View style={{ flexDirection: 'row', borderBottomWidth: 1, borderBottomColor: '#1A1A1A' }}>
          {(['street', 'channels'] as TabType[]).map(tab => (
            <TouchableOpacity
              key={tab}
              style={{
                flex: 1, paddingVertical: 14, alignItems: 'center',
                borderBottomWidth: 2,
                borderBottomColor: activeTab === tab ? accent : 'transparent',
              }}
              onPress={() => switchTab(tab)}
            >
              <Text style={{
                color: activeTab === tab ? '#FFFFFF' : '#555555',
                fontWeight: activeTab === tab ? '700' : '400',
                fontSize: 14,
              }}>
                {tab === 'street' ? 'Street Post' : 'Channels Broadcast'}
              </Text>
            </TouchableOpacity>
          ))}
        </View>

        <ScrollView
          ref={scrollRef}
          style={{ flex: 1 }}
          showsVerticalScrollIndicator={false}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingBottom: TAB_BAR_RESERVED + insets.bottom + 40 }}
        >
          <View style={{ paddingHorizontal: 16, paddingVertical: 16, gap: 16 }}>

            {activeTab === 'street' ? (
              <>
                <TextInput
                  style={{
                    backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                    paddingHorizontal: 16, paddingVertical: 16,
                    color: '#FFFFFF', fontSize: 16, minHeight: 120, textAlignVertical: 'top',
                  }}
                  placeholder="What do you want to say?  (Up to ~10 pages — long posts collapse to a Read more on the feed.)"
                  placeholderTextColor="#333333"
                  value={caption}
                  onChangeText={(t) => { if (t.length <= 30000) setCaption(t); }}
                  maxLength={30000}
                  multiline
                />
                {caption.trim() ? (
                  <Text style={{ color: protectedLocked ? '#FF8855' : '#666666', fontSize: 11, paddingHorizontal: 2 }}>
                    {captionWords} {captionWords === 1 ? 'word' : 'words'}
                    {isTextOnlyStreet && captionWords < 500
                      ? ` · ${500 - captionWords} more needed to mark Protected`
                      : isTextOnlyStreet && captionWords >= 500
                        ? ' · long enough to Protect'
                        : ''}
                  </Text>
                ) : null}
                <View style={{ gap: 8 }}>
                  {mediaItems.length > 0 && (
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 4 }}>
                      {mediaItems.map((item, index) => (
                        <View key={index} style={{
                          width: mediaItems.length === 1 ? '100%' : '48%',
                          aspectRatio: mediaItems.length === 1 ? 16 / 9 : 1,
                          overflow: 'hidden', backgroundColor: '#141414', position: 'relative',
                        }}>
                          {item.type === 'image' ? (
                            <TouchableOpacity
                              activeOpacity={0.85}
                              onPress={() => setPreviewUri(item.uri)}
                              style={{ width: '100%', height: '100%' }}
                            >
                              <Image source={{ uri: item.uri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                            </TouchableOpacity>
                          ) : (
                            <View style={{ flex: 1, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center' }}>
                              <Text style={{ fontSize: 28, color: '#FFFFFF' }}>▶</Text>
                              <Text style={{ color: '#666666', fontSize: 11, marginTop: 4 }}>Video</Text>
                            </View>
                          )}
                          <TouchableOpacity
                            style={{ position: 'absolute', top: 6, right: 6, backgroundColor: 'rgba(0,0,0,0.7)', width: 24, height: 24, alignItems: 'center', justifyContent: 'center' }}
                            onPress={() => setMediaItems(prev => prev.filter((_, i) => i !== index))}
                          >
                            <Text style={{ color: '#FFFFFF', fontSize: 12 }}>✕</Text>
                          </TouchableOpacity>
                          {item.type === 'video' && (
                            <View style={{ position: 'absolute', bottom: 6, left: 6, backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 6, paddingVertical: 2 }}>
                              <Text style={{ color: '#FFFFFF', fontSize: 10 }}>VIDEO</Text>
                            </View>
                          )}
                        </View>
                      ))}
                    </View>
                  )}
                  <WebDropZone accept="image/*,video/*" multiple onFiles={fs => stageStreetMediaFiles(fs)} activeStyle={{ opacity: 0.55 }}>
                    <TouchableOpacity
                      style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', paddingVertical: 32 }}
                      onPress={pickStreetMedia}
                    >
                      {preparing ? (
                        <ActivityIndicator color="#FFFFFF" />
                      ) : (
                        <Text style={{ fontSize: 32, color: '#333333' }}>+</Text>
                      )}
                      <Text style={{ color: '#444444', fontSize: 14, marginTop: 4 }}>
                        {preparing ? 'Preparing…' : mediaItems.length === 0 ? 'Add photos or videos' : `Add more (${mediaItems.length}/10)`}
                      </Text>
                    </TouchableOpacity>
                  </WebDropZone>

                  {/* Attached files */}
                  {files.length > 0 && (
                    <View style={{ gap: 6 }}>
                      {files.map((f, i) => (
                        <View key={i} style={{ flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', paddingHorizontal: 12, paddingVertical: 10 }}>
                          <Text style={{ color: '#888888', fontSize: 14 }}>📎</Text>
                          <View style={{ flex: 1 }}>
                            <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '600' }} numberOfLines={1}>{f.name}</Text>
                            <Text style={{ color: '#555555', fontSize: 11 }}>{(f.size / (1024 * 1024)).toFixed(2)} MB</Text>
                          </View>
                          <TouchableOpacity onPress={() => setFiles(prev => prev.filter((_, j) => j !== i))}>
                            <Text style={{ color: '#666666', fontSize: 18 }}>×</Text>
                          </TouchableOpacity>
                        </View>
                      ))}
                    </View>
                  )}

                  <WebDropZone accept="*/*" multiple disabled={uploadingFile || files.length >= 10} onFiles={fs => stageAttachFiles(fs)} activeStyle={{ opacity: 0.55 }}>
                    <TouchableOpacity
                      style={{ backgroundColor: 'transparent', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', justifyContent: 'center', paddingVertical: 16 }}
                      onPress={() => setShowFileWarning(true)}
                      disabled={uploadingFile || files.length >= 10}
                    >
                      <Text style={{ color: uploadingFile || files.length >= 10 ? '#444444' : '#888888', fontSize: 13, fontWeight: '600', letterSpacing: 0.5 }}>
                        {uploadingFile ? 'UPLOADING…' : files.length >= 10 ? 'FILE LIMIT REACHED (10)' : `+ ATTACH FILE  (${files.length}/10, ${(files.reduce((s, f) => s + f.size, 0) / (1024 * 1024 * 1024)).toFixed(2)} / 1 GB)`}
                      </Text>
                    </TouchableOpacity>
                  </WebDropZone>
                </View>
              </>
            ) : (
              <>
                <View style={{
                  flexDirection: 'row', backgroundColor: '#141414',
                  borderWidth: 1, borderColor: '#2A2A2A', overflow: 'hidden',
                }}>
                  {(['video', 'music'] as BroadcastType[]).map(type => (
                    <TouchableOpacity
                      key={type}
                      style={{
                        flex: 1, paddingVertical: 9, alignItems: 'center',
                        backgroundColor: broadcastType === type ? accent : 'transparent',
                      }}
                      onPress={() => switchBroadcastType(type)}
                    >
                      <Text style={{
                        color: broadcastType === type ? '#FFFFFF' : '#555555',
                        fontSize: 13,
                        fontWeight: broadcastType === type ? '700' : '400',
                      }}>
                        {type === 'video' ? 'Video' : 'Music'}
                      </Text>
                    </TouchableOpacity>
                  ))}
                </View>

                {/* Live streaming entry — Streamlabs/OBS go-live setup. */}
                <TouchableOpacity
                  onPress={() => router.push('/go-live' as any)}
                  style={{
                    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
                    marginTop: 10, paddingVertical: 12, borderRadius: 8, backgroundColor: '#E0245E',
                  }}
                >
                  <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: '#FFFFFF' }} />
                  <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '800', letterSpacing: 0.5 }}>GO LIVE</Text>
                </TouchableOpacity>

                {broadcastType === 'video' ? (
                  <>
                    <TextInput
                      style={{
                        backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                        paddingHorizontal: 16, paddingVertical: 14, color: '#FFFFFF', fontSize: 15,
                      }}
                      placeholder="Title (optional, 200 chars max)"
                      placeholderTextColor="#333333"
                      value={channelTitle}
                      onChangeText={t => setChannelTitle(t.slice(0, 200))}
                      maxLength={200}
                    />
                    {channelTitle.length > 0 && (
                      <Text style={{ color: '#444444', fontSize: 11, textAlign: 'right', marginTop: -8 }}>
                        {channelTitle.length}/200
                      </Text>
                    )}
                    {channelVideo ? (
                      <View style={{ position: 'relative' }}>
                        <View style={{
                          aspectRatio: 16 / 9, backgroundColor: '#0A0A0A',
                          alignItems: 'center', justifyContent: 'center',
                          borderWidth: 1, borderColor: '#2A2A2A',
                        }}>
                          <Text style={{ fontSize: 48, color: '#FFFFFF' }}>▶</Text>
                          <Text style={{ color: '#666666', fontSize: 13, marginTop: 8 }} numberOfLines={1}>
                            {channelVideo.name}
                          </Text>
                        </View>
                        <TouchableOpacity
                          style={{ position: 'absolute', top: 10, right: 10, backgroundColor: 'rgba(0,0,0,0.8)', width: 32, height: 32, alignItems: 'center', justifyContent: 'center', borderWidth: 1, borderColor: '#2A2A2A' }}
                          onPress={() => setChannelVideo(null)}
                        >
                          <Text style={{ color: '#FFFFFF', fontSize: 14 }}>✕</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                          style={{ marginTop: 8, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', alignItems: 'center', paddingVertical: 12 }}
                          onPress={pickChannelVideo}
                        >
                          <Text style={{ color: '#555555', fontSize: 13 }}>Replace video</Text>
                        </TouchableOpacity>
                      </View>
                    ) : (
                      <WebDropZone accept="video/*" onFiles={fs => fs[0] && stageChannelVideoFile(fs[0])} activeStyle={{ opacity: 0.55 }}>
                        <TouchableOpacity
                          style={{
                            backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                            alignItems: 'center', justifyContent: 'center', aspectRatio: 16 / 9,
                          }}
                          onPress={pickChannelVideo}
                        >
                          <Text style={{ fontSize: 56, color: '#222222' }}>+</Text>
                          <Text style={{ color: '#444444', fontSize: 15, marginTop: 8 }}>Upload broadcast</Text>
                          <Text style={{ color: '#333333', fontSize: 12, marginTop: 4 }}>Broadcasts only</Text>
                          {Platform.OS === 'web' && (
                            <Text style={{ color: '#333333', fontSize: 11, marginTop: 6 }}>or drag &amp; drop a video here</Text>
                          )}
                        </TouchableOpacity>
                      </WebDropZone>
                    )}
                  </>
                ) : (
                  <>
                    <View style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
                      <WebDropZone
                        accept="image/*"
                        onFiles={fs => fs[0] && stageArtworkFile(fs[0])}
                        style={{ width: 110, height: 110, flexShrink: 0 }}
                        activeStyle={{ opacity: 0.55 }}
                      >
                        <TouchableOpacity
                          style={{
                            width: 110, height: 110, backgroundColor: '#141414',
                            borderWidth: 1, borderColor: albumArtwork ? accent : '#2A2A2A',
                            alignItems: 'center', justifyContent: 'center', overflow: 'hidden',
                          }}
                          onPress={pickArtwork}
                        >
                          {albumArtwork ? (
                            <Image source={{ uri: albumArtwork.uri }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                          ) : (
                            <>
                              <Text style={{ fontSize: 28, color: '#333333' }}>+</Text>
                              <Text style={{ color: '#444444', fontSize: 11, marginTop: 4, textAlign: 'center' }}>Artwork</Text>
                            </>
                          )}
                        </TouchableOpacity>
                      </WebDropZone>
                      <View style={{ flex: 1, gap: 6 }}>
                        {tracks.length > 1 && (
                          <TextInput
                            style={{
                              backgroundColor: '#141414', borderWidth: 1, borderColor: accent,
                              paddingHorizontal: 12, paddingVertical: 10, color: '#FFFFFF', fontSize: 14, fontWeight: '600',
                            }}
                            placeholder="Album / EP title"
                            placeholderTextColor="#444444"
                            value={albumTitle}
                            onChangeText={setAlbumTitle}
                          />
                        )}
                        <TextInput
                          style={{
                            flex: 1, backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                            paddingHorizontal: 12, paddingVertical: 10, color: '#FFFFFF',
                            fontSize: 13, textAlignVertical: 'top',
                            minHeight: tracks.length > 1 ? 64 : 110,
                          }}
                          placeholder="Say something about your music..."
                          placeholderTextColor="#333333"
                          value={channelTitle}
                          onChangeText={t => setChannelTitle(t.slice(0, 150))}
                          multiline
                          maxLength={150}
                        />
                        {channelTitle.length > 0 && (
                          <Text style={{ color: '#444444', fontSize: 11, textAlign: 'right' }}>
                            {channelTitle.length}/150
                          </Text>
                        )}
                      </View>
                    </View>

                    {tracks.map((track, index) => (
                      <View key={track.id} style={{ gap: 8 }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                          <Text style={{ color: '#444444', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
                            Track {index + 1}
                          </Text>
                          {tracks.length > 1 && (
                            <TouchableOpacity onPress={() => removeTrack(track.id)}>
                              <Text style={{ color: '#555555', fontSize: 12 }}>Remove</Text>
                            </TouchableOpacity>
                          )}
                        </View>
                        <TextInput
                          style={{
                            backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                            paddingHorizontal: 16, paddingVertical: 14, color: '#FFFFFF', fontSize: 14,
                          }}
                          placeholder="Track title"
                          placeholderTextColor="#333333"
                          value={track.title}
                          onChangeText={text => updateTrack(track.id, { title: text })}
                        />
                        <WebDropZone accept={AUDIO_ACCEPT} onFiles={fs => fs[0] && stageTrackAudioFile(track.id, fs[0])} activeStyle={{ opacity: 0.55 }}>
                          <TouchableOpacity
                            style={{
                              backgroundColor: '#141414', borderWidth: 1,
                              borderColor: track.audioUri ? accent : '#2A2A2A',
                              paddingVertical: 20, alignItems: 'center', justifyContent: 'center',
                            }}
                            onPress={() => pickAudio(track.id)}
                          >
                            {track.audioUri ? (
                              <>
                                <Text style={{ fontSize: 20, color: accent }}>♫</Text>
                                <Text style={{ color: accent, fontSize: 13, marginTop: 4 }} numberOfLines={1}>
                                  {track.audioName || 'Audio selected'}
                                </Text>
                                <Text style={{ color: '#555555', fontSize: 11, marginTop: 2 }}>Tap to replace</Text>
                              </>
                            ) : (
                              <>
                                <Text style={{ fontSize: 24, color: '#333333' }}>+</Text>
                                <Text style={{ color: '#444444', fontSize: 13, marginTop: 4 }}>Upload audio</Text>
                                <Text style={{ color: '#333333', fontSize: 11, marginTop: 2 }}>MP3, WAV, FLAC — converted to MP3</Text>
                              </>
                            )}
                          </TouchableOpacity>
                        </WebDropZone>
                      </View>
                    ))}

                    {!showOptions && error ? (
                      <View style={{ backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)', padding: 14 }}>
                        <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
                      </View>
                    ) : null}

                    {!showOptions && (
                      <View style={{ flexDirection: 'row', gap: 8 }}>
                        {tracks.length < 20 && (
                          <TouchableOpacity
                            style={{
                              flex: 1, paddingVertical: 14, alignItems: 'center',
                              backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                            }}
                            onPress={addTrack}
                          >
                            <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>
                              + Add Track ({tracks.length}/20)
                            </Text>
                          </TouchableOpacity>
                        )}
                        <TouchableOpacity
                          style={{
                            flex: tracks.length >= 20 ? 1 : 0,
                            paddingVertical: 14,
                            paddingHorizontal: tracks.length >= 20 ? 0 : 28,
                            alignItems: 'center', backgroundColor: accent,
                          }}
                          onPress={handleNext}
                        >
                          <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '700' }}>Next</Text>
                        </TouchableOpacity>
                      </View>
                    )}
                  </>
                )}
              </>
            )}

            {!showOptions && !isMusicPost && error ? (
              <View style={{ backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1, borderColor: 'rgba(127,0,0,0.4)', padding: 14 }}>
                <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
              </View>
            ) : null}

            {!showOptions && !isMusicPost && (
              <TouchableOpacity
                style={{ paddingVertical: 16, alignItems: 'center', backgroundColor: accent }}
                onPress={handleNext}
              >
                <Text style={{ fontWeight: '700', fontSize: 16, color: '#FFFFFF' }}>Next</Text>
              </TouchableOpacity>
            )}

            {showOptions && <OptionsSection />}

          </View>
        </ScrollView>
      </Container>

      {/* Upload warning — shown every time before the file picker so
          the user actively acknowledges that Obi cannot vet or
          protect file contents. Continuing opens the picker. */}
      {showFileWarning && (
        <View style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.85)', alignItems: 'center', justifyContent: 'center', padding: 24, zIndex: 999 }}>
          <View style={{ maxWidth: 440, width: '100%', backgroundColor: '#0F0F0F', borderWidth: 1, borderColor: '#2A2A2A', padding: 24, gap: 12 }}>
            <Text style={{ color: '#FF6B35', fontSize: 11, fontWeight: '700', letterSpacing: 2 }}>HEADS UP</Text>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700', lineHeight: 24 }}>
              Obi cannot protect files
            </Text>
            <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20 }}>
              Obi's content protection system covers media we can inspect — images, video, audio. Arbitrary file uploads (archives, torrents, documents, anything else) are passed through as-is and we cannot verify what's inside or attest to ownership. By attaching files you accept that they are your responsibility.
            </Text>
            <Text style={{ color: '#555555', fontSize: 12, lineHeight: 18 }}>
              Limits: up to 10 files per post, 1 GB total.
            </Text>
            <View style={{ flexDirection: 'row', gap: 10, marginTop: 8 }}>
              <TouchableOpacity onPress={() => setShowFileWarning(false)} style={{ flex: 1, paddingVertical: 12, alignItems: 'center', borderWidth: 1, borderColor: '#2A2A2A' }}>
                <Text style={{ color: '#888888', fontSize: 13, fontWeight: '600', letterSpacing: 0.5 }}>CANCEL</Text>
              </TouchableOpacity>
              <TouchableOpacity
                onPress={() => { setShowFileWarning(false); setTimeout(pickAndUploadFile, 100); }}
                style={{ flex: 1, paddingVertical: 12, alignItems: 'center', backgroundColor: accent }}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', letterSpacing: 0.5 }}>I UNDERSTAND</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      )}

      {/* Fullscreen image preview. Opens when a thumbnail in the
          upload box is tapped (images only). Tap anywhere or the X
          to close. transparent=true on the Modal lets the dark
          backdrop bleed through; statusBarTranslucent makes the
          preview cover the status bar too on Android. */}
      <Modal
        visible={previewUri !== null}
        transparent
        animationType="fade"
        statusBarTranslucent
        onRequestClose={() => setPreviewUri(null)}
      >
        <Pressable
          onPress={() => setPreviewUri(null)}
          style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.95)', alignItems: 'center', justifyContent: 'center' }}
        >
          {previewUri && (
            <Image
              source={{ uri: previewUri }}
              style={{ width: '100%', height: '100%' }}
              resizeMode="contain"
            />
          )}
          <TouchableOpacity
            onPress={() => setPreviewUri(null)}
            style={{
              position: 'absolute', top: 50, right: 20,
              width: 40, height: 40, borderRadius: 20,
              backgroundColor: 'rgba(0,0,0,0.7)',
              alignItems: 'center', justifyContent: 'center',
            }}
          >
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700' }}>✕</Text>
          </TouchableOpacity>
        </Pressable>
      </Modal>
    </SafeAreaView>
  );
}
