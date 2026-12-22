import { useState } from 'react';
import { View, Modal, TouchableOpacity, Pressable, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { TextInput } from '@/components/translatable-text-input';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { API_URL } from '@/config';

// Edit a post the viewer owns: caption, album title (albums only),
// and visibility. Media, ownership, fingerprint, and pHash are
// immutable — changing them would invalidate the ownership cert and
// the WiFighter index, so they're not editable here.

type Visibility = 'public' | 'obi_only' | 'followers' | 'private';

export interface EditableFields {
  caption?: string | null;
  album_title?: string | null;
  visibility?: Visibility;
}

export interface EditPostSheetProps {
  visible: boolean;
  onClose: () => void;
  postId: string;
  mediaType: string;
  initial: EditableFields;
  onSaved: (updated: EditableFields & { id: string }) => void;
}

const VISIBILITY_OPTIONS: { value: Visibility; label: string; hint: string }[] = [
  { value: 'public', label: 'Public', hint: 'Anyone, on or off Obi' },
  { value: 'obi_only', label: 'Obi Only', hint: 'Logged-in users only' },
  { value: 'followers', label: 'Followers', hint: 'Your followers only' },
  // Private = stash: only the owner, kept OFF the channel. Picking any of
  // the above takes it live (counts toward the channel cap).
  { value: 'private', label: 'Private (stash)', hint: 'Only you — kept off your channel' },
];

export function EditPostSheet({ visible, onClose, postId, mediaType, initial, onSaved }: EditPostSheetProps) {
  const { token } = useAuthStore();
  const { accent } = useAccent();
  const [caption, setCaption] = useState(initial.caption || '');
  const [albumTitle, setAlbumTitle] = useState(initial.album_title || '');
  const [visibility, setVisibility] = useState<Visibility>(
    (initial.visibility as Visibility) || 'obi_only'
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const isAlbum = mediaType === 'album';

  const close = () => {
    if (saving) return;
    setError(null);
    onClose();
  };

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const body: Record<string, any> = { visibility };
      // Only send caption if changed (so we don't blow the translation
      // cache on a no-op edit). album_title same.
      if ((initial.caption || '') !== caption) body.caption = caption;
      if (isAlbum && (initial.album_title || '') !== albumTitle) {
        body.album_title = albumTitle;
      }
      const r = await fetch(`${API_URL}/api/posts/${postId}`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok) {
        setError(data?.error || 'Failed to save');
        return;
      }
      onSaved({
        id: postId,
        caption: body.caption !== undefined ? body.caption : initial.caption,
        album_title: body.album_title !== undefined ? body.album_title : initial.album_title,
        visibility,
      });
      onClose();
    } catch (e) {
      setError('Connection error');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={close}>
      <Pressable
        style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.7)', justifyContent: 'flex-end' }}
        onPress={close}
      >
        <Pressable style={{ backgroundColor: '#0A0A0A', borderTopWidth: 1, borderTopColor: '#2A2A2A', paddingBottom: 32 }}>
          <View style={{ alignItems: 'center', paddingVertical: 12 }}>
            <View style={{ width: 36, height: 4, backgroundColor: '#2A2A2A', borderRadius: 2 }} />
          </View>
          <View style={{ paddingHorizontal: 20, paddingTop: 4, paddingBottom: 12 }}>
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700' }}>Edit post</Text>
            <Text style={{ color: '#666666', fontSize: 12, marginTop: 4 }}>
              Media, ownership and fingerprint are locked. Only metadata can change.
            </Text>
          </View>

          <View style={{ paddingHorizontal: 20, paddingTop: 8, gap: 8 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
              {isAlbum ? 'Album description' : 'Caption'}
            </Text>
            <TextInput
              value={caption}
              onChangeText={setCaption}
              editable={!saving}
              placeholder={isAlbum ? 'Describe this album' : 'Say something'}
              placeholderTextColor="#333333"
              multiline
              maxLength={10000}
              style={{
                backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                paddingHorizontal: 14, paddingVertical: 10, color: '#FFFFFF', fontSize: 14,
                minHeight: 90, textAlignVertical: 'top',
              }}
            />
          </View>

          {isAlbum && (
            <View style={{ paddingHorizontal: 20, paddingTop: 12, gap: 8 }}>
              <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
                Album title
              </Text>
              <TextInput
                value={albumTitle}
                onChangeText={setAlbumTitle}
                editable={!saving}
                placeholder="Untitled album"
                placeholderTextColor="#333333"
                maxLength={500}
                style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  paddingHorizontal: 14, paddingVertical: 10, color: '#FFFFFF', fontSize: 14,
                }}
              />
            </View>
          )}

          <View style={{ paddingHorizontal: 20, paddingTop: 16, gap: 8 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
              Visibility
            </Text>
            <View style={{ gap: 6 }}>
              {VISIBILITY_OPTIONS.map(opt => {
                const selected = visibility === opt.value;
                return (
                  <TouchableOpacity
                    key={opt.value}
                    onPress={() => setVisibility(opt.value)}
                    disabled={saving}
                    style={{
                      flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                      paddingHorizontal: 14, paddingVertical: 12,
                      borderWidth: 1,
                      borderColor: selected ? accent : '#2A2A2A',
                      backgroundColor: selected ? '#141414' : 'transparent',
                    }}
                  >
                    <View>
                      <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '600' }}>{opt.label}</Text>
                      <Text style={{ color: '#666666', fontSize: 12, marginTop: 2 }}>{opt.hint}</Text>
                    </View>
                    <View style={{
                      width: 18, height: 18, borderWidth: 1,
                      borderColor: selected ? accent : '#2A2A2A',
                      alignItems: 'center', justifyContent: 'center',
                    }}>
                      {selected && <View style={{ width: 8, height: 8, backgroundColor: accent }} />}
                    </View>
                  </TouchableOpacity>
                );
              })}
            </View>
          </View>

          {error && (
            <View style={{ paddingHorizontal: 20, paddingTop: 12 }}>
              <Text style={{ color: '#F87171', fontSize: 13 }}>{error}</Text>
            </View>
          )}

          <View style={{ paddingHorizontal: 20, paddingTop: 20, gap: 8 }}>
            <TouchableOpacity
              onPress={save}
              disabled={saving}
              style={{
                paddingVertical: 14, alignItems: 'center',
                backgroundColor: saving ? '#1A1A1A' : '#FFFFFF',
              }}
            >
              {saving
                ? <ActivityIndicator size="small" color="#0A0A0A" />
                : <Text style={{ color: '#0A0A0A', fontWeight: '700', fontSize: 14 }}>Save changes</Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={close} disabled={saving} style={{ paddingVertical: 14, alignItems: 'center' }}>
              <Text style={{ color: '#888888', fontSize: 14 }}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
