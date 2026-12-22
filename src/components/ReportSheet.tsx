import { useState } from 'react';
import { View, Modal, TouchableOpacity, Pressable, ActivityIndicator } from 'react-native';
import { Text } from '@/components/translatable-text';
import { TextInput } from '@/components/translatable-text-input';
import { useAuthStore } from '@/stores/auth';
import { useAccent } from '@/contexts/accent-context';
import { API_URL } from '@/config';

// Reusable Report sheet. The same component renders for users, posts,
// and broadcasts — they're all `target_type IN ('user', 'post')` at
// the API layer, with broadcasts being posts that happen to live on
// a channel. The `targetLabel` is just the bit of copy we show in
// the heading ("Report @username", "Report this post", etc.).
export interface ReportSheetProps {
  visible: boolean;
  onClose: () => void;
  targetType: 'user' | 'post';
  targetId: string;
  targetLabel: string;
}

// Fixed reason options. Each routes to the same admin inbox but
// flags severity via the label color in the UI and (later) via the
// subject prefix in the admin email. `color` is either a literal hex
// or the string 'accent' — the latter resolves to the user's accent
// at render time so the option matches their theme.
type ReasonColor = string;
const REASONS: Array<{ label: string; color: ReasonColor }> = [
  { label: 'BIG THREE VIOLATION', color: '#DC2626' },
  { label: 'Obi Protect Material', color: 'accent' },
  { label: 'Outside Copy Right Infringement', color: '#FFFFFF' },
  { label: 'Obi Site Abuse', color: '#FFFFFF' },
];

export function ReportSheet({ visible, onClose, targetType, targetId, targetLabel }: ReportSheetProps) {
  const { token } = useAuthStore();
  const { accent } = useAccent();
  const [reason, setReason] = useState<string | null>(null);
  const [details, setDetails] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<null | { ok: boolean; message: string; duplicate?: boolean }>(null);

  const reset = () => {
    setReason(null);
    setDetails('');
    setResult(null);
  };

  const close = () => {
    if (submitting) return;
    reset();
    onClose();
  };

  const submit = async () => {
    if (!reason || submitting) return;
    setSubmitting(true);
    setResult(null);
    try {
      const r = await fetch(`${API_URL}/api/reports`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ targetType, targetId, reason, details: details.trim() || undefined }),
      });
      const data = await r.json().catch(() => ({}));
      if (r.ok) {
        setResult({
          ok: true,
          duplicate: !!data.duplicate,
          message: data.duplicate
            ? "You've already reported this — the WiFighter is on it."
            : 'Report submitted. The WiFighter has been notified.',
        });
        // Auto-dismiss after a short beat so the user sees the
        // confirmation but isn't held up.
        setTimeout(close, 1800);
      } else {
        setResult({ ok: false, message: data?.error || 'Failed to submit report' });
      }
    } catch (e) {
      setResult({ ok: false, message: 'Connection error' });
    } finally {
      setSubmitting(false);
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
            <Text style={{ color: '#FFFFFF', fontSize: 18, fontWeight: '700' }}>Report {targetLabel}</Text>
            <Text style={{ color: '#666666', fontSize: 12, marginTop: 4 }}>
              Reports go to the WiFighter. Your identity is not shared with the person you're reporting.
            </Text>
          </View>
          <View style={{ paddingHorizontal: 8 }}>
            {REASONS.map(r => {
              const selected = reason === r.label;
              // 'accent' is a sentinel that resolves to the viewer's
              // chosen accent at render time so the option matches
              // their theme.
              const labelColor = r.color === 'accent' ? accent : r.color;
              const isBigThree = r.label === 'BIG THREE VIOLATION';
              return (
                <TouchableOpacity
                  key={r.label}
                  onPress={() => setReason(r.label)}
                  disabled={submitting || !!result?.ok}
                  style={{
                    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
                    paddingHorizontal: 12, paddingVertical: 14,
                    borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
                    backgroundColor: selected ? '#141414' : 'transparent',
                  }}
                >
                  <Text style={{
                    color: labelColor,
                    fontSize: isBigThree ? 15 : 14,
                    fontWeight: isBigThree ? '800' : '500',
                    letterSpacing: isBigThree ? 0.6 : 0,
                  }}>
                    {r.label}
                  </Text>
                  <View style={{
                    width: 18, height: 18, borderRadius: 0, borderWidth: 1,
                    borderColor: selected ? labelColor : '#2A2A2A',
                    alignItems: 'center', justifyContent: 'center',
                  }}>
                    {selected && <View style={{ width: 8, height: 8, backgroundColor: labelColor }} />}
                  </View>
                </TouchableOpacity>
              );
            })}
          </View>
          <View style={{ paddingHorizontal: 20, paddingTop: 12, gap: 8 }}>
            <Text style={{ color: '#666666', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>
              Details (optional)
            </Text>
            <TextInput
              value={details}
              onChangeText={setDetails}
              editable={!submitting && !result?.ok}
              placeholder="Anything moderators should know"
              placeholderTextColor="#333333"
              multiline
              maxLength={1000}
              style={{
                backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                paddingHorizontal: 14, paddingVertical: 10, color: '#FFFFFF', fontSize: 13,
                minHeight: 70, textAlignVertical: 'top',
              }}
            />
            <Text style={{ color: '#444444', fontSize: 11, textAlign: 'right' }}>{details.length}/1000</Text>
          </View>
          {result && (
            <View style={{ paddingHorizontal: 20, paddingTop: 8 }}>
              <Text style={{ color: result.ok ? '#86EFAC' : '#F87171', fontSize: 13 }}>{result.message}</Text>
            </View>
          )}
          <View style={{ paddingHorizontal: 20, paddingTop: 16, gap: 8 }}>
            <TouchableOpacity
              onPress={submit}
              disabled={!reason || submitting || !!result?.ok}
              style={{
                paddingVertical: 14, alignItems: 'center',
                backgroundColor: (!reason || submitting || !!result?.ok) ? '#1A1A1A' : '#FFFFFF',
              }}
            >
              {submitting
                ? <ActivityIndicator size="small" color="#0A0A0A" />
                : <Text style={{ color: (!reason || !!result?.ok) ? '#666666' : '#0A0A0A', fontWeight: '700', fontSize: 14 }}>
                    Submit report
                  </Text>}
            </TouchableOpacity>
            <TouchableOpacity onPress={close} disabled={submitting} style={{ paddingVertical: 14, alignItems: 'center' }}>
              <Text style={{ color: '#888888', fontSize: 14 }}>Cancel</Text>
            </TouchableOpacity>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}
