import { useState, useEffect, useRef } from 'react';
import { View, TouchableOpacity, Modal, Animated, ActivityIndicator, ScrollView } from 'react-native';
import { Text } from '@/components/translatable-text';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAccent } from '@/contexts/accent-context';
import { useAuthStore } from '@/stores/auth';
import { API_URL } from '@/config';
import { RecoveryKeyInput } from '@/components/recovery-key-input';

interface PinModalProps {
  visible: boolean;
  onSuccess: () => void;
  onCancel: () => void;
}

export function PinModal({ visible, onSuccess, onCancel }: PinModalProps) {
  const { accent } = useAccent();
  const { user } = useAuthStore();
  const [view, setView] = useState<'pin' | 'recovery' | 'newPin'>('pin');
  const [digits, setDigits] = useState('');
  const [error, setError] = useState('');
  const [recoveryKey, setRecoveryKey] = useState('');
  const [recoveryLoading, setRecoveryLoading] = useState(false);
  const [recoveryError, setRecoveryError] = useState('');
  const [newPin, setNewPin] = useState('');
  const [newPinConfirm, setNewPinConfirm] = useState('');
  const [newPinStep, setNewPinStep] = useState<'enter' | 'confirm'>('enter');
  const [newPinError, setNewPinError] = useState('');
  const shakeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      setView('pin');
      setDigits('');
      setError('');
      setRecoveryKey('');
      setRecoveryError('');
      setNewPin('');
      setNewPinConfirm('');
      setNewPinStep('enter');
      setNewPinError('');
    }
  }, [visible]);

  const shake = () => {
    Animated.sequence([
      Animated.timing(shakeAnim, { toValue: 12, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: -12, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: 8, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: -8, duration: 60, useNativeDriver: true }),
      Animated.timing(shakeAnim, { toValue: 0, duration: 60, useNativeDriver: true }),
    ]).start();
  };

  const handleDigit = async (d: string) => {
    if (digits.length >= 3) return;
    const next = digits + d;
    setDigits(next);
    setError('');
    if (next.length === 3) {
      const stored = await AsyncStorage.getItem('obi_pin_code');
      if (next === stored) {
        onSuccess();
      } else {
        shake();
        setError('Incorrect PIN');
        setTimeout(() => setDigits(''), 600);
      }
    }
  };

  const handleBackspace = () => {
    setDigits(prev => prev.slice(0, -1));
    setError('');
  };

  const handleRecoverySubmit = async () => {
    if (!recoveryKey.trim()) return;
    setRecoveryLoading(true);
    setRecoveryError('');
    try {
      const email = user?.email || user?.obiEmail;
      const res = await fetch(`${API_URL}/api/auth/verify-recovery-key`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, recoveryKey: recoveryKey.trim() }),
      });
      const data = await res.json();
      if (res.ok && data.valid) {
        setView('newPin');
        setNewPin('');
        setNewPinConfirm('');
        setNewPinStep('enter');
        setNewPinError('');
      } else {
        shake();
        setRecoveryError('Recovery key does not match');
      }
    } catch {
      setRecoveryError('Connection error');
    } finally {
      setRecoveryLoading(false);
    }
  };

  const handleNewPinDigit = async (d: string) => {
    if (newPinStep === 'enter') {
      if (newPin.length >= 3) return;
      const next = newPin + d;
      setNewPin(next);
      setNewPinError('');
      if (next.length === 3) setTimeout(() => setNewPinStep('confirm'), 300);
    } else {
      if (newPinConfirm.length >= 3) return;
      const next = newPinConfirm + d;
      setNewPinConfirm(next);
      setNewPinError('');
      if (next.length === 3) {
        if (next === newPin) {
          await AsyncStorage.setItem('obi_pin_code', next);
          await AsyncStorage.setItem('obi_pin_enabled', 'true');
          onSuccess();
        } else {
          shake();
          setNewPinError('PINs do not match — try again');
          setTimeout(() => { setNewPinConfirm(''); setNewPinStep('enter'); setNewPin(''); }, 600);
        }
      }
    }
  };

  const handleNewPinBackspace = () => {
    setNewPinError('');
    if (newPinStep === 'enter') setNewPin(prev => prev.slice(0, -1));
    else setNewPinConfirm(prev => prev.slice(0, -1));
  };

  const renderDots = (count: number) => (
    <View style={{ flexDirection: 'row', gap: 20, justifyContent: 'center', marginBottom: 24 }}>
      {[0, 1, 2].map(i => (
        <View key={i} style={{
          width: 16, height: 16,
          backgroundColor: i < count ? '#FFFFFF' : 'transparent',
          borderWidth: 1, borderColor: i < count ? '#FFFFFF' : '#444444',
        }} />
      ))}
    </View>
  );

  const renderNumpad = (onDigit: (d: string) => void, onBack: () => void) => (
    <View style={{ gap: 12 }}>
      {[['1','2','3'],['4','5','6'],['7','8','9'],['','0','⌫']].map((row, ri) => (
        <View key={ri} style={{ flexDirection: 'row', gap: 12, justifyContent: 'center' }}>
          {row.map((key, ki) =>
            key === '' ? (
              <View key={ki} style={{ width: 80, height: 80 }} />
            ) : key === '⌫' ? (
              <TouchableOpacity key={ki} style={{ width: 80, height: 80, alignItems: 'center', justifyContent: 'center', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A' }} onPress={onBack}>
                <Text style={{ color: '#FFFFFF', fontSize: 22 }}>⌫</Text>
              </TouchableOpacity>
            ) : (
              <TouchableOpacity key={ki} style={{ width: 80, height: 80, alignItems: 'center', justifyContent: 'center', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A' }} onPress={() => onDigit(key)}>
                <Text style={{ color: '#FFFFFF', fontSize: 26, fontWeight: '600' }}>{key}</Text>
              </TouchableOpacity>
            )
          )}
        </View>
      ))}
    </View>
  );

  return (
    <Modal visible={visible} transparent animationType="fade" onRequestClose={onCancel}>
      <View style={{ flex: 1, backgroundColor: '#0A0A0A' }}>
        <ScrollView contentContainerStyle={{ flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 32 }} keyboardShouldPersistTaps="handled">

          {view === 'pin' && (
            <>
              <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700', marginBottom: 8, textAlign: 'center' }}>Messages PIN</Text>
              <Text style={{ color: '#444444', fontSize: 14, marginBottom: 48, textAlign: 'center' }}>Enter your 3-digit PIN to access Messages</Text>
              <Animated.View style={{ transform: [{ translateX: shakeAnim }] }}>
                {renderDots(digits.length)}
              </Animated.View>
              <View style={{ height: 20, marginBottom: 12 }}>
                {error ? <Text style={{ color: '#f87171', fontSize: 13, textAlign: 'center' }}>{error}</Text> : null}
              </View>
              {renderNumpad(handleDigit, handleBackspace)}
              <TouchableOpacity style={{ marginTop: 36 }} onPress={() => { setView('recovery'); setDigits(''); setError(''); }}>
                <Text style={{ color: '#555555', fontSize: 14 }}>Forgot PIN?</Text>
              </TouchableOpacity>
              <TouchableOpacity style={{ marginTop: 16 }} onPress={onCancel}>
                <Text style={{ color: '#333333', fontSize: 14 }}>Cancel</Text>
              </TouchableOpacity>
            </>
          )}

          {view === 'recovery' && (
            <View style={{ width: '100%' }}>
              <TouchableOpacity style={{ marginBottom: 24 }} onPress={() => { setView('pin'); setRecoveryError(''); setRecoveryKey(''); }}>
                <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
              </TouchableOpacity>
              <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700', marginBottom: 8 }}>Recover PIN</Text>
              <Text style={{ color: '#444444', fontSize: 14, marginBottom: 32, lineHeight: 20 }}>Enter your account Recovery Key to reset your PIN.</Text>
              <View style={{ gap: 6, marginBottom: 16 }}>
                <Text style={{ color: '#555555', fontSize: 11, textTransform: 'uppercase', letterSpacing: 0.8 }}>Recovery Key</Text>
                <RecoveryKeyInput value={recoveryKey} onChange={v => { setRecoveryKey(v); setRecoveryError(''); }} />
              </View>
              {recoveryError ? <Text style={{ color: '#f87171', fontSize: 13, marginBottom: 12 }}>{recoveryError}</Text> : null}
              <TouchableOpacity
                style={{ backgroundColor: accent, paddingVertical: 14, alignItems: 'center', marginTop: 8 }}
                onPress={handleRecoverySubmit}
                disabled={recoveryLoading}
              >
                {recoveryLoading
                  ? <ActivityIndicator color="#FFFFFF" size="small" />
                  : <Text style={{ color: '#FFFFFF', fontWeight: '700', fontSize: 14 }}>Verify & Reset PIN</Text>
                }
              </TouchableOpacity>
            </View>
          )}

          {view === 'newPin' && (
            <>
              <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700', marginBottom: 8, textAlign: 'center' }}>
                {newPinStep === 'enter' ? 'Set New PIN' : 'Confirm PIN'}
              </Text>
              <Text style={{ color: '#444444', fontSize: 14, marginBottom: 48, textAlign: 'center' }}>
                {newPinStep === 'enter' ? 'Choose a new 3-digit PIN' : 'Enter your new PIN again to confirm'}
              </Text>
              <Animated.View style={{ transform: [{ translateX: shakeAnim }] }}>
                {renderDots(newPinStep === 'enter' ? newPin.length : newPinConfirm.length)}
              </Animated.View>
              <View style={{ height: 20, marginBottom: 12 }}>
                {newPinError ? <Text style={{ color: '#f87171', fontSize: 13, textAlign: 'center' }}>{newPinError}</Text> : null}
              </View>
              {renderNumpad(handleNewPinDigit, handleNewPinBackspace)}
            </>
          )}

        </ScrollView>
      </View>
    </Modal>
  );
}
