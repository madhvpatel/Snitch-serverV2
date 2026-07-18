import React from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

const rules = [
  { icon: 'eye' as const, text: 'Evidence may be reviewed and used for rights enforcement proceedings.' },
  { icon: 'close-circle' as const, text: 'Fake, staged, or manipulated submissions are strictly prohibited.' },
  { icon: 'hand-left' as const, text: 'No harassment, confrontation, or unsafe behavior toward venue staff or patrons.' },
  { icon: 'copy' as const, text: 'Duplicate or low-quality submissions may not earn rewards.' },
  { icon: 'ban' as const, text: 'Abusive users may have rewards forfeited and accounts restricted or banned.' },
];

export default function ConsentScreen() {
  const router = useRouter();
  const { setConsented } = useAuth();

  const handleAccept = async () => {
    await setConsented();
    router.replace('/auth');
  };

  const handleExit = () => {
    router.replace('/onboarding');
  };

  return (
    <SafeAreaView style={styles.container} testID="consent-screen">
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <View style={styles.header}>
          <Ionicons name="document-text" size={32} color={COLORS.accent.primary} />
          <Text style={styles.title}>TERMS & CONSENT</Text>
          <Text style={styles.subtitle}>Read and accept before continuing</Text>
        </View>

        <Text style={styles.intro}>
          Submissions are reviewed so royalties can be routed to the right artist. The rules below keep that process fair and safe for everyone.
        </Text>

        <View style={styles.rulesCard}>
          {rules.map((rule, i) => (
            <View key={i} style={styles.ruleRow}>
              <Ionicons name={rule.icon} size={20} color={COLORS.accent.primary} style={styles.ruleIcon} />
              <Text style={styles.ruleText}>{rule.text}</Text>
            </View>
          ))}
        </View>

        <View style={styles.notice}>
          <Ionicons name="information-circle" size={18} color={COLORS.status.info} />
          <Text style={styles.noticeText}>
            By accepting, you agree to use this tool responsibly and in compliance with all applicable laws.
          </Text>
        </View>
      </ScrollView>

      <View style={styles.actions}>
        <TouchableOpacity style={styles.acceptBtn} onPress={handleAccept} testID="accept-btn">
          <Ionicons name="checkmark-circle" size={20} color={COLORS.text.inverse} />
          <Text style={styles.acceptText}>ACCEPT AND CONTINUE</Text>
        </TouchableOpacity>
        <TouchableOpacity style={styles.exitBtn} onPress={handleExit} testID="exit-btn">
          <Text style={styles.exitText}>EXIT</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: COLORS.bg.primary,
  },
  scroll: {
    padding: SIZES.lg,
    paddingBottom: SIZES.xl,
  },
  header: {
    alignItems: 'center',
    marginBottom: SIZES.xl,
    marginTop: SIZES.lg,
  },
  title: {
    fontSize: FONT_SIZES.xxl,
    fontWeight: '900',
    color: COLORS.text.primary,
    letterSpacing: 3,
    marginTop: SIZES.md,
  },
  subtitle: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    marginTop: SIZES.xs,
  },
  intro: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    lineHeight: 20,
    marginBottom: SIZES.md,
  },
  rulesCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  ruleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: 14,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  ruleIcon: {
    marginRight: 12,
    marginTop: 2,
  },
  ruleText: {
    flex: 1,
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.primary,
    lineHeight: 22,
  },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginTop: SIZES.md,
    gap: 8,
  },
  noticeText: {
    flex: 1,
    fontSize: FONT_SIZES.xs,
    color: COLORS.text.secondary,
    lineHeight: 18,
  },
  actions: {
    paddingHorizontal: SIZES.lg,
    paddingBottom: SIZES.xl,
    gap: 12,
  },
  acceptBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 56,
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 8,
  },
  acceptText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
    color: COLORS.text.inverse,
    letterSpacing: 1,
  },
  exitBtn: {
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    height: 56,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
  },
  exitText: {
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 1,
  },
});
