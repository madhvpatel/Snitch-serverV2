import React, { useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
} from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FirstTimeHint } from '../src/components/FirstTimeHint';
import {
  CAPTURE_JOURNEYS,
  getCaptureProtocol,
  type CaptureJourney,
} from '../src/services/captureProtocols';

// First step of the capture flow: the snitcher declares what KIND of place /
// event this is BEFORE recording, so the rest of the journey adapts to it —
// the venue picker, the recorder's stealth default + guidance, and the review
// step's pre-filled context all key off this one choice. The archetype is a
// CLAIM (it seeds declared_context); evidence still decides downstream.
export default function CaptureJourneyScreen() {
  const router = useRouter();
  const [selected, setSelected] = useState<string | null>(null);

  const handleContinue = () => {
    if (!selected) return;
    const protocol = getCaptureProtocol(selected);
    // For fixed premises we resolve a POI first; for one-off events and
    // non-fixed spaces the venue picker leads with the "not a fixed venue"
    // path but is still reachable for corroboration.
    router.push({
      pathname: '/venue-pre-select',
      params: { eventType: selected, venueBinding: protocol.venueBinding },
    });
  };

  return (
    <SafeAreaView style={styles.container} testID="capture-journey-screen">
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} testID="capture-journey-back-btn">
          <Ionicons name="chevron-back" size={24} color={COLORS.text.primary} />
        </TouchableOpacity>
        <Text style={styles.title}>WHAT ARE YOU CAPTURING?</Text>
        <View style={styles.backBtn} />
      </View>

      <Text style={styles.subtitle}>
        Pick the closest match. It tailors the next steps — how you record and what makes this capture count.
      </Text>

      <View style={{ paddingHorizontal: SIZES.lg }}>
        <FirstTimeHint
          id="journey_select_value_prop"
          icon="navigate-outline"
          text="Different places need different evidence. Telling us up front means we guide you to the right proof."
        />
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {CAPTURE_JOURNEYS.map((journey) => (
          <JourneyCard
            key={journey.eventType}
            journey={journey}
            active={selected === journey.eventType}
            onPress={() => setSelected(journey.eventType)}
          />
        ))}
      </ScrollView>

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.primaryBtn, !selected && styles.primaryBtnDisabled]}
          onPress={handleContinue}
          disabled={!selected}
          testID="journey-continue-btn"
        >
          <Text style={styles.primaryText}>CONTINUE</Text>
          <Ionicons name="arrow-forward" size={18} color={COLORS.text.inverse} />
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

function JourneyCard({
  journey,
  active,
  onPress,
}: {
  journey: CaptureJourney;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <TouchableOpacity
      style={[styles.card, active && styles.cardActive]}
      onPress={onPress}
      activeOpacity={0.85}
      testID={`journey-option-${journey.eventType}`}
    >
      <View style={[styles.cardIcon, active && styles.cardIconActive]}>
        <Ionicons
          name={journey.icon as any}
          size={22}
          color={active ? COLORS.accent.primary : COLORS.text.secondary}
        />
      </View>
      <View style={styles.cardBody}>
        <Text style={[styles.cardLabel, active && styles.cardLabelActive]}>{journey.label}</Text>
        <Text style={styles.cardTagline}>{journey.tagline}</Text>
        {active && (
          <View style={styles.needsRow}>
            <Ionicons name="checkmark-circle" size={13} color={COLORS.accent.primary} />
            <Text style={styles.needsText}>{journey.needs}</Text>
          </View>
        )}
      </View>
      {active && <Ionicons name="checkmark-circle" size={22} color={COLORS.accent.primary} />}
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SIZES.md,
    paddingVertical: SIZES.sm,
  },
  backBtn: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  title: {
    fontSize: FONT_SIZES.base,
    fontWeight: '900',
    color: COLORS.text.primary,
    letterSpacing: 1.4,
  },
  subtitle: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    paddingHorizontal: SIZES.lg,
    paddingBottom: SIZES.md,
    lineHeight: 20,
  },
  scroll: { paddingHorizontal: SIZES.lg, paddingBottom: SIZES.xl, gap: 10 },
  card: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SIZES.md,
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
  },
  cardActive: {
    borderColor: COLORS.accent.primary,
    backgroundColor: COLORS.accent.dim,
    borderWidth: 2,
  },
  cardIcon: {
    width: 44,
    height: 44,
    borderRadius: RADIUS.md,
    backgroundColor: COLORS.bg.tertiary,
    justifyContent: 'center',
    alignItems: 'center',
  },
  cardIconActive: { backgroundColor: 'rgba(245, 158, 11, 0.12)' },
  cardBody: { flex: 1, gap: 3 },
  cardLabel: { color: COLORS.text.primary, fontSize: FONT_SIZES.base, fontWeight: '700' },
  cardLabelActive: { color: COLORS.accent.primary },
  cardTagline: { color: COLORS.text.secondary, fontSize: FONT_SIZES.xs, lineHeight: 17 },
  needsRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 5, marginTop: 4 },
  needsText: { flex: 1, color: COLORS.text.primary, fontSize: FONT_SIZES.xs, lineHeight: 16 },
  actions: { paddingHorizontal: SIZES.lg, paddingBottom: SIZES.lg, paddingTop: SIZES.sm },
  primaryBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 56,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
  },
  primaryBtnDisabled: { opacity: 0.4 },
  primaryText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '800',
    color: COLORS.text.inverse,
    letterSpacing: 1,
  },
});
