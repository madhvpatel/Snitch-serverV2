import React, { useEffect, useRef, useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput,
  KeyboardAvoidingView, Platform, ActivityIndicator, ScrollView,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

// Signup phone binding (Device Identity & Key Lifecycle v1, addendum
// 2026-07-15). A verified phone on the account is what makes a later reinstall
// re-enrollment continuity-of-person: the code goes to THIS number, not to
// whatever number a device presents. Shown right after signup; the phone field
// on the signup form arrives pre-filled via the route param.
export default function VerifyPhoneScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ phone?: string }>();
  const { user, phoneVerified, requestPhoneOtp, completePhoneVerification } = useAuth();
  // Fresh phone-primary accounts finish optional details (email, name) next;
  // accounts that already have an email skip straight to the app.
  const nextRoute = user?.email ? '/(tabs)' : '/finish-setup';
  const [step, setStep] = useState<'phone' | 'code'>('phone');
  const [phone, setPhone] = useState(typeof params.phone === 'string' ? params.phone : '');
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const autoSentRef = useRef(false);

  const sendCode = async (targetPhone: string) => {
    setError(null);
    if (!/^\+[1-9]\d{6,14}$/.test(targetPhone.trim())) {
      setError('Enter your phone in international format, e.g. +919812345678.');
      return;
    }
    setLoading(true);
    try {
      await requestPhoneOtp(targetPhone.trim());
      setStep('code');
    } catch (e: any) {
      setError(e?.message || 'Could not send the code. Try again.');
    } finally {
      setLoading(false);
    }
  };

  // Arriving from signup with the phone already entered → send immediately.
  useEffect(() => {
    if (!autoSentRef.current && phone && /^\+[1-9]\d{6,14}$/.test(phone.trim())) {
      autoSentRef.current = true;
      void sendCode(phone);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (phoneVerified) {
    return (
      <SafeAreaView style={styles.container} testID="verify-phone-screen">
        <View style={styles.centered}>
          <Ionicons name="checkmark-circle" size={48} color={COLORS.status.success} />
          <Text style={styles.doneText}>Phone verified.</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => router.replace('/(tabs)')} testID="verify-phone-done-btn">
            <Text style={styles.primaryText}>CONTINUE</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const handleVerify = async () => {
    setError(null);
    if (!code.trim()) {
      setError('Enter the code you received.');
      return;
    }
    setLoading(true);
    try {
      await completePhoneVerification(phone.trim(), code.trim());
      router.replace(nextRoute);
    } catch (e: any) {
      setError(e?.message || 'That code was not accepted. Try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} testID="verify-phone-screen">
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.iconWrap}>
            <Ionicons name="call-outline" size={40} color={COLORS.accent.primary} />
          </View>
          <Text style={styles.title}>VERIFY YOUR PHONE</Text>
          <Text style={styles.subtitle}>
            Your number protects your account: if you ever reinstall the app, the security code goes to this
            phone and nowhere else. It is never shown to venues.
          </Text>

          {error && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={COLORS.status.error} />
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          {step === 'phone' ? (
            <>
              <View style={styles.inputWrap}>
                <Text style={styles.label}>PHONE NUMBER</Text>
                <TextInput
                  style={styles.input}
                  placeholder="+91 98123 45678"
                  placeholderTextColor={COLORS.text.tertiary}
                  value={phone}
                  onChangeText={setPhone}
                  keyboardType="phone-pad"
                  autoComplete="tel"
                  testID="verify-phone-input"
                />
              </View>
              <TouchableOpacity style={styles.primaryBtn} onPress={() => sendCode(phone)} disabled={loading} testID="verify-phone-send-btn">
                {loading ? <ActivityIndicator color={COLORS.text.inverse} /> : <Text style={styles.primaryText}>SEND CODE</Text>}
              </TouchableOpacity>
            </>
          ) : (
            <>
              <View style={styles.inputWrap}>
                <Text style={styles.label}>VERIFICATION CODE</Text>
                <TextInput
                  style={[styles.input, styles.codeInput]}
                  placeholder="______"
                  placeholderTextColor={COLORS.text.tertiary}
                  value={code}
                  onChangeText={setCode}
                  keyboardType="number-pad"
                  maxLength={8}
                  testID="verify-phone-code-input"
                />
                <Text style={styles.sentTo}>Sent to {phone.trim()}</Text>
              </View>
              <TouchableOpacity style={styles.primaryBtn} onPress={handleVerify} disabled={loading} testID="verify-phone-verify-btn">
                {loading ? <ActivityIndicator color={COLORS.text.inverse} /> : <Text style={styles.primaryText}>VERIFY</Text>}
              </TouchableOpacity>
              <TouchableOpacity style={styles.linkBtn} onPress={() => { setStep('phone'); setCode(''); setError(null); }} testID="verify-phone-change-btn">
                <Text style={styles.linkText}>Use a different number</Text>
              </TouchableOpacity>
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  flex: { flex: 1 },
  scroll: { padding: SIZES.lg, paddingTop: SIZES.xxl },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: SIZES.md, padding: SIZES.lg },
  doneText: { color: COLORS.text.primary, fontSize: FONT_SIZES.base },
  iconWrap: { alignItems: 'center', marginBottom: SIZES.md },
  title: { fontSize: FONT_SIZES.xl, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 2, textAlign: 'center' },
  subtitle: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, lineHeight: 21, textAlign: 'center', marginTop: SIZES.sm, marginBottom: SIZES.lg },
  errorBox: {
    flexDirection: 'row', gap: 10, alignItems: 'center',
    backgroundColor: COLORS.status.error + '14', borderRadius: RADIUS.md,
    borderWidth: 1, borderColor: COLORS.status.error + '33', padding: SIZES.md, marginBottom: SIZES.md,
  },
  errorText: { flex: 1, color: COLORS.text.primary, fontSize: FONT_SIZES.sm, lineHeight: 19 },
  inputWrap: { marginBottom: SIZES.md },
  label: { fontSize: FONT_SIZES.xs, fontWeight: '600', color: COLORS.text.secondary, letterSpacing: 2, marginBottom: SIZES.sm },
  input: {
    backgroundColor: '#09090B', borderRadius: RADIUS.md, borderWidth: 1, borderColor: COLORS.border,
    color: COLORS.text.primary, padding: SIZES.md, fontSize: FONT_SIZES.base, height: 56,
  },
  codeInput: { fontSize: FONT_SIZES.xxl, letterSpacing: 8, textAlign: 'center' },
  sentTo: { color: COLORS.text.tertiary, fontSize: FONT_SIZES.xs, marginTop: SIZES.sm, textAlign: 'center' },
  primaryBtn: {
    backgroundColor: COLORS.accent.primary, borderRadius: RADIUS.md, height: 56,
    justifyContent: 'center', alignItems: 'center', marginTop: SIZES.sm,
  },
  primaryText: { fontSize: FONT_SIZES.base, fontWeight: '800', color: COLORS.text.inverse, letterSpacing: 1 },
  linkBtn: { alignItems: 'center', paddingVertical: SIZES.md },
  linkText: { color: COLORS.accent.primary, fontSize: FONT_SIZES.sm, fontWeight: '600' },
});
