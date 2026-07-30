import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, TextInput, RefreshControl, Alert, ActivityIndicator } from 'react-native';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useAuth } from '../../src/context/AuthContext';
import { api } from '../../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

export default function ProfileScreen() {
  const router = useRouter();
  const { user, logout, installId } = useAuth();
  const [profile, setProfile] = useState<any>(null);
  const [trust, setTrust] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [backendUrlInput, setBackendUrlInput] = useState(api.getBackendUrl());
  const [backendUrlSaved, setBackendUrlSaved] = useState(api.getBackendUrl());

  const load = useCallback(async () => {
    try {
      const [p, t] = await Promise.allSettled([api.getProfile(), api.getTrust()]);
      if (p.status === 'fulfilled') setProfile(p.value);
      if (t.status === 'fulfilled') setTrust(t.value);
    } catch (e) {
      console.log('Profile error', e);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const handleSaveBackendUrl = async () => {
    await api.setBackendUrl(backendUrlInput);
    const effective = api.getBackendUrl();
    setBackendUrlSaved(effective);
    setBackendUrlInput(effective);
    Alert.alert('Server updated', `Now using:\n${effective}\n\nTakes effect immediately — no restart needed.`);
  };

  const handleResetBackendUrl = async () => {
    await api.setBackendUrl(null);
    const effective = api.getBackendUrl();
    setBackendUrlSaved(effective);
    setBackendUrlInput(effective);
    Alert.alert('Server reset', `Back to the build default:\n${effective || '(not set)'}`);
  };

  const handleLogout = () => {
    Alert.alert('Logout', 'Are you sure you want to sign out?', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Sign Out', style: 'destructive', onPress: async () => { await logout(); router.replace('/auth'); } },
    ]);
  };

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
    'new': COLORS.status.info, 'trusted': COLORS.status.success, 'high-trust': COLORS.accent.primary,
    'restricted': COLORS.status.warning, 'banned': COLORS.status.error,
  };

  return (
    <SafeAreaView style={styles.container} testID="profile-screen">
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={() => { setRefreshing(true); load(); }} tintColor={COLORS.accent.primary} />}
      >
        <Text style={styles.title}>PROFILE</Text>

        <View style={styles.avatarSection}>
          <View style={styles.avatar}>
            <Text style={styles.avatarText}>{(user?.display_name || 'U')[0].toUpperCase()}</Text>
          </View>
          <Text style={styles.name}>{user?.display_name || 'User'}</Text>
          <Text style={styles.email}>{user?.email}</Text>
          {trust && (
            <View style={[styles.tierBadge, { backgroundColor: (tierColor[trust.trust_tier] || COLORS.status.info) + '22' }]}>
              <Text style={[styles.tierText, { color: tierColor[trust.trust_tier] || COLORS.status.info }]}>
                {(trust.trust_tier || 'NEW').toUpperCase()} TIER
              </Text>
            </View>
          )}
        </View>

        {trust && (
          <View style={styles.statsRow}>
            <View style={styles.statItem}>
              <Text style={styles.statValue}>{trust.submission_count || 0}</Text>
              <Text style={styles.statLabel}>Submissions</Text>
            </View>
            <View style={styles.statDivider} />
            <View style={styles.statItem}>
              <Text style={styles.statValue}>{trust.confirmed_count || 0}</Text>
              <Text style={styles.statLabel}>Confirmed</Text>
            </View>
            <View style={styles.statDivider} />
            <View style={styles.statItem}>
              <Text style={styles.statValue}>{trust.confirmation_rate || 0}%</Text>
              <Text style={styles.statLabel}>Rate</Text>
            </View>
          </View>
        )}

        <Text style={styles.sectionTitle}>ACCOUNT</Text>
        <View style={styles.infoCard}>
          <InfoRow label="Account ID" value={user?.user_id?.slice(0, 8) || '—'} mono />
          <InfoRow label="Device ID" value={installId?.slice(0, 8) || '—'} mono />
          <InfoRow label="App Version" value="1.0.0" />
          <InfoRow label="KYC Status" value="Not started" last />
        </View>

        <Text style={styles.sectionTitle}>EVIDENCE SERVER</Text>
        <View style={styles.infoCard}>
          <Text style={serverStyles.currentLabel}>Currently connected to</Text>
          <Text style={serverStyles.currentValue} numberOfLines={1}>{backendUrlSaved || 'not set'}</Text>
          {__DEV__ && (
            <>
              <TextInput
                style={serverStyles.input}
                value={backendUrlInput}
                onChangeText={setBackendUrlInput}
                placeholder="https://your-tunnel-url.ngrok-free.dev"
                placeholderTextColor={COLORS.text.tertiary}
                autoCapitalize="none"
                autoCorrect={false}
                keyboardType="url"
                testID="backend-url-input"
              />
              <View style={serverStyles.row}>
                <TouchableOpacity style={serverStyles.saveBtn} onPress={handleSaveBackendUrl} testID="save-backend-url-btn">
                  <Text style={serverStyles.saveText}>SAVE & USE</Text>
                </TouchableOpacity>
                <TouchableOpacity style={serverStyles.resetBtn} onPress={handleResetBackendUrl} testID="reset-backend-url-btn">
                  <Text style={serverStyles.resetText}>RESET</Text>
                </TouchableOpacity>
              </View>
            </>
          )}
        </View>

        <Text style={styles.sectionTitle}>SETTINGS</Text>
        <View style={styles.menuCard}>
          <MenuItem icon="card" label="Payout Method" desc="Not configured" />
          <MenuItem icon="people" label="Referral Code" desc={profile?.referral_code || 'None'} />
          <MenuItem icon="document-text" label="Legal & Privacy" />
          <MenuItem icon="help-circle" label="Support" last />
        </View>

        <TouchableOpacity style={styles.logoutBtn} onPress={handleLogout} testID="logout-btn">
          <Ionicons name="log-out" size={20} color={COLORS.status.error} />
          <Text style={styles.logoutText}>SIGN OUT</Text>
        </TouchableOpacity>
      </ScrollView>
    </SafeAreaView>
  );
}

function InfoRow({ label, value, mono, last }: { label: string; value: string; mono?: boolean; last?: boolean }) {
  return (
    <View style={[infoStyles.row, !last && infoStyles.border]}>
      <Text style={infoStyles.label}>{label}</Text>
      <Text style={[infoStyles.value, mono && infoStyles.mono]}>{value}</Text>
    </View>
  );
}

function MenuItem({ icon, label, desc, last }: { icon: string; label: string; desc?: string; last?: boolean }) {
  return (
    <TouchableOpacity style={[menuStyles.row, !last && menuStyles.border]} testID={`menu-${label.toLowerCase().replace(/\s/g, '-')}`}>
      <Ionicons name={icon as any} size={20} color={COLORS.text.secondary} />
      <View style={menuStyles.info}>
        <Text style={menuStyles.label}>{label}</Text>
        {desc && <Text style={menuStyles.desc}>{desc}</Text>}
      </View>
      <Ionicons name="chevron-forward" size={16} color={COLORS.text.tertiary} />
    </TouchableOpacity>
  );
}

const infoStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 14 },
  border: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  label: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary },
  value: { fontSize: FONT_SIZES.sm, fontWeight: '600', color: COLORS.text.primary },
  mono: { fontFamily: FONTS.data },
});

const menuStyles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, gap: 12 },
  border: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  info: { flex: 1 },
  label: { fontSize: FONT_SIZES.sm, fontWeight: '600', color: COLORS.text.primary },
  desc: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
});

const serverStyles = StyleSheet.create({
  currentLabel: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, paddingTop: 14 },
  currentValue: { fontSize: FONT_SIZES.sm, fontWeight: '600', color: COLORS.text.primary, fontFamily: FONTS.data, marginTop: 2, marginBottom: 12 },
  input: {
    borderWidth: 1, borderColor: COLORS.border, borderRadius: RADIUS.sm,
    paddingHorizontal: 12, paddingVertical: 10, fontSize: FONT_SIZES.sm,
    color: COLORS.text.primary, fontFamily: FONTS.data, backgroundColor: COLORS.bg.primary,
  },
  row: { flexDirection: 'row', gap: 8, marginTop: 10, marginBottom: 14 },
  saveBtn: {
    flex: 1, height: 40, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.accent.dim, borderWidth: 1, borderColor: COLORS.accent.primary,
  },
  saveText: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.accent.primary, letterSpacing: 1 },
  resetBtn: {
    height: 40, paddingHorizontal: 14, borderRadius: RADIUS.sm, alignItems: 'center', justifyContent: 'center',
    backgroundColor: COLORS.bg.primary, borderWidth: 1, borderColor: COLORS.border,
  },
  resetText: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.text.secondary, letterSpacing: 1 },
});

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  scroll: { padding: SIZES.lg, paddingBottom: 100 },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  title: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 3, marginBottom: SIZES.lg },
  avatarSection: { alignItems: 'center', marginBottom: SIZES.lg },
  avatar: {
    width: 72, height: 72, borderRadius: 36,
    backgroundColor: COLORS.accent.dim, alignItems: 'center', justifyContent: 'center',
    borderWidth: 2, borderColor: COLORS.accent.primary,
  },
  avatarText: { fontSize: FONT_SIZES.xxxl, fontWeight: '900', color: COLORS.accent.primary },
  name: { fontSize: FONT_SIZES.xl, fontWeight: '700', color: COLORS.text.primary, marginTop: SIZES.sm },
  email: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, marginTop: 2 },
  tierBadge: { borderRadius: RADIUS.sm, paddingHorizontal: 12, paddingVertical: 4, marginTop: SIZES.sm },
  tierText: { fontSize: FONT_SIZES.xs, fontWeight: '700', letterSpacing: 1 },
  statsRow: {
    flexDirection: 'row',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.md,
    borderWidth: 1, borderColor: COLORS.border,
    marginBottom: SIZES.lg,
  },
  statItem: { flex: 1, alignItems: 'center' },
  statValue: { fontSize: FONT_SIZES.xl, fontWeight: '900', color: COLORS.text.primary, fontFamily: FONTS.data },
  statLabel: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  statDivider: { width: 1, backgroundColor: COLORS.border },
  sectionTitle: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.text.secondary, letterSpacing: 3, marginBottom: SIZES.sm, marginTop: SIZES.sm },
  infoCard: {
    backgroundColor: COLORS.bg.secondary, borderRadius: RADIUS.lg,
    paddingHorizontal: SIZES.md, borderWidth: 1, borderColor: COLORS.border, marginBottom: SIZES.md,
  },
  menuCard: {
    backgroundColor: COLORS.bg.secondary, borderRadius: RADIUS.lg,
    paddingHorizontal: SIZES.md, borderWidth: 1, borderColor: COLORS.border, marginBottom: SIZES.lg,
  },
  logoutBtn: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8,
    backgroundColor: COLORS.status.error + '11', borderRadius: RADIUS.md, height: 56,
    borderWidth: 1, borderColor: COLORS.status.error + '33',
  },
  logoutText: { fontSize: FONT_SIZES.base, fontWeight: '700', color: COLORS.status.error, letterSpacing: 1 },
});
