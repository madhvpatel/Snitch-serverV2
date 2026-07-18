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

// "Finish account setup" — the post-signup step where OPTIONAL contact details
// live now that the phone is the account identifier. Everything here is
// skippable; skipping never blocks capturing.
export default function FinishSetupScreen() {
  const router = useRouter();
  const { user, completeAccountSetup } = useAuth();
  const [email, setEmail] = useState(user?.email || '');
  const [displayName, setDisplayName] = useState(user?.display_name || '');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleSave = async () => {
    setError(null);
    const trimmedEmail = email.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      setError('That email does not look right — or leave it empty and skip.');
      return;
    }
    setLoading(true);
    try {
      await completeAccountSetup({
        email: trimmedEmail || undefined,
        displayName: displayName.trim() || undefined,
      });
      router.replace('/(tabs)');
    } catch (e: any) {
      setError(e?.message === 'Email already registered'
        ? 'That email is on another account — use a different one, or skip.'
        : e?.message || 'Could not save. Try again or skip for now.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} testID="finish-setup-screen">
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
          <View style={styles.iconWrap}>
            <Ionicons name="person-circle-outline" size={40} color={COLORS.accent.primary} />
          </View>
          <Text style={styles.title}>FINISH YOUR ACCOUNT</Text>
          <Text style={styles.subtitle}>
            Your phone number is your account. These are optional — an email helps with reward receipts and
            account recovery, and you can add both later from your profile.
          </Text>

          {error && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={COLORS.status.error} />
              <Text style={styles.errorText}>{error}</Text>
            </View>
          )}

          <View style={styles.inputWrap}>
            <Text style={styles.label}>DISPLAY NAME</Text>
            <TextInput
              style={styles.input}
              placeholder="Your name"
              placeholderTextColor={COLORS.text.tertiary}
              value={displayName}
              onChangeText={setDisplayName}
              autoCapitalize="words"
              testID="finish-setup-name-input"
            />
          </View>

          <View style={styles.inputWrap}>
            <Text style={styles.label}>EMAIL (OPTIONAL)</Text>
            <TextInput
              style={styles.input}
              placeholder="you@email.com"
              placeholderTextColor={COLORS.text.tertiary}
              value={email}
              onChangeText={setEmail}
              keyboardType="email-address"
              autoCapitalize="none"
              autoComplete="email"
              testID="finish-setup-email-input"
            />
          </View>

          <TouchableOpacity style={styles.primaryBtn} onPress={handleSave} disabled={loading} testID="finish-setup-save-btn">
            {loading ? <ActivityIndicator color={COLORS.text.inverse} /> : <Text style={styles.primaryText}>SAVE & CONTINUE</Text>}
          </TouchableOpacity>
          <TouchableOpacity style={styles.linkBtn} onPress={() => router.replace('/(tabs)')} testID="finish-setup-skip-btn">
            <Text style={styles.linkText}>Skip for now</Text>
          </TouchableOpacity>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  flex: { flex: 1 },
  scroll: { padding: SIZES.lg, paddingTop: SIZES.xxl },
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
  primaryBtn: {
    backgroundColor: COLORS.accent.primary, borderRadius: RADIUS.md, height: 56,
    justifyContent: 'center', alignItems: 'center', marginTop: SIZES.sm,
  },
  primaryText: { fontSize: FONT_SIZES.base, fontWeight: '800', color: COLORS.text.inverse, letterSpacing: 1 },
  linkBtn: { alignItems: 'center', paddingVertical: SIZES.md },
  linkText: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, fontWeight: '600' },
});
