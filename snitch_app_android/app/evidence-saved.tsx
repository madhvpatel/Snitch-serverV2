import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { SafeAreaView } from 'react-native-safe-area-context';
import { api } from '../src/services/api';
import {
  getOutboxEntry,
  retryOutboxEntry,
  subscribeOutbox,
  type OutboxEntry,
} from '../src/services/outbox';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../src/constants/theme';
import { useAuth } from '../src/context/AuthContext';

// Phase 1 quick-ID terminal states. The agent lands here THE MOMENT the
// capture is committed to the on-device outbox — upload, verification,
// signing and identification all continue in the background; this screen
// narrates progress and the agent can leave at any point (the result also
// appears in their submissions list).
const TERMINAL_STATUSES = new Set(['identified', 'needs_advanced', 'ready', 'failed']);
const POLL_INTERVAL_MS = 2500;
const POLL_BUDGET_MS = 60000;

type QuickIdSong = {
  title?: string | null;
  artist?: string | null;
  label?: string | null;
  rights_org?: string | null;
};

const OUTBOX_PROGRESS_LABEL: Record<string, string> = {
  queued: 'Waiting to send…',
  creating: 'Registering evidence…',
  completing: 'Verifying upload…',
  finalizing: 'Signing & submitting…',
};

export default function EvidenceSavedScreen() {
  const router = useRouter();
  const { user } = useAuth();
  const params = useLocalSearchParams<{
    outboxId?: string;
    id?: string;
    reference?: string;
    status?: string;
    recognized?: string;
    songTitle?: string;
    songArtist?: string;
    songLabel?: string;
    songRightsOrg?: string;
  }>();
  const outboxId = typeof params.outboxId === 'string' ? params.outboxId : '';

  // Outbox phase: live entry state while the background hand-off runs.
  const [entry, setEntry] = useState<OutboxEntry | null>(() => getOutboxEntry(outboxId));
  const [online, setOnline] = useState<boolean | null>(null);
  useEffect(() => {
    if (!outboxId) return undefined;
    return subscribeOutbox(() => setEntry(getOutboxEntry(outboxId)));
  }, [outboxId]);
  useEffect(() => NetInfo.addEventListener((network) => setOnline(Boolean(network.isConnected))), []);
  const accountMismatch = Boolean(entry?.ownerUserId && entry.ownerUserId !== user?.user_id);

  // Server phase: once the outbox finalizes (or when arriving via the old
  // params flow), poll for the quick-ID result.
  const submissionId = accountMismatch
    ? ''
    : (entry?.state === 'done' ? entry.submissionId : null)
      || (typeof params.id === 'string' ? params.id : '');
  const reference = !accountMismatch
    ? entry?.reference || (typeof params.reference === 'string' ? params.reference : '')
    : '';

  const initialStatus = !accountMismatch && typeof params.status === 'string' ? params.status : '';
  const [status, setStatus] = useState(initialStatus);
  const [song, setSong] = useState<QuickIdSong | null>(
    !accountMismatch && params.recognized === '1' && params.songTitle
      ? {
        title: params.songTitle,
        artist: typeof params.songArtist === 'string' ? params.songArtist : null,
        label: typeof params.songLabel === 'string' ? params.songLabel : null,
        rights_org: typeof params.songRightsOrg === 'string' ? params.songRightsOrg : null,
      }
      : null,
  );
  const stopped = useRef(false);

  useEffect(() => {
    if (!submissionId || song || TERMINAL_STATUSES.has(status)) {
      return undefined;
    }
    stopped.current = false;
    const deadline = Date.now() + POLL_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | null = null;

    const poll = async () => {
      if (stopped.current) return;
      const latest = await api.getSubmissionStatus(submissionId).catch(() => null);
      if (stopped.current) return;
      if (latest?.status) {
        setStatus(latest.status);
        if (latest.recognized && latest.song?.title) {
          setSong(latest.song);
          return;
        }
        if (TERMINAL_STATUSES.has(latest.status)) {
          return;
        }
      }
      if (Date.now() < deadline) {
        timer = setTimeout(poll, POLL_INTERVAL_MS);
      }
    };

    poll();
    return () => {
      stopped.current = true;
      if (timer) clearTimeout(timer);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [submissionId]);

  const recognized = Boolean(song?.title);
  const songTitle = song?.title || '';
  const handingOff = Boolean(entry && !accountMismatch && entry.state !== 'done' && entry.state !== 'blocked');
  const blocked = entry?.state === 'blocked' || accountMismatch;
  const identifying = !handingOff && !blocked && !recognized && !TERMINAL_STATUSES.has(status);

  const outboxProgressLine = entry
    ? (online === false
      ? 'Offline — evidence is safe and will resume when a network returns.'
      : entry.state === 'uploading'
      ? `Uploading ${entry.uploadedChunks.length}/${entry.totalChunks}…`
      : OUTBOX_PROGRESS_LABEL[entry.state] || 'Working…')
    : '';

  const blockedCopy = (() => {
    if (accountMismatch) return 'This queued evidence belongs to another account. Sign in as its original owner; it has not been uploaded by this account.';
    switch (entry?.nativeState) {
      case 'SESSION_EXPIRED_RECAPTURE':
        return 'The server-issued capture session expired. These bytes remain protected locally, but the evidence must be recaptured under a fresh session.';
      case 'CONTRACT_UPGRADE_RECAPTURE':
        return 'The server now requires a newer evidence contract. This record remains in its original version and cannot be relabelled; recapture is required.';
      case 'APP_UPGRADE_REQUIRED':
        return 'This app release is below the server minimum. Update the app, then reopen it to resume the same protected capture.';
      case 'AMBIGUOUS_COMPLETION':
        return 'The server reported a used session but could not prove this submission was sealed. The capture is retained for support reconciliation.';
      case 'AUTH_REQUIRED':
        return 'Your session expired. Sign in again as the capture owner to resume.';
      case 'ORIGIN_MISMATCH':
        return 'This evidence is pinned to the production origin where it was created and cannot be sent to the current host.';
      case 'ACCOUNT_MISMATCH':
        return 'This evidence belongs to a different account and cannot be viewed or uploaded here.';
      case 'ACCOUNT_OR_INSTALL_REJECTED':
        return 'The server rejected this account or device-install binding. The capture remains protected for support review.';
      case 'SIGNING_KEY_UNAVAILABLE':
        return 'The historical signing key for this capture is unavailable. It cannot be signed under a replacement key; retain the device for support review.';
      case 'MISSING_LOCAL_FILE':
        return 'The durable record exists but its protected media file is missing. Nothing was silently discarded; retain the device for investigation.';
      case 'VENUE_PHOTO_RECOVERY_MISMATCH':
        return 'The optional venue photo did not match its native custody record after recovery. The video and recovery files were retained; keep the device for investigation.';
      case 'IMMUTABLE_RECOVERY_MISMATCH':
        return 'The recovered queue metadata did not match the capture identity or hash commitment. Nothing was uploaded or discarded; keep the device for investigation.';
      case 'LEGACY_IDENTITY_BINDING_REQUIRED':
        return 'This legacy queue row has no trustworthy account and origin binding. It remains untouched and cannot upload until support resolves custody.';
      case 'VENUE_PHOTO_HASH_MISMATCH':
      case 'VENUE_PHOTO_SERVER_HASH_MISMATCH':
        return 'The optional venue photo failed a custody hash check. The capture and recovery files remain retained for investigation.';
      case 'HASH_MISMATCH':
        return 'The server-assembled video did not match the local capture hash. Finalization stopped and the local evidence remains retained.';
      case 'AMBIGUOUS_CREATE':
        return 'The capture session was already used, but the server response did not prove it belongs to these exact bytes. Nothing was duplicated or discarded.';
      default:
        return `The capture remains protected on this device, but the server permanently rejected it: ${entry?.error || 'unknown error'}`;
    }
  })();
  const requiresDeviceInvestigation = accountMismatch || [
    'AMBIGUOUS_COMPLETION',
    'MISSING_LOCAL_FILE',
    'VENUE_PHOTO_RECOVERY_MISMATCH',
    'IMMUTABLE_RECOVERY_MISMATCH',
    'LEGACY_IDENTITY_BINDING_REQUIRED',
    'VENUE_PHOTO_HASH_MISMATCH',
    'VENUE_PHOTO_SERVER_HASH_MISMATCH',
    'HASH_MISMATCH',
    'AMBIGUOUS_CREATE',
    'SIGNING_KEY_UNAVAILABLE',
  ].includes(entry?.nativeState || '');

  return (
    <SafeAreaView style={styles.container} testID="evidence-saved-screen">
      <View style={styles.content}>
        <View style={[styles.badge, !recognized && styles.badgePending]}>
          <Ionicons
            name={recognized ? 'musical-notes' : 'shield-checkmark'}
            size={56}
            color={recognized ? COLORS.accent.primary : COLORS.status.success}
          />
        </View>

        {handingOff ? (
          <>
            <Text style={styles.title}>EVIDENCE SECURED</Text>
            <Text style={styles.subtitle}>
              Your capture is stored safely on this device and is being handed off in the
              background. You&apos;re free to move on — it will keep sending even on a weak signal.
            </Text>
            {entry?.recovered ? (
              <Text style={styles.recoveryText}>Recovered after an interrupted app/OS session.</Text>
            ) : null}
            <View style={styles.identifyingRow} testID="outbox-progress">
              <ActivityIndicator size="small" color={COLORS.accent.primary} />
              <Text style={styles.identifyingText}>{outboxProgressLine}</Text>
            </View>
          </>
        ) : blocked ? (
          <>
            <Text style={styles.title}>NEEDS ATTENTION</Text>
            <Text style={styles.subtitle}>
              {blockedCopy}
            </Text>
            {entry?.nativeState === 'APP_UPGRADE_REQUIRED' || requiresDeviceInvestigation ? null : (
              <TouchableOpacity
                style={styles.retryBtn}
                onPress={() => {
                  if (entry?.nativeState === 'SESSION_EXPIRED_RECAPTURE'
                    || entry?.nativeState === 'CONTRACT_UPGRADE_RECAPTURE') {
                    router.replace('/capture-journey');
                  } else if (!accountMismatch && entry) {
                    retryOutboxEntry(entry.id);
                  }
                }}
                testID="outbox-retry-btn"
              >
                <Text style={styles.retryText}>
                  {entry?.nativeState?.includes('RECAPTURE') ? 'START A NEW CAPTURE' : 'RECHECK STATUS'}
                </Text>
              </TouchableOpacity>
            )}
          </>
        ) : recognized && songTitle ? (
          <>
            <Text style={styles.title}>TRACK IDENTIFIED</Text>
            <Text style={styles.subtitle}>
              We recognised the music in your capture — a step toward routing the royalty to the right artist. Full review runs next.
            </Text>
            <View style={styles.songCard} testID="quick-id-song-card">
              <Text style={styles.songTitle} numberOfLines={2}>{songTitle}</Text>
              {song?.artist ? <Text style={styles.songArtist}>{song.artist}</Text> : null}
              <View style={styles.songMetaRow}>
                {song?.label ? (
                  <View style={styles.songMetaPill}>
                    <Ionicons name="business-outline" size={13} color={COLORS.text.secondary} />
                    <Text style={styles.songMetaText} numberOfLines={1}>{song.label}</Text>
                  </View>
                ) : null}
                {song?.rights_org ? (
                  <View style={styles.songMetaPill}>
                    <Ionicons name="ribbon-outline" size={13} color={COLORS.text.secondary} />
                    <Text style={styles.songMetaText} numberOfLines={1}>{song.rights_org}</Text>
                  </View>
                ) : null}
              </View>
            </View>
          </>
        ) : identifying ? (
          <>
            <Text style={styles.title}>EVIDENCE SECURED</Text>
            <Text style={styles.subtitle}>
              Your capture is signed, verified, and safely handed off. We&apos;re identifying the
              track now — you&apos;re free to move on; the result will appear in your submissions.
            </Text>
            <View style={styles.identifyingRow} testID="quick-id-pending">
              <ActivityIndicator size="small" color={COLORS.accent.primary} />
              <Text style={styles.identifyingText}>Identifying track…</Text>
            </View>
          </>
        ) : (
          <>
            <Text style={styles.title}>CAPTURE SAVED</Text>
            <Text style={styles.subtitle}>
              Your capture was stored securely with every signal intact. We couldn&apos;t identify the
              track on the first pass — we&apos;ll run advanced techniques to decode it later.
            </Text>
          </>
        )}

        {reference ? (
          <View style={styles.refBox}>
            <Text style={styles.refLabel}>REFERENCE</Text>
            <Text style={styles.refValue}>{reference}</Text>
          </View>
        ) : null}
      </View>

      <View style={styles.actions}>
        <TouchableOpacity
          style={styles.primaryBtn}
          onPress={() => router.replace('/(tabs)')}
          testID="evidence-saved-home-btn"
        >
          <Text style={styles.primaryText}>BACK TO HOME</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  content: { flex: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: SIZES.lg, gap: 14 },
  badge: {
    width: 104,
    height: 104,
    borderRadius: 52,
    backgroundColor: COLORS.status.success + '14',
    borderWidth: 1,
    borderColor: COLORS.status.success + '40',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 6,
  },
  title: { fontSize: FONT_SIZES.xxl, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 3 },
  subtitle: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    textAlign: 'center',
    lineHeight: 21,
    paddingHorizontal: SIZES.md,
  },
  refBox: {
    marginTop: 10,
    alignItems: 'center',
    gap: 4,
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingHorizontal: SIZES.lg,
    paddingVertical: SIZES.md,
  },
  refLabel: { fontSize: 10, fontWeight: '700', color: COLORS.text.tertiary, letterSpacing: 2 },
  identifyingRow: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8 },
  identifyingText: { fontSize: FONT_SIZES.sm, color: COLORS.accent.primary, fontWeight: '700', letterSpacing: 1 },
  recoveryText: { fontSize: FONT_SIZES.xs, color: COLORS.status.warning, fontWeight: '700', textAlign: 'center' },
  retryBtn: {
    marginTop: 12,
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 48,
    paddingHorizontal: 28,
    alignItems: 'center',
    justifyContent: 'center',
  },
  retryText: { color: COLORS.text.inverse, fontSize: FONT_SIZES.sm, fontWeight: '800', letterSpacing: 1 },
  refValue: { fontSize: FONT_SIZES.base, fontWeight: '700', color: COLORS.text.primary, fontFamily: FONTS.data, letterSpacing: 1 },
  badgePending: { backgroundColor: COLORS.status.success + '14', borderColor: COLORS.status.success + '40' },
  songCard: {
    marginTop: 8,
    width: '100%',
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.accent.primary + '40',
    paddingHorizontal: SIZES.lg,
    paddingVertical: SIZES.md,
    gap: 6,
    alignItems: 'center',
  },
  songTitle: { fontSize: FONT_SIZES.lg, fontWeight: '800', color: COLORS.text.primary, textAlign: 'center' },
  songArtist: { fontSize: FONT_SIZES.base, fontWeight: '600', color: COLORS.accent.primary, textAlign: 'center' },
  songMetaRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, justifyContent: 'center', marginTop: 4 },
  songMetaPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  songMetaText: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, fontWeight: '600', maxWidth: 130 },
  actions: { paddingHorizontal: SIZES.lg, paddingBottom: SIZES.lg },
  primaryBtn: {
    backgroundColor: COLORS.accent.primary,
    borderRadius: RADIUS.md,
    height: 54,
    alignItems: 'center',
    justifyContent: 'center',
  },
  primaryText: { fontSize: FONT_SIZES.base, fontWeight: '800', color: COLORS.text.inverse, letterSpacing: 1 },
});
