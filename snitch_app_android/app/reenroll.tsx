import React, { useState } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput,
  KeyboardAvoidingView, Platform, ActivityIndicator, ScrollView,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

// Reinstall re-enrollment (Device Identity & Key Lifecycle v1 §5). The device
// generated a fresh signing key after a reinstall; the server parked it pending
// an OTP-gated confirmation. The user verifies a phone code to activate it —
// captures are blocked until then.
export default function ReenrollScreen() {
  const router = useRouter();
  const { pendingReenroll, enrollmentState, requestReenrollOtp, completeReenrollment } = useAuth();
  // Continuity-of-person: when the account already has a verified number, the
  // code goes there — no phone entry, just "send to +91••••78".
  const phoneOnFile = Boolean(pendingReenroll?.phoneOnFile);
  const [step, setStep] = useState<'phone' | 'code'>(phoneOnFile ? 'code' : 'phone');
  const [phone, setPhone] = useState('');
  const [sentMasked, setSentMasked] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Nothing to re-enroll (already handled / navigated here directly) → go home.
  if (!pendingReenroll || enrollmentState === 'enrolled') {
    return (
      <SafeAreaView style={styles.container} testID="reenroll-screen">
        <View style={styles.centered}>
          <Ionicons name="checkmark-circle" size={48} color={COLORS.status.success} />
          <Text style={styles.doneText}>This device is enrolled.</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={() => router.replace('/(tabs)')} testID="reenroll-done-home-btn">
            <Text style={styles.primaryText}>CONTINUE</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  const handleSendCode = async () => {
    setError(null);
    if (!phoneOnFile && !/^\+[1-9]\d{6,14}$/.test(phone.trim())) {
      setError('Enter your phone in international format, e.g. +919812345678.');
      return;
    }
    setLoading(true);
    try {
      // With a number on file the server ignores/forbids other numbers.
      const res = await requestReenrollOtp(phoneOnFile ? null : phone.trim());
      setSentMasked(res.phoneMasked || pendingReenroll?.phoneMasked || null);
      setStep('code');
    } catch (e: any) {
      setError(e?.message || 'Could not send the code. Try again.');
    } finally {
      setLoading(false);
    }
  };

  const handleVerify = async () => {
    setError(null);
    if (!code.trim()) {
      setError('Enter the code you received.');
      return;
    }
    setLoading(true);
    try {
      await completeReenrollment(phoneOnFile ? null : phone.trim(), code.trim());
      router.replace('/(tabs)');
    } catch (e: any) {
      setError(e?.message || 'That code was not accepted. Try again.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} testID="reenroll-screen">
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.iconWrap}>
            <Ionicons name="shield-checkmark-outline" size={40} color={COLORS.accent.primary} />
          </View>
          <Text style={styles.title}>VERIFY THIS DEVICE</Text>
          <Text style={styles.subtitle}>
            This app was reinstalled, so it created a new security key. Verify a phone code to link it to your
            account. Your captures stay locked until this is done — old evidence is never affected.
          </Text>

          {error && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={COLORS.status.error} />
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          {step === 'phone' && !phoneOnFile ? (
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
                  testID="reenroll-phone-input"
                />
              </View>
              <TouchableOpacity style={styles.primaryBtn} onPress={handleSendCode} disabled={loading} testID="reenroll-send-code-btn">
                {loading ? <ActivityIndicator color={COLORS.text.inverse} /> : <Text style={styles.primaryText}>SEND CODE</Text>}
              </TouchableOpacity>
            </>
          ) : phoneOnFile && !sentMasked ? (
            // Verified number on file: the code can only go there.
            <TouchableOpacity style={styles.primaryBtn} onPress={handleSendCode} disabled={loading} testID="reenroll-send-code-btn">
              {loading
                ? <ActivityIndicator color={COLORS.text.inverse} />
                : <Text style={styles.primaryText}>SEND CODE TO {pendingReenroll?.phoneMasked || 'YOUR PHONE'}</Text>}
            </TouchableOpacity>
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
                  testID="reenroll-code-input"
                />
                <Text style={styles.sentTo}>Sent to {sentMasked || phone.trim()}</Text>
              </View>
              <TouchableOpacity style={styles.primaryBtn} onPress={handleVerify} disabled={loading} testID="reenroll-verify-btn">
                {loading ? <ActivityIndicator color={COLORS.text.inverse} /> : <Text style={styles.primaryText}>VERIFY & UNLOCK</Text>}
              </TouchableOpacity>
              {!phoneOnFile && (
                <TouchableOpacity style={styles.linkBtn} onPress={() => { setStep('phone'); setCode(''); setError(null); }} testID="reenroll-change-phone-btn">
                  <Text style={styles.linkText}>Use a different number</Text>
                </TouchableOpacity>
              )}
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
