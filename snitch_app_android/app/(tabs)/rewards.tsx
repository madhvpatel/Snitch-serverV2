import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, RefreshControl, ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { api } from '../../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

const STAGES = [
  { key: 'stage_1', label: 'Stage 1', desc: 'Qualified Proof' },
  { key: 'stage_2', label: 'Stage 2', desc: 'Analyst-Confirmed Actionable' },
  { key: 'stage_3', label: 'Stage 3', desc: 'Outcome Bonus' },
];

export default function RewardsScreen() {
  const [rewards, setRewards] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    try {
      const data = await api.getRewards();
      setRewards(data);
    } catch (e) {
      console.log('Rewards error', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.center}>
          <ActivityIndicator color={COLORS.accent.primary} size="large" />
        </View>
      </SafeAreaView>
    );
  }

  const tierColor: Record<string, string> = {
    'new': COLORS.status.info,
    'trusted': COLORS.status.success,
    'high-trust': COLORS.accent.primary,
    'restricted': COLORS.status.warning,
    'banned': COLORS.status.error,
  };

  return (
    <SafeAreaView style={styles.container} testID="rewards-screen">
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={COLORS.accent.primary} />}
      >
        <Text style={styles.title}>REWARDS</Text>

        <View style={styles.summaryRow}>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryLabel}>PENDING</Text>
            <Text style={styles.summaryAmount}>₹{(rewards?.pending || 0).toFixed(0)}</Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryLabel}>HELD</Text>
            <Text style={[styles.summaryAmount, { color: COLORS.accent.primary }]}>₹{(rewards?.held || 0).toFixed(0)}</Text>
          </View>
          <View style={styles.summaryCard}>
            <Text style={styles.summaryLabel}>PAID</Text>
            <Text style={[styles.summaryAmount, { color: COLORS.status.success }]}>₹{(rewards?.paid || 0).toFixed(0)}</Text>
          </View>
        </View>

        <View style={styles.trustCard}>
          <View style={styles.trustRow}>
            <Text style={styles.trustLabel}>Trust Tier</Text>
            <View style={[styles.trustBadge, { backgroundColor: (tierColor[rewards?.trust_tier] || COLORS.status.info) + '22' }]}>
              <Text style={[styles.trustBadgeText, { color: tierColor[rewards?.trust_tier] || COLORS.status.info }]}>
                {(rewards?.trust_tier || 'new').toUpperCase()}
              </Text>
            </View>
          </View>
          <View style={styles.trustRow}>
            <Text style={styles.trustLabel}>Confirmation Rate</Text>
            <Text style={styles.trustValue}>{rewards?.confirmation_rate || 0}%</Text>
          </View>
          {rewards?.restrictions?.length > 0 && (
            <View style={styles.restrictionBox}>
              <Ionicons name="alert-circle" size={16} color={COLORS.status.error} />
              <Text style={styles.restrictionText}>{rewards.restrictions.join(', ')}</Text>
            </View>
          )}
        </View>

        <Text style={styles.sectionTitle}>REWARD STAGES</Text>
        {STAGES.map((stage, i) => (
          <View key={stage.key} style={styles.stageCard}>
            <View style={styles.stageNum}>
              <Text style={styles.stageNumText}>{i + 1}</Text>
            </View>
            <View style={styles.stageInfo}>
              <Text style={styles.stageLabel}>{stage.label}</Text>
              <Text style={styles.stageDesc}>{stage.desc}</Text>
            </View>
          </View>
        ))}

        {rewards?.reward_items?.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>REWARD HISTORY</Text>
            {rewards.reward_items.map((item: any, i: number) => (
              <View key={i} style={styles.rewardRow}>
                <View style={styles.rewardLeft}>
                  <Text style={styles.rewardRef}>{item.reference_id}</Text>
                  <Text style={styles.rewardStage}>{item.stage?.replace('_', ' ').toUpperCase()}</Text>
                </View>
                <View style={styles.rewardRight}>
                  <Text style={styles.rewardAmount}>₹{item.amount}</Text>
                  <View style={[styles.chip, { backgroundColor: getRewardColor(item.state) + '22' }]}>
                    <Text style={[styles.chipText, { color: getRewardColor(item.state) }]}>
                      {item.state?.toUpperCase()}
                    </Text>
                  </View>
                </View>
              </View>
            ))}
          </>
        )}

        <View style={styles.notice}>
          <Ionicons name="information-circle" size={16} color={COLORS.status.info} />
          <Text style={styles.noticeText}>
            Rewards are based on verified quality, not volume. Duplicate and low-quality submissions may not earn rewards. Fraud can forfeit all rewards and suspend your account.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
}

function getRewardColor(state: string): string {
  if (state === 'paid') return COLORS.status.success;
  if (state === 'held') return COLORS.accent.primary;
  if (state === 'pending') return COLORS.status.info;
  if (state === 'rejected' || state === 'reversed') return COLORS.status.error;
  return COLORS.text.secondary;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  scroll: { padding: SIZES.lg, paddingBottom: 100 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  title: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 3, marginBottom: SIZES.lg },
  summaryRow: { flexDirection: 'row', gap: 10, marginBottom: SIZES.lg },
  summaryCard: {
    flex: 1,
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.border,
    alignItems: 'center',
  },
  summaryLabel: { fontSize: 10, fontWeight: '700', color: COLORS.text.secondary, letterSpacing: 2 },
  summaryAmount: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, marginTop: 4 },
  trustCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: SIZES.lg,
    gap: 12,
  },
  trustRow: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  trustLabel: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary },
  trustBadge: { borderRadius: RADIUS.sm, paddingHorizontal: 10, paddingVertical: 4 },
  trustBadgeText: { fontSize: FONT_SIZES.xs, fontWeight: '700', letterSpacing: 0.5 },
  trustValue: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, fontFamily: FONTS.data },
  restrictionBox: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.status.error + '11',
    borderRadius: RADIUS.sm,
    padding: 10,
    gap: 8,
  },
  restrictionText: { fontSize: FONT_SIZES.xs, color: COLORS.status.error, flex: 1 },
  sectionTitle: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 3,
    marginBottom: SIZES.sm,
    marginTop: SIZES.sm,
  },
  stageCard: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: 8,
    gap: 14,
  },
  stageNum: {
    width: 36,
    height: 36,
    borderRadius: 18,
    backgroundColor: COLORS.accent.dim,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stageNumText: { fontSize: FONT_SIZES.base, fontWeight: '900', color: COLORS.accent.primary },
  stageInfo: { flex: 1 },
  stageLabel: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary },
  stageDesc: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  rewardRow: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: 8,
  },
  rewardLeft: {},
  rewardRef: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, fontFamily: FONTS.data },
  rewardStage: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  rewardRight: { alignItems: 'flex-end', gap: 6 },
  rewardAmount: { fontSize: FONT_SIZES.base, fontWeight: '900', color: COLORS.text.primary },
  chip: { borderRadius: RADIUS.sm, paddingHorizontal: 8, paddingVertical: 3 },
  chipText: { fontSize: 10, fontWeight: '700', letterSpacing: 0.5 },
  notice: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    marginTop: SIZES.lg,
    gap: 8,
    paddingHorizontal: 4,
  },
  noticeText: { flex: 1, fontSize: FONT_SIZES.xs, color: COLORS.text.tertiary, lineHeight: 18 },
});
