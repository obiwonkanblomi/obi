import { LOGO_URI } from '@/assets/logoData';
import { useState, useEffect } from 'react';
import { View, TouchableOpacity, ActivityIndicator, ScrollView } from 'react-native';
import { TextInput } from '@/components/translatable-text-input';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router } from 'expo-router';
import { useAuthStore } from '@/stores/auth';
import { Container } from '@/components/container';
import { API_URL } from '@/config';
import { useAccent } from '@/contexts/accent-context';
import { LanguageToggle } from '@/components/language-toggle';
import { useUiLanguage, type UiLang } from '@/lib/i18n';

// Placeholder legal text. When the actual Terms of Service is
// drafted, swap the LOREM constant for the section copy per term —
// the See Why modals will pick up the real text without any other
// changes here. Keeping it as one constant for now makes the
// placeholder nature obvious.
const LOREM = [
  'Lorem ipsum dolor sit amet, consectetur adipiscing elit. Sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.',
  'Duis aute irure dolor in reprehenderit in voluptate velit esse cillum dolore eu fugiat nulla pariatur. Excepteur sint occaecat cupidatat non proident, sunt in culpa qui officia deserunt mollit anim id est laborum.',
  'Sed ut perspiciatis unde omnis iste natus error sit voluptatem accusantium doloremque laudantium, totam rem aperiam, eaque ipsa quae ab illo inventore veritatis et quasi architecto beatae vitae dicta sunt explicabo.',
  'Nemo enim ipsam voluptatem quia voluptas sit aspernatur aut odit aut fugit, sed quia consequuntur magni dolores eos qui ratione voluptatem sequi nesciunt. Neque porro quisquam est, qui dolorem ipsum quia dolor sit amet.',
].join('\n\n');

type TosTerm = {
  number: number;
  title: string;
  // Per-language JSX so the inline-styled spans (red BIG THREE,
  // bold category labels, bold "Followers Only", etc.) preserve
  // their styling in both en and es. Auto-translation against the
  // i18n bundle can't survive rich composite children, so we hand
  // off the whole clause body per language.
  question: Record<UiLang, React.ReactNode>;
  legal: string | null;  // null = no See Why on this clause
};

const CLAUSE_TEXT_STYLE = { color: '#FFFFFF', fontSize: 14, lineHeight: 21 } as const;
const BIG_THREE_STYLE   = { color: '#DC2626', fontWeight: '800' as const, letterSpacing: 0.5 };
const BOLD_STYLE        = { fontWeight: '800' as const };

const TOS_TERMS: TosTerm[] = [
  {
    number: 1,
    title: 'Pre-existing content',
    question: {
      en: <Text style={CLAUSE_TEXT_STYLE}>You understand that Obi.lat cannot retroactively protect content that was created or published elsewhere prior to being uploaded to Obi.lat?</Text>,
      es: <Text style={CLAUSE_TEXT_STYLE}>¿Entiendes que Obi.lat no puede proteger retroactivamente contenido que fue creado o publicado en otro lugar antes de ser subido a Obi.lat?</Text>,
    },
    legal: LOREM,
  },
  {
    number: 2,
    title: 'BIG THREE prohibitions',
    question: {
      en: (
        <Text style={CLAUSE_TEXT_STYLE}>
          You understand that the{' '}
          <Text style={BIG_THREE_STYLE}>BIG THREE</Text>
          {' '}violations —{' '}
          <Text style={BOLD_STYLE}>Child/Adult Sexual Abuse Material</Text>
          ,{' '}
          <Text style={BOLD_STYLE}>Animal Abuse Material</Text>
          , and{' '}
          <Text style={BOLD_STYLE}>Propaganda for Terrorist or Cartel Organizations</Text>
          {' '}— are strictly prohibited on Obi.lat? Violation of any of these will result in a permanent ban of your account and the immediate termination of all ownership protections and data rights granted to you under Obi.lat and WiFighter Protection.
        </Text>
      ),
      es: (
        <Text style={CLAUSE_TEXT_STYLE}>
          ¿Entiendes que las violaciones de los{' '}
          <Text style={BIG_THREE_STYLE}>GRANDES TRES</Text>
          {' '}—{' '}
          <Text style={BOLD_STYLE}>Material de Abuso Sexual Infantil/Adulto</Text>
          ,{' '}
          <Text style={BOLD_STYLE}>Material de Abuso Animal</Text>
          , y{' '}
          <Text style={BOLD_STYLE}>Propaganda para Organizaciones Terroristas o de Carteles</Text>
          {' '}— están estrictamente prohibidas en Obi.lat? La violación de cualquiera de estas resultará en la prohibición permanente de tu cuenta y la terminación inmediata de todas las protecciones de propiedad y derechos de datos otorgados bajo Obi.lat y WiFighter Protection.
        </Text>
      ),
    },
    legal: LOREM,
  },
  {
    number: 3,
    title: 'Full personal responsibility',
    question: {
      en: (
        <Text style={CLAUSE_TEXT_STYLE}>
          You understand that in support of a free and open internet, Obi.lat grants you broad freedom to post content of your choosing — and that with this freedom, you accept{' '}
          <Text style={BOLD_STYLE}>full personal responsibility</Text>
          {' '}for everything you post on this platform?
        </Text>
      ),
      es: (
        <Text style={CLAUSE_TEXT_STYLE}>
          ¿Entiendes que en apoyo de un internet libre y abierto, Obi.lat te otorga amplia libertad para publicar contenido de tu elección — y que con esta libertad, aceptas la{' '}
          <Text style={BOLD_STYLE}>plena responsabilidad personal</Text>
          {' '}por todo lo que publiques en esta plataforma?
        </Text>
      ),
    },
    legal: null,
  },
  {
    number: 4,
    title: 'Fraudulent ownership claims',
    question: {
      en: <Text style={CLAUSE_TEXT_STYLE}>You understand that repeatedly and fraudulently claiming ownership over content you do not own — outside of legitimate Fair Use — may result in a permanent ban of your account and termination of all protections granted under Obi.lat and WiFighter Protection? Repeat violations are reviewed by Obi.lat administrators on a case-by-case basis. No automated bans are issued — all decisions involve human review.</Text>,
      es: <Text style={CLAUSE_TEXT_STYLE}>¿Entiendes que reclamar repetida y fraudulentamente la propiedad de contenido que no te pertenece — fuera del Uso Justo legítimo — puede resultar en la prohibición permanente de tu cuenta y la terminación de todas las protecciones otorgadas bajo Obi.lat y WiFighter Protection? Las violaciones repetidas son revisadas por los administradores de Obi.lat caso por caso. No se emiten prohibiciones automatizadas — todas las decisiones involucran revisión humana.</Text>,
    },
    legal: LOREM,
  },
  {
    number: 5,
    title: 'WiFighter abuse',
    question: {
      en: (
        <Text style={CLAUSE_TEXT_STYLE}>
          You understand that{' '}
          <Text style={BOLD_STYLE}>abuse of the WiFighter service</Text>
          {' '}— including false takedowns, retaliatory or harassing scans, attempts to take down content you do not own, or any other use of WiFighter outside its intended purpose of protecting your own original work — may result in a{' '}
          <Text style={BOLD_STYLE}>permanent ban</Text>
          {' '}of your account and the termination of all WiFighter Protection rights? Targets of an abusive takedown may appeal directly to administrators, and confirmed abuse is reviewed by human admins on a case-by-case basis.
        </Text>
      ),
      es: (
        <Text style={CLAUSE_TEXT_STYLE}>
          ¿Entiendes que el{' '}
          <Text style={BOLD_STYLE}>abuso del servicio WiFighter</Text>
          {' '}— incluyendo retiradas falsas, escaneos por represalia o acoso, intentos de retirar contenido que no te pertenece, o cualquier otro uso de WiFighter fuera de su propósito previsto de proteger tu propia obra original — puede resultar en la{' '}
          <Text style={BOLD_STYLE}>prohibición permanente</Text>
          {' '}de tu cuenta y la terminación de todos los derechos de Protección WiFighter? Los afectados por una retirada abusiva pueden apelar directamente ante los administradores, y el abuso confirmado es revisado por administradores humanos caso por caso.
        </Text>
      ),
    },
    legal: LOREM,
  },
  {
    number: 6,
    title: 'Adults only',
    question: {
      en: <Text style={CLAUSE_TEXT_STYLE}>You understand that Obi.lat is strictly for adults aged 18 and older, and that minors are not permitted to use this platform?</Text>,
      es: <Text style={CLAUSE_TEXT_STYLE}>¿Entiendes que Obi.lat es estrictamente para adultos de 18 años o más, y que no se permite el uso de esta plataforma a menores?</Text>,
    },
    legal: LOREM,
  },
  {
    number: 7,
    title: 'Adult content visibility',
    question: {
      en: (
        <Text style={CLAUSE_TEXT_STYLE}>
          You understand that if you are an adult content creator, you accept full responsibility for the content you post — and that Obi.lat respectfully requests that any content considered indecent, including nudity or sexually explicit material, be posted with{' '}
          <Text style={BOLD_STYLE}>Followers Only</Text>
          {' '}visibility rather than publicly? This is not an enforced rule, but a community standard we ask all creators to honor.
        </Text>
      ),
      es: (
        <Text style={CLAUSE_TEXT_STYLE}>
          ¿Entiendes que si eres un creador de contenido para adultos, aceptas plena responsabilidad por el contenido que publicas — y que Obi.lat solicita respetuosamente que cualquier contenido considerado indecente, incluyendo desnudez o material sexualmente explícito, se publique con visibilidad{' '}
          <Text style={BOLD_STYLE}>Solo Seguidores</Text>
          {' '}en lugar de públicamente? Esto no es una regla aplicada, sino un estándar comunitario que pedimos a todos los creadores honrar.
        </Text>
      ),
    },
    legal: null,
  },
  {
    number: 8,
    title: 'External copyright claims',
    question: {
      en: (
        <Text style={CLAUSE_TEXT_STYLE}>
          You understand that copyright claims filed against content you uploaded that was originally created or published outside of Obi.lat will not result in a ban, but will result in your account and all associated posts being permanently set to{' '}
          <Text style={BOLD_STYLE}>Followers Only</Text>
          {' '}visibility (shadow restriction), until the matter is resolved?
        </Text>
      ),
      es: (
        <Text style={CLAUSE_TEXT_STYLE}>
          ¿Entiendes que los reclamos de derechos de autor presentados contra contenido que subiste — y que fue originalmente creado o publicado fuera de Obi.lat — no resultarán en una prohibición, pero sí harán que tu cuenta y todas las publicaciones asociadas queden permanentemente configuradas con visibilidad{' '}
          <Text style={BOLD_STYLE}>Solo Seguidores</Text>
          {' '}(restricción en sombra), hasta que el asunto se resuelva?
        </Text>
      ),
    },
    legal: null,
  },
  {
    number: 9,
    title: 'Full ToS + Privacy Policy',
    question: {
      en: <Text style={CLAUSE_TEXT_STYLE}>You confirm that you have read and agree to the full Terms of Service and Privacy Policy of Obi.lat.</Text>,
      es: <Text style={CLAUSE_TEXT_STYLE}>Confirmas que has leído y aceptas los Términos del Servicio completos y la Política de Privacidad de Obi.lat.</Text>,
    },
    legal: null,
  },
];

export default function Signup() {
  const { accent } = useAccent();
  const { setAuth } = useAuthStore();
  const [username, setUsername]         = useState('');
  const [password, setPassword]         = useState('');
  const [email, setEmail]               = useState('');
  // Default to the Obi-generated email — Obi's stance is that the
  // less personal data we have to hold, the safer the user is. They
  // can opt out and use their own email if they prefer.
  const [useObiEmail, setUseObiEmail]   = useState(true);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading]           = useState(false);
  const [error, setError]               = useState('');
  const [invite, setInvite]             = useState('');
  // ToS gauntlet: rendered as a scrollable list of all 8 clauses,
  // each with a YES / NO toggle. The signup form is hidden behind
  // the list until the user has tapped YES on every clause AND
  // tapped the Proceed button at the bottom. seeWhyStep gates the
  // nested See Why modal (only the 1/2/4/5 clauses have one).
  const [tosCompleted, setTosCompleted] = useState(false);
  const [accepted, setAccepted]         = useState<Record<number, boolean | null>>(() => {
    const init: Record<number, boolean | null> = {};
    for (const t of TOS_TERMS) init[t.number] = null;
    return init;
  });
  const [seeWhyStep, setSeeWhyStep]     = useState<number | null>(null);

  // Soft-launch capacity. We fetch the live count so the page can show
  // "X / N spots taken" and, when full, swap the whole flow for a waitlist
  // (the email is encrypted at rest server-side; we only use it to notify
  // them when a spot opens).
  const [status, setStatus] = useState<{ used: number; cap: number | null; remaining: number | null; full: boolean } | null>(null);
  const [showWaitlist, setShowWaitlist] = useState(false);
  const [waitlistEmail, setWaitlistEmail] = useState('');
  const [waitlistMsg, setWaitlistMsg] = useState('');
  const [waitlistDone, setWaitlistDone] = useState(false);

  useEffect(() => {
    fetch(`${API_URL}/api/auth/signup-status`)
      .then(r => r.json())
      .then(s => { setStatus(s); if (s?.full) setShowWaitlist(true); })
      .catch(() => {});
  }, []);

  const handleWaitlist = async () => {
    setWaitlistMsg('');
    if (!waitlistEmail.trim()) { setWaitlistMsg('Enter your email to join the list.'); return; }
    setLoading(true);
    try {
      const r = await fetch(`${API_URL}/api/auth/waitlist`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: waitlistEmail.trim() }),
      });
      const d = await r.json();
      if (!r.ok) { setWaitlistMsg(d.error || 'Could not join the waitlist.'); return; }
      setWaitlistDone(true);
      setWaitlistMsg(
        d.already
          ? `You're already on the list — #${d.position}. We'll email you the moment a spot opens.`
          : `You're on the list — #${d.position}! We'll email you the moment a spot opens.`
      );
    } catch {
      setWaitlistMsg('Connection error. Please try again.');
    } finally {
      setLoading(false);
    }
  };

  const allAccepted = TOS_TERMS.every(t => accepted[t.number] === true);
  const setAccept = (n: number, v: boolean) =>
    setAccepted(prev => ({ ...prev, [n]: v }));

  // Active UI language for the ToS surface. Auto-translation against
  // the i18n bundle can't survive composite JSX with bold/red spans,
  // so we read the language and pick per-clause Spanish/English JSX
  // directly. Static labels use a tiny local t() helper rather than
  // adding a dozen single-use entries to the global STRINGS bundle.
  const lang = useUiLanguage();
  const tr = (en: string, es: string) => (lang === 'es' ? es : en);

  const cleanUsername   = username.toLowerCase().replace(/[^a-z0-9._]/g, '');
  const previewObiEmail = cleanUsername ? `${cleanUsername}@obi.lat` : 'username@obi.lat';

  const handleSignup = async () => {
    setError('');
    if (!username.trim())          { setError('Username is required'); return; }
    if (username.length < 3)       { setError('Username must be at least 3 characters'); return; }
    if (!useObiEmail && !email.trim()) { setError('Email is required'); return; }
    if (password.length < 8)       { setError('Password must be at least 8 characters'); return; }
    if (!invite.trim())            { setError('An invitation key is required to join the Union'); return; }
    setLoading(true);
    try {
      const response = await fetch(`${API_URL}/api/auth/signup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: username.trim(), password,
          email: useObiEmail ? null : email.trim(),
          useObiEmail,
          inviteKey: invite.trim(),
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        // Filled up between page load and submit → switch to the waitlist.
        if (data.code === 'signup_capped') { setShowWaitlist(true); setError(''); return; }
        if (data.code === 'invite_required') { setError("That invitation key isn't valid."); return; }
        setError(data.error || 'Signup failed'); return;
      }
      router.replace({
        pathname: '/(auth)/recovery-key',
        params: {
          wordsJson: JSON.stringify(data.recoveryWords),
          userJson: JSON.stringify(data.user),
          accessToken: data.accessToken,
          refreshToken: data.refreshToken,
        },
      } as any);
    } catch {
      setError('Connection error. Is the server running?');
    } finally {
      setLoading(false);
    }
  };

  const handleProceedFromTos = () => {
    if (!allAccepted) return;
    setTosCompleted(true);
  };

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      {!showWaitlist && !tosCompleted && (
        <Container>
          <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false}>
            <View style={{ paddingHorizontal: 20, paddingTop: 32, paddingBottom: 40, gap: 16 }}>

              <View style={{ gap: 8, marginBottom: 8 }}>
                <TouchableOpacity onPress={() => router.back()} style={{ marginBottom: 8 }}>
                  <Text style={{ color: '#444444', fontSize: 13 }}>← {tr('Back', 'Atrás')}</Text>
                </TouchableOpacity>
                <Image source={{ uri: LOGO_URI }} style={{ width: 100, height: 40 }} resizeMode="contain" />
                <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700', marginTop: 4 }}>
                  {tr('Terms of Service', 'Términos del Servicio')}
                </Text>
                <Text style={{ color: '#666666', fontSize: 13, lineHeight: 19 }}>
                  {tr('Tap YES on every clause to continue. Tapping ', 'Toca SÍ en cada cláusula para continuar. Tocar ')}
                  <Text style={{ color: accent }}>{tr('See Why', 'Ver por qué')}</Text>
                  {tr(' opens the relevant section of the full legal document (placeholder for now).', ' abre la sección correspondiente del documento legal completo (marcador de posición por ahora).')}
                </Text>
              </View>

              {TOS_TERMS.map(term => {
                const value = accepted[term.number];
                return (
                  <View key={term.number} style={{
                    backgroundColor: '#0F0F0F',
                    borderWidth: 1,
                    borderColor: value === true ? accent
                      : value === false ? '#3a1f1f'
                      : '#2A2A2A',
                    padding: 16, gap: 12,
                  }}>
                    <View style={{ flexDirection: 'row', gap: 10, alignItems: 'flex-start' }}>
                      <Text style={{
                        color: accent, fontSize: 14, fontWeight: '800',
                        minWidth: 22,
                      }}>{term.number}.</Text>
                      <View style={{ flex: 1 }}>
                        {term.question[lang]}
                        {term.legal && (
                          <TouchableOpacity
                            onPress={() => setSeeWhyStep(term.number)}
                            style={{ alignSelf: 'flex-start', marginTop: 8 }}
                          >
                            <Text style={{ color: accent, fontSize: 12, textDecorationLine: 'underline' }}>
                              {tr('See Why', 'Ver por qué')}
                            </Text>
                          </TouchableOpacity>
                        )}
                      </View>
                    </View>
                    <View style={{ flexDirection: 'row', gap: 8 }}>
                      <TouchableOpacity
                        onPress={() => setAccept(term.number, true)}
                        style={{
                          flex: 1, paddingVertical: 11, alignItems: 'center',
                          backgroundColor: value === true ? accent : 'transparent',
                          borderWidth: 1,
                          borderColor: value === true ? accent : '#2A2A2A',
                        }}
                      >
                        <Text style={{
                          color: value === true ? '#FFFFFF' : '#888888',
                          fontSize: 12, fontWeight: '700', letterSpacing: 1,
                        }}>{tr('YES', 'SÍ')}</Text>
                      </TouchableOpacity>
                      <TouchableOpacity
                        onPress={() => setAccept(term.number, false)}
                        style={{
                          flex: 1, paddingVertical: 11, alignItems: 'center',
                          backgroundColor: value === false ? 'rgba(220,38,38,0.15)' : 'transparent',
                          borderWidth: 1,
                          borderColor: value === false ? '#DC2626' : '#2A2A2A',
                        }}
                      >
                        <Text style={{
                          color: value === false ? '#DC2626' : '#888888',
                          fontSize: 12, fontWeight: '700', letterSpacing: 1,
                        }}>NO</Text>
                      </TouchableOpacity>
                    </View>
                  </View>
                );
              })}

              <TouchableOpacity
                onPress={handleProceedFromTos}
                disabled={!allAccepted}
                style={{
                  marginTop: 8, paddingVertical: 16, alignItems: 'center',
                  backgroundColor: allAccepted ? accent : '#141414',
                  borderWidth: allAccepted ? 0 : 1,
                  borderColor: '#2A2A2A',
                }}
              >
                <Text style={{
                  color: allAccepted ? '#FFFFFF' : '#444444',
                  fontSize: 14, fontWeight: '800', letterSpacing: 1.5,
                }}>
                  {allAccepted
                    ? tr('I AGREE — CONTINUE', 'ACEPTO — CONTINUAR')
                    : `${Object.values(accepted).filter(v => v === true).length} / ${TOS_TERMS.length} ${tr('ACCEPTED', 'ACEPTADAS')}`}
                </Text>
              </TouchableOpacity>

            </View>
          </ScrollView>
        </Container>
      )}

      {!showWaitlist && tosCompleted && (
      <Container>
        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          <View style={{ paddingHorizontal: 24, paddingTop: 48, paddingBottom: 40, gap: 32 }}>

            {/* Header */}
            <View style={{ gap: 8 }}>
              <TouchableOpacity style={{ marginBottom: 16 }} onPress={() => router.back()}>
                <Text style={{ color: '#444444', fontSize: 13 }}>← Back</Text>
              </TouchableOpacity>
              <Image source={{ uri: LOGO_URI }} style={{ width: 120, height: 48, marginBottom: 4 }} resizeMode="contain" />
              <Text style={{ color: '#FFFFFF', fontSize: 24, fontWeight: '700' }}>Create your account</Text>
              <Text style={{ color: '#666666', fontSize: 14, lineHeight: 20 }}>
                Your content. Your rights. Your platform.
              </Text>
              {status?.cap && status.remaining != null ? (
                <Text style={{ color: '#888888', fontSize: 12, marginTop: 4 }}>
                  {status.used} / {status.cap} spots taken
                  {status.remaining <= 50 ? ` · only ${status.remaining} left` : ''}
                </Text>
              ) : null}
            </View>

            {/* Form */}
            <View style={{ gap: 16 }}>

              {/* Invitation key — joining is invite-only; browsing is open. */}
              <View style={{ gap: 8 }}>
                <Text style={{ color: '#888888', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
                  Invitation Key
                </Text>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: 0, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 16 }}
                    placeholder="Enter your invite key"
                    placeholderTextColor="#333333"
                    value={invite}
                    onChangeText={t => { setInvite(t); setError(''); }}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
                <Text style={{ color: '#666666', fontSize: 12, marginLeft: 4 }}>
                  Joining the Union is invite-only for now. Browsing is open to everyone.
                </Text>
              </View>

              {/* Username */}
              <View style={{ gap: 8 }}>
                <Text style={{ color: '#888888', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
                  Username
                </Text>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: 0, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <Text style={{ color: '#444444', fontSize: 16 }}>@</Text>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 16, marginLeft: 4 }}
                    placeholder="yourname"
                    placeholderTextColor="#333333"
                    value={username}
                    onChangeText={t => { setUsername(t); setError(''); }}
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
                {cleanUsername.length > 0 && (
                  <Text style={{ color: '#666666', fontSize: 12, marginLeft: 4 }}>
                    Obi email: {previewObiEmail}
                  </Text>
                )}
              </View>

              {/* Obi email toggle */}
              <View style={{
                backgroundColor: '#141414', borderWidth: 1,
                borderColor: '#2A2A2A', borderRadius: 0, overflow: 'hidden',
              }}>
                <TouchableOpacity
                  style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 12, padding: 16 }}
                  onPress={() => { setUseObiEmail(!useObiEmail); setError(''); }}
                  activeOpacity={0.8}
                >
                  <View style={{
                    width: 22, height: 22, borderRadius: 0, borderWidth: 1.5,
                    borderColor: useObiEmail ? accent : '#2A2A2A',
                    backgroundColor: useObiEmail ? accent : 'transparent',
                    alignItems: 'center', justifyContent: 'center',
                    marginTop: 1, flexShrink: 0,
                  }}>
                    {useObiEmail && (
                      <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', lineHeight: 16 }}>✓</Text>
                    )}
                  </View>
                  <View style={{ flex: 1 }}>
                    <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14, lineHeight: 20 }}>
                      Let Obi generate an email address for you.
                    </Text>
                    <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18, marginTop: 4 }}>
                      We believe the safest way to handle your data is to ask for as little of it as possible. Obi will create a free @obi.lat address tied to your account — no personal inbox required. Uncheck this if you'd rather use your own email.
                    </Text>
                  </View>
                </TouchableOpacity>

                {useObiEmail && (
                  <View style={{
                    marginHorizontal: 16, marginBottom: 16,
                    backgroundColor: '#0A0A0A', borderRadius: 0,
                    padding: 12, borderWidth: 1, borderColor: '#2A2A2A',
                    flexDirection: 'row', alignItems: 'center', gap: 8,
                  }}>
                    <View style={{ width: 6, height: 6, borderRadius: 0, backgroundColor: '#FFFFFF' }} />
                    <Text style={{ color: '#FFFFFF', fontSize: 14, fontWeight: '500' }}>
                      {previewObiEmail}
                    </Text>
                    <Text style={{ color: '#444444', fontSize: 12, marginLeft: 'auto' }}>
                      Your Obi email
                    </Text>
                  </View>
                )}
              </View>

              {/* Personal email */}
              {!useObiEmail && (
                <View style={{ gap: 8 }}>
                  <Text style={{ color: '#888888', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
                    Email Address
                  </Text>
                  <TextInput
                    style={{
                      backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                      borderRadius: 0, paddingHorizontal: 16, paddingVertical: 16,
                      color: '#FFFFFF', fontSize: 16,
                    }}
                    placeholder="you@example.com"
                    placeholderTextColor="#333333"
                    value={email}
                    onChangeText={t => { setEmail(t); setError(''); }}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
              )}

              {/* Password */}
              <View style={{ gap: 8 }}>
                <Text style={{ color: '#888888', fontSize: 11, textTransform: 'uppercase', letterSpacing: 1 }}>
                  Password
                </Text>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  borderRadius: 0, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 16 }}
                    placeholder="Min. 8 characters"
                    placeholderTextColor="#333333"
                    value={password}
                    onChangeText={t => { setPassword(t); setError(''); }}
                    secureTextEntry={!showPassword}
                  />
                  <TouchableOpacity onPress={() => setShowPassword(!showPassword)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 11, fontWeight: '600', letterSpacing: 0.5 }}>{showPassword ? 'HIDE' : 'SHOW'}</Text>
                  </TouchableOpacity>
                </View>
              </View>

              {error ? (
                <View style={{
                  backgroundColor: 'rgba(127,0,0,0.2)', borderWidth: 1,
                  borderColor: 'rgba(127,0,0,0.4)', borderRadius: 0, padding: 14,
                }}>
                  <Text style={{ color: '#f87171', fontSize: 13 }}>{error}</Text>
                </View>
              ) : null}

              {/* Submit */}
              <TouchableOpacity
                style={{
                  backgroundColor: accent, borderRadius: 0,
                  paddingVertical: 16, alignItems: 'center', marginTop: 8,
                }}
                onPress={handleSignup}
                disabled={loading}
              >
                {loading
                  ? <ActivityIndicator color="#000" />
                  : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>Create Account</Text>
                }
              </TouchableOpacity>

              {/* Privacy note */}
              <View style={{
                backgroundColor: '#141414', borderRadius: 0, padding: 16,
                borderWidth: 1, borderColor: '#2A2A2A',
                borderLeftWidth: 2, borderLeftColor: '#FFFFFF',
              }}>
                <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600', marginBottom: 4 }}>
                  🔒 Your data stays yours
                </Text>
                <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18 }}>
                  Obi never sells your data. Your email is used only for account security.
                  All content is cryptographically fingerprinted and legally registered as
                  yours the moment you publish.
                </Text>
              </View>

            </View>

            {/* Sign in link */}
            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 4 }}>
              <Text style={{ color: '#666666', fontSize: 14 }}>Already have an account?</Text>
              <TouchableOpacity onPress={() => router.replace('/(auth)/signin')}>
                <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Sign in</Text>
              </TouchableOpacity>
            </View>

          </View>
        </ScrollView>
      </Container>
      )}

      {/* Waitlist — shown when signups are capped (full on load, or the cap
          filled between load and submit). The email is sent to /waitlist
          where it's encrypted at rest; we only use it to notify when a spot
          opens. No account is created here. */}
      {showWaitlist && (
      <Container>
        <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          <View style={{ paddingHorizontal: 24, paddingTop: 48, paddingBottom: 40, gap: 24 }}>

            <View style={{ gap: 8 }}>
              <TouchableOpacity style={{ marginBottom: 16 }} onPress={() => router.back()}>
                <Text style={{ color: '#444444', fontSize: 13 }}>← Back</Text>
              </TouchableOpacity>
              <Image source={{ uri: LOGO_URI }} style={{ width: 120, height: 48, marginBottom: 4 }} resizeMode="contain" />
              <Text style={{ color: '#FFFFFF', fontSize: 24, fontWeight: '700' }}>Obi is at capacity</Text>
              <Text style={{ color: '#666666', fontSize: 14, lineHeight: 20 }}>
                We're growing Obi carefully to keep it fast and safe. Leave your email and we'll
                notify you the moment a spot opens — first on the list, first in.
              </Text>
              {status?.cap ? (
                <Text style={{ color: '#888888', fontSize: 12, marginTop: 4 }}>
                  {status.used} / {status.cap} spots taken
                </Text>
              ) : null}
            </View>

            {!waitlistDone && (
              <View style={{ gap: 12 }}>
                <View style={{
                  backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A',
                  flexDirection: 'row', alignItems: 'center', paddingHorizontal: 16,
                }}>
                  <TextInput
                    style={{ flex: 1, paddingVertical: 16, color: '#FFFFFF', fontSize: 16 }}
                    placeholder="you@email.com"
                    placeholderTextColor="#333333"
                    value={waitlistEmail}
                    onChangeText={t => { setWaitlistEmail(t); setWaitlistMsg(''); }}
                    keyboardType="email-address"
                    autoCapitalize="none"
                    autoCorrect={false}
                  />
                </View>
                <TouchableOpacity
                  style={{ backgroundColor: accent, paddingVertical: 16, alignItems: 'center' }}
                  onPress={handleWaitlist}
                  disabled={loading}
                >
                  {loading
                    ? <ActivityIndicator color="#000" />
                    : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 16 }}>Join the waitlist</Text>}
                </TouchableOpacity>
              </View>
            )}

            {waitlistMsg ? (
              <View style={{
                backgroundColor: waitlistDone ? 'rgba(0,80,0,0.2)' : 'rgba(127,0,0,0.2)',
                borderWidth: 1, borderColor: waitlistDone ? 'rgba(0,120,0,0.4)' : 'rgba(127,0,0,0.4)', padding: 14,
              }}>
                <Text style={{ color: waitlistDone ? '#86efac' : '#f87171', fontSize: 13 }}>{waitlistMsg}</Text>
              </View>
            ) : null}

            <View style={{
              backgroundColor: '#141414', padding: 16, borderWidth: 1, borderColor: '#2A2A2A',
              borderLeftWidth: 2, borderLeftColor: '#FFFFFF',
            }}>
              <Text style={{ color: '#FFFFFF', fontSize: 12, fontWeight: '600', marginBottom: 4 }}>
                🔒 Your email is protected
              </Text>
              <Text style={{ color: '#666666', fontSize: 12, lineHeight: 18 }}>
                We store it encrypted and use it only to tell you when a spot opens — nothing else.
                No account is created until you come back and sign up.
              </Text>
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'center', gap: 4 }}>
              <Text style={{ color: '#666666', fontSize: 14 }}>Already have an account?</Text>
              <TouchableOpacity onPress={() => router.replace('/(auth)/signin')}>
                <Text style={{ color: '#FFFFFF', fontWeight: '600', fontSize: 14 }}>Sign in</Text>
              </TouchableOpacity>
            </View>

          </View>
        </ScrollView>
      </Container>
      )}

      <LanguageToggle />

      {/* See Why modal — opens when the user taps the See Why link
          on a clause card. Shows the legal
          text for the current term. Placeholder lorem ipsum for now. */}
      {seeWhyStep !== null && (
        <View style={{
          position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
          backgroundColor: 'rgba(0,0,0,0.92)',
          alignItems: 'center', justifyContent: 'center',
          padding: 16, zIndex: 1100,
        }}>
          <View style={{
            width: '100%', maxWidth: 560, maxHeight: '88%',
            backgroundColor: '#0A0A0A',
            borderWidth: 1, borderColor: accent,
            padding: 0,
          }}>
            <View style={{
              flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
              paddingHorizontal: 20, paddingVertical: 14,
              borderBottomWidth: 1, borderBottomColor: '#1A1A1A',
            }}>
              <Text style={{ color: '#FFFFFF', fontSize: 13, fontWeight: '700', letterSpacing: 1 }}>
                §{seeWhyStep} · {TOS_TERMS[seeWhyStep - 1].title}
              </Text>
              <TouchableOpacity onPress={() => setSeeWhyStep(null)}>
                <Text style={{ color: '#888888', fontSize: 18 }}>✕</Text>
              </TouchableOpacity>
            </View>
            <ScrollView style={{ maxHeight: 480 }} contentContainerStyle={{ padding: 20, gap: 14 }}>
              <Text style={{ color: '#888888', fontSize: 11, fontStyle: 'italic' }}>
                {tr('Placeholder — actual legal copy pending.', 'Marcador de posición — texto legal real pendiente.')}
              </Text>
              <Text style={{ color: '#CCCCCC', fontSize: 13, lineHeight: 22 }}>
                {TOS_TERMS[seeWhyStep - 1].legal}
              </Text>
            </ScrollView>
          </View>
        </View>
      )}

    </SafeAreaView>
  );
}
