import { useAccent } from '@/contexts/accent-context';
import { useEffect, useState } from 'react';
import { View, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { ReauthGate } from '@/components/reauth-gate';
import { Container } from '@/components/container';
import { Platform } from 'react-native';
import { API_URL } from '@/config';

interface Certificate {
  retracted?: boolean;
  retracted_at?: string;
  retraction_reason?: string;
  version: string;
  certificate_id: string;
  issued_at: string;
  legal: {
    copyright: string;
    license?: string;
    ai_training_prohibited: boolean;
    crawler_prohibited: boolean;
  };
}

interface Post {
  id: string;
  caption: string;
  media_url: string | null;
  media_type: string;
  fingerprint: string;
  crawler_enabled: boolean;
  ownership_type: string;
  created_at: string;
  deleted_at: string | null;
  certificate_id: string;
  certificate_data: Certificate;
  signature: string;
  cert_issued_at: string;
  retracted?: boolean;
  retracted_at?: string;
  retraction_reason?: string;
  // Layer 1 / Layer 2 content-protection fields. Populated at
  // upload time by services/phash-service; watermark_enabled
  // governs whether Layer 2 fires at delivery.
  phash_image?: string | null;
  phash_video?: string | null;
  watermark_enabled?: boolean;
  // "Let other people download this broadcast" switch. The owner can
  // always download their own video; this governs non-owners.
  downloads_enabled?: boolean;
}

// Truncate a hex digest for display the same way SHA-256 is
// rendered above — first 8 + … + last 8. Returns the dash placeholder
// for null/empty so the row reads cleanly when a hash failed.
function shortHash(h?: string | null) {
  if (!h) return '—';
  if (h.length <= 20) return h;
  return `${h.slice(0, 8)}…${h.slice(-8)}`;
}

// Compute the Protection Level the user asked for:
//   Full         — SHA-256 + pHash + watermark all present
//   Partial      — SHA-256 + at least one of the other two
//   Origin Only  — SHA-256 alone (no pHash, no watermark)
// SHA-256 (fingerprint) is always present for original posts, so it
// anchors the lower bound. The pHash check accepts either image OR
// video hash since a given post is one media type.
function protectionLevel(post: {
  fingerprint?: string;
  phash_image?: string | null;
  phash_video?: string | null;
  watermark_enabled?: boolean;
}): { label: string; color: string } {
  const hasFp = !!post.fingerprint;
  const hasPhash = !!(post.phash_image || post.phash_video);
  const hasWm = post.watermark_enabled !== false; // default-on
  if (!hasFp) return { label: 'Unprotected', color: '#f87171' };
  if (hasFp && hasPhash && hasWm) return { label: 'Full', color: '#22c55e' };
  if (hasFp && (hasPhash || hasWm)) return { label: 'Partial', color: '#eab308' };
  return { label: 'Origin Only', color: '#9ca3af' };
}

type Tab = 'protected' | 'freeuse';

function formatDate(date: string) {
  return new Date(date).toLocaleString('en-US', {
    month: 'short', day: 'numeric', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

function MediaPreview({ mediaUrl, mediaType }: {
  mediaUrl: string | null;
  mediaType: string;
}) {
  if (!mediaUrl) return null;
  const fullUrl = `${API_URL}${mediaUrl}`;
  if (mediaType === 'image') {
    return (
      <Image
        source={{ uri: fullUrl }}
        style={{ width: '100%', minHeight: 160, maxHeight: 360 }}
        resizeMode="contain"
        className="bg-[#0A0A0A] rounded-xl mb-3"
      />
    );
  }
  if (mediaType === 'video') {
    return (
      <View className="bg-[#0A0A0A] rounded-xl mb-3 h-40
        items-center justify-center border border-[#2A2A2A]">
        <Text className="text-3xl mb-2">🎬</Text>
        <Text className="text-[#666666] text-xs">Video post</Text>
      </View>
    );
  }
  return null;
}

// Owner switch: "Allow others to download this broadcast." Videos only —
// the file the downloader gets has the channel chrome (handle + visibility
// + Protected/Fair Use) burned in (see backend GET /:id/download). The
// owner can always download their own; this only opens it to non-owners.
function DownloadToggle({ post, accent }: { post: Post; accent: string }) {
  const { token } = useAuthStore();
  const [enabled, setEnabled] = useState(post.downloads_enabled === true);
  const [saving, setSaving] = useState(false);

  if (post.media_type !== 'video') return null;

  const toggle = async () => {
    if (saving) return;
    const next = !enabled;
    setEnabled(next);            // optimistic
    setSaving(true);
    try {
      const res = await fetch(`${API_URL}/api/posts/${post.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ downloads_enabled: next }),
      });
      if (!res.ok) throw new Error('save failed');
    } catch (e) {
      setEnabled(!next);         // revert
    } finally {
      setSaving(false);
    }
  };

  return (
    <View>
      <Text className="text-[#444444] text-xs uppercase tracking-wider mb-2">
        Downloads
      </Text>
      <TouchableOpacity
        onPress={toggle}
        activeOpacity={0.8}
        className="bg-[#0A0A0A] rounded-xl p-3 flex-row items-center justify-between"
      >
        <View className="flex-1 pr-3">
          <Text className="text-white text-xs mb-0.5">Allow others to download</Text>
          <Text className="text-[#666666] text-[11px] leading-4">
            Saves an MP4 with your channel marks burned in. You can always
            download your own.
          </Text>
        </View>
        {/* Pill switch — accent when on, grey when off. */}
        <View style={{
          width: 44, height: 26, borderRadius: 13, padding: 3,
          backgroundColor: enabled ? accent : '#2A2A2A',
          alignItems: enabled ? 'flex-end' : 'flex-start',
          opacity: saving ? 0.6 : 1,
        }}>
          <View style={{ width: 20, height: 20, borderRadius: 10, backgroundColor: '#FFFFFF' }} />
        </View>
      </TouchableOpacity>
    </View>
  );
}

// A labeled text field for the legal-notice form. Defined at module scope
// (NOT inside LegalNoticeTool) so it keeps a stable component identity —
// an inline component would remount on every keystroke and the TextInput
// would lose focus after each character.
function LegalField({ label, value, onChange, placeholder, multiline }: {
  label: string; value: string; onChange: (t: string) => void;
  placeholder: string; multiline?: boolean;
}) {
  return (
    <View>
      <Text className="text-[#666666] text-[11px] mb-1">{label}</Text>
      <TextInput
        className="bg-[#0A0A0A] border border-[#2A2A2A] rounded-xl px-3 py-2 text-white text-xs"
        placeholder={placeholder}
        placeholderTextColor="#444444"
        value={value}
        onChangeText={onChange}
        multiline={multiline}
      />
    </View>
  );
}

// Per-post legal-notice generator. Two document types, both framed with
// Obi as the issuing party / prospective plaintiff on the creator's behalf:
//   • Fraud/False Claim — someone filed a bogus copyright claim against
//     this original work (the abuse Obi exists to fight).
//   • Cease & Desist — someone is USING this work without a licence.
// Recipient/context fields aren't in our DB, so they're collected here and
// passed to GET /api/pdf/legal-notice/:postId. Web-first (PDF blob download),
// matching the existing certificate-PDF pattern.
function LegalNoticeTool({ post, accent }: { post: Post; accent: string }) {
  const { token } = useAuthStore();
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<'fraud' | 'cease_desist'>('fraud');
  const [recipient, setRecipient] = useState('');
  const [platform, setPlatform] = useState('');
  const [jurisdiction, setJurisdiction] = useState('');
  const [reference, setReference] = useState('');
  const [usage, setUsage] = useState('');
  const [signer, setSigner] = useState('');
  const [generating, setGenerating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const generate = async () => {
    if (generating) return;
    setError(null);
    if (Platform.OS !== 'web') {
      setError('Legal notice PDFs download from the Obi web app.');
      return;
    }
    setGenerating(true);
    try {
      const qs = new URLSearchParams({ type });
      if (recipient.trim()) qs.set('recipient', recipient.trim());
      if (platform.trim()) qs.set('platform', platform.trim());
      if (jurisdiction.trim()) qs.set('jurisdiction', jurisdiction.trim());
      if (reference.trim()) qs.set('reference', reference.trim());
      if (type === 'cease_desist' && usage.trim()) qs.set('usage', usage.trim());
      if (signer.trim()) qs.set('signer', signer.trim());

      const res = await fetch(
        `${API_URL}/api/pdf/legal-notice/${post.id}?${qs.toString()}`,
        { headers: { Authorization: `Bearer ${token}` } }
      );
      if (!res.ok) {
        let msg = 'Failed to generate the notice.';
        try { msg = (await res.json()).error || msg; } catch {}
        throw new Error(msg);
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `obi-${type === 'fraud' ? 'legal-notice' : 'cease-and-desist'}-${post.id.slice(0, 8)}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setError(e?.message || 'Failed to generate the notice.');
    } finally {
      setGenerating(false);
    }
  };

  return (
    <View>
      <Text className="text-[#444444] text-xs uppercase tracking-wider mb-2">
        Legal Notice
      </Text>
      {!open ? (
        <TouchableOpacity
          onPress={() => setOpen(true)}
          activeOpacity={0.8}
          className="bg-[#0A0A0A] rounded-xl p-3 flex-row items-center justify-between"
        >
          <View className="flex-1 pr-3">
            <Text className="text-white text-xs mb-0.5">⚖︎  Generate legal notice</Text>
            <Text className="text-[#666666] text-[11px] leading-4">
              A court-usable PDF — for a false copyright claim against this work,
              or a cease &amp; desist — with your proof of ownership built in.
            </Text>
          </View>
          <Text style={{ color: accent, fontSize: 12, fontWeight: '600' }}>Open</Text>
        </TouchableOpacity>
      ) : (
        <View className="bg-[#0A0A0A] rounded-xl p-3 gap-3">
          {/* Document type */}
          <View className="flex-row bg-[#141414] border border-[#2A2A2A] rounded-xl p-1">
            <TouchableOpacity
              className={`flex-1 py-2 rounded-lg items-center ${type === 'fraud' ? 'bg-white' : ''}`}
              onPress={() => setType('fraud')}
            >
              <Text className={`text-[11px] font-semibold ${type === 'fraud' ? 'text-black' : 'text-[#666666]'}`}>
                False Claim / Fraud
              </Text>
            </TouchableOpacity>
            <TouchableOpacity
              className={`flex-1 py-2 rounded-lg items-center ${type === 'cease_desist' ? 'bg-white' : ''}`}
              onPress={() => setType('cease_desist')}
            >
              <Text className={`text-[11px] font-semibold ${type === 'cease_desist' ? 'text-black' : 'text-[#666666]'}`}>
                Cease &amp; Desist
              </Text>
            </TouchableOpacity>
          </View>

          <Text className="text-[#666666] text-[11px] leading-4">
            {type === 'fraud'
              ? 'For a party who filed a false/abusive copyright claim against your original work. Names Obi as prospective plaintiff, on your behalf, and cites your cryptographic proof of authorship.'
              : 'For a party using your copyrighted work without a licence. Demands they stop and remove it.'}
          </Text>

          <LegalField label="Recipient — party you're serving (company or person)"
            value={recipient} onChange={setRecipient}
            placeholder="e.g. Acme Media Ltd. / John Doe" />
          <LegalField label={type === 'fraud' ? 'Platform where the claim was filed (optional)' : 'Where they are using it (optional)'}
            value={platform} onChange={setPlatform}
            placeholder="e.g. YouTube, Instagram, TikTok" />
          {type === 'cease_desist' && (
            <LegalField label="What/where specifically (optional)"
              value={usage} onChange={setUsage}
              placeholder="e.g. reposted at example.com/xyz without credit" multiline />
          )}
          <LegalField label="Their country / jurisdiction (optional)"
            value={jurisdiction} onChange={setJurisdiction}
            placeholder="e.g. United Kingdom" />
          <LegalField label="Claim / case / reference number (optional)"
            value={reference} onChange={setReference}
            placeholder="e.g. Claim ID 1234567" />
          <LegalField label="Your legal name for the signature (optional)"
            value={signer} onChange={setSigner}
            placeholder="Defaults to your display name" />

          {error && (
            <Text className="text-red-400 text-[11px]">{error}</Text>
          )}

          <View className="flex-row gap-2">
            <TouchableOpacity
              className="flex-1 border border-[#2A2A2A] rounded-xl py-2.5 items-center"
              onPress={() => { setOpen(false); setError(null); }}
            >
              <Text className="text-white text-xs">Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              className="flex-1 rounded-xl py-2.5 items-center"
              style={{ backgroundColor: accent, opacity: generating ? 0.6 : 1 }}
              onPress={generate}
              disabled={generating}
            >
              {generating ? (
                <ActivityIndicator size="small" color="#000" />
              ) : (
                <Text className="text-black text-xs font-semibold">Download PDF</Text>
              )}
            </TouchableOpacity>
          </View>

          <Text className="text-[#444444] text-[10px] leading-4">
            Obi generates this from your certified ownership record. Review it before sending;
            for a live dispute, consider having a lawyer review it too.
          </Text>
        </View>
      )}
    </View>
  );
}

function ProtectedCard({ post, index, onRetract, accent }: {
  post: Post; index: number; accent: string;
  onRetract: (id: string, reason: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const [retractStep, setRetractStep] = useState<'none'|'confirm'|'reason'>('none');
  const [retractReason, setRetractReason] = useState('');
  const [retracting, setRetracting] = useState(false);
  const { token } = useAuthStore();
  const cert = post.certificate_data;
  const isDeleted = !!post.deleted_at;
  const isRetracted = !!post.retracted;

  const handleRetract = async () => {
    if (!retractReason.trim()) return;
    setRetracting(true);
    try {
      const response = await fetch(
        `${API_URL}/api/posts/${post.id}/retract`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ reason: retractReason.trim() }),
        }
      );
      if (response.ok) {
        onRetract(post.id, retractReason.trim());
        setRetractReason('');
        setRetractStep('none');
      }
    } catch (error) {
      console.error('Retraction error:', error);
    } finally {
      setRetracting(false);
    }
  };

  return (
    <View className={`bg-[#141414] border border-[#2A2A2A]
      rounded-2xl overflow-hidden mb-4 ${isDeleted ? 'opacity-50' : ''}`}>
      <TouchableOpacity
        className="p-4"
        onPress={() => setExpanded(!expanded)}
        activeOpacity={0.8}
      >
        <View className="flex-row items-center justify-between mb-3">
          <View className="flex-row items-center gap-2">
            <Text className="text-[#444444] text-xs font-mono">
              #{String(index + 1).padStart(3, '0')}
            </Text>
            {isRetracted ? (
              <View className="bg-[#0A0A0A] border border-[#2A2A2A]
                rounded-full px-2 py-0.5">
                <Text style={{ color: '#f97316' }} className="text-xs">
                  Retracted
                </Text>
              </View>
            ) : isDeleted ? (
              <View className="bg-[#0A0A0A] border border-[#2A2A2A]
                rounded-full px-2 py-0.5">
                <Text className="text-red-400 text-xs">Removed</Text>
              </View>
            ) : (
              <View className="flex-row items-center gap-1 bg-[#0A0A0A]
                border border-[#2A2A2A] rounded-full px-2 py-0.5">
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
                <Text style={{ color: accent, fontSize: 12 }}>Protected</Text>
              </View>
            )}
          </View>
          <Text className="text-[#444444] text-xs">
            {expanded ? '▲' : '▼'}
          </Text>
        </View>

        <MediaPreview mediaUrl={post.media_url} mediaType={post.media_type} />

        {post.caption ? (
          <Text className="text-white text-sm leading-5 mb-3"
            numberOfLines={expanded ? undefined : 2}>
            {post.caption}
          </Text>
        ) : !post.media_url ? (
          <Text className="text-[#444444] text-sm italic mb-3">
            No caption
          </Text>
        ) : null}

        <View>
          <Text className="text-[#444444] text-xs mb-1">Fingerprint</Text>
          <Text className="text-[#666666] text-xs font-mono"
            numberOfLines={1}>
            {post.fingerprint}
          </Text>
        </View>
      </TouchableOpacity>

      {expanded && (
        <View className="border-t border-[#2A2A2A] p-4 gap-4">
          <View>
            <Text className="text-[#444444] text-xs uppercase
              tracking-wider mb-2">SHA-256 Fingerprint</Text>
            <View className="bg-[#0A0A0A] rounded-xl p-3">
              <Text style={{ color: accent, fontSize: 12, fontFamily: 'monospace', lineHeight: 20 }}>
                {post.fingerprint}
              </Text>
            </View>
          </View>

          <View>
            <Text className="text-[#444444] text-xs uppercase
              tracking-wider mb-2">Certificate ID</Text>
            <View className="bg-[#0A0A0A] rounded-xl p-3">
              <Text className="text-white text-xs font-mono">
                {post.certificate_id || 'N/A'}
              </Text>
            </View>
          </View>

          <View>
            <Text className="text-[#444444] text-xs uppercase
              tracking-wider mb-2">Server Signature</Text>
            <View className="bg-[#0A0A0A] rounded-xl p-3">
              <Text className="text-[#666666] text-xs font-mono leading-5"
                numberOfLines={2}>
                {post.signature || 'N/A'}
              </Text>
            </View>
          </View>

          {/* ── Integrity Protection ────────────────────────────────
              Layer 1 (perceptual hashes — robust to recompression,
              cropping, light edits) and Layer 2 (forensic
              watermark — embedded viewer ID for leak tracing). The
              Protection Level row rolls these up + the SHA-256
              fingerprint into a single Full / Partial / Origin Only
              verdict. */}
          <View>
            <Text className="text-[#444444] text-xs uppercase
              tracking-wider mb-2">Integrity Protection</Text>
            <View className="bg-[#0A0A0A] rounded-xl p-3 gap-3">
              {post.media_type === 'image' && (
                <View className="flex-row items-center justify-between">
                  <Text className="text-[#666666] text-xs">Image pHash</Text>
                  <Text className="text-white text-xs font-mono">
                    {shortHash(post.phash_image)}
                  </Text>
                </View>
              )}
              {post.media_type === 'video' && (
                <View className="flex-row items-center justify-between">
                  <Text className="text-[#666666] text-xs">Video pHash</Text>
                  <Text className="text-white text-xs font-mono">
                    {shortHash(post.phash_video)}
                  </Text>
                </View>
              )}
              <View className="flex-row items-center justify-between">
                <Text className="text-[#666666] text-xs">Watermark</Text>
                <View className="flex-row items-center gap-2">
                  <View style={{
                    width: 8, height: 8, borderRadius: 4,
                    backgroundColor: post.watermark_enabled !== false ? '#22c55e' : '#666666',
                  }} />
                  <Text className="text-white text-xs">
                    {post.watermark_enabled !== false ? 'Active' : 'Inactive'}
                  </Text>
                </View>
              </View>
              <View className="flex-row items-center justify-between
                pt-2 border-t border-[#1A1A1A]">
                <Text className="text-[#666666] text-xs uppercase tracking-wider">
                  Protection Level
                </Text>
                <Text style={{
                  color: protectionLevel(post).color,
                  fontSize: 12, fontWeight: '700', letterSpacing: 0.5,
                }}>
                  {protectionLevel(post).label}
                </Text>
              </View>
            </View>
          </View>

          <DownloadToggle post={post} accent={accent} />

          {!isRetracted && !isDeleted && (
            <LegalNoticeTool post={post} accent={accent} />
          )}

          <View className="flex-row gap-4">
            <View className="flex-1">
              <Text className="text-[#444444] text-xs uppercase
                tracking-wider mb-1">Published</Text>
              <Text className="text-white text-xs">
                {formatDate(post.created_at)}
              </Text>
            </View>
            {post.deleted_at && (
              <View className="flex-1">
                <Text className="text-[#444444] text-xs uppercase
                  tracking-wider mb-1">Removed</Text>
                <Text className="text-red-400 text-xs">
                  {formatDate(post.deleted_at)}
                </Text>
              </View>
            )}
            {post.cert_issued_at && (
              <View className="flex-1">
                <Text className="text-[#444444] text-xs uppercase
                  tracking-wider mb-1">Cert Issued</Text>
                <Text className="text-white text-xs">
                  {formatDate(post.cert_issued_at)}
                </Text>
              </View>
            )}
          </View>

          {/* Retraction info if retracted */}
          {isRetracted && (
            <View className="bg-[#1A0A00] border border-orange-900/40
              rounded-xl p-3">
              <Text style={{ color: '#f97316' }}
                className="text-xs font-semibold mb-1">
                Ownership Claim Retracted
              </Text>
              <Text className="text-[#666666] text-xs leading-4">
                Reason: {post.retraction_reason || 'No reason provided'}
              </Text>
              {post.retracted_at && (
                <Text className="text-[#444444] text-xs mt-1">
                  Retracted: {formatDate(post.retracted_at)}
                </Text>
              )}
            </View>
          )}

          {/* Retract button — only for active protected posts */}
          {!isRetracted && !isDeleted && (
            <View>
              {retractStep === 'none' ? (
                <TouchableOpacity
                  className="border border-orange-900/40 rounded-xl
                    py-2.5 items-center"
                  onPress={() => setRetractStep('confirm')}
                >
                  <Text style={{ color: '#f97316' }}
                    className="text-xs font-semibold">
                    Retract Ownership Claim
                  </Text>
                </TouchableOpacity>
) : retractStep === 'confirm' ? (
                <View className="bg-[#1A0A00] border border-orange-900/40
                  rounded-xl p-3 gap-3">
                  <Text style={{ color: '#f97316' }}
                    className="text-xs font-semibold">
                    This cannot be undone
                  </Text>
                  <Text className="text-[#666666] text-xs leading-5">
                    Retracting your ownership claim permanently marks
                    your certificate as invalid. The post will be
                    removed from your feed. This action is logged
                    with a timestamp and cannot be reversed.
                  </Text>
                  <View className="flex-row gap-2">
                    <TouchableOpacity
                      className="flex-1 border border-[#2A2A2A]
                        rounded-xl py-2.5 items-center"
                      onPress={() => setRetractStep('none')}
                    >
                      <Text className="text-white text-xs font-semibold">
                        Cancel
                      </Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      className="flex-1 rounded-xl py-2.5 items-center"
                      style={{ backgroundColor: '#7c2d12',
                        borderWidth: 1, borderColor: '#92400e' }}
                      onPress={() => setRetractStep('reason')}
                    >
                      <Text style={{ color: '#f97316' }}
                        className="text-xs font-semibold">
                        I understand, continue
                      </Text>
                    </TouchableOpacity>
                  </View>
                </View>
              ) : retractStep === 'reason' ? (
                <View className="bg-[#1A0A00] border border-orange-900/40
                  rounded-xl p-3 gap-3">
                  <Text style={{ color: '#f97316' }}
                    className="text-xs font-semibold">
                    Provide a reason
                  </Text>
                  <Text className="text-[#666666] text-xs leading-4">
                    Please briefly explain why you are retracting
                    this ownership claim.
                  </Text>
                  <TextInput
                    className="bg-[#0A0A0A] border border-[#2A2A2A]
                      rounded-xl px-3 py-2 text-white text-xs"
                    placeholder="Reason for retraction..."
                    placeholderTextColor="#444444"
                    value={retractReason}
                    onChangeText={setRetractReason}
                    multiline
                  />
                  <View className="flex-row gap-2">
                    <TouchableOpacity
                      className="flex-1 border border-[#2A2A2A]
                        rounded-xl py-2 items-center"
                      onPress={() => { setRetractStep('none'); setRetractReason(''); }}
                    >
                      <Text className="text-white text-xs">Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                      className="flex-1 rounded-xl py-2 items-center"
                      style={{
                        backgroundColor: retractReason.trim()
                          ? '#7c2d12' : '#1A0A00',
                        borderWidth: 1,
                        borderColor: '#92400e',
                      }}
                      onPress={handleRetract}
                      disabled={retracting || !retractReason.trim()}
                    >
                      {retracting ? (
                        <ActivityIndicator size="small"
                          color="#f97316" />
                      ) : (
                        <Text style={{ color: '#f97316' }}
                          className="text-xs font-semibold">
                          Confirm Retraction
                        </Text>
                      )}
                    </TouchableOpacity>
                  </View>
                </View>
              ) : null}
            </View>
          )}

          {cert && (
            <View>
              <Text className="text-[#444444] text-xs uppercase
                tracking-wider mb-2">Legal</Text>
              <View className="bg-[#0A0A0A] rounded-xl p-3 gap-2">
                <Text className="text-white text-xs">
                  {cert.legal?.copyright}
                </Text>
                <Text className="text-[#666666] text-xs leading-4">
                  {cert.legal?.license ||
                    'No license granted without explicit written permission.'}
                </Text>
                <View className="flex-row gap-3 mt-1">
                  <View className="flex-row items-center gap-1">
                    <Text className="text-xs">✓</Text>
                    <Text className="text-[#666666] text-xs">
                      AI training blocked
                    </Text>
                  </View>
                  <View className="flex-row items-center gap-1">
                    <Text className="text-xs">✓</Text>
                    <Text className="text-[#666666] text-xs">
                      Crawlers blocked
                    </Text>
                  </View>
                </View>
              </View>
            </View>
          )}
        </View>
      )}
    </View>
  );
}

function FreeUseCard({ post, index, accent }: { post: Post; index: number; accent: string }) {
  const [expanded, setExpanded] = useState(false);
  const isDeleted = !!post.deleted_at;

  return (
    <View className={`bg-[#141414] border border-[#2A2A2A]
      rounded-2xl overflow-hidden mb-4 ${isDeleted ? 'opacity-50' : ''}`}>
      <TouchableOpacity
        className="p-4"
        onPress={() => setExpanded(!expanded)}
        activeOpacity={0.8}
      >
        <View className="flex-row items-center justify-between mb-3">
          <View className="flex-row items-center gap-2">
            <Text className="text-[#444444] text-xs font-mono">
              #{String(index + 1).padStart(3, '0')}
            </Text>
            {isDeleted ? (
              <View className="bg-[#0A0A0A] border border-[#2A2A2A]
                rounded-full px-2 py-0.5">
                <Text className="text-red-400 text-xs">Removed</Text>
              </View>
            ) : (
              <View className="bg-[#0A0A0A] border border-[#2A2A2A]
                rounded-full px-2 py-0.5">
                <Text className="text-[#666666] text-xs">Fair Use</Text>
              </View>
            )}
          </View>
          <Text className="text-[#444444] text-xs">
            {expanded ? '▲' : '▼'}
          </Text>
        </View>

        <MediaPreview mediaUrl={post.media_url} mediaType={post.media_type} />

        {post.caption ? (
          <Text className="text-white text-sm leading-5 mb-3"
            numberOfLines={expanded ? undefined : 2}>
            {post.caption}
          </Text>
        ) : !post.media_url ? (
          <Text className="text-[#444444] text-sm italic mb-3">
            No caption
          </Text>
        ) : null}

        <Text className="text-[#444444] text-xs">
          Posted {formatDate(post.created_at)}
        </Text>
      </TouchableOpacity>

      {expanded && (
        <View className="border-t border-[#2A2A2A] p-4 gap-4">
          {post.caption && (
            <View>
              <Text className="text-[#444444] text-xs uppercase
                tracking-wider mb-2">Content</Text>
              <Text className="text-white text-sm leading-5">
                {post.caption}
              </Text>
            </View>
          )}

          <View className="flex-row gap-4">
            <View className="flex-1">
              <Text className="text-[#444444] text-xs uppercase
                tracking-wider mb-1">Posted</Text>
              <Text className="text-white text-xs">
                {formatDate(post.created_at)}
              </Text>
            </View>
            {post.deleted_at && (
              <View className="flex-1">
                <Text className="text-[#444444] text-xs uppercase
                  tracking-wider mb-1">Removed</Text>
                <Text className="text-red-400 text-xs">
                  {formatDate(post.deleted_at)}
                </Text>
              </View>
            )}
          </View>

          <View className="bg-[#0A0A0A] rounded-xl p-3">
            <Text className="text-[#666666] text-xs leading-5">
              You declared this content as fair use at time of posting.
              No ownership was claimed. Others may freely share and
              redistribute this content without restriction.
            </Text>
          </View>

          <DownloadToggle post={post} accent={accent} />
        </View>
      )}
    </View>
  );
}

export default function DataCard() {
  const { accent } = useAccent();
  const { user, token } = useAuthStore();
  const [posts, setPosts] = useState<Post[]>([]);
  const [loading, setLoading] = useState(true);
  const [activeTab, setActiveTab] = useState<Tab>('protected');
  const [verified, setVerified] = useState(false);

  useEffect(() => {
    if (!verified) return;
    const load = async () => {
      try {
        const response = await fetch(
          `${API_URL}/api/users/me/posts`,
          { headers: { 'Authorization': `Bearer ${token}` } }
        );
        const data = await response.json();
        if (response.ok) setPosts(data.posts);
      } catch (error) {
        console.error('Data card error:', error);
      } finally {
        setLoading(false);
      }
    };
    load();
  }, [token, verified]);

  const downloadCertificate = async () => {
    try {
      // Pass ?lang= so the PDF renders in the user's active UI
      // language even if the server-side preferred_language is stale.
      const lang = (() => { try { return require('@/lib/i18n').getUiLanguage(); } catch { return 'en'; } })();
      const response = await fetch(`${API_URL}/api/pdf/certificate?lang=${lang}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!response.ok) throw new Error("Failed");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `obi-certificate-${user?.username}-${Date.now()}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (error) {
      console.error("Download error:", error);
    }
  };

  const protectedPosts = posts.filter(p => p.ownership_type === 'original');
  const freeUsePosts = posts.filter(p => p.ownership_type === 'free_use');
  const activePosts = posts.filter(p => !p.deleted_at);
  const activeCerts = protectedPosts.filter(p => !p.deleted_at);

  if (!verified) {
    return (
      <SafeAreaView className="flex-1 bg-[#0A0A0A]">
        <Container>
          <ReauthGate
            onVerified={() => setVerified(true)}
            onCancel={() => router.back()}
          />
        </Container>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView className="flex-1 bg-[#0A0A0A]">
      <Container>
        <View className="px-4 py-4 flex-row items-center justify-between
          border-b border-[#1A1A1A]">
          <TouchableOpacity
            className="w-8 h-8 items-center justify-center"
            onPress={() => router.back()}
          >
            <Text className="text-white text-xl">←</Text>
          </TouchableOpacity>
          <Text className="text-white font-bold text-base">
            Digital Data Card
          </Text>
          <TouchableOpacity
            className="w-8 h-8 items-center justify-center"
            onPress={downloadCertificate}
          >
            <Text style={{ color: accent, fontSize: 12, fontWeight: '600' }}>PDF</Text>
          </TouchableOpacity>
        </View>

        <ScrollView className="flex-1" showsVerticalScrollIndicator={false}>
          <View className="mx-4 mt-4 mb-4 bg-[#141414] border
            border-[#2A2A2A] rounded-2xl overflow-hidden">
            <View className="flex-row items-center justify-between px-4
              py-3 border-b border-[#2A2A2A]">
              <View className="flex-row items-center gap-1">
                <Text className="text-white font-bold tracking-widest">
                  OBI
                </Text>
                <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
              </View>
              <Text className="text-[#444444] text-xs uppercase
                tracking-wider">
                Identity Certificate
              </Text>
            </View>

            <View className="p-4 gap-3">
              <View className="flex-row items-center gap-3">
                <View className="w-12 h-12 rounded-full bg-[#0A0A0A]
                  border border-[#2A2A2A] items-center justify-center">
                  <Text className="text-white text-lg font-bold">
                    {user?.username?.[0]?.toUpperCase()}
                  </Text>
                </View>
                <View>
                  <Text className="text-white font-bold text-lg">
                    @{user?.username}
                  </Text>
                  <Text style={{ color: accent, fontSize: 14 }}>
                    {user?.obiEmail}
                  </Text>
                </View>
              </View>

              <View className="h-px bg-[#2A2A2A]" />

              <View className="flex-row gap-6">
                <View>
                  <Text className="text-[#444444] text-xs uppercase
                    tracking-wider mb-1">Active</Text>
                  <Text className="text-white font-bold text-xl">
                    {activePosts.length}
                  </Text>
                </View>
                <View>
                  <Text className="text-[#444444] text-xs uppercase
                    tracking-wider mb-1">Certified</Text>
                  <Text className="text-white font-bold text-xl">
                    {activeCerts.length}
                  </Text>
                </View>
                <View>
                  <Text className="text-[#444444] text-xs uppercase
                    tracking-wider mb-1">Fair Use</Text>
                  <Text className="text-white font-bold text-xl">
                    {freeUsePosts.length}
                  </Text>
                </View>
              </View>
            </View>
          </View>

          <View className="mx-4 mb-4 flex-row bg-[#141414] border
            border-[#2A2A2A] rounded-2xl p-1">
            <TouchableOpacity
              className={`flex-1 py-2.5 rounded-xl items-center
                ${activeTab === 'protected' ? 'bg-white' : ''}`}
              onPress={() => setActiveTab('protected')}
            >
              <View className="flex-row items-center gap-1.5">
                {activeTab === 'protected' && (
                  <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: accent }} />
                )}
                <Text className={`text-sm font-semibold
                  ${activeTab === 'protected'
                    ? 'text-black' : 'text-[#666666]'}`}>
                  Protected
                </Text>
                <View className={`rounded-full px-1.5 py-0.5
                  ${activeTab === 'protected'
                    ? 'bg-black/10' : 'bg-[#2A2A2A]'}`}>
                  <Text className={`text-xs font-bold
                    ${activeTab === 'protected'
                      ? 'text-black' : 'text-[#666666]'}`}>
                    {protectedPosts.length}
                  </Text>
                </View>
              </View>
            </TouchableOpacity>

            <TouchableOpacity
              className={`flex-1 py-2.5 rounded-xl items-center
                ${activeTab === 'freeuse' ? 'bg-white' : ''}`}
              onPress={() => setActiveTab('freeuse')}
            >
              <View className="flex-row items-center gap-1.5">
                <Text className={`text-sm font-semibold
                  ${activeTab === 'freeuse'
                    ? 'text-black' : 'text-[#666666]'}`}>
                  Fair Use
                </Text>
                <View className={`rounded-full px-1.5 py-0.5
                  ${activeTab === 'freeuse'
                    ? 'bg-black/10' : 'bg-[#2A2A2A]'}`}>
                  <Text className={`text-xs font-bold
                    ${activeTab === 'freeuse'
                      ? 'text-black' : 'text-[#666666]'}`}>
                    {freeUsePosts.length}
                  </Text>
                </View>
              </View>
            </TouchableOpacity>
          </View>

          {loading ? (
            <View className="py-20 items-center">
              <ActivityIndicator color={accent} />
            </View>
          ) : (activeTab === 'protected'
              ? protectedPosts : freeUsePosts).length === 0 ? (
            <View className="py-20 items-center px-8">
              <Text className="text-white font-semibold text-base">
                {activeTab === 'protected'
                  ? 'No protected content yet'
                  : 'No fair use posts yet'}
              </Text>
            </View>
          ) : (
            <View className="px-4 pb-10">
              {activeTab === 'protected'
                ? protectedPosts.map((post, index) => (
                    <ProtectedCard
                      key={post.id} post={post} index={index} accent={accent}
                      onRetract={(id, reason) => setPosts(prev => prev.map(p =>
                        p.id === id ? { ...p, retracted: true, retraction_reason: reason, deleted_at: new Date().toISOString() } : p
                      ))}
                    />
                  ))
                : freeUsePosts.map((post, index) => (
                    <FreeUseCard
                      key={post.id} post={post} index={index} accent={accent}
                    />
                  ))
              }
            </View>
          )}
        </ScrollView>
      </Container>
    </SafeAreaView>
  );
}

// Note: Download function is injected via the downloadCertificate
// export for use in the DataCard component header
