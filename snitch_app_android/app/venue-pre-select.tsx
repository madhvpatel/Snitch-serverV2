import React, { useState, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  ScrollView,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import * as Location from 'expo-location';
import { Ionicons } from '@expo/vector-icons';
import { api, type NearbyVenueSuggestion } from '../src/services/api';
import { COLORS, FONT_SIZES, SIZES, RADIUS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FirstTimeHint } from '../src/components/FirstTimeHint';
import { getCaptureJourney, type VenueBindingMode } from '../src/services/captureProtocols';

type GpsState = 'seeking' | 'locked' | 'denied';

// Copy adapts to how this archetype binds to a place: a fixed premises resolves
// to a POI; a hotel resolves to the property then a zone; a one-off event on a
// ground/lawn may have no POI at all, so the "not a fixed venue" path leads.
const BINDING_COPY: Record<VenueBindingMode, { title: string; subtitle: string; manualCta: string }> = {
  poi: {
    title: 'WHERE ARE YOU?',
    subtitle: 'Select the venue before recording. This commitment is locked into your device signature — it cannot be changed after capture starts.',
    manualCta: 'VENUE NOT LISTED — ENTER MANUALLY',
  },
  zone: {
    title: 'WHICH PROPERTY?',
    subtitle: 'Pick the hotel or resort. You will note the exact area — lobby, pool, restaurant or banquet — in the next steps, since each zone is licensed separately.',
    manualCta: 'PROPERTY NOT LISTED — ENTER MANUALLY',
  },
  event: {
    title: 'WHERE IS THIS EVENT?',
    subtitle: 'If it is at a known venue, pick it below. For a one-time event on a ground, lawn or marquee, choose "not a fixed venue" — the organiser, not the ground, is what matters.',
    manualCta: 'NOT A FIXED VENUE — ENTER MANUALLY',
  },
  vehicle: {
    title: 'WHERE ARE YOU?',
    subtitle: 'Select the nearest place if there is one, or use manual entry.',
    manualCta: 'ENTER MANUALLY',
  },
};

export default function VenuePreSelectScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ eventType?: string; venueBinding?: string }>();
  const eventType = params.eventType || null;
  const journey = getCaptureJourney(eventType);
  const binding = (params.venueBinding as VenueBindingMode) || 'poi';
  const copy = BINDING_COPY[binding] || BINDING_COPY.poi;
  const [gpsState, setGpsState] = useState<GpsState>('seeking');
  const [coords, setCoords] = useState<{ lat: number; lng: number; accuracy: number | null } | null>(null);
  const [venues, setVenues] = useState<NearbyVenueSuggestion[]>([]);
  const [venuesLoading, setVenuesLoading] = useState(false);
  const [venuesError, setVenuesError] = useState<string | null>(null);
  const [bestMatch, setBestMatch] = useState<string | null>(null);
  const [selected, setSelected] = useState<NearbyVenueSuggestion | null>(null);

  const loadVenues = useCallback(async (lat: number, lng: number, accuracy: number | null) => {
    setVenuesLoading(true);
    setVenuesError(null);
    try {
      const result = await api.getNearbyVenues(lat, lng, accuracy, null, 'google_maps');
      setVenues(result?.suggestions || []);
      setBestMatch(result?.bestMatch || null);
    } catch (e: any) {
      setVenuesError(e?.message || 'Venue lookup failed');
    } finally {
      setVenuesLoading(false);
    }
  }, []);

  useEffect(() => {
    (async () => {
      const { granted } = await Location.requestForegroundPermissionsAsync();
      if (!granted) {
        setGpsState('denied');
        return;
      }
      try {
        const loc = await Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.High });
        const c = {
          lat: loc.coords.latitude,
          lng: loc.coords.longitude,
          accuracy: loc.coords.accuracy ?? null,
        };
        setCoords(c);
        setGpsState('locked');
        loadVenues(c.lat, c.lng, c.accuracy);
      } catch {
        setGpsState('denied');
      }
    })();
  }, [loadVenues]);

  const handleConfirm = () => {
    if (!selected) return;
    router.push({
      pathname: '/live-capture',
      params: {
        eventType: eventType || '',
        preVenuePlaceProviderId: selected.place_provider_id || '',
        preVenueName: selected.name,
        preVenueAddress: selected.address || '',
        preVenueLatitude: selected.latitude != null ? String(selected.latitude) : '',
        preVenueLongitude: selected.longitude != null ? String(selected.longitude) : '',
        preVenueProvider: selected.provider || '',
      },
    });
  };

  const handleManualEntry = () => {
    router.push({ pathname: '/live-capture', params: { eventType: eventType || '' } });
  };

  return (
    <SafeAreaView style={styles.container} testID="venue-pre-select-screen">
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.backBtn} testID="venue-pre-select-back-btn">
          <Ionicons name="chevron-back" size={24} color={COLORS.text.primary} />
        </TouchableOpacity>
        <Text style={styles.title}>{copy.title}</Text>
        <View style={styles.backBtn} />
      </View>

      <View style={styles.journeyChip}>
        <Ionicons name={journey.icon as any} size={13} color={COLORS.accent.primary} />
        <Text style={styles.journeyChipText}>{journey.label}</Text>
      </View>

      <Text style={styles.subtitle}>{copy.subtitle}</Text>

      <View style={{ paddingHorizontal: SIZES.lg }}>
        <FirstTimeHint
          id="venue_select_value_prop"
          icon="storefront-outline"
          text="Locking the venue before you record helps make sure the royalty lands on the right place."
        />
      </View>

      {(gpsState === 'seeking' || venuesLoading) && (
        <View style={styles.stateBox}>
          <ActivityIndicator color={COLORS.accent.primary} />
          <Text style={styles.stateText}>
            {gpsState === 'seeking' ? 'Finding your location...' : 'Looking up nearby venues...'}
          </Text>
        </View>
      )}

      {gpsState === 'denied' && (
        <View style={styles.stateBox}>
          <Ionicons name="alert-circle" size={40} color={COLORS.status.error} />
          <Text style={styles.stateText}>Location access is required to find nearby venues.</Text>
          <TouchableOpacity style={styles.manualBtn} onPress={handleManualEntry} testID="manual-entry-from-denied-btn">
            <Text style={styles.manualText}>Continue with manual venue entry</Text>
          </TouchableOpacity>
        </View>
      )}

      {gpsState === 'locked' && !venuesLoading && (
        <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
          <View style={styles.gpsChip}>
            <Ionicons name="location" size={13} color={COLORS.status.success} />
            <Text style={styles.gpsText}>
              GPS ±{coords?.accuracy != null ? Math.round(coords.accuracy) : '?'}m
            </Text>
          </View>

          {venuesError ? (
            <View style={styles.stateBox}>
              <Text style={styles.stateText}>{venuesError}</Text>
            </View>
          ) : venues.length === 0 ? (
            <View style={styles.stateBox}>
              <Text style={styles.stateText}>No venues found nearby. Use manual entry below.</Text>
            </View>
          ) : (
            <>
              {bestMatch && (
                <Text style={styles.hint}>
                  Closest match: <Text style={styles.hintBold}>{bestMatch}</Text>
                </Text>
              )}
              {venues.map((v, i) => {
                const isSelected = selected?.name === v.name && selected?.place_provider_id === v.place_provider_id;
                const isBest = v.name === bestMatch || (!bestMatch && i === 0);
                return (
                  <TouchableOpacity
                    key={`${v.place_provider_id || v.name}-${i}`}
                    style={[styles.venueOption, isSelected && styles.venueOptionSelected]}
                    onPress={() => setSelected(isSelected ? null : v)}
                    testID={`pre-venue-option-${i}`}
                  >
                    <View style={styles.venueHeader}>
                      <Text style={styles.venueName}>{v.name}</Text>
                      <View style={styles.venueBadgeRow}>
                        {isBest && <Text style={styles.bestBadge}>BEST</Text>}
                        {isSelected && (
                          <Ionicons name="checkmark-circle" size={20} color={COLORS.accent.primary} />
                        )}
                      </View>
                    </View>
                    {!!v.address && <Text style={styles.venueAddress}>{v.address}</Text>}
                    {v.distance != null && (
                      <Text style={styles.venueMeta}>
                        {v.distance < 1000
                          ? `${Math.round(v.distance)}m away`
                          : `${(v.distance / 1000).toFixed(1)}km away`}
                        {v.categories?.length ? ` • ${v.categories[0]}` : ''}
                      </Text>
                    )}
                  </TouchableOpacity>
                );
              })}
            </>
          )}
        </ScrollView>
      )}

      <View style={styles.actions}>
        <TouchableOpacity
          style={[styles.primaryBtn, !selected && styles.primaryBtnDisabled]}
          onPress={handleConfirm}
          disabled={!selected}
          testID="confirm-venue-btn"
        >
          <Ionicons name="lock-closed" size={17} color={COLORS.text.inverse} />
          <Text style={styles.primaryText}>CONFIRM & START CAPTURE</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={styles.secondaryBtn}
          onPress={handleManualEntry}
          testID="manual-venue-entry-btn"
        >
          <Text style={styles.secondaryText}>{copy.manualCta}</Text>
        </TouchableOpacity>
      </View>
    </SafeAreaView>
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
    letterSpacing: 1.8,
  },
  subtitle: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    paddingHorizontal: SIZES.lg,
    paddingBottom: SIZES.md,
    lineHeight: 20,
  },
  journeyChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 5,
    marginHorizontal: SIZES.lg,
    marginBottom: SIZES.sm,
    paddingVertical: 4,
    paddingHorizontal: 10,
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.accent.dim,
  },
  journeyChipText: {
    color: COLORS.accent.primary,
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  stateBox: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    padding: SIZES.xl,
  },
  stateText: {
    color: COLORS.text.secondary,
    fontSize: FONT_SIZES.sm,
    textAlign: 'center',
    lineHeight: 20,
  },
  manualBtn: {
    marginTop: 8,
    paddingVertical: 10,
    paddingHorizontal: SIZES.lg,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  manualText: {
    color: COLORS.accent.primary,
    fontSize: FONT_SIZES.sm,
    fontWeight: '700',
  },
  scroll: { paddingHorizontal: SIZES.lg, paddingBottom: SIZES.xxl },
  gpsChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingBottom: SIZES.sm,
  },
  gpsText: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.status.success,
    letterSpacing: 1,
  },
  hint: {
    fontSize: FONT_SIZES.sm,
    color: COLORS.text.secondary,
    marginBottom: SIZES.sm,
    lineHeight: 19,
  },
  hintBold: { fontWeight: '700', color: COLORS.text.primary },
  venueOption: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    marginBottom: 10,
    gap: 4,
  },
  venueOptionSelected: {
    borderColor: COLORS.accent.primary,
    backgroundColor: COLORS.accent.dim,
    borderWidth: 2,
  },
  venueHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  venueName: {
    flex: 1,
    color: COLORS.text.primary,
    fontSize: FONT_SIZES.base,
    fontWeight: '700',
  },
  venueBadgeRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  bestBadge: {
    color: COLORS.accent.primary,
    fontSize: FONT_SIZES.xs,
    fontWeight: '800',
    letterSpacing: 1,
  },
  venueAddress: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, lineHeight: 18 },
  venueMeta: { color: COLORS.text.tertiary, fontSize: FONT_SIZES.xs, marginTop: 2 },
  actions: { paddingHorizontal: SIZES.lg, paddingBottom: SIZES.lg, gap: 10 },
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
  secondaryBtn: {
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    height: 46,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  secondaryText: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 0.5,
  },
});
