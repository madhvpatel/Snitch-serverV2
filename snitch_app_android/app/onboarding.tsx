import React, { useState, useRef } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, Dimensions } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

const { width } = Dimensions.get('window');

const slides = [
  {
    icon: 'cash' as const,
    title: 'HELP ARTISTS GET PAID',
    desc: 'When music plays in public, the artist is owed a royalty. Your live capture helps confirm that play happened, so it can be routed to the right artist.',
    accent: 'No uploads. No imports. Live only.',
  },
  {
    icon: 'shield-checkmark' as const,
    title: 'VERIFIED & SIGNED',
    desc: 'Every capture is timestamped, geolocated, and cryptographically signed — so the report holds up when it routes a royalty to the right person.',
    accent: 'Location, time, and hash — locked.',
  },
  {
    icon: 'warning' as const,
    title: 'STAY SAFE & LEGAL',
    desc: 'Do not trespass, confront staff, or put yourself at risk. Capture from public or permitted areas only. Your safety comes first.',
    accent: 'Never confront. Never trespass.',
  },
  {
    icon: 'trending-up' as const,
    title: 'QUALITY OVER VOLUME',
    desc: 'Rewards are based on verified, actionable captures — not raw upload volume. Duplicate or low-quality submissions may earn nothing.',
    accent: 'Verified quality earns rewards.',
  },
];

export default function OnboardingScreen() {
  const router = useRouter();
  const { setOnboarded } = useAuth();
  const [activeIndex, setActiveIndex] = useState(0);
  const scrollRef = useRef<ScrollView>(null);

  const handleScroll = (event: any) => {
    const index = Math.round(event.nativeEvent.contentOffset.x / width);
    setActiveIndex(index);
  };

  const goNext = () => {
    if (activeIndex < slides.length - 1) {
      scrollRef.current?.scrollTo({ x: (activeIndex + 1) * width, animated: true });
    }
  };

  const handleDone = async () => {
    await setOnboarded();
    router.replace('/consent');
  };

  return (
    <SafeAreaView style={styles.container} testID="onboarding-screen">
      <View style={styles.skipRow}>
        {activeIndex < slides.length - 1 && (
          <TouchableOpacity onPress={handleDone} testID="skip-btn">
            <Text style={styles.skipText}>SKIP</Text>
          </TouchableOpacity>
        )}
      </View>

      <ScrollView
        ref={scrollRef}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={handleScroll}
        scrollEventThrottle={16}
      >
        {slides.map((slide, i) => (
          <View key={i} style={styles.slide}>
            <View style={styles.iconWrap}>
              <Ionicons name={slide.icon} size={56} color={COLORS.accent.primary} />
            </View>
            <Text style={styles.slideTitle}>{slide.title}</Text>
            <Text style={styles.slideDesc}>{slide.desc}</Text>
            <Text style={styles.slideAccent}>{slide.accent}</Text>
          </View>
        ))}
      </ScrollView>

      <View style={styles.dots}>
        {slides.map((_, i) => (
          <View key={i} style={[styles.dot, i === activeIndex && styles.dotActive]} />
        ))}
      </View>

      <View style={styles.actions}>
        {activeIndex < slides.length - 1 ? (
          <TouchableOpacity style={styles.primaryBtn} onPress={goNext} testID="next-btn">
            <Text style={styles.primaryBtnText}>NEXT</Text>
          </TouchableOpacity>
        ) : (
          <>
            <TouchableOpacity style={styles.primaryBtn} onPress={handleDone} testID="create-account-btn">
              <Text style={styles.primaryBtnText}>CREATE ACCOUNT</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.secondaryBtn} onPress={handleDone} testID="sign-in-btn">
              <Text style={styles.secondaryBtnText}>SIGN IN</Text>
            </TouchableOpacity>
          </>
        )}
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg.primary,
  },
  skipRow: {
    alignItems: 'flex-end',
    paddingHorizontal: SIZES.lg,
    paddingTop: SIZES.sm,
    height: 40,
  },
  skipText: {
    color: COLORS.text.secondary,
    fontSize: FONT_SIZES.sm,
    fontWeight: '600',
    letterSpacing: 2,
  },
  slide: {
    width,
    paddingHorizontal: SIZES.xl,
    justifyContent: 'center',
    alignItems: 'center',
    flex: 1,
  },
  iconWrap: {
    width: 100,
    height: 100,
    borderRadius: 50,
    backgroundColor: COLORS.accent.dim,
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: SIZES.xl,
  },
  slideTitle: {
    fontSize: FONT_SIZES.xxl,
    fontWeight: '900',
    color: COLORS.text.primary,
    textAlign: 'center',
    letterSpacing: 2,
    marginBottom: SIZES.md,
  },
  slideDesc: {
    fontSize: FONT_SIZES.base,
    color: COLORS.text.secondary,
    textAlign: 'center',
    lineHeight: 24,
    marginBottom: SIZES.md,
  },
  slideAccent: {
    fontSize: FONT_SIZES.sm,
    fontWeight: '700',
    color: COLORS.accent.primary,
    textAlign: 'center',
    letterSpacing: 1,
  },
  dots: {
    flexDirection: 'row',
    justifyContent: 'center',
    marginBottom: SIZES.lg,
  },
  dot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: COLORS.border,
    marginHorizontal: 4,
  },
  dotActive: {
    backgroundColor: COLORS.accent.primary,
    width: 24,
  },
  actions: {
    paddingHorizontal: SIZES.lg,
    paddingBottom: SIZES.xl,
    gap: 12,
  },
  primaryBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 56,
    justifyContent: 'center',
    alignItems: 'center',
  },
  primaryBtnText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
    color: COLORS.text.inverse,
    letterSpacing: 1,
  },
  secondaryBtn: {
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    height: 56,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  secondaryBtnText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
    color: COLORS.text.primary,
    letterSpacing: 1,
  },
});
