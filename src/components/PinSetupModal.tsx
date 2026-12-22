import { useState, useEffect, useRef } from 'react';
import { View, TouchableOpacity, Modal, Animated } from 'react-native';
import { Text } from '@/components/translatable-text';
import AsyncStorage from '@react-native-async-storage/async-storage';

interface PinSetupModalProps {
  visible: boolean;
  mode: 'setup' | 'change' | 'disable';
  onSuccess: () => void;
  onCancel: () => void;
}

export function PinSetupModal({ visible, mode, onSuccess, onCancel }: PinSetupModalProps) {
  type Step = 'verify_current' | 'enter_new' | 'confirm_new';
  const [step, setStep] = useState<Step>(mode === 'setup' ? 'enter_new' : 'verify_current');
  const [current, setCurrent] = useState('');
  const [newPin, setNewPin] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState('');
  const shakeAnim = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (visible) {
      setStep(mode === 'setup' ? 'enter_new' : 'verify_current');
      setCurrent('');
      setNewPin('');
      setConfirm('');
      setError('');
    }
  }, [visible, mode]);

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
    setError('');
    if (step === 'verify_current') {
      if (current.length >= 3) return;
      const next = current + d;
      setCurrent(next);
      if (next.length === 3) {
        const stored = await AsyncStorage.getItem('obi_pin_code');
        if (next === stored) {
          if (mode === 'disable') {
            await AsyncStorage.setItem('obi_pin_enabled', 'false');
            await AsyncStorage.removeItem('obi_pin_code');
            onSuccess();
          } else {
            setStep('enter_new');
            setCurrent('');
          }
        } else {
          shake();
          setError('Incorrect PIN');
          setTimeout(() => setCurrent(''), 600);
        }
      }
    } else if (step === 'enter_new') {
      if (newPin.length >= 3) return;
      const next = newPin + d;
      setNewPin(next);
      if (next.length === 3) setTimeout(() => setStep('confirm_new'), 300);
    } else {
      if (confirm.length >= 3) return;
      const next = confirm + d;
      setConfirm(next);
      if (next.length === 3) {
        if (next === newPin) {
          await AsyncStorage.setItem('obi_pin_code', next);
          await AsyncStorage.setItem('obi_pin_enabled', 'true');
          onSuccess();
        } else {
          shake();
          setError('PINs do not match — try again');
          setTimeout(() => { setConfirm(''); setNewPin(''); setStep('enter_new'); }, 600);
        }
      }
    }
  };

  const handleBackspace = () => {
    setError('');
    if (step === 'verify_current') setCurrent(prev => prev.slice(0, -1));
    else if (step === 'enter_new') setNewPin(prev => prev.slice(0, -1));
    else setConfirm(prev => prev.slice(0, -1));
  };

  const activeDigits = step === 'verify_current' ? current : step === 'enter_new' ? newPin : confirm;

  const title =
    step === 'verify_current' ? (mode === 'disable' ? 'Enter PIN to Disable' : 'Enter Current PIN') :
    step === 'enter_new' ? (mode === 'setup' ? 'Set PIN' : 'New PIN') : 'Confirm PIN';

  const subtitle =
    step === 'verify_current' ? (mode === 'disable' ? 'Enter your PIN to disable PIN lock' : 'Enter your current PIN to continue') :
    step === 'enter_new' ? 'Choose a 3-digit PIN for Messages' : 'Enter your new PIN again to confirm';

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onCancel}>
      <View style={{ flex: 1, backgroundColor: '#0A0A0A', alignItems: 'center', justifyContent: 'center', padding: 32 }}>
        <TouchableOpacity style={{ position: 'absolute', top: 64, left: 24 }} onPress={onCancel}>
          <Text style={{ color: '#FFFFFF', fontSize: 20 }}>←</Text>
        </TouchableOpacity>
        <Text style={{ color: '#FFFFFF', fontSize: 22, fontWeight: '700', marginBottom: 8, textAlign: 'center' }}>{title}</Text>
        <Text style={{ color: '#444444', fontSize: 14, marginBottom: 48, textAlign: 'center' }}>{subtitle}</Text>
        <Animated.View style={{ transform: [{ translateX: shakeAnim }] }}>
          <View style={{ flexDirection: 'row', gap: 20, justifyContent: 'center', marginBottom: 24 }}>
            {[0, 1, 2].map(i => (
              <View key={i} style={{
                width: 16, height: 16,
                backgroundColor: i < activeDigits.length ? '#FFFFFF' : 'transparent',
                borderWidth: 1, borderColor: i < activeDigits.length ? '#FFFFFF' : '#444444',
              }} />
            ))}
          </View>
        </Animated.View>
        <View style={{ height: 20, marginBottom: 12 }}>
          {error ? <Text style={{ color: '#f87171', fontSize: 13, textAlign: 'center' }}>{error}</Text> : null}
        </View>
        <View style={{ gap: 12 }}>
          {[['1','2','3'],['4','5','6'],['7','8','9'],['','0','⌫']].map((row, ri) => (
            <View key={ri} style={{ flexDirection: 'row', gap: 12, justifyContent: 'center' }}>
              {row.map((key, ki) =>
                key === '' ? (
                  <View key={ki} style={{ width: 80, height: 80 }} />
                ) : key === '⌫' ? (
                  <TouchableOpacity key={ki} style={{ width: 80, height: 80, alignItems: 'center', justifyContent: 'center', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A' }} onPress={handleBackspace}>
                    <Text style={{ color: '#FFFFFF', fontSize: 22 }}>⌫</Text>
                  </TouchableOpacity>
                ) : (
                  <TouchableOpacity key={ki} style={{ width: 80, height: 80, alignItems: 'center', justifyContent: 'center', backgroundColor: '#141414', borderWidth: 1, borderColor: '#2A2A2A' }} onPress={() => handleDigit(key)}>
                    <Text style={{ color: '#FFFFFF', fontSize: 26, fontWeight: '600' }}>{key}</Text>
                  </TouchableOpacity>
                )
              )}
            </View>
          ))}
        </View>
      </View>
    </Modal>
  );
}
