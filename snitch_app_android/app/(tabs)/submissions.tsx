import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, FlatList, RefreshControl, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { api } from '../../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

const FILTERS = ['all', 'processing', 'ready', 'failed', 'paid'];

export default function SubmissionsScreen() {
  const router = useRouter();
  const [subs, setSubs] = useState<any[]>([]);
  const [filter, setFilter] = useState('all');
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const loadSubs = useCallback(async () => {
    try {
      // Fetch the full unfiltered list so the filter tabs can show a count
      // for every status, not just the currently-selected one.
      const data = await api.getSubmissions();
      setSubs(data);
    } catch (e) {
      console.log('Load subs error', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { loadSubs(); }, [loadSubs]);

  const onRefresh = () => { setRefreshing(true); loadSubs(); };

  const counts = subs.reduce((acc: Record<string, number>, item) => {
    acc[item.status] = (acc[item.status] || 0) + 1;
    return acc;
  }, {});
  counts.all = subs.length;

  const visibleSubs = filter === 'all' ? subs : subs.filter((item) => item.status === filter);

  const renderItem = ({ item }: { item: any }) => (
    <TouchableOpacity
      style={styles.row}
      onPress={() => router.push({ pathname: '/submission-detail', params: { id: item.submission_id } })}
      testID={`submission-row-${item.reference_id}`}
    >
      <View style={styles.rowLeft}>
        <Text style={styles.refId}>{item.reference_id}</Text>
        <Text style={styles.rowDate}>{new Date(item.created_at).toLocaleString()}</Text>
        {item.matched_venue && <Text style={styles.rowVenue}>{item.matched_venue}</Text>}
        {item.matched_song && <Text style={styles.rowSong}>{item.matched_song}</Text>}
      </View>
      <View style={styles.rowRight}>
        <View style={[styles.chip, { backgroundColor: getStatusColor(item.status) + '22' }]}>
          <Text style={[styles.chipText, { color: getStatusColor(item.status) }]}>
            {item.status.toUpperCase()}
          </Text>
        </View>
        <Ionicons name="chevron-forward" size={16} color={COLORS.text.tertiary} />
      </View>
    </TouchableOpacity>
  );

  return (
    <SafeAreaView style={styles.container} testID="submissions-screen">
      <View style={styles.header}>
        <Text style={styles.title}>SUBMISSIONS</Text>
        <Text style={styles.count}>{subs.length} total</Text>
      </View>

      <View style={styles.filters}>
        {FILTERS.map((f) => (
          <TouchableOpacity
            key={f}
            style={[styles.filterBtn, filter === f && styles.filterActive]}
            onPress={() => setFilter(f)}
            testID={`filter-${f}`}
          >
            <Text style={[styles.filterText, filter === f && styles.filterTextActive]}>
              {f.toUpperCase()}
            </Text>
            {!!counts[f] && (
              <View style={[styles.badge, filter === f && styles.badgeActive]}>
                <Text style={[styles.badgeText, filter === f && styles.badgeTextActive]}>
                  {counts[f]}
                </Text>
              </View>
            )}
          </TouchableOpacity>
        ))}
      </View>

      {loading ? (
        <View style={styles.center}>
          <ActivityIndicator color={COLORS.accent.primary} size="large" />
        </View>
      ) : visibleSubs.length === 0 ? (
        <View style={styles.center}>
          <Ionicons name="document-text-outline" size={48} color={COLORS.text.tertiary} />
          <Text style={styles.emptyText}>No submissions yet</Text>
          <Text style={styles.emptyDesc}>Start a capture to create your first submission</Text>
        </View>
      ) : (
        <FlatList
          data={visibleSubs}
          keyExtractor={(item) => item.submission_id}
          renderItem={renderItem}
          contentContainerStyle={styles.list}
          refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.accent.primary} />}
          showsVerticalScrollIndicator={false}
        />
      )}
    </SafeAreaView>
  );
}

function getStatusColor(status: string): string {
  const map: Record<string, string> = {
    received: COLORS.status.info,
    uploaded: COLORS.accent.primary,
    processing: COLORS.accent.primary,
    ready: COLORS.status.success,
    failed: COLORS.status.error,
    duplicate: COLORS.status.warning,
    'low confidence': COLORS.status.warning,
    low_confidence: COLORS.status.warning,
    'confirmed actionable': COLORS.status.success,
    confirmed_actionable: COLORS.status.success,
    'not reward eligible': COLORS.text.secondary,
    not_reward_eligible: COLORS.text.secondary,
    paid: COLORS.status.success,
    held: COLORS.accent.primary,
    reversed: COLORS.status.error,
  };
  return map[status] || COLORS.text.secondary;
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  header: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    paddingHorizontal: SIZES.lg,
    paddingTop: SIZES.md,
    paddingBottom: SIZES.sm,
  },
  title: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 3 },
  count: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary },
  filters: {
    flexDirection: 'row',
    paddingHorizontal: SIZES.lg,
    marginBottom: SIZES.md,
    gap: 8,
  },
  filterBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.bg.secondary,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  filterActive: {
    backgroundColor: COLORS.accent.dim,
    borderColor: COLORS.accent.primary,
  },
  filterText: { fontSize: FONT_SIZES.xs, fontWeight: '600', color: COLORS.text.secondary, letterSpacing: 0.5 },
  filterTextActive: { color: COLORS.accent.primary },
  badge: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: 4,
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.bg.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  badgeActive: { backgroundColor: COLORS.accent.primary },
  badgeText: { fontSize: 10, fontWeight: '700', color: COLORS.text.secondary },
  badgeTextActive: { color: COLORS.text.inverse },
  list: { paddingHorizontal: SIZES.lg, paddingBottom: 100 },
  row: {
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
  rowLeft: { flex: 1 },
  refId: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, fontFamily: FONTS.data },
  rowDate: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  rowVenue: { fontSize: FONT_SIZES.xs, color: COLORS.accent.primary, marginTop: 4 },
  rowSong: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  rowRight: { alignItems: 'flex-end', gap: 8 },
  chip: { borderRadius: RADIUS.sm, paddingHorizontal: 8, paddingVertical: 4 },
  chipText: { fontSize: 10, fontWeight: '700', letterSpacing: 0.5 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12 },
  emptyText: { fontSize: FONT_SIZES.lg, fontWeight: '700', color: COLORS.text.primary },
  emptyDesc: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, textAlign: 'center' },
});
