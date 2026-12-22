import { LOGO_URI } from '@/assets/logoData';
import { useEffect, useRef, useState } from 'react';
import { View, TouchableOpacity, Animated, Modal } from 'react-native';
import { Text } from '@/components/translatable-text';
import { Image } from '@/components/cached-image';
import { SafeAreaView } from 'react-native-safe-area-context';
import { router, usePathname } from 'expo-router';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { Container } from '@/components/container';
import { useAccent } from '@/contexts/accent-context';

const TAGLINES = [
  'Your content. Your rights.',
  'Own what you create.',
  'Built for creators, not corporations.',
  'Copyright protection, automated.',
  'Your work is yours. Period.',
];

function ObiLogo({ size = 48 }: { size?: number }) {
  return (
    <Image
      source={{ uri: LOGO_URI }}
      style={{ width: size * 2.5, height: size }}
      resizeMode="contain"
    />
  );
}

function RotatingTagline() {
  const [index, setIndex] = useState(0);
  const opacity = useRef(new Animated.Value(1)).current;
  useEffect(() => {
    const cycle = () => {
      Animated.sequence([
        Animated.delay(2500),
        Animated.timing(opacity, { toValue: 0, duration: 400, useNativeDriver: true }),
      ]).start(() => {
        setIndex(prev => (prev + 1) % TAGLINES.length);
        Animated.timing(opacity, { toValue: 1, duration: 400, useNativeDriver: true }).start(() => cycle());
      });
    };
    cycle();
    return () => opacity.stopAnimation();
  }, []);
  return (
    <Animated.Text style={{ opacity, fontSize: 15, color: '#666666', textAlign: 'center', letterSpacing: 0.3 }}>
      {TAGLINES[index]}
    </Animated.Text>
  );
}

function AgeGateModal({ visible, onConfirm, onDeny }: { visible: boolean; onConfirm: () => void; onDeny: () => void }) {
  const { accent } = useAccent();
  const [checked, setChecked] = useState(false);
  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onDeny}>
      <View style={{ flex: 1, backgroundColor: 'rgba(0,0,0,0.85)', alignItems: 'center', justifyContent: 'center', padding: 32 }}>
        <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', padding: 28, width: '100%', maxWidth: 400 }}>
          <View style={{ alignItems: 'center', marginBottom: 24 }}>
            <ObiLogo size={28} />
            <Text style={{ color: '#FFFFFF', fontSize: 20, fontWeight: '700', marginTop: 20, textAlign: 'center' }}>Before you continue</Text>
            <Text style={{ color: '#555555', fontSize: 13, textAlign: 'center', marginTop: 8, lineHeight: 20 }}>Obi is intended for adults only. Please confirm your age to proceed.</Text>
          </View>
          <View style={{ height: 1, backgroundColor: '#1A1A1A', marginBottom: 24 }} />
          <TouchableOpacity style={{ flexDirection: 'row', alignItems: 'flex-start', gap: 14, marginBottom: 28 }} onPress={() => setChecked(!checked)} activeOpacity={0.8}>
            <View style={{ width: 24, height: 24, borderWidth: 1.5, borderColor: checked ? accent : '#333333', backgroundColor: checked ? accent : 'transparent', alignItems: 'center', justifyContent: 'center', flexShrink: 0, marginTop: 1 }}>
              {checked && <Text style={{ color: '#000000', fontSize: 13, fontWeight: '700', lineHeight: 16 }}>✓</Text>}
            </View>
            <Text style={{ color: '#CCCCCC', fontSize: 14, lineHeight: 22, flex: 1 }}>
              I confirm that I am{' '}
              <Text style={{ color: '#FFFFFF', fontWeight: '700' }}>18 years of age or older</Text>
              {' '}and I agree to Obi's Terms of Service.
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={{ backgroundColor: checked ? accent : '#1A1A1A', paddingVertical: 16, alignItems: 'center', marginBottom: 10, borderWidth: 1, borderColor: checked ? accent : '#2A2A2A' }}
            onPress={() => { if (checked) { setChecked(false); onConfirm(); } }}
            activeOpacity={checked ? 0.8 : 1}
          >
            <Text style={{ color: checked ? '#FFFFFF' : '#333333', fontSize: 15, fontWeight: '700' }}>Continue</Text>
          </TouchableOpacity>
          <TouchableOpacity style={{ paddingVertical: 14, alignItems: 'center' }} onPress={() => { setChecked(false); onDeny(); }}>
            <Text style={{ color: '#444444', fontSize: 14 }}>I am under 18</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Modal>
  );
}

interface GateScreenProps {
  reason: 'obi_only' | 'followers' | null;
  username: string;
}

export function GateScreen({ reason, username }: GateScreenProps) {
  const { accent } = useAccent();
  const pathname = usePathname();
  const fadeIn  = useRef(new Animated.Value(0)).current;
  const slideUp = useRef(new Animated.Value(40)).current;
  const [showAgeGate, setShowAgeGate] = useState(false);

  useEffect(() => {
    Animated.parallel([
      Animated.timing(fadeIn, { toValue: 1, duration: 800, delay: 200, useNativeDriver: true }),
      Animated.timing(slideUp, { toValue: 0, duration: 700, delay: 200, useNativeDriver: true }),
    ]).start();
  }, []);

  const contextMessage = reason === 'obi_only'
    ? `This is an Obi Post, viewable by Obi members only. Sign in to view. Don't have an account? Sign up. It takes literally 27.62 seconds. (We timed it)`
    : `This post is only visible to @${username}'s followers. Sign in to see if you have access.`;

  return (
    <SafeAreaView style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
      <Container>
        <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 32 }}>
          <Animated.View style={{ opacity: fadeIn, transform: [{ translateY: slideUp }], alignItems: 'center', width: '100%' }}>
            <ObiLogo size={56} />
            <View style={{ height: 24 }} />
            <RotatingTagline />
            <View style={{ height: 32 }} />
            <View style={{ backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A', borderLeftWidth: 2, borderLeftColor: accent, padding: 14, width: '100%', marginBottom: 32 }}>
              <Text style={{ color: '#888888', fontSize: 13, lineHeight: 20, textAlign: 'center' }}>
                {contextMessage}
              </Text>
            </View>
            <View style={{ width: '100%', gap: 12 }}>
              <TouchableOpacity
                style={{ backgroundColor: accent, paddingVertical: 16, alignItems: 'center', width: '100%' }}
                onPress={() => setShowAgeGate(true)}
                activeOpacity={0.8}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '700' }}>Create Account</Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={{ backgroundColor: 'transparent', paddingVertical: 16, alignItems: 'center', width: '100%', borderWidth: 1, borderColor: '#2A2A2A' }}
                onPress={async () => { await AsyncStorage.setItem('obi_post_redirect', pathname); router.push('/(auth)/signin'); }}
                activeOpacity={0.8}
              >
                <Text style={{ color: '#FFFFFF', fontSize: 15, fontWeight: '600' }}>Sign In</Text>
              </TouchableOpacity>
            </View>
            <View style={{ height: 32 }} />
            <Text style={{ color: '#2A2A2A', fontSize: 11, textAlign: 'center', lineHeight: 17 }}>
              Obi is intended for adults 18 and older.
            </Text>
          </Animated.View>
        </View>
        <View style={{ paddingHorizontal: 32, paddingBottom: 24, alignItems: 'center', gap: 4 }}>
          <Text style={{ color: '#222222', fontSize: 11, textAlign: 'center' }}>
            By continuing you agree to our Terms of Service and Privacy Policy
          </Text>
          <Text style={{ color: '#1A1A1A', fontSize: 10 }}>obi.lat</Text>
        </View>
      </Container>
      <AgeGateModal
        visible={showAgeGate}
        onConfirm={async () => { setShowAgeGate(false); await AsyncStorage.setItem('obi_post_redirect', pathname); router.push('/(auth)/signup'); }}
        onDeny={() => setShowAgeGate(false)}
      />
    </SafeAreaView>
  );
}
