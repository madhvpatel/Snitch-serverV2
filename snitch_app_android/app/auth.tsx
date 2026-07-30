import React, { useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, TextInput, KeyboardAvoidingView, Platform, ScrollView, ActivityIndicator, Alert } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../src/context/AuthContext';
import { api, getMobileBackendHint, MOBILE_BACKEND_URL } from '../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function AuthScreen() {
  const router = useRouter();
  const { login, signup } = useAuth();
  const [mode, setMode] = useState<'login' | 'signup'>('signup');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [phone, setPhone] = useState('');
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const backendHint = getMobileBackendHint();

  // Recovery affordance: setBackendUrl persists to AsyncStorage and takes
  // precedence over the build-time EXPO_PUBLIC_BACKEND_URL on every launch
  // (api.ts init()). If that stored override ever points at a dead/unreachable
  // URL (a stale tunnel, a decommissioned host), every request fails —
  // including sign-in — and Profile (the only other place to fix it) is
  // gated behind a successful login, so there was no way out without
  // reinstalling the app. Expose the same fix here, pre-auth.
  const [showServerSettings, setShowServerSettings] = useState(false);
  const [serverUrlInput, setServerUrlInput] = useState(api.getBackendUrl());
  const [serverUrlSaved, setServerUrlSaved] = useState(api.getBackendUrl());

  const handleSaveBackendUrl = async () => {
    await api.setBackendUrl(serverUrlInput);
    const effective = api.getBackendUrl();
    setServerUrlSaved(effective);
    setServerUrlInput(effective);
    setAuthError(null);
    Alert.alert('Server updated', `Now using:\n${effective}\n\nTakes effect immediately — no restart needed.`);
  };

  const handleResetBackendUrl = async () => {
    await api.setBackendUrl(null);
    const effective = api.getBackendUrl();
    setServerUrlSaved(effective);
    setServerUrlInput(effective);
    setAuthError(null);
    Alert.alert('Server reset', `Back to the build default:\n${effective || '(not set)'}`);
  };

  const handleSubmit = async () => {
    setAuthError(null);
    if (password.length < 6) {
      setAuthError('Password must be at least 6 characters.');
      return;
    }
    // Phone-primary identity: signup is by phone; email (optional) is added in
    // the finish-setup step afterwards. Login accepts phone or a legacy email.
    if (mode === 'signup' && !/^\+[1-9]\d{6,14}$/.test(phone.trim())) {
      setAuthError('Enter your phone in international format, e.g. +919812345678. A code will be sent to verify it.');
      return;
    }
    if (mode === 'login' && !email.trim()) {
      setAuthError('Enter your phone number (or the email on older accounts).');
      return;
    }
    setLoading(true);
    try {
      if (mode === 'signup') {
        await signup(phone.trim(), password, displayName.trim() || undefined);
        // The verify screen auto-sends the code to the signup number.
        router.replace({ pathname: '/verify-phone', params: { phone: phone.trim() } });
        return;
      }
      const { phoneVerified } = await login(email.trim(), password);
      // Legacy accounts (or interrupted signups) verify their phone on next login.
      router.replace(phoneVerified ? '/(tabs)' : '/verify-phone');
    } catch (e: any) {
      const message = e?.message || 'Authentication failed';
      if (message === 'Phone already registered' || message === 'Email already registered') {
        setAuthError('That number already has an account. Switch to Sign In.');
      } else if (message === 'Invalid credentials') {
        setAuthError('Phone/email or password is incorrect.');
      } else {
        setAuthError(message);
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <SafeAreaView style={styles.container} testID="auth-screen">
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.flex}>
        <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
          <View style={styles.header}>
            <Text style={styles.brand}>SNITCH</Text>
            <Text style={styles.brandSub}>CAPTURE</Text>
          </View>

          {__DEV__ && (
            <TouchableOpacity
              style={styles.serverToggle}
              onPress={() => setShowServerSettings((v) => !v)}
              testID="toggle-server-settings"
            >
              <Ionicons name="server-outline" size={14} color={COLORS.text.tertiary} />
              <Text style={styles.serverToggleText} numberOfLines={1}>
                {serverUrlSaved || 'Server not set'}
              </Text>
              <Ionicons name={showServerSettings ? 'chevron-up' : 'chevron-down'} size={14} color={COLORS.text.tertiary} />
            </TouchableOpacity>
          )}

          {__DEV__ && showServerSettings && (
            <View style={styles.serverPanel}>
              <Text style={styles.serverPanelLabel}>BACKEND URL</Text>
              <TextInput
                style={styles.serverInput}
                value={serverUrlInput}
                onChangeText={setServerUrlInput}
                placeholder="http://192.168.x.x:3001"
                placeholderTextColor={COLORS.text.tertiary}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                testID="auth-backend-url-input"
              />
              <View style={styles.serverPanelRow}>
                <TouchableOpacity style={styles.serverSaveBtn} onPress={handleSaveBackendUrl} testID="auth-save-backend-url-btn">
                  <Text style={styles.serverSaveText}>SAVE & USE</Text>
                </TouchableOpacity>
                <TouchableOpacity style={styles.serverResetBtn} onPress={handleResetBackendUrl} testID="auth-reset-backend-url-btn">
                  <Text style={styles.serverResetText}>RESET TO DEFAULT</Text>
                </TouchableOpacity>
              </View>
            </View>
          )}

          {backendHint && (
            <View style={styles.warningBox}>
              <Ionicons name="warning" size={18} color={COLORS.status.warning} />
              <View style={styles.warningCopy}>
                <Text style={styles.warningTitle}>Backend Connection Needs Attention</Text>
                <Text style={styles.warningText}>{backendHint}</Text>
                <Text style={styles.warningMeta}>
                  Current backend: {MOBILE_BACKEND_URL || 'not set'}
                </Text>
              </View>
            </View>
          )}

          <View style={styles.toggle}>
            <TouchableOpacity
              style={[styles.toggleBtn, mode === 'signup' && styles.toggleActive]}
              onPress={() => {
                setMode('signup');
                setAuthError(null);
              }}
              testID="toggle-signup"
            >
              <Text style={[styles.toggleText, mode === 'signup' && styles.toggleTextActive]}>SIGN UP</Text>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.toggleBtn, mode === 'login' && styles.toggleActive]}
              onPress={() => {
                setMode('login');
                setAuthError(null);
              }}
              testID="toggle-login"
            >
              <Text style={[styles.toggleText, mode === 'login' && styles.toggleTextActive]}>SIGN IN</Text>
            </TouchableOpacity>
          </View>

          {authError && (
            <View style={styles.errorBox}>
              <Ionicons name="alert-circle" size={18} color={COLORS.status.error} />
              <View style={styles.errorCopy}>
                <Text style={styles.errorTitle}>Authentication failed</Text>
                <Text style={styles.errorText}>{authError}</Text>
                {authError.includes('already has an account') && mode === 'signup' && (
                  <TouchableOpacity onPress={() => setMode('login')} testID="switch-to-login-btn">
                    <Text style={styles.errorAction}>Switch to Sign In</Text>
                  </TouchableOpacity>
                )}
              </View>
            </View>
          )}

          {mode === 'signup' && (
            <View style={styles.inputWrap}>
              <Text style={styles.label}>DISPLAY NAME</Text>
              <TextInput
                style={styles.input}
                placeholder="Your name"
                placeholderTextColor={COLORS.text.tertiary}
                value={displayName}
                onChangeText={setDisplayName}
                autoCapitalize="words"
                testID="input-display-name"
              />
            </View>
          )}

          {mode === 'signup' && (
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
                testID="input-phone"
              />
              <Text style={styles.fieldHint}>
                Your number is your account ID. We&apos;ll text a code to verify it; email is optional and can be added later.
              </Text>
            </View>
          )}

          {mode === 'login' && (
            <View style={styles.inputWrap}>
              <Text style={styles.label}>PHONE OR EMAIL</Text>
              <TextInput
                style={styles.input}
                placeholder="+91 98123 45678"
                placeholderTextColor={COLORS.text.tertiary}
                value={email}
                onChangeText={setEmail}
                keyboardType="email-address"
                autoCapitalize="none"
                autoComplete="username"
                testID="input-email"
              />
              <Text style={styles.fieldHint}>Your phone number — or the email on older accounts.</Text>
            </View>
          )}

          <View style={styles.inputWrap}>
            <Text style={styles.label}>PASSWORD</Text>
            <View style={styles.passwordRow}>
              <TextInput
                style={styles.passwordInput}
                placeholder="Min 6 characters"
                placeholderTextColor={COLORS.text.tertiary}
                value={password}
                onChangeText={setPassword}
                secureTextEntry={!showPassword}
                autoCapitalize="none"
                testID="input-password"
              />
              <TouchableOpacity onPress={() => setShowPassword(!showPassword)} style={styles.eyeBtn} testID="toggle-password-visibility">
                <Ionicons name={showPassword ? 'eye-off' : 'eye'} size={20} color={COLORS.text.secondary} />
              </TouchableOpacity>
            </View>
          </View>

          <TouchableOpacity style={styles.submitBtn} onPress={handleSubmit} disabled={loading} testID="submit-auth-btn">
            {loading ? (
              <ActivityIndicator color={COLORS.text.inverse} />
            ) : (
              <Text style={styles.submitText}>{mode === 'signup' ? 'CREATE ACCOUNT' : 'SIGN IN'}</Text>
            )}
          </TouchableOpacity>

          <View style={styles.betaNotice}>
            <Ionicons name="information-circle" size={16} color={COLORS.status.info} />
            <Text style={styles.betaText}>Public Beta — For support, contact support@snitchcapture.app</Text>
          </View>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg.primary,
  },
  flex: {
    flex: 1,
  },
  scroll: {
    padding: SIZES.lg,
    paddingTop: SIZES.xxl,
  },
  header: {
    alignItems: 'center',
    marginBottom: SIZES.xxl,
  },
  serverToggle: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    alignSelf: 'center',
    paddingVertical: 6,
    paddingHorizontal: 10,
    marginBottom: SIZES.md,
    maxWidth: '100%',
  },
  serverToggleText: {
    color: COLORS.text.tertiary,
    fontSize: FONT_SIZES.xs,
    flexShrink: 1,
  },
  serverPanel: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    marginBottom: SIZES.lg,
    gap: SIZES.sm,
  },
  serverPanelLabel: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '600',
    color: COLORS.text.secondary,
    letterSpacing: 2,
  },
  serverInput: {
    backgroundColor: '#09090B',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    color: COLORS.text.primary,
    padding: SIZES.sm,
    fontSize: FONT_SIZES.sm,
    height: 44,
  },
  serverPanelRow: {
    flexDirection: 'row',
    gap: SIZES.sm,
  },
  serverSaveBtn: {
    flex: 1,
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
  },
  serverSaveText: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.inverse,
    letterSpacing: 0.5,
  },
  serverResetBtn: {
    flex: 1,
    backgroundColor: 'transparent',
    borderRadius: RADIUS.md,
    height: 40,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  serverResetText: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 0.5,
  },
  warningBox: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: COLORS.status.warning + '14',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.status.warning + '33',
    padding: SIZES.md,
    marginBottom: SIZES.lg,
  },
  warningCopy: {
    flex: 1,
    gap: 4,
  },
  warningTitle: {
    color: COLORS.status.warning,
    fontSize: FONT_SIZES.sm,
    fontWeight: '800',
  },
  warningText: {
    color: COLORS.text.primary,
    fontSize: FONT_SIZES.sm,
    lineHeight: 20,
  },
  warningMeta: {
    color: COLORS.text.secondary,
    fontSize: FONT_SIZES.xs,
  },
  errorBox: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: COLORS.status.error + '14',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.status.error + '33',
    padding: SIZES.md,
    marginBottom: SIZES.lg,
  },
  errorCopy: {
    flex: 1,
    gap: 4,
  },
  errorTitle: {
    color: COLORS.status.error,
    fontSize: FONT_SIZES.sm,
    fontWeight: '800',
  },
  errorText: {
    color: COLORS.text.primary,
    fontSize: FONT_SIZES.sm,
    lineHeight: 20,
  },
  errorAction: {
    color: COLORS.accent.primary,
    fontSize: FONT_SIZES.sm,
    fontWeight: '700',
    marginTop: 2,
  },
  brand: {
    fontSize: 32,
    fontWeight: '900',
    color: COLORS.accent.primary,
    letterSpacing: 6,
  },
  brandSub: {
    fontSize: FONT_SIZES.lg,
    fontWeight: '700',
    color: COLORS.text.primary,
    letterSpacing: 8,
    marginTop: 2,
  },
  toggle: {
    flexDirection: 'row',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 4,
    marginBottom: SIZES.xl,
  },
  toggleBtn: {
    flex: 1,
    height: 44,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 6,
  },
  toggleActive: {
    backgroundColor: COLORS.accent.primary,
  },
  toggleText: {
    fontSize: FONT_SIZES.sm,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 1,
  },
  toggleTextActive: {
    color: COLORS.text.inverse,
  },
  inputWrap: {
    marginBottom: SIZES.md,
  },
  label: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '600',
    color: COLORS.text.secondary,
    letterSpacing: 2,
    marginBottom: SIZES.sm,
  },
  fieldHint: {
    fontSize: FONT_SIZES.xs,
    color: COLORS.text.tertiary,
    lineHeight: 16,
    marginTop: 6,
  },
  input: {
    backgroundColor: '#09090B',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    color: COLORS.text.primary,
    padding: SIZES.md,
    fontSize: FONT_SIZES.base,
    height: 56,
  },
  passwordRow: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#09090B',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  passwordInput: {
    flex: 1,
    color: COLORS.text.primary,
    padding: SIZES.md,
    fontSize: FONT_SIZES.base,
    height: 56,
  },
  eyeBtn: {
    padding: SIZES.md,
  },
  submitBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 56,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: SIZES.lg,
  },
  submitText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
    color: COLORS.text.inverse,
    letterSpacing: 1,
  },
  betaNotice: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: SIZES.xl,
    gap: 6,
  },
  betaText: {
    fontSize: FONT_SIZES.xs,
    color: COLORS.text.tertiary,
  },
});
