import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  TextInput,
  ScrollView,
  KeyboardAvoidingView,
  Platform,
  Alert,
  ActivityIndicator,
  Modal,
} from 'react-native';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { Video, ResizeMode } from 'expo-av';
import { CameraView, useCameraPermissions } from 'expo-camera';
import * as FileSystem from 'expo-file-system/legacy';
import { api, type NearbyVenueSuggestion } from '../src/services/api';
import {
  getLatestRadioEndpoint,
  parseDeviceContext,
  parseRadioEvidenceParam,
  summarizeRadioEndpoint,
} from '../src/services/radioEvidence';
import {
  CAPTURE_PROTOCOL_VERSION,
  getCaptureProtocol,
  getEvidenceGrade,
} from '../src/services/captureProtocols';
import { enqueueFromReviewParams } from '../src/services/outbox';
import { useAuth } from '../src/context/AuthContext';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { FirstTimeHint } from '../src/components/FirstTimeHint';
import { discardCaptureDraft, getNativeEvidenceItem } from '../src/services/captureReliability';

// Google Maps only — Foursquare is a server-side secondary fallback, not a
// user-selectable source.
const VENUE_PROVIDER_OPTIONS = [
  { key: 'google_maps', label: 'Google Maps' },
] as const;

const REVIEW_STEPS = [
  { key: 'capture', title: 'Review capture', eyebrow: 'Step 1 of 4' },
  { key: 'venue', title: 'Confirm venue', eyebrow: 'Step 2 of 4' },
  { key: 'context', title: 'Add context', eyebrow: 'Step 3 of 4' },
  { key: 'submit', title: 'Final check', eyebrow: 'Step 4 of 4' },
] as const;

// Structured context declaration. Event type is the master key: picking one tile
// pre-fills the other four fields from EVENT_DEFAULTS, and the snitcher only
// corrects what's wrong. These are CLAIMS — the server stores them quarantined
// and reconciles them against detected evidence; they route, they don't decide.
const EVENT_TYPE_TILES = [
  { key: 'bar_restaurant_cafe', label: 'Bar / cafe', icon: 'wine' },
  { key: 'housing_society_event', label: 'Society event', icon: 'business' },
  { key: 'wedding_banquet', label: 'Wedding', icon: 'heart' },
  { key: 'dj_night', label: 'DJ night', icon: 'disc' },
  { key: 'gym_retail_salon', label: 'Gym / retail', icon: 'barbell' },
  { key: 'hotel_resort', label: 'Hotel', icon: 'bed' },
  { key: 'private_home', label: 'Private home', icon: 'home' },
  { key: 'other', label: 'Other', icon: 'ellipsis-horizontal' },
] as const;

type EventTypeKey = (typeof EVENT_TYPE_TILES)[number]['key'];

const EVENT_DEFAULTS: Record<EventTypeKey, {
  music_control: string; ticketed: string; audience: string; crowd_band: string;
}> = {
  bar_restaurant_cafe: { music_control: 'venue', ticketed: 'no', audience: 'public', crowd_band: '10_50' },
  housing_society_event: { music_control: 'organiser', ticketed: 'unknown', audience: 'members_residents', crowd_band: '50_200' },
  wedding_banquet: { music_control: 'organiser', ticketed: 'yes', audience: 'private_invite', crowd_band: '50_200' },
  dj_night: { music_control: 'dj', ticketed: 'yes', audience: 'public', crowd_band: 'over_200' },
  gym_retail_salon: { music_control: 'venue', ticketed: 'no', audience: 'public', crowd_band: 'under_10' },
  hotel_resort: { music_control: 'venue', ticketed: 'no', audience: 'public', crowd_band: '10_50' },
  private_home: { music_control: 'individual', ticketed: 'no', audience: 'private_invite', crowd_band: 'under_10' },
  other: { music_control: 'unknown', ticketed: 'unknown', audience: 'unknown', crowd_band: 'unknown' },
};

// Seed the declared-context state from the archetype the snitcher picked on the
// capture-journey screen. Returns null when the param is missing/unknown so the
// review step falls back to "nothing selected yet".
const resolveInitialEventType = (raw: string | undefined | null): EventTypeKey | null => {
  if (!raw) return null;
  return EVENT_TYPE_TILES.some((tile) => tile.key === raw) ? (raw as EventTypeKey) : null;
};

const MUSIC_CONTROL_OPTS = [
  { key: 'venue', label: 'Venue' },
  { key: 'dj', label: 'DJ' },
  { key: 'organiser', label: 'Organiser' },
  { key: 'individual', label: 'An attendee' },
  { key: 'unknown', label: 'Not sure' },
] as const;
const TICKETED_OPTS = [
  { key: 'yes', label: 'Yes' },
  { key: 'no', label: 'No' },
  { key: 'unknown', label: 'Not sure' },
] as const;
const AUDIENCE_OPTS = [
  { key: 'public', label: 'Public' },
  { key: 'members_residents', label: 'Residents' },
  { key: 'private_invite', label: 'Invite-only' },
  { key: 'unknown', label: 'Not sure' },
] as const;
const CROWD_OPTS = [
  { key: 'under_10', label: '<10' },
  { key: '10_50', label: '10–50' },
  { key: '50_200', label: '50–200' },
  { key: 'over_200', label: '200+' },
  { key: 'unknown', label: 'Not sure' },
] as const;

export default function ReviewSubmissionScreen() {
  const router = useRouter();
  const { user, installId, deviceKeyId } = useAuth();
  const params = useLocalSearchParams<{
    sessionId: string;
    sessionNonce: string;
    startTime: string;
    endTime: string;
    duration: string;
    captureMode: 'standard' | 'discreet';
    startLat: string;
    startLng: string;
    startAccuracy: string;
    startAltitude: string;
    startSpeed: string;
    startHeading: string;
    endLat: string;
    endLng: string;
    endAccuracy: string;
    endAltitude: string;
    endSpeed: string;
    endHeading: string;
    mediaHash: string;
    fileSize: string;
    videoUri: string;
    mimeType: string;
    fileName: string;
    captureDraftId?: string;
    custodyRecovered?: string;
    serverOffsetStartMs: string;
    serverOffsetEndMs: string;
    radioEvidence: string;
    deviceContext: string;
    // Pre-selected venue from venue-pre-select screen (committed before capture)
    preVenuePlaceProviderId: string;
    preVenueName: string;
    preVenueAddress: string;
    preVenueLatitude: string;
    preVenueLongitude: string;
    preVenueProvider: string;
    // Archetype chosen up front on the capture-journey screen. Pre-selects the
    // event type here so the snitcher confirms/adjusts rather than re-picking.
    eventType?: string;
  }>();
  const [custodyAccess, setCustodyAccess] = useState<'checking' | 'allowed' | 'denied'>(
    params.captureDraftId ? 'checking' : 'allowed',
  );

  useEffect(() => {
    if (!params.captureDraftId) {
      setCustodyAccess('allowed');
      return;
    }
    let active = true;
    getNativeEvidenceItem(params.captureDraftId).then((item) => {
      if (!active) return;
      if (item && user?.user_id && item.ownerUserId === user.user_id) {
        setCustodyAccess('allowed');
      } else {
        setCustodyAccess('denied');
        Alert.alert('Evidence belongs to another account', 'Sign in as the original capture owner to review or upload it.');
        router.replace('/(tabs)');
      }
    }).catch(() => {
      if (active) setCustodyAccess('denied');
    });
    return () => { active = false; };
  }, [params.captureDraftId, router, user?.user_id]);

  const [stepIndex, setStepIndex] = useState(0);
  const [venueName, setVenueName] = useState('');
  const [businessName, setBusinessName] = useState('');
  const [gstin, setGstin] = useState('');
  const [note, setNote] = useState('');
  // Structured declaration. eventType is the master key; selecting it pre-fills
  // the rest from EVENT_DEFAULTS, which the user can then correct. When the
  // capture-journey screen already carried an archetype, seed all of it here so
  // the snitcher confirms/adjusts instead of re-picking.
  const initialEventType = resolveInitialEventType(params.eventType);
  const initialDefaults = initialEventType ? EVENT_DEFAULTS[initialEventType] : null;
  const [eventType, setEventType] = useState<EventTypeKey | null>(initialEventType);
  const [musicControl, setMusicControl] = useState(initialDefaults?.music_control ?? 'unknown');
  const [ticketed, setTicketed] = useState(initialDefaults?.ticketed ?? 'unknown');
  const [audience, setAudience] = useState(initialDefaults?.audience ?? 'unknown');
  const [crowdBand, setCrowdBand] = useState(initialDefaults?.crowd_band ?? 'unknown');
  const [venueSuggestions, setVenueSuggestions] = useState<NearbyVenueSuggestion[]>([]);
  const [bestMatch, setBestMatch] = useState<string | null>(null);
  const [selectedVenue, setSelectedVenue] = useState<NearbyVenueSuggestion | null>(null);
  const [manualVenueConfirmed, setManualVenueConfirmed] = useState(false);
  // Bonus venue-evidence photo (bill/UPI QR, event poster, signage, ...) —
  // the one optional identity ask captureProtocols.ts's bonusAsk prompts for.
  const [venuePhotoUri, setVenuePhotoUri] = useState<string | null>(null);
  const [showPhotoCapture, setShowPhotoCapture] = useState(false);
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const bonusPhotoCameraRef = useRef<CameraView>(null);
  const [venueProvider, setVenueProvider] = useState<(typeof VENUE_PROVIDER_OPTIONS)[number]['key']>('google_maps');
  const [providerLabel, setProviderLabel] = useState('Google Maps');
  const [venuesLoading, setVenuesLoading] = useState(false);
  const [venuesError, setVenuesError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const currentStep = REVIEW_STEPS[stepIndex];
  const duration = parseInt(params.duration || '0', 10);
  const fileSizeKB = Math.round(parseInt(params.fileSize || '0', 10) / 1024);
  const radioEvidence = useMemo(() => parseRadioEvidenceParam(params.radioEvidence), [params.radioEvidence]);
  const wifiEvidence = useMemo(() => getLatestRadioEndpoint(radioEvidence, 'wifi'), [radioEvidence]);
  const bluetoothEvidence = useMemo(() => getLatestRadioEndpoint(radioEvidence, 'bluetooth'), [radioEvidence]);
  const deviceContext = useMemo(() => parseDeviceContext(params.deviceContext), [params.deviceContext]);

  const lookupCoordinates = useMemo(() => {
    const endLat = Number.parseFloat(params.endLat || '');
    const endLng = Number.parseFloat(params.endLng || '');
    if (Number.isFinite(endLat) && Number.isFinite(endLng)) {
      return { lat: endLat, lng: endLng };
    }

    const startLat = Number.parseFloat(params.startLat || '');
    const startLng = Number.parseFloat(params.startLng || '');
    if (Number.isFinite(startLat) && Number.isFinite(startLng)) {
      return { lat: startLat, lng: startLng };
    }

    return null;
  }, [params.endLat, params.endLng, params.startLat, params.startLng]);

  const lookupAccuracy = useMemo(() => {
    const endAccuracy = Number.parseFloat(params.endAccuracy || '');
    if (Number.isFinite(endAccuracy)) {
      return endAccuracy;
    }

    const startAccuracy = Number.parseFloat(params.startAccuracy || '');
    if (Number.isFinite(startAccuracy)) {
      return startAccuracy;
    }

    return null;
  }, [params.endAccuracy, params.startAccuracy]);

  // Pre-initialize venue from the pre-capture commitment (venue-pre-select screen).
  // This runs once on mount; selectedVenue is locked to the committed venue.
  useEffect(() => {
    if (params.preVenuePlaceProviderId && params.preVenueName) {
      const preVenue: NearbyVenueSuggestion = {
        provider: params.preVenueProvider || 'foursquare',
        provider_label: 'Pre-committed venue',
        place_provider_id: params.preVenuePlaceProviderId,
        name: params.preVenueName,
        address: params.preVenueAddress || '',
        city: null,
        latitude: params.preVenueLatitude ? Number.parseFloat(params.preVenueLatitude) : null,
        longitude: params.preVenueLongitude ? Number.parseFloat(params.preVenueLongitude) : null,
        distance: null,
        categories: [],
      };
      setSelectedVenue(preVenue);
      setVenueName(params.preVenueName);
      setBusinessName((current) => current || params.preVenueName);
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const venueConfirmed = Boolean(selectedVenue || manualVenueConfirmed || venueName.trim());
  const isFinalStep = stepIndex === REVIEW_STEPS.length - 1;

  useEffect(() => {
    let cancelled = false;

    async function loadNearbyVenues() {
      if (!lookupCoordinates) {
        setVenueSuggestions([]);
        setBestMatch(null);
        return;
      }

      setVenuesLoading(true);
      setVenuesError(null);

      try {
        const result = await api.getNearbyVenues(
          lookupCoordinates.lat,
          lookupCoordinates.lng,
          lookupAccuracy,
          null,
          venueProvider,
        );
        if (cancelled) return;

        const suggestions = result?.suggestions || [];
        setVenueSuggestions(suggestions);
        setBestMatch(result?.bestMatch || null);
        setProviderLabel(
          result?.providerLabel
          || VENUE_PROVIDER_OPTIONS.find((option) => option.key === venueProvider)?.label
          || 'Venue provider',
        );
      } catch (error: any) {
        if (!cancelled) {
          setVenueSuggestions([]);
          setBestMatch(null);
          setVenuesError(error?.message || 'Nearby venue lookup failed');
        }
      } finally {
        if (!cancelled) setVenuesLoading(false);
      }
    }

    loadNearbyVenues();
    return () => {
      cancelled = true;
    };
  }, [lookupAccuracy, lookupCoordinates, venueProvider]);

  const handleProviderChange = (nextProvider: (typeof VENUE_PROVIDER_OPTIONS)[number]['key']) => {
    if (nextProvider === venueProvider) return;

    if (selectedVenue && venueName === selectedVenue.name) {
      setVenueName('');
    }
    setSelectedVenue(null);
    setManualVenueConfirmed(false);
    setBestMatch(null);
    setVenuesError(null);
    setVenueProvider(nextProvider);
  };

  const handleSelectVenue = (venue: NearbyVenueSuggestion) => {
    setSelectedVenue(venue);
    setManualVenueConfirmed(false);
    setVenueName(venue.name);
    setBusinessName((current) => current || venue.name);
  };

  const clearSelectedVenue = () => {
    if (selectedVenue && venueName === selectedVenue.name) {
      setVenueName('');
    }
    setSelectedVenue(null);
    setManualVenueConfirmed(true);
  };

  const handleBack = () => {
    if (stepIndex > 0) {
      setStepIndex((current) => current - 1);
      return;
    }
    router.back();
  };

  const handleNext = () => {
    if (currentStep.key === 'venue' && !venueConfirmed) {
      Alert.alert('Confirm venue', 'Select a suggested venue or choose manual entry before continuing.');
      return;
    }
    if (currentStep.key === 'context' && !eventType) {
      Alert.alert('What kind of place?', 'Tap the option that best matches where you captured this — it sets the rest for you.');
      return;
    }
    if (isFinalStep) {
      handleSubmit();
      return;
    }
    setStepIndex((current) => Math.min(current + 1, REVIEW_STEPS.length - 1));
  };

  const handleSelectEventType = (key: EventTypeKey) => {
    setEventType(key);
    const defaults = EVENT_DEFAULTS[key];
    setMusicControl(defaults.music_control);
    setTicketed(defaults.ticketed);
    setAudience(defaults.audience);
    setCrowdBand(defaults.crowd_band);
  };

  const handleOpenBonusPhoto = async () => {
    if (!cameraPermission?.granted) {
      const result = await requestCameraPermission();
      if (!result.granted) {
        Alert.alert('Camera permission needed', 'Allow camera access to add this photo.');
        return;
      }
    }
    setShowPhotoCapture(true);
  };

  const handleCaptureBonusPhoto = async () => {
    try {
      const photo = await bonusPhotoCameraRef.current?.takePictureAsync({ quality: 0.7 });
      if (photo?.uri) {
        setVenuePhotoUri(photo.uri);
      }
    } catch {
      Alert.alert('Could not take photo', 'Please try again.');
    } finally {
      setShowPhotoCapture(false);
    }
  };

  // D9(b) background hand-off: submit = commit the capture to the durable
  // on-device outbox and free the agent immediately. Upload, verification and
  // signing continue in the background (see src/services/outbox.ts) — the
  // evidence-saved screen shows live progress and then the quick-ID result.
  const handleSubmit = async () => {
    if (submitting) return;
    setSubmitting(true);
    const submitParams = {
      ...params,
      venueName,
      businessName,
      gstin,
      note,
      declaredEventType: eventType || 'other',
      // Venue-based capture protocol: the archetype recipe implied by the
      // declared event type. Stored on the submission (not signed).
      captureProtocol: getCaptureProtocol(eventType).key,
      captureProtocolVersion: CAPTURE_PROTOCOL_VERSION,
      evidenceGrade: getEvidenceGrade(),
      declaredMusicControl: musicControl,
      declaredTicketed: ticketed,
      declaredAudience: audience,
      declaredCrowdBand: crowdBand,
      selectedVenueName: selectedVenue?.name || '',
      selectedVenueAddress: selectedVenue?.address || '',
      selectedVenuePlaceProviderId: selectedVenue?.place_provider_id || '',
      selectedVenueProvider: selectedVenue?.provider || '',
      selectedVenueCity: selectedVenue?.city || '',
      selectedVenueLatitude: selectedVenue?.latitude != null ? String(selectedVenue.latitude) : '',
      selectedVenueLongitude: selectedVenue?.longitude != null ? String(selectedVenue.longitude) : '',
      sourceClassifierMode: 'source-v1',
      // Pre-capture commitment — separate from the review-step selectedVenue.
      // The outbox puts this in the signed payload (not the mutable post-capture selection).
      preVenuePlaceProviderId: params.preVenuePlaceProviderId || '',
      // Optional bonus venue-evidence photo — the outbox moves it to durable
      // storage and uploads it in the background, same as the video.
      venuePhotoUri: venuePhotoUri || '',
    };
    try {
      const osVersion = typeof Platform.Version === 'string' ? Platform.Version : String(Platform.Version || 'unknown');
      const outboxId = await enqueueFromReviewParams(
        submitParams,
        { userId: user?.user_id || '', installId: installId || '', deviceKeyId: deviceKeyId || '' },
        { os: Platform.OS, version: osVersion },
        { parseRadioEvidenceParam, parseDeviceContext },
      );
      router.replace({ pathname: '/evidence-saved', params: { outboxId } });
    } catch (error: any) {
      setSubmitting(false);
      Alert.alert('Could not queue this evidence', error?.message || 'Please try again.');
    }
  };

  const handleDiscard = () => {
    if (submitting) return;
    Alert.alert('Discard Evidence', 'This capture will be permanently deleted. Continue?', [
      { text: 'Keep', style: 'cancel' },
      {
        text: 'Discard',
        style: 'destructive',
        onPress: async () => {
          try {
            if (params.captureDraftId) {
              await discardCaptureDraft(params.captureDraftId);
            } else if (params.videoUri) {
              await FileSystem.deleteAsync(params.videoUri, { idempotent: true });
            }
          } catch (error: any) {
            Alert.alert('Could not discard capture', error?.message || 'The durable evidence record was left untouched.');
            return;
          }
          if (venuePhotoUri) {
            await FileSystem.deleteAsync(venuePhotoUri, { idempotent: true }).catch(() => {});
          }
          router.replace('/(tabs)');
        },
      },
    ]);
  };

  if (custodyAccess !== 'allowed') {
    return (
      <SafeAreaView style={styles.container} testID="review-custody-check">
        <View style={styles.centeredState}>
          <ActivityIndicator color={COLORS.accent.primary} />
          <Text style={styles.processingText}>
            {custodyAccess === 'checking' ? 'VERIFYING EVIDENCE OWNER…' : 'EVIDENCE ACCESS BLOCKED'}
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container} testID="review-submission-screen">
      <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={styles.flex}>
        <View style={styles.header}>
          <TouchableOpacity onPress={handleBack} style={styles.backBtn} testID="review-back-btn">
            <Ionicons name="chevron-back" size={24} color={COLORS.text.primary} />
          </TouchableOpacity>
          <View style={styles.headerTitleWrap}>
            <Text style={styles.stepEyebrow}>{currentStep.eyebrow}</Text>
            <Text style={styles.title}>{currentStep.title.toUpperCase()}</Text>
          </View>
          <TouchableOpacity onPress={handleDiscard} style={styles.backBtn} testID="discard-evidence-icon-btn">
            <Ionicons name="trash-outline" size={21} color={COLORS.status.error} />
          </TouchableOpacity>
        </View>

        <View style={styles.progressDots}>
          {REVIEW_STEPS.map((step, index) => (
            <View
              key={step.key}
              style={[
                styles.progressDot,
                index <= stepIndex && styles.progressDotActive,
                index === stepIndex && styles.progressDotCurrent,
              ]}
            />
          ))}
        </View>

        <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
          {currentStep.key === 'capture' && (
            <CaptureReviewStep
              params={params}
              duration={duration}
              fileSizeKB={fileSizeKB}
              wifiEvidence={wifiEvidence}
              bluetoothEvidence={bluetoothEvidence}
              deviceContext={deviceContext}
            />
          )}

          {currentStep.key === 'venue' && (
            params.preVenuePlaceProviderId ? (
              <LockedVenueStep
                venueName={params.preVenueName}
                venueAddress={params.preVenueAddress}
              />
            ) : (
              <VenueStep
                venueProvider={venueProvider}
                providerLabel={providerLabel}
                venueSuggestions={venueSuggestions}
                bestMatch={bestMatch}
                venuesLoading={venuesLoading}
                venuesError={venuesError}
                selectedVenue={selectedVenue}
                manualVenueConfirmed={manualVenueConfirmed}
                onProviderChange={handleProviderChange}
                onSelectVenue={handleSelectVenue}
                onManualEntry={clearSelectedVenue}
              />
            )
          )}

          {currentStep.key === 'context' && (
            <ContextStep
              eventType={eventType}
              musicControl={musicControl}
              ticketed={ticketed}
              audience={audience}
              crowdBand={crowdBand}
              venueName={venueName}
              businessName={businessName}
              gstin={gstin}
              note={note}
              onSelectEventType={handleSelectEventType}
              onMusicControlChange={setMusicControl}
              onTicketedChange={setTicketed}
              onAudienceChange={setAudience}
              onCrowdBandChange={setCrowdBand}
              onVenueNameChange={(value) => {
                setVenueName(value);
                if (selectedVenue && value !== selectedVenue.name) setSelectedVenue(null);
                if (value.trim()) setManualVenueConfirmed(true);
              }}
              onBusinessNameChange={setBusinessName}
              onGstinChange={setGstin}
              onNoteChange={setNote}
              photoCaptured={Boolean(venuePhotoUri)}
              onCapturePhoto={handleOpenBonusPhoto}
            />
          )}

          {currentStep.key === 'submit' && (
            <SubmitStep
              params={params}
              duration={duration}
              selectedVenue={selectedVenue}
              venueName={venueName}
              businessName={businessName}
              note={note}
              eventType={eventType}
              ticketed={ticketed}
              fileSizeKB={fileSizeKB}
            />
          )}
        </ScrollView>

        <View style={styles.actions}>
          <TouchableOpacity
            style={[
              styles.primaryBtn,
              ((currentStep.key === 'venue' && !venueConfirmed) || submitting) && styles.primaryBtnDisabled,
            ]}
            onPress={handleNext}
            disabled={(currentStep.key === 'venue' && !venueConfirmed) || submitting}
            testID={isFinalStep ? 'submit-evidence-btn' : 'review-next-btn'}
          >
            <Text style={styles.primaryText}>
              {isFinalStep ? (submitting ? 'SECURING EVIDENCE…' : 'SUBMIT EVIDENCE') : 'CONTINUE'}
            </Text>
            <Ionicons name={isFinalStep ? 'cloud-upload' : 'arrow-forward'} size={19} color={COLORS.text.inverse} />
          </TouchableOpacity>
          <TouchableOpacity style={styles.secondaryBtn} onPress={handleDiscard} testID="discard-btn">
            <Text style={styles.secondaryText}>DISCARD CAPTURE</Text>
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>

      <Modal
        visible={showPhotoCapture}
        animationType="slide"
        onRequestClose={() => setShowPhotoCapture(false)}
      >
        <View style={styles.photoModalContainer}>
          {cameraPermission?.granted && (
            <CameraView ref={bonusPhotoCameraRef} style={styles.photoModalCamera} facing="back" />
          )}
          <View style={styles.photoModalControls}>
            <TouchableOpacity
              onPress={() => setShowPhotoCapture(false)}
              style={styles.photoModalCancel}
              testID="bonus-photo-cancel-btn"
            >
              <Text style={styles.photoModalCancelText}>Cancel</Text>
            </TouchableOpacity>
            <TouchableOpacity
              onPress={handleCaptureBonusPhoto}
              style={styles.photoModalShutter}
              testID="bonus-photo-shutter-btn"
            >
              <Ionicons name="camera" size={28} color={COLORS.text.inverse} />
            </TouchableOpacity>
            <View style={styles.photoModalSpacer} />
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
}

function CaptureReviewStep({
  params,
  duration,
  fileSizeKB,
  wifiEvidence,
  bluetoothEvidence,
  deviceContext,
}: {
  params: any;
  duration: number;
  fileSizeKB: number;
  wifiEvidence: any;
  bluetoothEvidence: any;
  deviceContext: any;
}) {
  return (
    <>
      <View style={styles.previewBox}>
        {params.videoUri ? (
          <Video
            source={{ uri: params.videoUri }}
            style={styles.previewVideo}
            resizeMode={ResizeMode.COVER}
            useNativeControls
            isLooping
          />
        ) : (
          <Ionicons name="videocam" size={40} color={COLORS.accent.primary} />
        )}
        <Text style={styles.previewText}>CAPTURE SAVED LOCALLY</Text>
        <Text style={styles.previewDuration}>{duration}s</Text>
      </View>

      <Text style={styles.sectionTitle}>QUALITY CHECK</Text>
      <View style={styles.checkCard}>
        <CheckRow icon="time" label="Duration" value={`${duration} seconds`} passed={duration >= 15} />
        <CheckRow icon="location" label="GPS accuracy" value={formatAccuracyPair(params.startAccuracy, params.endAccuracy)} passed={Boolean(params.startLat || params.endLat)} />
        <CheckRow icon="musical-notes" label="Audio/video file" value={`${fileSizeKB} KB • ${params.mimeType || 'video/mp4'}`} passed={fileSizeKB > 0} />
      </View>

      <Text style={styles.sectionTitle}>EVIDENCE SIGNALS</Text>
      <View style={styles.metaCard}>
        <MetaRow label="Start Time" value={params.startTime ? new Date(params.startTime).toLocaleString() : '—'} />
        <MetaRow label="Capture mode" value={params.captureMode === 'discreet' ? 'Discreet' : 'Standard'} />
        <MetaRow label="Location" value={`${params.startLat || '—'}, ${params.startLng || '—'}`} mono />
        <MetaRow label="Altitude" value={formatAltitude(params.startAltitude)} />
        <MetaRow label="Speed at start" value={formatSpeed(params.startSpeed)} />
        <MetaRow label="Heading" value={formatHeading(params.startHeading)} />
        <MetaRow label="Media Hash" value={params.mediaHash?.slice(0, 16) + '...' || '—'} mono />
        <MetaRow label="Wi-Fi" value={summarizeRadioEndpoint(wifiEvidence)} />
        <MetaRow label="Bluetooth" value={summarizeRadioEndpoint(bluetoothEvidence)} />
        <MetaRow label="Compass" value={formatHeading(deviceContext?.compassHeading != null ? String(deviceContext.compassHeading) : '')} />
        <MetaRow label="Network" value={formatCellular(deviceContext?.cellular)} />
        <MetaRow label="Device" value={formatDeviceLine(deviceContext)} last />
      </View>
    </>
  );
}

function LockedVenueStep({ venueName, venueAddress }: { venueName: string; venueAddress: string }) {
  return (
    <>
      <Text style={styles.sectionTitle}>VENUE COMMITTED BEFORE CAPTURE</Text>
      <View style={[styles.metaCard, { marginBottom: SIZES.lg }]}>
        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 16, paddingHorizontal: 4 }}>
          <Ionicons name="lock-closed" size={20} color={COLORS.status.success} />
          <View style={{ flex: 1 }}>
            <Text style={{ color: COLORS.text.primary, fontWeight: '700', fontSize: FONT_SIZES.base }}>{venueName}</Text>
            {!!venueAddress && (
              <Text style={{ color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, marginTop: 2 }}>{venueAddress}</Text>
            )}
          </View>
        </View>
      </View>
      <View style={styles.noticeBox}>
        <Ionicons name="shield-checkmark" size={18} color={COLORS.status.success} />
        <Text style={styles.noticeText}>
          This venue was locked before recording started. It is part of your device signature and cannot be changed for this capture.
        </Text>
      </View>
    </>
  );
}

function VenueStep({
  venueProvider,
  providerLabel,
  venueSuggestions,
  bestMatch,
  venuesLoading,
  venuesError,
  selectedVenue,
  manualVenueConfirmed,
  onProviderChange,
  onSelectVenue,
  onManualEntry,
}: {
  venueProvider: (typeof VENUE_PROVIDER_OPTIONS)[number]['key'];
  providerLabel: string;
  venueSuggestions: NearbyVenueSuggestion[];
  bestMatch: string | null;
  venuesLoading: boolean;
  venuesError: string | null;
  selectedVenue: NearbyVenueSuggestion | null;
  manualVenueConfirmed: boolean;
  onProviderChange: (provider: (typeof VENUE_PROVIDER_OPTIONS)[number]['key']) => void;
  onSelectVenue: (venue: NearbyVenueSuggestion) => void;
  onManualEntry: () => void;
}) {
  return (
    <>
      {VENUE_PROVIDER_OPTIONS.length > 1 && (
        <>
          <Text style={styles.sectionTitle}>LOOKUP SOURCE</Text>
          <View style={styles.providerToggleRow}>
            {VENUE_PROVIDER_OPTIONS.map((option) => {
              const active = option.key === venueProvider;
              return (
                <TouchableOpacity
                  key={option.key}
                  style={[styles.providerToggleBtn, active && styles.providerToggleBtnActive]}
                  onPress={() => onProviderChange(option.key)}
                  testID={`venue-provider-${option.key}`}
                >
                  <Text style={[styles.providerToggleText, active && styles.providerToggleTextActive]}>
                    {option.label}
                  </Text>
                </TouchableOpacity>
              );
            })}
          </View>
        </>
      )}

      <Text style={styles.sectionTitle}>POSSIBLE VENUES</Text>
      <View style={styles.venuesCard}>
        {venuesLoading ? (
          <View style={styles.venuesState}>
            <ActivityIndicator color={COLORS.accent.primary} />
            <Text style={styles.venuesStateText}>Looking up possible venues using {providerLabel}...</Text>
          </View>
        ) : venueSuggestions.length > 0 ? (
          <>
            <Text style={styles.venuesHint}>
              {bestMatch
                ? `${providerLabel} suggests ${bestMatch} as the closest match. Pick the correct venue before adding notes.`
                : `Choose the most likely venue from ${providerLabel}.`}
            </Text>
            {venueSuggestions.map((venue, index) => {
              const isSelected = selectedVenue?.name === venue.name && selectedVenue?.address === venue.address;
              const isBestMatch = venue.name === bestMatch || (!bestMatch && index === 0);

              return (
                <TouchableOpacity
                  key={`${venue.place_provider_id || venue.name}-${index}`}
                  style={[styles.venueOption, isSelected && styles.venueOptionSelected]}
                  onPress={() => onSelectVenue(venue)}
                  testID={`venue-option-${index}`}
                >
                  <View style={styles.venueOptionHeader}>
                    <Text style={styles.venueOptionName}>{venue.name}</Text>
                    {isBestMatch && <Text style={styles.venueBadge}>BEST</Text>}
                  </View>
                  <Text style={styles.venueOptionAddress}>{venue.address || 'Nearby venue'}</Text>
                  <View style={styles.venueMetaRow}>
                    <Text style={styles.venueMetaText}>{formatDistanceMeters(venue.distance)}</Text>
                    <Text style={styles.venueMetaText}>
                      {venue.categories?.length ? venue.categories.slice(0, 2).join(' • ') : venue.provider_label}
                    </Text>
                  </View>
                </TouchableOpacity>
              );
            })}
          </>
        ) : (
          <View style={styles.venuesState}>
            <Ionicons name="location-outline" size={20} color={COLORS.text.secondary} />
            <Text style={styles.venuesStateText}>
              {venuesError || 'No nearby venue suggestions found. Continue with manual venue entry.'}
            </Text>
          </View>
        )}

        <TouchableOpacity
          style={[styles.manualVenueBtn, manualVenueConfirmed && styles.manualVenueBtnActive]}
          onPress={onManualEntry}
          testID="clear-venue-selection-btn"
        >
          <Ionicons
            name={manualVenueConfirmed ? 'checkmark-circle' : 'create-outline'}
            size={17}
            color={manualVenueConfirmed ? COLORS.status.success : COLORS.accent.primary}
          />
          <Text style={[styles.manualVenueText, manualVenueConfirmed && styles.manualVenueTextActive]}>
            None of these. Enter venue manually.
          </Text>
        </TouchableOpacity>
      </View>
    </>
  );
}

function PillRow({
  label,
  options,
  value,
  onChange,
  emphasis,
  testIDPrefix,
}: {
  label: string;
  options: readonly { key: string; label: string }[];
  value: string;
  onChange: (key: string) => void;
  emphasis?: boolean;
  testIDPrefix: string;
}) {
  return (
    <View style={styles.pillRowWrap}>
      <Text style={[styles.pillRowLabel, emphasis && styles.pillRowLabelEmphasis]}>{label}</Text>
      <View style={styles.pillRow}>
        {options.map((option) => {
          const active = option.key === value;
          return (
            <TouchableOpacity
              key={option.key}
              style={[styles.pill, active && styles.pillActive, emphasis && active && styles.pillActiveEmphasis]}
              onPress={() => onChange(option.key)}
              testID={`${testIDPrefix}-${option.key}`}
            >
              <Text style={[styles.pillText, active && styles.pillTextActive]}>{option.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>
    </View>
  );
}

function ContextStep({
  eventType,
  musicControl,
  ticketed,
  audience,
  crowdBand,
  venueName,
  businessName,
  gstin,
  note,
  onSelectEventType,
  onMusicControlChange,
  onTicketedChange,
  onAudienceChange,
  onCrowdBandChange,
  onVenueNameChange,
  onBusinessNameChange,
  onGstinChange,
  onNoteChange,
  photoCaptured,
  onCapturePhoto,
}: {
  eventType: EventTypeKey | null;
  musicControl: string;
  ticketed: string;
  audience: string;
  crowdBand: string;
  venueName: string;
  businessName: string;
  gstin: string;
  note: string;
  onSelectEventType: (key: EventTypeKey) => void;
  onMusicControlChange: (key: string) => void;
  onTicketedChange: (key: string) => void;
  onAudienceChange: (key: string) => void;
  onCrowdBandChange: (key: string) => void;
  onVenueNameChange: (value: string) => void;
  onBusinessNameChange: (value: string) => void;
  onGstinChange: (value: string) => void;
  onNoteChange: (value: string) => void;
  photoCaptured: boolean;
  onCapturePhoto: () => void;
}) {
  const [showOptional, setShowOptional] = useState(false);

  return (
    <>
      <FirstTimeHint
        id="context_step_value_prop"
        icon="information-circle-outline"
        text="These questions help place this play in the right licensing context, so the royalty is routed correctly."
      />
      <Text style={styles.sectionTitle}>WHAT KIND OF PLACE WAS THIS?</Text>
      <Text style={styles.contextHint}>Pick one — it sets the rest for you. You only fix what&apos;s wrong.</Text>
      <View style={styles.tileGrid}>
        {EVENT_TYPE_TILES.map((tile) => {
          const active = tile.key === eventType;
          return (
            <TouchableOpacity
              key={tile.key}
              style={[styles.tile, active && styles.tileActive]}
              onPress={() => onSelectEventType(tile.key)}
              testID={`event-type-${tile.key}`}
            >
              <Ionicons
                name={tile.icon as any}
                size={22}
                color={active ? COLORS.accent.primary : COLORS.text.secondary}
              />
              <Text style={[styles.tileLabel, active && styles.tileLabelActive]}>{tile.label}</Text>
            </TouchableOpacity>
          );
        })}
      </View>

      {eventType && (
        <ProtocolCard eventType={eventType} photoCaptured={photoCaptured} onCapture={onCapturePhoto} />
      )}

      {eventType && (
        <>
          <Text style={styles.sectionTitle}>WE FILLED IN THE REST — FIX ANYTHING WRONG</Text>
          <View style={styles.confirmCard}>
            <PillRow
              label="Who controlled the music?"
              options={MUSIC_CONTROL_OPTS}
              value={musicControl}
              onChange={onMusicControlChange}
              testIDPrefix="music-control"
            />
            <PillRow
              label="Was entry paid / ticketed?"
              options={TICKETED_OPTS}
              value={ticketed}
              onChange={onTicketedChange}
              emphasis
              testIDPrefix="ticketed"
            />
            <PillRow
              label="Who was it open to?"
              options={AUDIENCE_OPTS}
              value={audience}
              onChange={onAudienceChange}
              testIDPrefix="audience"
            />
            <PillRow
              label="Roughly how many people?"
              options={CROWD_OPTS}
              value={crowdBand}
              onChange={onCrowdBandChange}
              testIDPrefix="crowd-band"
            />
          </View>

          <TouchableOpacity
            style={styles.optionalToggle}
            onPress={() => setShowOptional((current) => !current)}
            testID="toggle-optional-details"
          >
            <Ionicons
              name={showOptional ? 'chevron-down' : 'chevron-forward'}
              size={16}
              color={COLORS.text.secondary}
            />
            <Text style={styles.optionalToggleText}>Optional details (venue name, signage, note)</Text>
          </TouchableOpacity>

          {showOptional && (
            <>
              <View style={styles.inputWrap}>
                <Text style={styles.inputLabel}>VENUE NAME</Text>
                <TextInput
                  style={styles.input}
                  placeholder="e.g. Café Mondegar"
                  placeholderTextColor={COLORS.text.tertiary}
                  value={venueName}
                  onChangeText={onVenueNameChange}
                  testID="input-venue-name"
                />
              </View>
              <View style={styles.inputWrap}>
                <Text style={styles.inputLabel}>VISIBLE BUSINESS NAME</Text>
                <TextInput
                  style={styles.input}
                  placeholder="If visible on signage"
                  placeholderTextColor={COLORS.text.tertiary}
                  value={businessName}
                  onChangeText={onBusinessNameChange}
                  testID="input-business-name"
                />
              </View>
              <View style={styles.inputWrap}>
                <Text style={styles.inputLabel}>GSTIN IF VISIBLE</Text>
                <TextInput
                  style={styles.input}
                  placeholder="e.g. 27AAACN0785F1ZP"
                  placeholderTextColor={COLORS.text.tertiary}
                  value={gstin}
                  onChangeText={onGstinChange}
                  autoCapitalize="characters"
                  testID="input-gstin"
                />
              </View>
              <View style={styles.inputWrap}>
                <Text style={styles.inputLabel}>FIELD NOTE</Text>
                <TextInput
                  style={[styles.input, styles.textArea]}
                  placeholder="Anything a reviewer should know — signage, who was playing, why it's a society/event space..."
                  placeholderTextColor={COLORS.text.tertiary}
                  value={note}
                  onChangeText={onNoteChange}
                  multiline
                  numberOfLines={4}
                  testID="input-note"
                />
              </View>
            </>
          )}
        </>
      )}
    </>
  );
}

// Per-archetype coaching + the single optional identity ask. Informational
// only — it never gates the flow.
function ProtocolCard({
  eventType,
  photoCaptured,
  onCapture,
}: {
  eventType: EventTypeKey;
  photoCaptured: boolean;
  onCapture: () => void;
}) {
  const protocol = getCaptureProtocol(eventType);
  return (
    <View style={styles.protocolCard} testID={`protocol-card-${protocol.key}`}>
      <View style={styles.protocolHeader}>
        <Ionicons name="compass-outline" size={16} color={COLORS.accent.primary} />
        <Text style={styles.protocolTitle}>HOW TO MAKE THIS ONE COUNT</Text>
      </View>
      {protocol.coaching.map((line) => (
        <View key={line} style={styles.protocolRow}>
          <Text style={styles.protocolBullet}>•</Text>
          <Text style={styles.protocolText}>{line}</Text>
        </View>
      ))}
      {protocol.bonusAsk && (
        <TouchableOpacity
          style={styles.protocolBonus}
          onPress={onCapture}
          disabled={photoCaptured}
          testID="protocol-bonus-ask-button"
        >
          <Ionicons
            name={photoCaptured ? 'checkmark-circle' : 'camera-outline'}
            size={15}
            color={photoCaptured ? COLORS.status.success : COLORS.accent.primary}
          />
          <View style={styles.flex}>
            <Text style={styles.protocolBonusLabel}>
              {photoCaptured ? 'Photo added' : protocol.bonusAsk.label}
            </Text>
            <Text style={styles.protocolBonusWhy}>{protocol.bonusAsk.why}</Text>
          </View>
        </TouchableOpacity>
      )}
    </View>
  );
}

function SubmitStep({
  params,
  duration,
  selectedVenue,
  venueName,
  businessName,
  note,
  eventType,
  ticketed,
  fileSizeKB,
}: {
  params: any;
  duration: number;
  selectedVenue: NearbyVenueSuggestion | null;
  venueName: string;
  businessName: string;
  note: string;
  eventType: EventTypeKey | null;
  ticketed: string;
  fileSizeKB: number;
}) {
  const eventLabel = EVENT_TYPE_TILES.find((tile) => tile.key === eventType)?.label || '—';
  const ticketedLabel = TICKETED_OPTS.find((opt) => opt.key === ticketed)?.label || 'Not sure';

  return (
    <>
      <View style={styles.submitHero}>
        <Ionicons name="shield-checkmark" size={42} color={COLORS.status.success} />
        <Text style={styles.submitHeroTitle}>Ready to submit</Text>
        <Text style={styles.submitHeroCopy}>Review the final package. Upload starts after you tap submit.</Text>
      </View>

      <Text style={styles.sectionTitle}>FINAL PACKAGE</Text>
      <View style={styles.metaCard}>
        <MetaRow label="Place type" value={eventLabel} />
        <MetaRow label="Ticketed" value={ticketedLabel} />
        <MetaRow label="Venue" value={selectedVenue?.name || venueName || 'Manual venue'} />
        <MetaRow label="Business" value={businessName || '—'} />
        <MetaRow label="Duration" value={`${duration} seconds`} />
        <MetaRow label="Capture mode" value={params.captureMode === 'discreet' ? 'Discreet' : 'Standard'} />
        <MetaRow label="File" value={`${fileSizeKB} KB • ${params.mimeType || 'video/mp4'}`} />
        <MetaRow label="GPS Accuracy" value={formatAccuracyPair(params.startAccuracy, params.endAccuracy)} />
        <MetaRow label="Altitude" value={formatAltitude(params.endAltitude || params.startAltitude)} />
        <MetaRow label="Speed" value={formatSpeed(params.startSpeed)} />
        <MetaRow label="Note" value={note || '—'} last />
      </View>

      <View style={styles.noticeBox}>
        <Ionicons name="information-circle" size={18} color={COLORS.status.info} />
        <Text style={styles.noticeText}>
          Keep the app open while upload runs. Failed uploads can be retried from the next screen.
        </Text>
      </View>
    </>
  );
}

function CheckRow({ icon, label, value, passed }: { icon: string; label: string; value: string; passed: boolean }) {
  return (
    <View style={styles.checkRow}>
      <View style={[styles.checkIcon, passed && styles.checkIconPassed]}>
        <Ionicons name={passed ? 'checkmark' : icon as any} size={16} color={passed ? COLORS.status.success : COLORS.text.secondary} />
      </View>
      <View style={styles.checkCopy}>
        <Text style={styles.checkLabel}>{label}</Text>
        <Text style={styles.checkValue}>{value}</Text>
      </View>
    </View>
  );
}

function formatAltitude(value?: string) {
  const n = Number.parseFloat(value || '');
  return Number.isFinite(n) ? `${Math.round(n)} m` : '—';
}

function formatSpeed(value?: string) {
  const mps = Number.parseFloat(value || '');
  if (!Number.isFinite(mps) || mps < 0) return '—';
  const kmh = mps * 3.6;
  return kmh < 0.5 ? 'Stationary' : `${kmh.toFixed(1)} km/h`;
}

function formatHeading(value?: string) {
  const deg = Number.parseFloat(value || '');
  if (!Number.isFinite(deg) || deg < 0) return '—';
  const dirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const label = dirs[Math.round(deg / 45) % 8];
  return `${Math.round(deg)}° ${label}`;
}

function formatCellular(cellular: { carrier?: string | null; generation?: string | null } | null | undefined) {
  if (!cellular) return '—';
  const parts = [cellular.carrier, cellular.generation?.toUpperCase()].filter(Boolean);
  return parts.length ? parts.join(' • ') : 'No cellular';
}

function formatDeviceLine(ctx: { osName?: string; osVersion?: string; timezone?: string } | null | undefined) {
  if (!ctx) return '—';
  const parts = [
    ctx.osName ? `${ctx.osName} ${ctx.osVersion || ''}`.trim() : null,
    ctx.timezone || null,
  ].filter(Boolean);
  return parts.join(' • ') || '—';
}

function formatAccuracyPair(startAccuracy?: string, endAccuracy?: string) {
  const format = (value?: string) => {
    const numeric = Number.parseFloat(value || '');
    if (!Number.isFinite(numeric)) return null;
    return `${Math.round(numeric)} m`;
  };

  const start = format(startAccuracy);
  const end = format(endAccuracy);

  if (start && end) return `start ${start} / end ${end}`;
  return start || end || '—';
}

function formatDistanceMeters(distance: number | null) {
  if (distance == null || !Number.isFinite(distance)) return 'Distance unavailable';
  if (distance < 1000) return `${Math.round(distance)} m away`;
  return `${(distance / 1000).toFixed(1)} km away`;
}

function MetaRow({ label, value, mono, last }: { label: string; value: string; mono?: boolean; last?: boolean }) {
  return (
    <View style={[metaStyles.row, !last && metaStyles.border]}>
      <Text style={metaStyles.label}>{label}</Text>
      <Text style={[metaStyles.value, mono && metaStyles.mono]} numberOfLines={3}>{value}</Text>
    </View>
  );
}

const metaStyles = StyleSheet.create({
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'flex-start', paddingVertical: 12, gap: 14 },
  border: { borderBottomWidth: 1, borderBottomColor: COLORS.border },
  label: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, flex: 0.85 },
  value: { fontSize: FONT_SIZES.sm, fontWeight: '600', color: COLORS.text.primary, flex: 1.15, textAlign: 'right', lineHeight: 20 },
  mono: { fontFamily: FONTS.data },
});

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: COLORS.bg.primary },
  flex: { flex: 1 },
  centeredState: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, padding: SIZES.lg },
  processingText: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, fontWeight: '700', letterSpacing: 1 },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SIZES.md,
    paddingVertical: SIZES.sm,
  },
  backBtn: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  headerTitleWrap: { alignItems: 'center', flex: 1 },
  stepEyebrow: { fontSize: 10, color: COLORS.text.tertiary, fontWeight: '700', letterSpacing: 1.8 },
  title: { fontSize: FONT_SIZES.base, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 1.8, marginTop: 2 },
  progressDots: {
    flexDirection: 'row',
    paddingHorizontal: SIZES.lg,
    gap: 8,
    marginBottom: SIZES.sm,
  },
  progressDot: {
    flex: 1,
    height: 4,
    borderRadius: 2,
    backgroundColor: COLORS.bg.tertiary,
  },
  progressDotActive: { backgroundColor: COLORS.accent.dim },
  progressDotCurrent: { backgroundColor: COLORS.accent.primary },
  scroll: { padding: SIZES.lg, paddingBottom: SIZES.xl },
  previewBox: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    padding: SIZES.lg,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.accent.primary + '44',
    marginBottom: SIZES.lg,
    gap: 8,
  },
  previewVideo: {
    width: '100%',
    aspectRatio: 9 / 16,
    borderRadius: RADIUS.md,
    backgroundColor: '#000',
    marginBottom: 6,
  },
  previewText: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.status.success, letterSpacing: 2 },
  previewDuration: { fontSize: FONT_SIZES.huge, fontWeight: '900', color: COLORS.text.primary, fontFamily: FONTS.data },
  sectionTitle: {
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    color: COLORS.text.secondary,
    letterSpacing: 3,
    marginBottom: SIZES.sm,
    marginTop: SIZES.sm,
  },
  checkCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    paddingHorizontal: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: SIZES.lg,
  },
  checkRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingVertical: 13,
    borderBottomWidth: 1,
    borderBottomColor: COLORS.border,
  },
  checkIcon: {
    width: 32,
    height: 32,
    borderRadius: 16,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: COLORS.bg.tertiary,
    borderWidth: 1,
    borderColor: COLORS.border,
  },
  checkIconPassed: {
    backgroundColor: COLORS.status.success + '18',
    borderColor: COLORS.status.success + '44',
  },
  checkCopy: { flex: 1 },
  checkLabel: { fontSize: FONT_SIZES.sm, color: COLORS.text.primary, fontWeight: '700' },
  checkValue: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 2 },
  metaCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    paddingHorizontal: SIZES.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    marginBottom: SIZES.lg,
  },
  providerToggleRow: {
    flexDirection: 'row',
    gap: 10,
    marginBottom: SIZES.lg,
  },
  providerToggleBtn: {
    flex: 1,
    height: 44,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.bg.tertiary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  providerToggleBtnActive: {
    borderColor: COLORS.accent.primary,
    backgroundColor: COLORS.accent.dim,
  },
  providerToggleText: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, fontWeight: '700' },
  providerToggleTextActive: { color: COLORS.accent.primary },
  venuesCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    marginBottom: SIZES.lg,
    gap: 10,
  },
  venuesState: { paddingVertical: SIZES.md, alignItems: 'center', justifyContent: 'center', gap: 10 },
  venuesStateText: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, textAlign: 'center', lineHeight: 20 },
  venuesHint: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, lineHeight: 20, marginBottom: 4 },
  venueOption: {
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    gap: 6,
  },
  venueOptionSelected: { borderColor: COLORS.accent.primary, backgroundColor: COLORS.accent.dim },
  venueOptionHeader: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  venueOptionName: { flex: 1, color: COLORS.text.primary, fontSize: FONT_SIZES.base, fontWeight: '700' },
  venueBadge: { color: COLORS.accent.primary, fontSize: FONT_SIZES.xs, fontWeight: '800', letterSpacing: 1 },
  venueOptionAddress: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, lineHeight: 18 },
  venueMetaRow: { flexDirection: 'row', justifyContent: 'space-between', gap: 8 },
  venueMetaText: { color: COLORS.text.tertiary, fontSize: FONT_SIZES.xs, flex: 1 },
  manualVenueBtn: {
    marginTop: 4,
    minHeight: 48,
    paddingHorizontal: SIZES.md,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.accent.primary + '44',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
  manualVenueBtnActive: {
    borderColor: COLORS.status.success + '66',
    backgroundColor: COLORS.status.success + '11',
  },
  manualVenueText: { color: COLORS.accent.primary, fontSize: FONT_SIZES.sm, fontWeight: '700' },
  manualVenueTextActive: { color: COLORS.status.success },
  inputWrap: { marginBottom: SIZES.md },
  inputLabel: { fontSize: FONT_SIZES.xs, fontWeight: '600', color: COLORS.text.secondary, letterSpacing: 2, marginBottom: 6 },
  input: {
    backgroundColor: '#09090B',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    color: COLORS.text.primary,
    padding: SIZES.md,
    fontSize: FONT_SIZES.base,
    height: 56,
  },
  textArea: { height: 120, textAlignVertical: 'top', paddingTop: 14 },
  contextHint: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, lineHeight: 19, marginBottom: SIZES.md },
  tileGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 10, marginBottom: SIZES.md },
  tile: {
    width: '31%',
    aspectRatio: 1,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.bg.tertiary,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 7,
    paddingHorizontal: 4,
  },
  tileActive: { borderColor: COLORS.accent.primary, backgroundColor: COLORS.accent.dim, borderWidth: 2 },
  tileLabel: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, fontWeight: '600', textAlign: 'center' },
  tileLabelActive: { color: COLORS.accent.primary, fontWeight: '700' },
  protocolCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    marginBottom: SIZES.md,
  },
  protocolHeader: { flexDirection: 'row', alignItems: 'center', gap: 6, marginBottom: SIZES.sm },
  protocolTitle: { fontSize: FONT_SIZES.xs, color: COLORS.accent.primary, letterSpacing: 1, fontWeight: '700' },
  protocolRow: { flexDirection: 'row', gap: 6, marginBottom: 4 },
  protocolBullet: { color: COLORS.text.tertiary, fontSize: FONT_SIZES.sm, lineHeight: 19 },
  protocolText: { flex: 1, color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, lineHeight: 19 },
  protocolBonus: {
    flexDirection: 'row',
    gap: 8,
    marginTop: SIZES.sm,
    paddingTop: SIZES.sm,
    borderTopWidth: 1,
    borderTopColor: COLORS.border,
  },
  protocolBonusLabel: { color: COLORS.text.primary, fontSize: FONT_SIZES.sm, fontWeight: '600', marginBottom: 2 },
  protocolBonusWhy: { color: COLORS.text.tertiary, fontSize: FONT_SIZES.xs, lineHeight: 16 },
  photoModalContainer: { flex: 1, backgroundColor: '#000' },
  photoModalCamera: { flex: 1 },
  photoModalControls: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: SIZES.lg,
    paddingVertical: SIZES.lg,
    backgroundColor: '#000',
  },
  photoModalCancel: { padding: SIZES.sm, width: 60 },
  photoModalCancelText: { color: COLORS.text.inverse, fontSize: FONT_SIZES.sm },
  photoModalShutter: {
    width: 64,
    height: 64,
    borderRadius: 32,
    backgroundColor: COLORS.accent.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  photoModalSpacer: { width: 60 },
  confirmCard: {
    backgroundColor: COLORS.bg.secondary,
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.border,
    padding: SIZES.md,
    marginBottom: SIZES.md,
    gap: SIZES.md,
  },
  pillRowWrap: { gap: 8 },
  pillRowLabel: { fontSize: FONT_SIZES.sm, color: COLORS.text.primary, fontWeight: '600' },
  pillRowLabelEmphasis: { color: COLORS.status.warning },
  pillRow: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  pill: {
    paddingHorizontal: 14,
    paddingVertical: 9,
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.border,
    backgroundColor: COLORS.bg.tertiary,
  },
  pillActive: { borderColor: COLORS.accent.primary, backgroundColor: COLORS.accent.dim },
  pillActiveEmphasis: { borderColor: COLORS.status.warning, backgroundColor: COLORS.status.warning + '1A' },
  pillText: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, fontWeight: '600' },
  pillTextActive: { color: COLORS.text.primary, fontWeight: '700' },
  optionalToggle: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: SIZES.sm, marginBottom: SIZES.xs },
  optionalToggleText: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, fontWeight: '600' },
  submitHero: {
    backgroundColor: COLORS.status.success + '11',
    borderRadius: RADIUS.lg,
    borderWidth: 1,
    borderColor: COLORS.status.success + '33',
    padding: SIZES.lg,
    alignItems: 'center',
    gap: 8,
    marginBottom: SIZES.lg,
  },
  submitHeroTitle: { color: COLORS.text.primary, fontSize: FONT_SIZES.xl, fontWeight: '900' },
  submitHeroCopy: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, textAlign: 'center', lineHeight: 20 },
  noticeBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    backgroundColor: COLORS.status.info + '11',
    borderRadius: RADIUS.md,
    borderWidth: 1,
    borderColor: COLORS.status.info + '33',
    padding: SIZES.md,
  },
  noticeText: { flex: 1, color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, lineHeight: 20 },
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
  primaryBtnDisabled: { opacity: 0.45 },
  primaryText: { fontSize: FONT_SIZES.base, fontWeight: '800', color: COLORS.text.inverse, letterSpacing: 1 },
  secondaryBtn: {
    backgroundColor: COLORS.bg.tertiary,
    borderRadius: RADIUS.md,
    height: 46,
    justifyContent: 'center',
    alignItems: 'center',
    borderWidth: 1,
    borderColor: COLORS.status.error + '33',
  },
  secondaryText: { fontSize: FONT_SIZES.sm, fontWeight: '700', color: COLORS.status.error, letterSpacing: 1 },
});
