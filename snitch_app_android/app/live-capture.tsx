import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ActivityIndicator,
  Linking,
  Platform,
  Alert,
  AppState,
  Pressable,
} from 'react-native';
import { Audio } from 'expo-av';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { CameraView, useCameraPermissions, useMicrophonePermissions } from 'expo-camera';
import * as Location from 'expo-location';
import * as FileSystem from 'expo-file-system/legacy';
import * as Brightness from 'expo-brightness';
import { toByteArray } from 'base64-js';
import { useAuth } from '../src/context/AuthContext';
import { api } from '../src/services/api';
import {
  buildRadioEvidenceBundle,
  collectDeviceContext,
  collectRadioEvidenceSnapshot,
  serializeDeviceContext,
  serializeRadioEvidence,
  type DeviceContextEvidence,
  type RadioEvidenceSnapshot,
} from '../src/services/radioEvidence';
import { COLORS, FONT_SIZES, SIZES, RADIUS, FONTS } from '../src/constants/theme';
import { SafeAreaView } from 'react-native-safe-area-context';
import { getCaptureProtocol, getCaptureJourney } from '../src/services/captureProtocols';
import {
  assertServerCaptureCompatibility,
  commitCaptureDraft,
  nativeReliabilityAvailable,
  updateCaptureDraftRouteParams,
} from '../src/services/captureReliability';
import { PILOT_CAPTURE_PROFILE } from '../src/services/captureProfile';

const MIN_DURATION = PILOT_CAPTURE_PROFILE.minDurationSeconds;
const MAX_DURATION = PILOT_CAPTURE_PROFILE.maxDurationSeconds;

type CaptureState = 'idle' | 'recording' | 'stopping' | 'processing';
type CaptureMode = 'standard' | 'discreet';
type PositionSnapshot = {
  lat: number;
  lng: number;
  accuracy: number | null;
  altitude: number | null;
  altitudeAccuracy: number | null;
  speed: number | null;
  heading: number | null;
  capturedAt: string;
};

const toPositionSnapshot = (location: Location.LocationObject): PositionSnapshot => ({
  lat: location.coords.latitude,
  lng: location.coords.longitude,
  accuracy: location.coords.accuracy ?? null,
  altitude: location.coords.altitude ?? null,
  altitudeAccuracy: location.coords.altitudeAccuracy ?? null,
  speed: location.coords.speed ?? null,
  heading: location.coords.heading ?? null,
  capturedAt: new Date(location.timestamp).toISOString(),
});

const inferMimeType = (uri: string) => {
  if (uri.endsWith('.mov')) return 'video/quicktime';
  if (uri.endsWith('.mp4')) return 'video/mp4';
  return 'video/mp4';
};

// How long to wait for a high-accuracy GPS fix before falling back.
const GPS_TIMEOUT_MS = 8000;
// If the first fix is worse than this, keep watching for a better one.
const GPS_ACCEPTABLE_ACCURACY_M = 50;
// How long to keep watching for an improved fix after the first one arrives.
const GPS_IMPROVE_WINDOW_MS = 5000;
// Early-exit threshold: if we get this good we stop watching immediately.
const GPS_EARLY_EXIT_ACCURACY_M = 20;

/**
 * Watch the location stream until we get a fix better than `targetAccuracyM`,
 * or until `timeoutMs` elapses — whichever comes first.
 * Returns the best fix seen during the window.
 */
const watchForBetterFix = (
  initial: Location.LocationObject,
  timeoutMs: number,
): Promise<Location.LocationObject> =>
  new Promise((resolve) => {
    let best = initial;
    let subscription: Location.LocationSubscription | null = null;

    const finish = () => {
      subscription?.remove();
      resolve(best);
    };

    const timer = setTimeout(finish, timeoutMs);

    Location.watchPositionAsync(
      { accuracy: Location.Accuracy.Highest, timeInterval: 500, distanceInterval: 0 },
      (loc) => {
        const incoming = loc.coords.accuracy ?? 999;
        const current = best.coords.accuracy ?? 999;
        if (incoming < current) {
          best = loc;
        }
        if (incoming <= GPS_EARLY_EXIT_ACCURACY_M) {
          clearTimeout(timer);
          finish();
        }
      },
    ).then((sub) => {
      subscription = sub;
    }).catch(() => {
      clearTimeout(timer);
      resolve(best);
    });
  });

const getCurrentPosition = async (): Promise<PositionSnapshot> => {
  // Race high-accuracy request against a hard timeout.
  const firstFix = await Promise.race([
    Location.getCurrentPositionAsync({ accuracy: Location.Accuracy.Highest }),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), GPS_TIMEOUT_MS)),
  ]);

  if (firstFix) {
    const accuracy = firstFix.coords.accuracy ?? 999;
    if (accuracy <= GPS_ACCEPTABLE_ACCURACY_M) {
      // Good enough — use it immediately.
      return toPositionSnapshot(firstFix);
    }
    // Got a fix but it's coarse — keep watching for a sharper one.
    const improved = await watchForBetterFix(firstFix, GPS_IMPROVE_WINDOW_MS);
    return toPositionSnapshot(improved);
  }

  // Timed out with no fix at all — fall back to balanced accuracy.
  try {
    const fallback = await Location.getCurrentPositionAsync({
      accuracy: Location.Accuracy.Balanced,
    });
    return toPositionSnapshot(fallback);
  } catch {
    throw new Error('Unable to get a GPS fix. Move to a location with better signal and try again.');
  }
};

// Chunk size for incremental hashing. Must be a multiple of 3 so every
// chunk's base64 decodes to exactly its byte range (no padding except the
// final chunk). 6 MiB keeps peak memory ~14 MB (base64 string + bytes)
// regardless of video size — reading the whole file at once OOMs low-RAM
// Android devices on longer clips (~136 MB allocation for a 20 s video).
const HASH_CHUNK_BYTES = 6 * 1024 * 1024;

const hashRecordedFile = async (uri: string) => {
  const info = await FileSystem.getInfoAsync(uri);
  const fileSize = info.exists ? Number((info as any).size || 0) : 0;
  if (!fileSize) {
    throw new Error('Recorded file is missing or empty; cannot compute media hash.');
  }

  // Incremental SHA-256 over the raw file bytes, chunk by chunk — the result
  // is byte-identical to the server's whole-file verification of the
  // assembled upload, because SHA-256 over concatenated chunks IS the
  // whole-file hash.
  const { sha256 } = await import('@noble/hashes/sha256');
  const hasher = sha256.create();
  for (let position = 0; position < fileSize; position += HASH_CHUNK_BYTES) {
    const base64 = await FileSystem.readAsStringAsync(uri, {
      encoding: FileSystem.EncodingType.Base64,
      position,
      length: Math.min(HASH_CHUNK_BYTES, fileSize - position),
    });
    hasher.update(toByteArray(base64));
  }

  return Array.from(hasher.digest())
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
};

export default function LiveCaptureScreen() {
  const router = useRouter();
  const { user, installId, deviceKeyId } = useAuth();
  const preVenueParams = useLocalSearchParams<{
    eventType?: string;
    preVenuePlaceProviderId?: string;
    preVenueName?: string;
    preVenueAddress?: string;
    preVenueLatitude?: string;
    preVenueLongitude?: string;
    preVenueProvider?: string;
  }>();
  // The archetype chosen up front (capture-journey screen) drives the recorder's
  // stealth default and on-screen guidance, and is carried through to review.
  const eventType = preVenueParams.eventType || null;
  const protocol = getCaptureProtocol(eventType);
  const journey = getCaptureJourney(eventType);
  const isWeb = Platform.OS === 'web';
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [microphonePermission, requestMicrophonePermission] = useMicrophonePermissions();

  const cameraRef = useRef<any>(null);
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const elapsedRef = useRef(0);
  const recordingStartedAtMsRef = useRef<number | null>(null);
  const abortRecordingRef = useRef(false);
  const captureModeRef = useRef<CaptureMode>('standard');
  const originalBrightnessRef = useRef<number | null>(null);
  const brightnessOperationRef = useRef(0);
  const discreetPeekTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Best GPS fix seen so far, kept warm from screen-mount so the tap-to-record
  // moment doesn't have to wait on a fresh fix. Only the start *session* and
  // start *time* are captured at tap -- this is just readiness warm-up.
  const warmLocationRef = useRef<PositionSnapshot | null>(null);
  // Mirrors `state` for the GPS watch callback below, which is set up once at
  // mount and would otherwise close over a stale 'idle'. Continuous track
  // samples are only collected while this reads 'recording', reusing the
  // single always-on watchPositionAsync subscription rather than opening a
  // second GPS stream just for the track.
  const captureStateRef = useRef<CaptureState>('idle');
  const gpsTrackRef = useRef<PositionSnapshot[]>([]);
  const startMetaRef = useRef<{
    sessionId: string;
    sessionNonce: string | null;
    startTime: string;
    startLocation: PositionSnapshot;
    startRadioEvidence: RadioEvidenceSnapshot | null;
    deviceContext: DeviceContextEvidence | null;
    roundTripMs: number;
    serverOffsetStartMs: number;
  } | null>(null);

  const audioRecordingRef = useRef<Audio.Recording | null>(null);
  const fakeAudioRef = useRef<ReturnType<typeof setInterval> | null>(null);
  // Downsampled RMS envelope of real mic levels (Android only). Populated during
  // recording, read at capture-complete. Left empty on iOS — see startAudioMetering.
  const audioEnvelopeRef = useRef<number[]>([]);

  const [state, setState] = useState<CaptureState>('idle');
  const [elapsed, setElapsed] = useState(0);
  const [audioLevel, setAudioLevel] = useState(0);
  const [locationState, setLocationState] = useState<'idle' | 'seeking' | 'locked' | 'denied'>('idle');
  const [locationAccuracy, setLocationAccuracy] = useState<number | null>(null);
  const [syncState, setSyncState] = useState<'idle' | 'ready' | 'error'>('idle');
  const [error, setError] = useState<string | null>(null);
  // Nightlife / wedding / private archetypes default to discreet capture
  // (dim screen, hold-to-stop) because filming openly there draws attention;
  // the snitcher can still toggle it. Fixed premises default to standard.
  const [discreetEnabled, setDiscreetEnabled] = useState(protocol.stealthPreferred);
  const [discreetPeekVisible, setDiscreetPeekVisible] = useState(false);

  const restoreBrightness = useCallback(async () => {
    if (isWeb) return;
    brightnessOperationRef.current += 1;
    const original = originalBrightnessRef.current;
    originalBrightnessRef.current = null;
    if (original == null) return;
    if (Platform.OS === 'android') {
      await Brightness.restoreSystemBrightnessAsync().catch(() => {});
      return;
    }
    await Brightness.setBrightnessAsync(original).catch(() => {});
  }, [isWeb]);

  const dimForDiscreetCapture = useCallback(async () => {
    if (isWeb) return;
    const operation = brightnessOperationRef.current + 1;
    brightnessOperationRef.current = operation;
    const current = await Brightness.getBrightnessAsync().catch(() => null);
    if (brightnessOperationRef.current !== operation) return;
    if (current != null && originalBrightnessRef.current == null) {
      originalBrightnessRef.current = current;
    }
    await Brightness.setBrightnessAsync(0.01).catch(() => {});
  }, [isWeb]);

  const showDiscreetPeek = useCallback(() => {
    if (discreetPeekTimerRef.current) clearTimeout(discreetPeekTimerRef.current);
    setDiscreetPeekVisible(true);
    discreetPeekTimerRef.current = setTimeout(() => {
      discreetPeekTimerRef.current = null;
      setDiscreetPeekVisible(false);
    }, 1600);
  }, []);

  const stopAudioMetering = useCallback(() => {
    if (fakeAudioRef.current) {
      clearInterval(fakeAudioRef.current);
      fakeAudioRef.current = null;
    }
    const rec = audioRecordingRef.current;
    audioRecordingRef.current = null;
    if (rec) {
      rec.stopAndUnloadAsync()
        .then(() => rec.getURI())
        .then((uri) => { if (uri) return FileSystem.deleteAsync(uri, { idempotent: true }); })
        .catch(() => {});
    }
    setAudioLevel(0);
  }, []);

  const startAudioMetering = useCallback(async () => {
    audioEnvelopeRef.current = [];
    // On Android: run a parallel Audio.Recording purely for metering data.
    // On iOS: camera owns the audio session so real metering isn't possible —
    // drive the meter with a natural-looking sine-wave pattern instead.
    if (Platform.OS === 'android') {
      try {
        const { recording } = await Audio.Recording.createAsync(
          { ...Audio.RecordingOptionsPresets.LOW_QUALITY, isMeteringEnabled: true },
          (status) => {
            if (status.isRecording && status.metering != null) {
              const level = Math.max(0, Math.min(1, (status.metering + 80) / 80));
              setAudioLevel(level);
              // Real mic levels — persist as a forensic RMS envelope (0-100).
              if (audioEnvelopeRef.current.length < 256) {
                audioEnvelopeRef.current.push(Math.round(level * 100));
              }
            }
          },
          150,
        );
        audioRecordingRef.current = recording;
        return;
      } catch {}
    }
    // iOS / fallback: synthetic meter for UX only. We deliberately do NOT record
    // these into the envelope — persisting a simulated waveform as evidence would
    // be fabrication.
    let t = 0;
    fakeAudioRef.current = setInterval(() => {
      const v = 0.45 + 0.3 * Math.sin(t * 2.3) + 0.15 * Math.sin(t * 5.1) + 0.1 * Math.sin(t * 11.7);
      setAudioLevel(Math.max(0.05, Math.min(0.95, v)));
      t += 0.35;
    }, 150);
  }, []);

  useEffect(() => {
    if (!cameraPermission?.granted) {
      requestCameraPermission().catch(() => {});
    }
    if (!microphonePermission?.granted) {
      requestMicrophonePermission().catch(() => {});
    }
  }, [cameraPermission?.granted, microphonePermission?.granted, requestCameraPermission, requestMicrophonePermission]);

  useEffect(() => {
    captureStateRef.current = state;
  }, [state]);

  // Confirm the server is reachable as soon as the screen opens, well before
  // the user can tap record -- a dead backend should surface here, not after
  // the camera is already rolling.
  const checkBackendReady = useCallback(async () => {
    setSyncState('idle');
    try {
      await api.getServerTime();
      setSyncState('ready');
    } catch {
      setSyncState('error');
    }
  }, []);

  useEffect(() => {
    if (isWeb) return;
    checkBackendReady();
  }, [isWeb, checkBackendReady]);

  // Keep a GPS subscription warm from mount so the fix is already sitting in
  // warmLocationRef by the time the user taps record -- the actual start
  // session/time snapshot still happens at tap, this just removes the wait.
  const startLocationWarmup = useCallback(async () => {
    const foreground = await Location.requestForegroundPermissionsAsync();
    if (!foreground.granted) {
      setLocationState('denied');
      return null;
    }
    setLocationState('seeking');
    try {
      return await Location.watchPositionAsync(
        { accuracy: Location.Accuracy.Highest, timeInterval: 1000, distanceInterval: 0 },
        (loc) => {
          const snapshot = toPositionSnapshot(loc);
          const incomingAccuracy = snapshot.accuracy ?? 999;
          const currentAccuracy = warmLocationRef.current?.accuracy ?? Infinity;
          if (incomingAccuracy <= currentAccuracy) {
            warmLocationRef.current = snapshot;
            setLocationAccuracy(snapshot.accuracy);
          }
          setLocationState('locked');
          if (captureStateRef.current === 'recording') {
            gpsTrackRef.current.push(snapshot);
          }
        },
      );
    } catch {
      setLocationState('denied');
      return null;
    }
  }, []);

  useEffect(() => {
    if (isWeb) return;
    let subscription: Location.LocationSubscription | null = null;
    let cancelled = false;
    startLocationWarmup().then((sub) => {
      if (cancelled) {
        sub?.remove();
      } else {
        subscription = sub;
      }
    });
    return () => {
      cancelled = true;
      subscription?.remove();
    };
  }, [isWeb, startLocationWarmup]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', (nextState) => {
      if (nextState !== 'active') {
        void restoreBrightness();
      } else if (captureStateRef.current === 'recording' && captureModeRef.current === 'discreet') {
        void dimForDiscreetCapture();
      }
    });
    return () => subscription.remove();
  }, [dimForDiscreetCapture, restoreBrightness]);

  useEffect(() => () => {
    if (timerRef.current) clearInterval(timerRef.current);
    if (discreetPeekTimerRef.current) clearTimeout(discreetPeekTimerRef.current);
    stopAudioMetering();
    void restoreBrightness();
  }, [restoreBrightness, stopAudioMetering]);

  const stopTimer = useCallback(() => {
    if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const resetTimer = useCallback(() => {
    stopTimer();
    elapsedRef.current = 0;
    recordingStartedAtMsRef.current = null;
  }, [stopTimer]);

  const getRecordingDurationSeconds = () => {
    const startedAt = recordingStartedAtMsRef.current;
    if (!startedAt) {
      return elapsedRef.current;
    }

    const wallClockSeconds = (Date.now() - startedAt) / 1000;
    return Math.max(elapsedRef.current, wallClockSeconds);
  };

  const ensurePermissions = useCallback(async () => {
    const camera = cameraPermission?.granted ? cameraPermission : await requestCameraPermission();
    if (!camera?.granted) {
      throw new Error('Camera access is required to capture evidence.');
    }

    const microphone = microphonePermission?.granted ? microphonePermission : await requestMicrophonePermission();
    if (!microphone?.granted) {
      throw new Error('Microphone access is required to record evidence.');
    }

    const foreground = await Location.requestForegroundPermissionsAsync();
    if (!foreground.granted) {
      setLocationState('denied');
      throw new Error('Location access is required to prove where the capture happened.');
    }
  }, [
    cameraPermission,
    microphonePermission,
    requestCameraPermission,
    requestMicrophonePermission,
  ]);

  const handleCaptureComplete = useCallback(async (videoUri: string) => {
    stopAudioMetering();
    try {
      setState('processing');
      const endTime = new Date().toISOString();
      const actualDurationSeconds = getRecordingDurationSeconds();
      if (actualDurationSeconds < MIN_DURATION) {
        throw new Error(`Recording was too short. Evidence must be at least ${MIN_DURATION} seconds.`);
      }
      const duration = Math.min(actualDurationSeconds, MAX_DURATION);
      const fileInfo = await FileSystem.getInfoAsync(videoUri);
      const initialFileSize = fileInfo.exists ? Number(fileInfo.size || 0) : 0;
      const fileName = videoUri.split('/').pop() || `capture-${Date.now()}.mp4`;
      const mimeType = inferMimeType(videoUri);
      const startMeta = startMetaRef.current;

      // Android computes the hash while the native custody layer atomically
      // moves/copies the completed camera file into no-backup storage. The
      // non-native fallback still has to compute it before its JS-only handoff.
      let hashMs = 0;
      let precomputedHash: string | null = null;
      if (!nativeReliabilityAvailable) {
        const startedAt = Date.now();
        precomputedHash = await hashRecordedFile(videoUri);
        hashMs = Date.now() - startedAt;
      }

      const reviewParams: Record<string, string> = {
          eventType: eventType || '',
          sessionId: startMeta?.sessionId || '',
          sessionNonce: startMeta?.sessionNonce || '',
          startTime: startMeta?.startTime || new Date().toISOString(),
          endTime,
          duration: String(duration),
          captureMode: captureModeRef.current,
          startLat: startMeta?.startLocation.lat?.toString() || '',
          startLng: startMeta?.startLocation.lng?.toString() || '',
          startAccuracy: startMeta?.startLocation.accuracy != null ? String(startMeta.startLocation.accuracy) : '',
          startAltitude: startMeta?.startLocation.altitude != null ? String(startMeta.startLocation.altitude) : '',
          startSpeed: startMeta?.startLocation.speed != null ? String(startMeta.startLocation.speed) : '',
          startHeading: startMeta?.startLocation.heading != null ? String(startMeta.startLocation.heading) : '',
          endLat: '',
          endLng: '',
          endAccuracy: '',
          endAltitude: '',
          endSpeed: '',
          endHeading: '',
          mediaHash: precomputedHash || '',
          hashMs: hashMs ? String(hashMs) : '',
          fileSize: String(initialFileSize),
          videoUri,
          mimeType,
          fileName,
          gpsTrack: gpsTrackRef.current.length >= 2 ? JSON.stringify(gpsTrackRef.current) : '',
          preVenuePlaceProviderId: preVenueParams.preVenuePlaceProviderId || '',
          preVenueName: preVenueParams.preVenueName || '',
          preVenueAddress: preVenueParams.preVenueAddress || '',
          preVenueLatitude: preVenueParams.preVenueLatitude || '',
          preVenueLongitude: preVenueParams.preVenueLongitude || '',
          preVenueProvider: preVenueParams.preVenueProvider || '',
          radioEvidence: serializeRadioEvidence(
            buildRadioEvidenceBundle(startMeta?.startRadioEvidence || null, null),
          ),
          deviceContext: serializeDeviceContext(startMeta?.deviceContext || null),
          audioEnvelope: audioEnvelopeRef.current.length ? JSON.stringify(audioEnvelopeRef.current) : '',
          captureProfileId: PILOT_CAPTURE_PROFILE.id,
          captureVideoQuality: PILOT_CAPTURE_PROFILE.videoQuality,
          captureVideoBitrate: String(PILOT_CAPTURE_PROFILE.videoBitrate),
          serverOffsetStartMs: String(startMeta?.serverOffsetStartMs || 0),
          serverOffsetEndMs: '0',
      };

      // Native custody is the first material post-recording operation. It
      // returns only after the private file, recovery sidecar and SQLite row
      // exist and the native SHA-256 commitment has been read back.
      const durable = await commitCaptureDraft({
        sourceUri: videoUri,
        ownerUserId: user?.user_id || '',
        installId: installId || '',
        deviceKeyId: deviceKeyId || '',
        origin: api.getBackendUrl(),
        sessionId: reviewParams.sessionId,
        mediaSha256: precomputedHash,
        fileSize: initialFileSize,
        mimeType,
        fileName,
        routeParams: reviewParams,
      });
      reviewParams.videoUri = durable.mediaUri;
      reviewParams.captureDraftId = durable.captureId;
      reviewParams.custodyRecovered = durable.recovered ? '1' : '0';
      reviewParams.mediaHash = durable.mediaSha256;
      reviewParams.fileSize = String(durable.fileSize);

      await restoreBrightness();
      const [endLocation, clock, endRadioEvidence] = await Promise.all([
        getCurrentPosition().catch(() => null),
        api.getServerTime().catch(() => null),
        collectRadioEvidenceSnapshot('end').catch(() => null),
      ]);
      if (endLocation) gpsTrackRef.current.push(endLocation);
      reviewParams.endLat = endLocation?.lat?.toString() || '';
      reviewParams.endLng = endLocation?.lng?.toString() || '';
      reviewParams.endAccuracy = endLocation?.accuracy != null ? String(endLocation.accuracy) : '';
      reviewParams.endAltitude = endLocation?.altitude != null ? String(endLocation.altitude) : '';
      reviewParams.endSpeed = endLocation?.speed != null ? String(endLocation.speed) : '';
      reviewParams.endHeading = endLocation?.heading != null ? String(endLocation.heading) : '';
      reviewParams.gpsTrack = gpsTrackRef.current.length >= 2 ? JSON.stringify(gpsTrackRef.current) : '';
      reviewParams.radioEvidence = serializeRadioEvidence(
        buildRadioEvidenceBundle(startMeta?.startRadioEvidence || null, endRadioEvidence),
      );
      reviewParams.serverOffsetEndMs = clock?.unix_ms
        ? String(new Date(clock.serverTime || endTime).getTime() - Date.now())
        : '0';
      setElapsed(Math.round(duration));
      await updateCaptureDraftRouteParams(durable.captureId, reviewParams);

      router.replace({
        pathname: '/review-submission',
        params: reviewParams,
      });
    } catch (captureError: any) {
      await restoreBrightness();
      setError(captureError.message || 'Failed to prepare the capture for review.');
      setState('idle');
      resetTimer();
    }
  }, [
    eventType,
    preVenueParams.preVenueAddress,
    preVenueParams.preVenueLatitude,
    preVenueParams.preVenueLongitude,
    preVenueParams.preVenueName,
    preVenueParams.preVenuePlaceProviderId,
    preVenueParams.preVenueProvider,
    resetTimer,
    restoreBrightness,
    router,
    stopAudioMetering,
    user?.user_id,
    installId,
    deviceKeyId,
  ]);

  const startRecording = useCallback(async () => {
    if (isWeb) {
      setError('Live in-app recording is not supported in Expo web. Use the iOS simulator, Android emulator, or a device build for the mobile pilot.');
      return;
    }

    if (!installId || !deviceKeyId) {
      setError('Device registration is incomplete. Sign in again and retry.');
      return;
    }

    try {
      setError(null);
      await ensurePermissions();
      captureModeRef.current = discreetEnabled ? 'discreet' : 'standard';

      // GPS has been kept warm since the screen mounted -- use that fix
      // instead of waiting on a fresh one now. Falls back to a live fetch
      // only if warm-up somehow hasn't produced a fix yet.
      const warmLocation = warmLocationRef.current;
      if (!warmLocation) setLocationState('seeking');
      const [startLocation, sessionTime, startRadioEvidence, deviceContext] = await Promise.all([
        warmLocation ? Promise.resolve(warmLocation) : getCurrentPosition(),
        api.getServerTime(),
        collectRadioEvidenceSnapshot('start').catch(() => null),
        collectDeviceContext().catch(() => null),
      ]);
      if (!warmLocation) {
        setLocationState('locked');
        setLocationAccuracy(startLocation.accuracy);
      }
      setSyncState('ready');

      // Fail before issuing/starting a capture session when this release can no
      // longer satisfy the server's app or evidence-contract minimums.
      await assertServerCaptureCompatibility(sessionTime);

      const session = await api.createSession(installId, startLocation.lat, startLocation.lng);
      await api.startSession(session.session_id);

      const now = new Date().toISOString();
      startMetaRef.current = {
        sessionId: session.session_id,
        sessionNonce: session.session_nonce || null,
        startTime: now,
        startLocation,
        startRadioEvidence,
        deviceContext,
        roundTripMs: 0,
        serverOffsetStartMs: new Date(sessionTime.serverTime || now).getTime() - Date.now(),
      };

      setElapsed(0);
      elapsedRef.current = 0;
      recordingStartedAtMsRef.current = Date.now();
      // Seed the track with the start fix and flip the ref synchronously --
      // setState('recording') below is async, and a GPS update could land in
      // the gap before the matching useEffect commits.
      gpsTrackRef.current = [startLocation];
      captureStateRef.current = 'recording';
      setState('recording');
      if (captureModeRef.current === 'discreet') {
        await dimForDiscreetCapture();
      }
      startAudioMetering().catch(() => {});
      timerRef.current = setInterval(() => {
        const nextElapsed = Math.min(
          Math.floor(getRecordingDurationSeconds()),
          MAX_DURATION
        );
        elapsedRef.current = nextElapsed;
        setElapsed(nextElapsed);
      }, 1000);

      const recording = await cameraRef.current?.recordAsync({
        maxDuration: MAX_DURATION,
      });

      stopTimer();
      captureStateRef.current = 'stopping';
      if (!recording?.uri) {
        throw new Error('Recording did not produce a media file.');
      }
      if (abortRecordingRef.current) {
        abortRecordingRef.current = false;
        await restoreBrightness();
        await FileSystem.deleteAsync(recording.uri, { idempotent: true }).catch(() => {});
        resetTimer();
        router.back();
        return;
      }

      await handleCaptureComplete(recording.uri);
    } catch (recordError: any) {
      await restoreBrightness();
      captureStateRef.current = 'idle';
      resetTimer();
      setState('idle');
      if (recordError?.message?.includes('Location access')) {
        setLocationState('denied');
      }
      setSyncState('error');
      setError(recordError.message || 'Unable to start live capture.');
    }
  }, [deviceKeyId, dimForDiscreetCapture, discreetEnabled, ensurePermissions, handleCaptureComplete, installId, isWeb, resetTimer, restoreBrightness, router, startAudioMetering, stopTimer]);

  const handleStop = useCallback(() => {
    if (getRecordingDurationSeconds() < MIN_DURATION) return;
    if (discreetPeekTimerRef.current) clearTimeout(discreetPeekTimerRef.current);
    setDiscreetPeekVisible(false);
    setState('stopping');
    cameraRef.current?.stopRecording();
  }, []);

  const handleCancel = () => {
    resetTimer();
    router.back();
  };

  const handleAbortRecording = () => {
    Alert.alert(
      'Discard recording?',
      'This recording will be stopped and deleted. You can start a new capture from the home screen.',
      [
        { text: 'Keep Recording', style: 'cancel' },
        {
          text: 'Discard',
          style: 'destructive',
          onPress: () => {
            abortRecordingRef.current = true;
            setState('stopping');
            stopTimer();
            stopAudioMetering();
            cameraRef.current?.stopRecording();
          },
        },
      ],
    );
  };

  const openSettings = () => {
    Linking.openSettings().catch(() => {});
  };

  const canStop = elapsed >= MIN_DURATION;
  const progress = Math.min(elapsed / MAX_DURATION, 1);
  const showCamera = cameraPermission?.granted;
  const canRecord = !isWeb
    && !!cameraPermission?.granted
    && !!microphonePermission?.granted
    && locationState === 'locked'
    && syncState === 'ready';
  const recordBlockedReason = isWeb
    ? null
    : !cameraPermission?.granted || !microphonePermission?.granted
      ? 'Waiting for camera & mic access'
      : syncState === 'error'
        ? 'Server unreachable -- tap SYNC above to retry'
        : syncState !== 'ready'
          ? 'Connecting to server...'
          : locationState === 'denied'
            ? 'Location access denied -- tap the location chip above'
            : locationState !== 'locked'
              ? 'Waiting for GPS lock...'
              : null;

  return (
    <View style={styles.container} testID="live-capture-screen">
      {showCamera ? (
        <CameraView
          ref={cameraRef}
          style={styles.cameraPreview}
          facing="back"
          mode="video"
          mute={false}
          videoQuality={PILOT_CAPTURE_PROFILE.videoQuality}
          videoBitrate={PILOT_CAPTURE_PROFILE.videoBitrate}
        />
      ) : (
        <View style={[styles.cameraPreview, styles.cameraFallback]}>
          <Ionicons name="videocam-off" size={64} color={COLORS.text.secondary} />
          <Text style={styles.idleText}>CAMERA PERMISSION REQUIRED</Text>
          <Text style={styles.idleDesc}>Allow camera and microphone access to record live evidence.</Text>
        </View>
      )}

      {(state === 'idle' || state === 'processing') && (
        <View style={styles.overlayShade} />
      )}

      {state === 'idle' && showCamera && (
        <View style={styles.idleOverlay}>
          <Ionicons name={isWeb ? 'desktop-outline' : canRecord ? 'scan' : 'hourglass-outline'} size={64} color={COLORS.accent.primary} />
          <Text style={styles.idleText}>{isWeb ? 'WEB PREVIEW ONLY' : canRecord ? 'CAMERA READY' : 'PREPARING EVIDENCE LINK'}</Text>
          <Text style={styles.idleDesc}>
            {isWeb
              ? 'This Expo web build supports auth and review flows, but the live recorder requires a native iOS or Android runtime.'
              : recordBlockedReason || protocol.coaching[0]}
          </Text>
          {!isWeb && !recordBlockedReason && (
            <View style={styles.journeyPill}>
              <Ionicons name={journey.icon as any} size={13} color={COLORS.accent.primary} />
              <Text style={styles.journeyPillText}>{journey.label}</Text>
            </View>
          )}
        </View>
      )}

      {state === 'recording' && (
        <View style={styles.recIndicator}>
          <View style={styles.recDot} />
          <View style={styles.audioMeter}>
            {[0.2, 0.4, 0.6, 0.8, 1.0].map((threshold, i) => (
              <View
                key={i}
                style={[
                  styles.audioBar,
                  {
                    height: 5 + i * 4,
                    backgroundColor: audioLevel >= threshold
                      ? i < 3 ? COLORS.status.success : i < 4 ? COLORS.status.warning : COLORS.status.error
                      : 'rgba(255,255,255,0.15)',
                  },
                ]}
              />
            ))}
          </View>
          <Text style={styles.recText}>REC</Text>
        </View>
      )}

      <SafeAreaView style={styles.topBar}>
        {state === 'idle' ? (
          <TouchableOpacity onPress={handleCancel} style={styles.closeBtn} testID="cancel-capture-btn">
            <Ionicons name="close" size={28} color={COLORS.text.primary} />
          </TouchableOpacity>
        ) : state === 'recording' || state === 'stopping' ? (
          <TouchableOpacity onPress={handleAbortRecording} style={styles.closeBtn} testID="abort-recording-btn" disabled={state === 'stopping'}>
            <Ionicons name="close" size={28} color={COLORS.status.error} />
          </TouchableOpacity>
        ) : (
          <View style={styles.closeBtn} />
        )}
        <View style={styles.indicators}>
          <TouchableOpacity
            style={[styles.indicator, locationState === 'locked' && styles.indicatorActive, locationState === 'locked' && locationAccuracy != null && locationAccuracy > GPS_ACCEPTABLE_ACCURACY_M && styles.indicatorWeak]}
            onPress={locationState === 'denied' ? openSettings : undefined}
            disabled={locationState !== 'denied'}
            testID="gps-indicator"
          >
            <Ionicons
              name="location"
              size={14}
              color={
                locationState === 'denied'
                  ? COLORS.status.error
                  : locationState === 'locked'
                    ? locationAccuracy != null && locationAccuracy <= GPS_EARLY_EXIT_ACCURACY_M
                      ? COLORS.status.success
                      : locationAccuracy != null && locationAccuracy <= GPS_ACCEPTABLE_ACCURACY_M
                        ? COLORS.accent.primary
                        : COLORS.status.warning
                    : COLORS.text.tertiary
              }
            />
            <Text style={[
              styles.indicatorText,
              locationState === 'locked' && (locationAccuracy == null || locationAccuracy <= GPS_ACCEPTABLE_ACCURACY_M) && styles.indicatorTextActive,
              locationState === 'locked' && locationAccuracy != null && locationAccuracy > GPS_ACCEPTABLE_ACCURACY_M && styles.indicatorTextWeak,
            ]}>
              {locationState === 'locked'
                ? locationAccuracy != null
                  ? `±${Math.round(locationAccuracy)}m`
                  : 'LOCKED'
                : locationState === 'seeking'
                  ? 'SEEKING'
                  : locationState === 'denied'
                    ? 'DENIED'
                    : 'IDLE'}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.indicator, syncState === 'ready' && styles.indicatorActive]}
            onPress={syncState === 'error' ? checkBackendReady : undefined}
            disabled={syncState !== 'error'}
            testID="sync-indicator"
          >
            <Ionicons
              name="cloud-done"
              size={14}
              color={syncState === 'ready' ? COLORS.status.success : syncState === 'error' ? COLORS.status.error : COLORS.text.tertiary}
            />
            <Text style={[styles.indicatorText, syncState === 'ready' && styles.indicatorTextActive]}>
              {syncState === 'ready' ? 'SYNC' : syncState === 'error' ? 'ERROR' : 'IDLE'}
            </Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>

      <View style={styles.timerSection}>
        <Text style={styles.timer}>
          {String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}
        </Text>
        <View style={styles.progressBar}>
          <View style={[styles.progressFill, { width: `${progress * 100}%` }]} />
          {elapsed < MIN_DURATION && (
            <View style={[styles.progressMarker, { left: `${(MIN_DURATION / MAX_DURATION) * 100}%` }]} />
          )}
        </View>
        {state === 'recording' && elapsed < MIN_DURATION && (
          <Text style={styles.minNote}>Stop unlocks at {MIN_DURATION}s</Text>
        )}
        {state === 'recording' && elapsed >= MIN_DURATION && (
          <Text style={styles.autoNote}>Auto-stop at {MAX_DURATION}s</Text>
        )}
      </View>

      {(state === 'recording' || state === 'stopping') && (
        <View style={styles.guidance}>
          <Text style={styles.guidanceText}>Hold steady • Capture venue signage • Keep mic clear</Text>
        </View>
      )}

      {error && (
        <View style={[styles.errorBox, state === 'idle' && styles.errorBoxIdle]}>
          <Ionicons name="alert-circle" size={18} color={COLORS.status.error} />
          <Text style={styles.errorText}>{error}</Text>
          {(cameraPermission?.canAskAgain === false || microphonePermission?.canAskAgain === false || locationState === 'denied') && (
            <TouchableOpacity onPress={openSettings} testID="open-settings-btn">
              <Text style={styles.settingsText}>Open Settings</Text>
            </TouchableOpacity>
          )}
        </View>
      )}

      <SafeAreaView style={styles.controls} edges={['bottom']}>
        {state === 'idle' ? (
          <>
            <TouchableOpacity
              style={[styles.discreetToggle, discreetEnabled && styles.discreetToggleActive]}
              onPress={() => setDiscreetEnabled((current) => !current)}
              accessibilityRole="switch"
              accessibilityState={{ checked: discreetEnabled }}
              accessibilityLabel="Discreet capture mode"
              accessibilityHint="Dims the screen and hides recording controls after capture begins"
              testID="discreet-mode-toggle"
            >
              <Ionicons
                name={discreetEnabled ? 'eye-off' : 'eye-off-outline'}
                size={20}
                color={discreetEnabled ? COLORS.accent.primary : COLORS.text.secondary}
              />
              <View style={styles.discreetToggleCopy}>
                <Text style={[styles.discreetToggleTitle, discreetEnabled && styles.discreetToggleTitleActive]}>
                  Discreet mode {discreetEnabled ? 'on' : 'off'}
                </Text>
                <Text style={styles.discreetToggleHint}>Black cover • minimum brightness • hold screen to stop</Text>
              </View>
              <View style={[styles.toggleTrack, discreetEnabled && styles.toggleTrackActive]}>
                <View style={[styles.toggleThumb, discreetEnabled && styles.toggleThumbActive]} />
              </View>
            </TouchableOpacity>
            <TouchableOpacity
              style={[styles.recordBtn, !canRecord && styles.recordBtnDisabled]}
              onPress={startRecording}
              disabled={!canRecord}
              testID="record-btn"
            >
              <View style={styles.recordInner} />
            </TouchableOpacity>
            {recordBlockedReason && (
              <Text style={styles.recordBlockedText}>{recordBlockedReason}</Text>
            )}
          </>
        ) : state === 'recording' || state === 'stopping' ? (
          <TouchableOpacity
            style={[styles.stopBtn, !canStop && styles.stopBtnDisabled]}
            onPress={canStop ? handleStop : undefined}
            disabled={!canStop || state === 'stopping'}
            testID="stop-btn"
          >
            <View style={[styles.stopInner, !canStop && styles.stopInnerDisabled]} />
          </TouchableOpacity>
        ) : (
          <View style={styles.processingWrap}>
            <ActivityIndicator color={COLORS.accent.primary} />
            <Text style={styles.processingText}>PREPARING EVIDENCE...</Text>
          </View>
        )}
      </SafeAreaView>

      {captureModeRef.current === 'discreet' && (state === 'recording' || state === 'stopping') && (
        <Pressable
          style={styles.discreetCover}
          onPress={showDiscreetPeek}
          onLongPress={canStop ? handleStop : showDiscreetPeek}
          delayLongPress={850}
          accessibilityRole="button"
          accessibilityActions={[{ name: 'activate', label: canStop ? 'Stop recording' : 'Show recording status' }]}
          onAccessibilityAction={(event) => {
            if (event.nativeEvent.actionName === 'activate') {
              if (canStop) handleStop();
              else showDiscreetPeek();
            }
          }}
          accessibilityLabel={canStop ? 'Discreet recording active. Stop recording.' : 'Discreet recording active.'}
          accessibilityHint={canStop ? 'Long press anywhere to stop the recording.' : `Stop unlocks after ${MIN_DURATION} seconds.`}
          testID="discreet-recording-cover"
        >
          {discreetPeekVisible && (
            <View style={styles.discreetPeek} pointerEvents="none">
              <Text style={styles.discreetPeekTime}>
                {String(Math.floor(elapsed / 60)).padStart(2, '0')}:{String(elapsed % 60).padStart(2, '0')}
              </Text>
              <Text style={styles.discreetPeekText}>
                {canStop ? 'Hold anywhere to end' : `Available in ${Math.max(0, MIN_DURATION - elapsed)}s`}
              </Text>
            </View>
          )}
        </Pressable>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#000' },
  cameraPreview: {
    ...StyleSheet.absoluteFillObject,
  },
  cameraFallback: {
    backgroundColor: '#0a0a0a',
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: 36,
    gap: 12,
  },
  overlayShade: {
    ...StyleSheet.absoluteFillObject,
    backgroundColor: 'rgba(0,0,0,0.36)',
  },
  idleOverlay: {
    position: 'absolute',
    top: '22%',
    left: 24,
    right: 24,
    alignItems: 'center',
    gap: 12,
  },
  idleText: { fontSize: FONT_SIZES.lg, fontWeight: '900', color: COLORS.text.primary, letterSpacing: 3, textAlign: 'center' },
  idleDesc: { fontSize: FONT_SIZES.sm, color: COLORS.text.secondary, textAlign: 'center' },
  journeyPill: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    marginTop: SIZES.md,
    paddingVertical: 5,
    paddingHorizontal: 12,
    borderRadius: RADIUS.full,
    backgroundColor: COLORS.accent.dim,
  },
  journeyPillText: {
    color: COLORS.accent.primary,
    fontSize: FONT_SIZES.xs,
    fontWeight: '700',
    letterSpacing: 0.5,
  },
  recIndicator: {
    position: 'absolute', top: 100, right: 24,
    flexDirection: 'row', alignItems: 'center', gap: 6,
    backgroundColor: COLORS.status.error + '33', borderRadius: RADIUS.sm, paddingHorizontal: 10, paddingVertical: 4,
  },
  recDot: { width: 8, height: 8, borderRadius: 4, backgroundColor: COLORS.status.error },
  recText: { fontSize: FONT_SIZES.xs, fontWeight: '700', color: COLORS.status.error, letterSpacing: 2 },
  audioMeter: { flexDirection: 'row', alignItems: 'flex-end', gap: 3, height: 22, marginHorizontal: 4 },
  audioBar: { width: 4, borderRadius: 2 },
  topBar: {
    position: 'absolute', top: 0, left: 0, right: 0,
    flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center',
    paddingHorizontal: SIZES.md, paddingTop: SIZES.sm,
  },
  closeBtn: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  indicators: { flexDirection: 'row', gap: 8, marginLeft: 'auto' },
  indicator: {
    flexDirection: 'row', alignItems: 'center', gap: 4,
    backgroundColor: 'rgba(0,0,0,0.6)', borderRadius: RADIUS.sm, paddingHorizontal: 8, paddingVertical: 4,
  },
  indicatorActive: { borderWidth: 1, borderColor: COLORS.status.success + '44' },
  indicatorWeak: { borderWidth: 1, borderColor: COLORS.status.warning + '66' },
  indicatorText: { fontSize: 10, fontWeight: '700', color: COLORS.text.tertiary, letterSpacing: 1 },
  indicatorTextActive: { color: COLORS.status.success },
  indicatorTextWeak: { color: COLORS.status.warning },
  timerSection: {
    position: 'absolute', top: '35%', left: 0, right: 0, alignItems: 'center',
  },
  timer: {
    fontSize: 64, fontWeight: '900', color: COLORS.text.primary,
    fontFamily: FONTS.data, letterSpacing: 4,
  },
  progressBar: {
    width: 220, height: 4, backgroundColor: COLORS.border,
    borderRadius: 2, marginTop: 16, overflow: 'visible',
  },
  progressFill: { height: '100%', backgroundColor: COLORS.accent.primary, borderRadius: 2 },
  progressMarker: {
    position: 'absolute', top: -4, width: 2, height: 12,
    backgroundColor: COLORS.status.success,
  },
  minNote: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 8 },
  autoNote: { fontSize: FONT_SIZES.xs, color: COLORS.accent.primary, marginTop: 8 },
  guidance: {
    position: 'absolute', bottom: 190, left: 0, right: 0, alignItems: 'center',
    paddingHorizontal: SIZES.lg,
  },
  guidanceText: { fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, textAlign: 'center', letterSpacing: 0.5 },
  errorBox: {
    position: 'absolute',
    left: 20,
    right: 20,
    bottom: 136,
    backgroundColor: 'rgba(10,10,10,0.82)',
    borderRadius: RADIUS.md,
    padding: 12,
    borderWidth: 1,
    borderColor: COLORS.status.error + '44',
    flexDirection: 'row',
    gap: 8,
    alignItems: 'center',
  },
  errorText: { color: COLORS.text.primary, fontSize: FONT_SIZES.xs, flex: 1, lineHeight: 18 },
  errorBoxIdle: { bottom: 224 },
  settingsText: { color: COLORS.accent.primary, fontSize: FONT_SIZES.xs, fontWeight: '700' },
  controls: {
    position: 'absolute', bottom: 0, left: 0, right: 0,
    alignItems: 'center', paddingBottom: 40,
  },
  discreetToggle: {
    width: '88%',
    maxWidth: 420,
    minHeight: 58,
    marginBottom: 18,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderRadius: RADIUS.md,
    backgroundColor: 'rgba(5,5,5,0.88)',
    borderWidth: 1,
    borderColor: COLORS.borderLight,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  discreetToggleActive: {
    borderColor: COLORS.accent.primary,
    backgroundColor: 'rgba(5,5,5,0.96)',
  },
  discreetToggleCopy: { flex: 1 },
  discreetToggleTitle: { color: COLORS.text.secondary, fontSize: FONT_SIZES.sm, fontWeight: '700' },
  discreetToggleTitleActive: { color: COLORS.text.primary },
  discreetToggleHint: { color: COLORS.text.secondary, fontSize: 10, lineHeight: 14, marginTop: 2 },
  toggleTrack: {
    width: 42,
    height: 24,
    borderRadius: 12,
    padding: 3,
    backgroundColor: COLORS.bg.tertiary,
  },
  toggleTrackActive: { backgroundColor: COLORS.accent.primary },
  toggleThumb: { width: 18, height: 18, borderRadius: 9, backgroundColor: COLORS.text.secondary },
  toggleThumbActive: { transform: [{ translateX: 18 }], backgroundColor: COLORS.text.inverse },
  recordBtn: {
    width: 80, height: 80, borderRadius: 40,
    borderWidth: 4, borderColor: COLORS.accent.primary,
    justifyContent: 'center', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  recordBtnDisabled: {
    opacity: 0.45,
  },
  recordInner: {
    width: 64, height: 64, borderRadius: 32, backgroundColor: COLORS.accent.primary,
  },
  recordBlockedText: {
    fontSize: FONT_SIZES.xs, color: COLORS.text.secondary, marginTop: 10, letterSpacing: 0.5,
  },
  stopBtn: {
    width: 80, height: 80, borderRadius: 40,
    borderWidth: 4, borderColor: COLORS.status.error,
    justifyContent: 'center', alignItems: 'center',
    backgroundColor: 'rgba(0,0,0,0.4)',
  },
  stopBtnDisabled: { borderColor: COLORS.text.tertiary, opacity: 0.5 },
  stopInner: {
    width: 32, height: 32, borderRadius: 4, backgroundColor: COLORS.status.error,
  },
  stopInnerDisabled: { backgroundColor: COLORS.text.tertiary },
  processingWrap: { padding: 20, alignItems: 'center', gap: 10 },
  processingText: { fontSize: FONT_SIZES.base, fontWeight: '700', color: COLORS.accent.primary, letterSpacing: 2 },
  discreetCover: {
    ...StyleSheet.absoluteFillObject,
    zIndex: 20,
    backgroundColor: '#000',
    justifyContent: 'flex-end',
    alignItems: 'center',
    paddingBottom: 48,
  },
  discreetPeek: { alignItems: 'center', opacity: 0.2 },
  discreetPeekTime: { color: '#FFFFFF', fontFamily: FONTS.data, fontSize: FONT_SIZES.sm, letterSpacing: 1 },
  discreetPeekText: { color: '#FFFFFF', fontSize: 10, marginTop: 6 },
});
