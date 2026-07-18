import React, { useEffect } from 'react';
import { View, Text, StyleSheet, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES } from '../src/constants/theme';

export default function SplashScreen() {
  const router = useRouter();
  const { user, isLoading, isOnboarded, isConsented, enrollmentState, phoneVerified } = useAuth();

  useEffect(() => {
    if (isLoading) return;
    const timer = setTimeout(() => {
      if (!isOnboarded) {
        router.replace('/onboarding');
      } else if (!isConsented) {
        router.replace('/consent');
      } else if (!user) {
        router.replace('/auth');
      } else if (enrollmentState === 'pending_reenroll') {
        router.replace('/reenroll');
      } else if (!phoneVerified) {
        router.replace('/verify-phone');
      } else {
        router.replace('/(tabs)');
      }
    }, 1200);
    return () => clearTimeout(timer);
  }, [isLoading, user, isOnboarded, isConsented, enrollmentState, phoneVerified, router]);

  return (
    <View style={styles.container} testID="splash-screen">
      <View style={styles.brand}>
        <Text style={styles.title}>SNITCH</Text>
        <Text style={styles.subtitle}>CAPTURE</Text>
        <View style={styles.line} />
        <Text style={styles.tagline}>FIELD EVIDENCE TOOL</Text>
      </View>
      <ActivityIndicator size="small" color={COLORS.accent.primary} style={styles.loader} />
      <Text style={styles.version}>v1.0.0</Text>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  brand: {
    alignItems: 'center',
  },
  title: {
    fontSize: 42,
    fontWeight: '900',
    color: COLORS.accent.primary,
    letterSpacing: 8,
  },
  subtitle: {
    fontSize: FONT_SIZES.xxl,
    fontWeight: '700',
    color: COLORS.text.primary,
    letterSpacing: 12,
    marginTop: 4,
  },
  line: {
    width: 60,
    height: 2,
    backgroundColor: COLORS.accent.primary,
    marginVertical: 16,
  },
  tagline: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '500',
    color: COLORS.text.secondary,
    letterSpacing: 4,
  },
  loader: {
    marginTop: 48,
  },
  version: {
    position: 'absolute',
    bottom: 48,
    fontSize: FONT_SIZES.xs,
    color: COLORS.text.tertiary,
  },
});
