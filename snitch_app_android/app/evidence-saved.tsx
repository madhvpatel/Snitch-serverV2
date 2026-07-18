import React, { useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, TouchableOpacity, ActivityIndicator } from 'react-native';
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
  useEffect(() => {
    if (!outboxId) return undefined;
    return subscribeOutbox(() => setEntry(getOutboxEntry(outboxId)));
  }, [outboxId]);

  // Server phase: once the outbox finalizes (or when arriving via the old
  // params flow), poll for the quick-ID result.
  const submissionId = (entry?.state === 'done' ? entry.submissionId : null)
    || (typeof params.id === 'string' ? params.id : '');
  const reference = entry?.reference || (typeof params.reference === 'string' ? params.reference : '');

  const initialStatus = typeof params.status === 'string' ? params.status : '';
  const [status, setStatus] = useState(initialStatus);
  const [song, setSong] = useState<QuickIdSong | null>(
    params.recognized === '1' && params.songTitle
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
  const handingOff = Boolean(entry && entry.state !== 'done' && entry.state !== 'blocked');
  const blocked = entry?.state === 'blocked';
  const identifying = !handingOff && !blocked && !recognized && !TERMINAL_STATUSES.has(status);

  const outboxProgressLine = entry
    ? (entry.state === 'uploading'
      ? `Uploading ${entry.uploadedChunks.length}/${entry.totalChunks}…`
      : OUTBOX_PROGRESS_LABEL[entry.state] || 'Working…')
    : '';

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
            <View style={styles.identifyingRow} testID="outbox-progress">
              <ActivityIndicator size="small" color={COLORS.accent.primary} />
              <Text style={styles.identifyingText}>{outboxProgressLine}</Text>
            </View>
          </>
        ) : blocked ? (
          <>
            <Text style={styles.title}>NEEDS ATTENTION</Text>
            <Text style={styles.subtitle}>
              The capture is safe on this device but the server refused it:{' '}
              {entry?.error || 'unknown error'}
            </Text>
            <TouchableOpacity
              style={styles.retryBtn}
              onPress={() => { if (entry) retryOutboxEntry(entry.id); }}
              testID="outbox-retry-btn"
            >
              <Text style={styles.retryText}>TRY AGAIN</Text>
            </TouchableOpacity>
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
