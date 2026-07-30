import React, { useState, useEffect, useCallback, useRef } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ScrollView, RefreshControl, Platform, Linking } from 'react-native';
import { useRouter } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import { Ionicons } from '@expo/vector-icons';
import { useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as Location from 'expo-location';
import { useAuth } from '../../src/context/AuthContext';
import { api } from '../../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FirstTimeHint } from '../../src/components/FirstTimeHint';
import { listNativeEvidenceItems, type NativeEvidenceItem } from '../../src/services/captureReliability';

const HEALTH_POLL_MS = 20000;

type BackendState = 'checking' | 'online' | 'offline';

interface ReadinessItem {
  key: string;
  label: string;
  icon: string;
  ready: boolean;
  desc: string;
  onPress?: () => void;
}

export default function CaptureHomeScreen() {
  const router = useRouter();
  const { user, enrollmentState } = useAuth();
  const needsReenroll = enrollmentState === 'pending_reenroll';
  const isWeb = Platform.OS === 'web';
  const [trust, setTrust] = useState<any>(null);
  const [recentSubs, setRecentSubs] = useState<any[]>([]);
  const [backendState, setBackendState] = useState<BackendState>('checking');
  const [refreshing, setRefreshing] = useState(false);
  const [recoverableDrafts, setRecoverableDrafts] = useState<NativeEvidenceItem[]>([]);

  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [microphonePermission, requestMicrophonePermission] = useMicrophonePermissions();
  const [locationPermission, requestLocationPermission] = Location.useForegroundPermissions();

  const healthTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const checkBackend = useCallback(async () => {
    try {
      await api.health();
      setBackendState('online');
    } catch {
      setBackendState('offline');
    }
  }, []);

  // Re-request permissions whenever the tab regains focus, and poll backend
  // health while it's visible, so by the time the user taps "Start capture"
  // every readiness item is already resolved -- nothing is checked for the
  // first time on the recording screen itself.
  useFocusEffect(
    useCallback(() => {
      if (!isWeb) {
        if (!cameraPermission?.granted && cameraPermission?.canAskAgain !== false) {
          requestCameraPermission().catch(() => {});
        }
        if (!microphonePermission?.granted && microphonePermission?.canAskAgain !== false) {
          requestMicrophonePermission().catch(() => {});
        }
        if (!locationPermission?.granted && locationPermission?.canAskAgain !== false) {
          requestLocationPermission().catch(() => {});
        }
      }

      checkBackend();
      healthTimerRef.current = setInterval(checkBackend, HEALTH_POLL_MS);

      return () => {
        if (healthTimerRef.current) {
          clearInterval(healthTimerRef.current);
          healthTimerRef.current = null;
        }
      };
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isWeb, cameraPermission?.granted, microphonePermission?.granted, locationPermission?.granted])
  );

  const openSettings = () => {
    Linking.openSettings().catch(() => {});
  };

  const readiness: ReadinessItem[] = [
    {
      key: 'camera',
      label: 'Camera',
      icon: 'camera',
      ready: isWeb ? false : !!cameraPermission?.granted,
      desc: isWeb ? 'Native runtime required' : cameraPermission?.granted ? 'Visual evidence' : cameraPermission?.canAskAgain === false ? 'Denied -- tap to open Settings' : 'Tap to grant access',
      onPress: isWeb || cameraPermission?.granted ? undefined : cameraPermission?.canAskAgain === false ? openSettings : () => requestCameraPermission().catch(() => {}),
    },
    {
      key: 'mic',
      label: 'Microphone',
      icon: 'mic',
      ready: isWeb ? false : !!microphonePermission?.granted,
      desc: isWeb ? 'Native runtime required' : microphonePermission?.granted ? 'Music identification' : microphonePermission?.canAskAgain === false ? 'Denied -- tap to open Settings' : 'Tap to grant access',
      onPress: isWeb || microphonePermission?.granted ? undefined : microphonePermission?.canAskAgain === false ? openSettings : () => requestMicrophonePermission().catch(() => {}),
    },
    {
      key: 'location',
      label: 'Location',
      icon: 'location',
      ready: isWeb ? false : !!locationPermission?.granted,
      desc: isWeb ? 'Native runtime required' : locationPermission?.granted ? 'Venue proof' : locationPermission?.canAskAgain === false ? 'Denied -- tap to open Settings' : 'Tap to grant access',
      onPress: isWeb || locationPermission?.granted ? undefined : locationPermission?.canAskAgain === false ? openSettings : () => requestLocationPermission().catch(() => {}),
    },
    {
      key: 'backend',
      label: 'Backend',
      icon: 'cloud-done',
      ready: backendState === 'online',
      desc: backendState === 'online' ? 'Server connected' : backendState === 'offline' ? 'Unreachable -- tap to retry' : 'Checking...',
      onPress: backendState === 'online' ? undefined : checkBackend,
    },
  ];

  const allReady = !isWeb && readiness.every((item) => item.ready);

  const loadData = useCallback(async () => {
    try {
      const [trustRes, subsRes, draftsRes] = await Promise.allSettled([
        api.getTrust(),
        api.getSubmissions(),
        listNativeEvidenceItems(user?.user_id || null),
      ]);
      if (trustRes.status === 'fulfilled') setTrust(trustRes.value);
      if (subsRes.status === 'fulfilled') setRecentSubs(subsRes.value.slice(0, 3));
      if (draftsRes.status === 'fulfilled') {
        setRecoverableDrafts(draftsRes.value.filter((item) => (
          item.ownerUserId === user?.user_id && ['DRAFT_REVIEW', 'RECOVERED_REVIEW'].includes(item.state)
        )));
      }
    } catch (e) {
      console.log('Load error', e);
    } finally {
      setRefreshing(false);
    }
  }, [user?.user_id]);

  const resumeRecoveredDraft = (item: NativeEvidenceItem) => {
    try {
      const manifest = JSON.parse(String(item.manifestJson || '{}'));
      const routeParams = manifest.routeParams || {};
      router.push({
        pathname: '/review-submission',
        params: {
          ...routeParams,
          videoUri: item.mediaUri || routeParams.videoUri,
          captureDraftId: item.id,
          custodyRecovered: item.state === 'RECOVERED_REVIEW' || item.recovered ? '1' : '0',
        },
      });
    } catch {
      // Keep the native record visible; never delete an unreadable recovery manifest.
    }
  };

  useEffect(() => {
    loadData();
  }, [loadData]);

  const onRefresh = () => {
    setRefreshing(true);
    loadData();
    checkBackend();
  };

  const tierColors: Record<string, string> = {
    'new': COLORS.status.info,
    'trusted': COLORS.status.success,
    'high-trust': COLORS.accent.primary,
    'restricted': COLORS.status.warning,
    'banned': COLORS.status.error,
  };

  return (
    <SafeAreaView style={styles.container} testID="capture-home-screen">
      <ScrollView
        contentContainerStyle={styles.scroll}
        showsVerticalScrollIndicator={false}
        refreshControl={<RefreshControl refreshing={refreshing} onRefresh={onRefresh} tintColor={COLORS.accent.primary} />}
      >
        <View style={styles.header}>
          <Text style={styles.greeting}>Ready to capture</Text>
          <Text style={styles.userName}>{user?.display_name || 'Contributor'}</Text>
        </View>

        <FirstTimeHint
          id="home_value_prop"
          icon="cash-outline"
          text="Each capture helps confirm a real public play, so royalties can be routed to the right artist."
        />

        {trust && (
          <View style={styles.trustBadge}>
            <View style={[styles.trustDot, { backgroundColor: tierColors[trust.trust_tier] || COLORS.status.info }]} />
            <Text style={styles.trustText}>{(trust.trust_tier || 'new').toUpperCase()}</Text>
            <Text style={styles.trustLimit}>
              {trust.limits?.daily_limit ?? 3} captures/day
            </Text>
          </View>
        )}

        {needsReenroll && (
          <TouchableOpacity
            style={styles.reenrollBanner}
            onPress={() => router.push('/reenroll')}
            testID="home-reenroll-banner"
          >
            <Ionicons name="shield-half-outline" size={18} color={COLORS.accent.primary} />
            <Text style={styles.reenrollBannerText}>
              Verify this device to unlock capturing — tap to finish re-enrollment.
            </Text>
            <Ionicons name="chevron-forward" size={16} color={COLORS.accent.primary} />
          </TouchableOpacity>
        )}

        {recoverableDrafts.length > 0 && (
          <TouchableOpacity
            style={styles.recoveryBanner}
            onPress={() => resumeRecoveredDraft(recoverableDrafts[0])}
            testID="home-recovered-evidence-banner"
          >
            <Ionicons name="cloud-offline-outline" size={20} color={COLORS.status.warning} />
            <View style={styles.recoveryBannerCopy}>
              <Text style={styles.recoveryBannerTitle}>EVIDENCE RECOVERED</Text>
              <Text style={styles.recoveryBannerText}>
                {recoverableDrafts.length === 1
                  ? 'A durable capture survived an interrupted app session. Tap to finish review.'
                  : `${recoverableDrafts.length} durable captures need review. Tap to resume the oldest.`}
              </Text>
            </View>
            <Ionicons name="chevron-forward" size={16} color={COLORS.status.warning} />
          </TouchableOpacity>
        )}

        <TouchableOpacity
          style={[styles.captureBtn, (!allReady || needsReenroll) && styles.captureBtnDisabled]}
          onPress={() => router.push(needsReenroll ? '/reenroll' : '/capture-journey')}
          activeOpacity={0.8}
          disabled={!allReady && !needsReenroll}
          testID="start-capture-btn"
        >
          <Ionicons name={needsReenroll ? 'lock-closed' : 'radio-button-on'} size={28} color={COLORS.text.inverse} />
          <Text style={styles.captureBtnText}>
            {isWeb ? 'WEB PREVIEW ONLY' : needsReenroll ? 'VERIFY DEVICE FIRST' : allReady ? 'START CAPTURE' : 'WAITING ON READINESS'}
          </Text>
        </TouchableOpacity>

        {isWeb && (
          <View style={styles.webNotice}>
            <Ionicons name="desktop-outline" size={18} color={COLORS.status.warning} />
            <Text style={styles.webNoticeText}>
              Expo web supports auth and review flows, but the live recorder for the mobile pilot requires iOS or Android native runtime.
            </Text>
          </View>
        )}

        <Text style={styles.sectionTitle}>READINESS</Text>
        <View style={styles.readinessGrid}>
          {readiness.map((item) => (
            <TouchableOpacity
              key={item.key}
              style={[styles.readinessCard, item.ready && styles.readinessCardReady]}
              onPress={item.onPress}
              disabled={!item.onPress}
              activeOpacity={item.onPress ? 0.7 : 1}
              testID={`readiness-${item.key}`}
            >
              <Ionicons
                name={item.icon as any}
                size={22}
                color={item.ready ? COLORS.status.success : COLORS.text.tertiary}
              />
              <Text style={styles.readinessLabel}>{item.label}</Text>
              <Text style={styles.readinessDesc}>{item.desc}</Text>
              <View style={[styles.statusDot, { backgroundColor: item.ready ? COLORS.status.success : COLORS.text.tertiary }]} />
            </TouchableOpacity>
          ))}
        </View>

        <Text style={styles.sectionTitle}>CAPTURE GUIDANCE</Text>
        <View style={styles.guideCard}>
          {[
            { icon: 'storefront', text: 'Capture clear venue context — signage, interior' },
            { icon: 'musical-notes', text: 'Keep audio clear — avoid covering the microphone' },
            { icon: 'hand-left', text: 'Hold steady — minimize movement' },
          ].map((g, i) => (
            <View key={i} style={styles.guideRow}>
              <Ionicons name={g.icon as any} size={18} color={COLORS.accent.primary} />
              <Text style={styles.guideText}>{g.text}</Text>
            </View>
          ))}
        </View>

        {recentSubs.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>RECENT SUBMISSIONS</Text>
            {recentSubs.map((sub) => (
              <TouchableOpacity
                key={sub.submission_id}
                style={styles.subRow}
                onPress={() => router.push({ pathname: '/submission-detail', params: { id: sub.submission_id } })}
                testID={`recent-sub-${sub.reference_id}`}
              >
                <View>
                  <Text style={styles.subRef}>{sub.reference_id}</Text>
                  <Text style={styles.subDate}>{new Date(sub.created_at).toLocaleDateString()}</Text>
                </View>
                <View style={[styles.statusChip, { backgroundColor: getStatusColor(sub.status) + '22' }]}>
                  <Text style={[styles.statusText, { color: getStatusColor(sub.status) }]}>
                    {sub.status.toUpperCase()}
                  </Text>
                </View>
              </TouchableOpacity>
            ))}
          </>
        )}
      </ScrollView>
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
  scroll: { padding: SIZES.lg, paddingBottom: 100 },
  header: { marginBottom: SIZES.md },
  greeting: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, letterSpacing: 2, fontWeight: '600' },
  userName: { fontSize: FONT_SIZES.xxxl, fontWeight: '900', color: COLORS.text.primary, marginTop: 4 },
  trustBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 12,
    marginBottom: SIZES.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 8,
  },
  trustDot: { width: 10, height: 10, borderRadius: 5 },
  trustText: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, letterSpacing: 1 },
  trustLimit: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginLeft: 'auto' },
  reenrollBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.accent.dim,
    borderWidth: 1,
    borderColor: COLORS.accent.primary + '55',
    borderRadius: RADIUS.md,
    padding: SIZES.md,
    marginBottom: SIZES.md,
  },
  reenrollBannerText: { flex: 1, color: COLORS.text.primary, fontSize: FONT_SIZES.sm, lineHeight: 19 },
  recoveryBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    backgroundColor: COLORS.status.warning + '14',
    borderWidth: 1,
    borderColor: COLORS.status.warning + '55',
    borderRadius: RADIUS.md,
    padding: SIZES.md,
    marginBottom: SIZES.md,
  },
  recoveryBannerCopy: { flex: 1, gap: 2 },
  recoveryBannerTitle: { color: COLORS.status.warning, fontSize: FONT_SIZES.xs, fontWeight: '800', letterSpacing: 1 },
  recoveryBannerText: { color: COLORS.text.primary, fontSize: FONT_SIZES.sm, lineHeight: 19 },
  captureBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.lg,
    height: 72,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    marginBottom: SIZES.xl,
    shadowColor: COLORS.accent.primary,
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 12,
    elevation: 8,
  },
  captureBtnDisabled: {
    opacity: 0.55,
  },
  captureBtnText: { fontSize: FONT_SIZES.lg, fontWeight: '900', color: COLORS.text.inverse, letterSpacing: 2 },
  webNotice: {
    flexDirection: 'row',
    gap: 10,
    backgroundColor: COLORS.status.warning + '14',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.status.warning + '33',
    padding: SIZES.md,
    marginBottom: SIZES.md,
  },
  webNoticeText: {
    flex: 1,
    color: COLORS.text.primary,
    fontSize: FONT_SIZES.sm,
    lineHeight: 20,
  },
  sectionTitle: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 3,
    marginBottom: SIZES.sm,
    marginTop: SIZES.md,
  },
  readinessGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: SIZES.md },
  readinessCard: {
    width: '48%',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    padding: 14,
    borderWidth: 1,
    borderColor: COLORS.border,
    flexGrow: 1,
    flexBasis: '45%',
  },
  readinessCardReady: { borderColor: COLORS.status.success + '44' },
  readinessLabel: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, marginTop: 8 },
  readinessDesc: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  statusDot: { width: 6, height: 6, borderRadius: 3, position: 'absolute', top: 14, right: 14 },
  guideCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 12,
    marginBottom: SIZES.md,
  },
  guideRow: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  guideText: { fontSize: FONT_SIZES.sm, color: COLORS.text.primary, flex: 1 },
  subRow: {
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
  subRef: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary, fontFamily: FONTS.data },
  subDate: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  statusChip: { borderRadius: RADIUS.sm, paddingHorizontal: 8, paddingVertical: 4 },
  statusText: { fontSize: FONT_SIZES.xs, fontWeight: '700', letterSpacing: 0.5 },
});
