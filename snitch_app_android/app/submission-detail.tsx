import React, { useState, useEffect } from 'react';
import { View, Text, StyleSheet, ScrollView, TouchableOpacity, ActivityIndicator } from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { api } from '../src/services/api';
import {
  getLatestRadioEndpoint,
  parseRadioEvidenceParam,
  summarizeRadioEndpoint,
} from '../src/services/radioEvidence';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';

const STATUS_LABELS: Record<string, { label: string; color: string; desc: string }> = {
  received: { label: 'RECEIVED', color: COLORS.status.info, desc: 'Submission received by server' },
  uploaded: { label: 'UPLOADED', color: COLORS.accent.primary, desc: 'Raw video uploaded and awaiting finalize' },
  processing: { label: 'PROCESSING', color: COLORS.accent.primary, desc: 'Being analyzed for content' },
  ready: { label: 'READY', color: COLORS.status.success, desc: 'Analysis complete' },
  failed: { label: 'FAILED', color: COLORS.status.error, desc: 'Processing encountered an error' },
  duplicate: { label: 'DUPLICATE', color: COLORS.status.warning, desc: 'Similar evidence already exists' },
  'low confidence': { label: 'LOW CONFIDENCE', color: COLORS.status.warning, desc: 'Evidence quality below threshold' },
  low_confidence: { label: 'LOW CONFIDENCE', color: COLORS.status.warning, desc: 'Evidence quality below threshold' },
  'not reward eligible': { label: 'NOT ELIGIBLE', color: COLORS.text.secondary, desc: 'Does not qualify for rewards' },
  not_reward_eligible: { label: 'NOT ELIGIBLE', color: COLORS.text.secondary, desc: 'Does not qualify for rewards' },
  'confirmed actionable': { label: 'CONFIRMED', color: COLORS.status.success, desc: 'Verified actionable evidence' },
  confirmed_actionable: { label: 'CONFIRMED', color: COLORS.status.success, desc: 'Verified actionable evidence' },
  held: { label: 'HELD', color: COLORS.accent.primary, desc: 'Reward in hold period' },
  paid: { label: 'PAID', color: COLORS.status.success, desc: 'Reward disbursed' },
  reversed: { label: 'REVERSED', color: COLORS.status.error, desc: 'Reward reversed' },
};
const LIVE_STATUS_SET = new Set(['received', 'uploaded', 'processing']);

export default function SubmissionDetailScreen() {
  const router = useRouter();
  const { id } = useLocalSearchParams<{ id: string }>();
  const [sub, setSub] = useState<any>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    if (!id) return;
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | null = null;

    const loadDetail = async () => {
      try {
        const detail = await api.getSubmissionStatus(id);
        if (cancelled) return;
        setSub(detail);

        if (LIVE_STATUS_SET.has(detail.status)) {
          pollTimer = setTimeout(() => {
            loadDetail().catch(() => {});
          }, 3000);
        }
      } catch (e) {
        console.log('Detail load error', e);
        try {
          const subs = await api.getSubmissions();
          const found = subs.find((s: any) => s.submission_id === id);
          if (!cancelled && found) {
            setSub(found);
          }
        } catch {}
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }

      return undefined;
    };

    loadDetail().catch(() => {});

    return () => {
      cancelled = true;
      if (pollTimer) {
        clearTimeout(pollTimer);
      }
    };
  }, [id]);

  if (loading) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.center}>
          <ActivityIndicator color={COLORS.accent.primary} size="large" />
        </View>
      </SafeAreaView>
    );
  }

  if (!sub) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.headerRow}>
          <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} testID="detail-back-btn">
            <Ionicons name="chevron-back" size={24} color={COLORS.text.primary} />
          </TouchableOpacity>
          <Text style={styles.headerTitle}>SUBMISSION DETAIL</Text>
          <View style={{ width: 44 }} />
        </View>
        <View style={styles.center}>
          <Ionicons name="alert-circle-outline" size={48} color={COLORS.text.tertiary} />
          <Text style={styles.emptyText}>Submission not found</Text>
        </View>
      </SafeAreaView>
    );
  }

  const statusInfo = STATUS_LABELS[sub.status] || { label: sub.status.toUpperCase(), color: COLORS.text.secondary, desc: '' };
  const sourceClass = sub.source_class
    ? String(sub.source_class).replaceAll('_', ' ').toUpperCase()
    : 'PENDING';
  const radioEvidence = parseRadioEvidenceParam(sub.radio_evidence);
  const wifiEvidence = getLatestRadioEndpoint(radioEvidence, 'wifi');
  const bluetoothEvidence = getLatestRadioEndpoint(radioEvidence, 'bluetooth');
  const bluetoothDevices = bluetoothEvidence?.devices || [];

  return (
    <SafeAreaView style={styles.container} testID="submission-detail-screen">
      <View style={styles.headerRow}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} testID="detail-back-btn">
          <Ionicons name="chevron-back" size={24} color={COLORS.text.primary} />
        </TouchableOpacity>
        <Text style={styles.headerTitle}>SUBMISSION</Text>
        <View style={{ width: 44 }} />
      </View>

      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        {/* Status Banner */}
        <View style={[styles.statusBanner, { backgroundColor: statusInfo.color + '15', borderColor: statusInfo.color + '33' }]}>
          <View style={[styles.statusDot, { backgroundColor: statusInfo.color }]} />
          <View style={styles.statusInfo}>
            <Text style={[styles.statusLabel, { color: statusInfo.color }]}>{statusInfo.label}</Text>
            <Text style={styles.statusDesc}>{statusInfo.desc}</Text>
          </View>
        </View>

        {/* Reference */}
        <View style={styles.refSection}>
          <Text style={styles.refId}>{sub.reference_id}</Text>
          <Text style={styles.refDate}>{new Date(sub.created_at).toLocaleString()}</Text>
        </View>

        {/* Details */}
        <Text style={styles.sectionTitle}>CAPTURE DETAILS</Text>
        <View style={styles.detailCard}>
          <DetailRow label="Duration" value={`${sub.duration_seconds || 0}s`} />
          <DetailRow label="File Size" value={`${Math.round((sub.file_size || 0) / 1024)} KB`} />
          <DetailRow label="Media Hash" value={sub.media_hash ? `${sub.media_hash.slice(0, 20)}...` : '—'} mono />
          <DetailRow label="Start Location" value={sub.start_lat ? `${sub.start_lat.toFixed(4)}, ${sub.start_lng?.toFixed(4)}` : '—'} />
          <DetailRow label="End Location" value={sub.end_lat ? `${sub.end_lat.toFixed(4)}, ${sub.end_lng?.toFixed(4)}` : '—'} />
          <DetailRow label="GPS Accuracy" value={formatAccuracyPair(sub.start_accuracy, sub.end_accuracy)} />
          <DetailRow label="Device" value={sub.device_model || '—'} />
          <DetailRow label="App Version" value={sub.app_version || '—'} last />
        </View>

        <Text style={styles.sectionTitle}>RADIO</Text>
        <View style={styles.detailCard}>
          <DetailRow label="Wi-Fi Status" value={String(wifiEvidence?.status || 'unavailable').toUpperCase()} />
          <DetailRow label="Wi-Fi Summary" value={summarizeRadioEndpoint(wifiEvidence)} />
          <DetailRow label="Wi-Fi BSSID" value={wifiEvidence?.bssid || '—'} mono />
          <DetailRow label="Bluetooth Status" value={String(bluetoothEvidence?.status || 'unavailable').toUpperCase()} />
          <DetailRow label="Bluetooth Summary" value={summarizeRadioEndpoint(bluetoothEvidence)} />
          <DetailRow label="BLE Devices" value={bluetoothEvidence?.deviceCount != null ? String(bluetoothEvidence.deviceCount) : '—'} last />
        </View>

        {bluetoothDevices.length > 0 && (
          <>
            <Text style={styles.sectionTitle}>NEARBY BLE DEVICES</Text>
            <View style={styles.bleList}>
              {bluetoothDevices.map((device: any) => (
                <View key={device.id} style={styles.bleCard}>
                  <View style={styles.bleCardHeader}>
                    <Text style={styles.bleDeviceName} numberOfLines={1}>
                      {device.name || device.localName || 'Unnamed BLE device'}
                    </Text>
                    <Text style={styles.bleRssi}>
                      {typeof device.rssi === 'number' ? `${Math.round(device.rssi)} dBm` : 'RSSI n/a'}
                    </Text>
                  </View>
                  {device.localName && device.localName !== device.name && (
                    <Text style={styles.bleMeta}>Local name: {device.localName}</Text>
                  )}
                  <Text style={[styles.bleMeta, styles.bleMono]} numberOfLines={1}>
                    ID: {device.id}
                  </Text>
                  {Array.isArray(device.serviceUUIDs) && device.serviceUUIDs.length > 0 && (
                    <Text style={styles.bleMeta} numberOfLines={2}>
                      Services: {device.serviceUUIDs.slice(0, 3).join(', ')}
                    </Text>
                  )}
                  <Text style={styles.bleMeta}>
                    Manufacturer data: {device.manufacturerDataPresent ? 'present' : 'not present'}
                  </Text>
                </View>
              ))}
            </View>
          </>
        )}

        {/* Analysis */}
        <Text style={styles.sectionTitle}>ANALYSIS</Text>
        <View style={styles.detailCard}>
          <DetailRow label="Selected Venue" value={sub.selected_venue_name || '—'} />
          <DetailRow label="Venue Source" value={sub.selected_venue_provider ? String(sub.selected_venue_provider).replace(/_/g, ' ').toUpperCase() : '—'} />
          <DetailRow label="Classifier Mode" value={sub.source_classifier_mode ? String(sub.source_classifier_mode).toUpperCase() : 'PENDING'} />
          <DetailRow label="Classifier Model" value={sub.source_model_version ? String(sub.source_model_version).toUpperCase() : 'Pending'} />
          <DetailRow label="Venue Match" value={sub.matched_venue || sub.selected_venue_name || 'Pending'} />
          <DetailRow label="Song Identified" value={sub.matched_song || 'Pending'} />
          <DetailRow label="Analyst Result" value={sub.analyst_result || 'Pending'} />
          <DetailRow label="Source Class" value={sourceClass} />
          <DetailRow label="Source Confidence" value={sub.source_confidence != null ? `${Math.round(Number(sub.source_confidence) * 100)}%` : 'Pending'} />
          <DetailRow label="Source Summary" value={sub.source_summary || 'Pending'} last />
        </View>

        {/* Reward */}
        <Text style={styles.sectionTitle}>REWARD</Text>
        <View style={styles.detailCard}>
          <DetailRow label="Reward State" value={(sub.reward_state || 'Pending').toUpperCase()} />
          <DetailRow label="Amount" value={sub.reward_amount ? `₹${sub.reward_amount}` : '—'} />
          {sub.rejection_reason && (
            <DetailRow label="Rejection Reason" value={sub.rejection_reason} last />
          )}
          {!sub.rejection_reason && <DetailRow label="Hold Period" value="7 days" last />}
        </View>

        {/* Notes */}
        {(sub.business_name || sub.note) && (
          <>
            <Text style={styles.sectionTitle}>NOTES</Text>
            <View style={styles.detailCard}>
              {sub.business_name && <DetailRow label="Business Name" value={sub.business_name} />}
              {sub.gstin && <DetailRow label="GSTIN" value={sub.gstin} />}
              {sub.note && <DetailRow label="Note" value={sub.note} last />}
            </View>
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function DetailRow({ label, value, mono, last }: { label: string; value: string; mono?: boolean; last?: boolean }) {
  return (
    <View style={[detailStyles.row, !last && detailStyles.border]}>
      <Text style={detailStyles.label}>{label}</Text>
      <Text style={[detailStyles.value, mono && detailStyles.mono]} numberOfLines={2}>{value}</Text>
    </View>
  );
}

function formatAccuracyPair(startAccuracy?: number | null, endAccuracy?: number | null) {
  const format = (value?: number | null) => (
    typeof value === 'number' && Number.isFinite(value) ? `${Math.round(value)} m` : null
  );

  const start = format(startAccuracy);
  const end = format(endAccuracy);

  if (start && end) {
    return `start ${start} / end ${end}`;
  }

  return start || end || '—';
}

const detailStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingVertical: 12 },
  border: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  label: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, flex: 1 },
  value: { fontSize: FONT_SIZES.sm, fontWeight: '600', color: COLORS.text.primary, flex: 1, textAlign: 'right' },
  mono: { fontFamily: FONTS.data },
});

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  center: { flex: 1, justifyContent: 'center', alignItems: 'center', gap: 12 },
  headerRow: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: SIZES.md, paddingVertical: SIZES.sm,
  },
  backBtn: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  headerTitle: { fontSize: FONT_SIZES.lg, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 2 },
  scroll: { padding: SIZES.lg, paddingBottom: 100 },
  statusBanner: {
    flexDirection: 'row', alignItems: 'center',
    borderRadius: RADIUS.lg, padding: SIZES.md, borderWidth: 1, marginBottom: SIZES.lg, gap: 12,
  },
  statusDot: { width: 12, height: 12, borderRadius: 6 },
  statusInfo: { flex: 1 },
  statusLabel: { fontSize: FONT_SIZES.sm, fontWeight: '900', letterSpacing: 1 },
  statusDesc: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  refSection: { marginBottom: SIZES.lg },
  refId: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, fontFamily: FONTS.data, letterSpacing: 2 },
  refDate: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, marginTop: 4 },
  sectionTitle: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.text.secondary, letterSpacing: 3, marginBottom: SIZES.sm },
  bleList: { gap: SIZES.sm, marginBottom: SIZES.lg },
  bleCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    gap: 6,
  },
  bleCardHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 12 },
  bleDeviceName: { flex: 1, fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.text.primary },
  bleRssi: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.accent.primary, fontFamily: FONTS.data },
  bleMeta: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, lineHeight: 18 },
  bleMono: { fontFamily: FONTS.data },
  detailCard: {
    backgroundColor: COLORS.bg.secondary, borderRadius: RADIUS.lg,
    paddingHorizontal: SIZES.md, borderWidth: 1, borderColor: COLORS.border, marginBottom: SIZES.lg,
  },
  emptyText: { fontSize: FONT_SIZES.lg, fontWeight: '700', color: COLORS.text.primary },
});
