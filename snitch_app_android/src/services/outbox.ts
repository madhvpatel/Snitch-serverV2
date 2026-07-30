// Durable submission outbox — the D9(b) "background hand-off" from the
// production migration plan.
//
// The moment the snitcher taps submit, the capture is committed LOCALLY:
// the video moves out of the evictable cache into app document storage and
// the full submission payload (metadata + signing inputs) persists to
// AsyncStorage. From then on the agent is free — create → chunked upload →
// complete → sign+finalize run in the background with retry/backoff, resume
// after app restarts, and wait out dead venue networks (NetInfo kicks the
// engine when connectivity returns).
//
// Capture-byte integrity is unchanged by this: the media hash was computed at
// capture, the ECDSA payload is built by the shared signing contract from
// capture-time values, and the server verifies the assembled bytes against
// the committed hash at upload-complete AND at finalize/Phase 1. Only *when*
// the network transfer happens moves — never what is signed.

import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import * as Crypto from 'expo-crypto';
import NetInfo from '@react-native-community/netinfo';

import { api, MOBILE_BACKEND_URL } from './api';
import { signPayload } from './deviceKey';
import { buildSignedFinalizePayload } from './signedPayloadContract';
import {
  activateCaptureDraft,
  getNativeEvidenceItem,
  getRuntimeInfo,
  nativeReliabilityAvailable,
  normalizePinnedOrigin,
  reconcileEvidenceStore,
  scheduleNativeEvidenceUploads,
} from './captureReliability';

const STORAGE_KEY = 'snitch_outbox_v1';
const OUTBOX_DIR = () => `${FileSystem.documentDirectory}outbox/`;
const CHUNK_SIZE = 2 * 1024 * 1024; // must stay ≤ server CHUNK_MAX_BYTES (5 MiB)
const MAX_BACKOFF_MS = 5 * 60 * 1000;
const TICK_MS = 20 * 1000;
const DONE_RETENTION_MS = 60 * 60 * 1000;

export type OutboxState =
  | 'queued' | 'creating' | 'venuePhoto' | 'uploading' | 'completing' | 'finalizing'
  | 'done' | 'blocked';

export type OutboxEntry = {
  id: string;
  captureDraftId: string | null;
  ownerUserId: string;
  installId: string;
  deviceKeyId: string;
  origin: string;
  evidenceContractVersion: string;
  signedPayloadContractVersion: number;
  canonicalizationVersion: string;
  appRelease: string;
  state: OutboxState;
  nativeState?: string | null;
  recovered?: boolean;
  createdAt: string;
  attempts: number;
  nextRetryAt: number;
  error: string | null;
  // capture payload
  videoUri: string;
  fileName: string;
  mimeType: string;
  fileSize: number;
  mediaHash: string;
  hashMs: number | null;
  // Optional bonus venue-evidence photo. venuePhotoHash is set ONLY after a
  // successful server upload (server-confirmed hash, never the local one) —
  // stepEntry's finalize step signs this field, not a locally computed hash,
  // so a failed/skipped upload always signs as "no photo".
  venuePhotoUri: string | null;
  venuePhotoHash: string | null;
  subData: Record<string, unknown>;
  gpsTrack: string; // JSON string or ''
  signingInputs: {
    installId: string;
    deviceKeyId: string;
    sessionId: string;
    sessionNonce: string;
    startTime: string;
    endTime: string;
    duration: string;
    startLat: string;
    startLng: string;
    endLat: string;
    endLng: string;
    preVenuePlaceProviderId: string;
    captureMode: 'standard' | 'discreet';
  };
  // progress
  submissionId: string | null;
  reference: string | null;
  totalChunks: number;
  uploadedChunks: number[];
  createMs: number | null;
  uploadMs: number;
  doneAt: number | null;
};

type Listener = () => void;

let entries: OutboxEntry[] = [];
let loaded = false;
let processing = false;
let rerunRequested = false;
let runtimeStarted = false;
const listeners = new Set<Listener>();

const emit = () => { listeners.forEach((fn) => { try { fn(); } catch {} }); };

const normalizedOriginOrNull = (value: unknown): string | null => {
  if (typeof value !== 'string' || !value) return null;
  try {
    return normalizePinnedOrigin(value);
  } catch {
    return null;
  }
};

const persist = async () => {
  await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(entries));
};

const load = async () => {
  if (loaded) return;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    entries = Array.isArray(parsed) ? parsed : [];
    for (const entry of entries) {
      if (entry.state === 'done') continue;
      if (!entry.ownerUserId || !entry.installId || !entry.deviceKeyId || !normalizedOriginOrNull(entry.origin)) {
        entry.state = 'blocked';
        entry.nativeState = 'LEGACY_IDENTITY_BINDING_REQUIRED';
        entry.error = 'This legacy queue row has no trustworthy account/origin binding; evidence was retained for investigation.';
      }
    }
  } catch (error: any) {
    throw new Error(`The legacy outbox index could not be read; evidence was preserved for recovery. ${error?.message || ''}`.trim());
  }
  loaded = true;
};

export const subscribeOutbox = (fn: Listener): (() => void) => {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
};

export const getOutboxEntry = (id: string | undefined | null): OutboxEntry | null =>
  (id ? entries.find((e) => e.id === id) || null : null);

export const getOutboxEntries = (): OutboxEntry[] => [...entries];

// ── Error classification ──
// api.request attaches `status` to thrown errors. 4xx = the server understood
// and refused (bad signature, nonce mismatch, venue commitment…) — retrying
// the same bytes cannot succeed, so the entry blocks for human attention.
// Everything else (network down, timeout, 5xx) is transient and retries.
const isPermanent = (error: any): boolean => {
  const status = Number(error?.status);
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
};

const legacyTerminalState = (error: any): string | null => {
  const status = Number(error?.status);
  const code = String(error?.code || '');
  if (status === 410) return 'SESSION_EXPIRED_RECAPTURE';
  if (status === 426) {
    return code === 'app_upgrade_required' ? 'APP_UPGRADE_REQUIRED' : 'CONTRACT_UPGRADE_RECAPTURE';
  }
  return null;
};

const backoffMs = (attempts: number) => Math.min(5000 * 2 ** Math.min(attempts, 6), MAX_BACKOFF_MS);

const syncNativeEntry = async (entry: OutboxEntry): Promise<void> => {
  if (!entry.captureDraftId || !nativeReliabilityAvailable) return;
  const native = await getNativeEvidenceItem(entry.captureDraftId);
  if (!native) return;
  entry.submissionId = typeof native.submissionId === 'string' ? native.submissionId : null;
  entry.reference = typeof native.referenceId === 'string' ? native.referenceId : null;
  entry.attempts = Number(native.attemptCount || 0);
  entry.error = typeof native.lastErrorMessage === 'string' ? native.lastErrorMessage : null;
  const uploadedCount = Math.min(entry.totalChunks, Number(native.uploadedChunks || 0));
  entry.uploadedChunks = Array.from({ length: uploadedCount }, (_, index) => index);
  const state = String(native.state || 'QUEUED');
  entry.nativeState = state;
  entry.recovered = Boolean(native.recovered);
  if (state === 'DONE') {
    entry.state = 'done';
    entry.doneAt = Number(native.completedAtEpochMs || Date.now());
  } else if (['CREATING'].includes(state)) {
    entry.state = 'creating';
  } else if (['UPLOADING_PHOTO'].includes(state)) {
    entry.state = 'venuePhoto';
  } else if (['UPLOADING', 'WAITING_NETWORK', 'RETRY_SCHEDULED'].includes(state)) {
    entry.state = 'uploading';
  } else if (state === 'COMPLETING') {
    entry.state = 'completing';
  } else if (state === 'FINALIZING') {
    entry.state = 'finalizing';
  } else if (['QUEUED'].includes(state)) {
    entry.state = 'queued';
  } else {
    entry.state = 'blocked';
  }
};

const hydrateNativeEntries = async (nativeItems: Awaited<ReturnType<typeof reconcileEvidenceStore>>['items']) => {
  for (const native of nativeItems) {
    if (native.recordType !== 'outbox' || entries.some((entry) => entry.captureDraftId === native.id)) continue;
    let restored: Partial<OutboxEntry> = {};
    try {
      restored = typeof native.queueJson === 'string' && native.queueJson
        ? JSON.parse(native.queueJson)
        : {};
    } catch {
      restored = {};
    }
    const restoredOrigin = normalizedOriginOrNull(restored.origin);
    const nativeOrigin = normalizedOriginOrNull(native.origin);
    const immutableMatch = native.state === 'DONE' || (
      restored.ownerUserId === native.ownerUserId
      && restored.installId === native.installId
      && restored.deviceKeyId === native.deviceKeyId
      && restoredOrigin !== null
      && nativeOrigin !== null
      && restoredOrigin === nativeOrigin
      && restored.mediaHash === native.mediaSha256
    );
    const entry: OutboxEntry = {
      id: native.id,
      captureDraftId: native.id,
      ownerUserId: native.ownerUserId,
      installId: native.installId,
      deviceKeyId: native.deviceKeyId,
      origin: native.origin,
      evidenceContractVersion: native.evidenceContractVersion,
      signedPayloadContractVersion: native.signedPayloadContractVersion,
      canonicalizationVersion: native.canonicalizationVersion,
      appRelease: native.appRelease,
      state: native.state === 'DONE' ? 'done' : immutableMatch ? 'queued' : 'blocked',
      nativeState: native.state,
      recovered: true,
      createdAt: new Date(Number(native.createdAtEpochMs || Date.now())).toISOString(),
      attempts: Number(native.attemptCount || 0),
      nextRetryAt: Number(native.nextRetryAt || 0),
      error: immutableMatch ? 'Recovered after the JavaScript index was interrupted.' : 'Native recovery data failed immutable identity checks.',
      videoUri: native.mediaUri || '',
      fileName: native.fileName,
      mimeType: native.mimeType,
      fileSize: native.fileSize,
      mediaHash: native.mediaSha256,
      hashMs: null,
      venuePhotoUri: typeof native.venuePhotoPath === 'string' && native.venuePhotoPath ? `file://${native.venuePhotoPath}` : null,
      venuePhotoHash: typeof native.venuePhotoSha256 === 'string' ? native.venuePhotoSha256 : null,
      subData: {},
      gpsTrack: '',
      signingInputs: {
        installId: native.installId,
        deviceKeyId: native.deviceKeyId,
        sessionId: native.sessionId,
        sessionNonce: '', startTime: '', endTime: '', duration: '',
        startLat: '', startLng: '', endLat: '', endLng: '',
        preVenuePlaceProviderId: '', captureMode: 'standard',
      },
      submissionId: typeof native.submissionId === 'string' ? native.submissionId : null,
      reference: typeof native.referenceId === 'string' ? native.referenceId : null,
      totalChunks: Math.max(1, Number(native.totalChunks || 1)),
      uploadedChunks: [],
      createMs: null,
      uploadMs: 0,
      doneAt: native.state === 'DONE' ? Number(native.completedAtEpochMs || Date.now()) : null,
      ...(immutableMatch ? restored as OutboxEntry : {}),
    };
    // Native immutable fields always win over a stale/interrupted JS index.
    Object.assign(entry, {
      id: native.id,
      captureDraftId: native.id,
      ownerUserId: native.ownerUserId,
      installId: native.installId,
      deviceKeyId: native.deviceKeyId,
      origin: native.origin,
      evidenceContractVersion: native.evidenceContractVersion,
      signedPayloadContractVersion: native.signedPayloadContractVersion,
      canonicalizationVersion: native.canonicalizationVersion,
      appRelease: native.appRelease,
      videoUri: native.mediaUri || '',
      fileName: native.fileName,
      mimeType: native.mimeType,
      fileSize: native.fileSize,
      mediaHash: native.mediaSha256,
    });
    entries.push(entry);
    await syncNativeEntry(entry);
    if (!immutableMatch) {
      entry.state = 'blocked';
      entry.nativeState = 'IMMUTABLE_RECOVERY_MISMATCH';
      entry.error = 'Native recovery data failed immutable identity checks; evidence was retained for investigation.';
    }
  }
};

const parseAudioEnvelope = (value: unknown): number[] | null => {
  if (typeof value !== 'string' || !value) return null;
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length === 0) return null;
    return parsed.filter((n) => typeof n === 'number').slice(0, 256);
  } catch { return null; }
};

const parseGpsTrackString = (value: string): Record<string, unknown>[] | null => {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) && parsed.length >= 2 ? parsed : null;
  } catch { return null; }
};

// Canonical GPS track hash — byte-identical with the server-side computation.
const computeGpsTrackSha256 = async (track: Record<string, unknown>[] | null): Promise<string | null> => {
  if (!track || track.length < 2) return null;
  const canonical = track
    .map((p) => `${p.capturedAt}|${Number(p.lat).toFixed(8)}|${Number(p.lng).toFixed(8)}`)
    .join('\n');
  return Crypto.digestStringAsync(Crypto.CryptoDigestAlgorithm.SHA256, canonical);
};

const EVIDENCE_CONTRACT_VERSION = 'evidence-contract-v2';
const SIGNED_PAYLOAD_CONTRACT_VERSION = 2;
const CANONICALIZATION_VERSION = 'sorted-json-v1';

const finiteNumberOrNull = (value: unknown): number | null => {
  if (value == null || String(value).trim() === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
};

// ── Enqueue ──
// Builds the exact createSubmission body the old upload-progress screen built
// (from the same review-screen route params), moves the video to durable app
// storage, persists the entry, and kicks the engine. Returns the entry id;
// after this resolves, the capture survives app death.
export const enqueueFromReviewParams = async (
  params: Record<string, any>,
  auth: { userId: string; installId: string; deviceKeyId: string },
  platform: { os: string; version: string },
  parsers: {
    parseRadioEvidenceParam: (v: unknown) => unknown;
    parseDeviceContext: (v: unknown) => unknown;
  },
): Promise<string> => {
  await load();
  if (!params.videoUri) throw new Error('Recorded video file is missing.');
  if (!auth.userId || !auth.installId || !auth.deviceKeyId) {
    throw new Error('Device registration is incomplete. Sign in again before submitting this evidence.');
  }

  const captureDraftId = typeof params.captureDraftId === 'string' && params.captureDraftId ? params.captureDraftId : null;
  const id = captureDraftId || `out_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const fileName = params.fileName || `capture-${Date.now()}.mp4`;
  const runtime = await getRuntimeInfo();
  const origin = normalizePinnedOrigin(api.getBackendUrl());

  let durableUri = params.videoUri as string;
  if (!captureDraftId) {
    await FileSystem.makeDirectoryAsync(OUTBOX_DIR(), { intermediates: true });
    durableUri = `${OUTBOX_DIR()}${id}-${fileName}`;
    await FileSystem.moveAsync({ from: params.videoUri, to: durableUri });
  }
  const info = await FileSystem.getInfoAsync(durableUri);
  if (!info.exists) throw new Error('The durable evidence file is missing. It was not queued.');
  const fileSize = info.exists ? Number((info as any).size || 0) : Number(params.fileSize) || 0;

  // Optional bonus venue photo: move it out of the evictable cache too, same
  // as the video, so it survives app death before stepEntry gets to upload it.
  let durablePhotoUri: string | null = null;
  if (params.venuePhotoUri && !captureDraftId) {
    durablePhotoUri = `${OUTBOX_DIR()}${id}-venue-photo.jpg`;
    await FileSystem.moveAsync({ from: params.venuePhotoUri, to: durablePhotoUri }).catch(() => {
      durablePhotoUri = null;
    });
  }

  const subData = {
    evidence_contract_version: EVIDENCE_CONTRACT_VERSION,
    signed_payload_contract_version: SIGNED_PAYLOAD_CONTRACT_VERSION,
    session_id: params.sessionId,
    install_id: auth.installId,
    device_key_id: auth.deviceKeyId,
    local_start_time: params.startTime || new Date().toISOString(),
    local_end_time: params.endTime || new Date().toISOString(),
    server_offset_start_ms: finiteNumberOrNull(params.serverOffsetStartMs),
    server_offset_end_ms: finiteNumberOrNull(params.serverOffsetEndMs),
    start_lat: finiteNumberOrNull(params.startLat),
    start_lng: finiteNumberOrNull(params.startLng),
    start_accuracy: finiteNumberOrNull(params.startAccuracy),
    start_altitude: finiteNumberOrNull(params.startAltitude),
    start_speed: finiteNumberOrNull(params.startSpeed),
    start_heading: finiteNumberOrNull(params.startHeading),
    end_lat: finiteNumberOrNull(params.endLat),
    end_lng: finiteNumberOrNull(params.endLng),
    end_accuracy: finiteNumberOrNull(params.endAccuracy),
    end_altitude: finiteNumberOrNull(params.endAltitude),
    end_speed: finiteNumberOrNull(params.endSpeed),
    end_heading: finiteNumberOrNull(params.endHeading),
    media_hash: params.mediaHash,
    file_size: fileSize,
    mime_type: params.mimeType || 'video/mp4',
    file_name: fileName,
    app_version: runtime.release,
    os_version: `${platform.os} ${platform.version}`,
    device_model: platform.os,
    note: params.note || null,
    business_name: params.businessName || params.venueName || null,
    gstin: params.gstin || null,
    declared_context: {
      event_type: params.declaredEventType || 'other',
      music_control: params.declaredMusicControl || 'unknown',
      ticketed: params.declaredTicketed || 'unknown',
      audience: params.declaredAudience || 'unknown',
      crowd_band: params.declaredCrowdBand || 'unknown',
    },
    selected_venue_name: params.selectedVenueName || null,
    selected_venue_address: params.selectedVenueAddress || null,
    selected_venue_place_provider_id: params.selectedVenuePlaceProviderId || null,
    selected_venue_provider: params.selectedVenueProvider || null,
    selected_venue_city: params.selectedVenueCity || null,
    selected_venue_latitude: finiteNumberOrNull(params.selectedVenueLatitude),
    selected_venue_longitude: finiteNumberOrNull(params.selectedVenueLongitude),
    duration_seconds: parseFloat(params.duration) || 0,
    capture_mode: params.captureMode === 'discreet' ? 'discreet' : 'standard',
    radio_evidence: parsers.parseRadioEvidenceParam(params.radioEvidence),
    device_context: parsers.parseDeviceContext(params.deviceContext),
    audio_level_envelope: parseAudioEnvelope(params.audioEnvelope),
    source_classifier_mode: params.sourceClassifierMode || 'source-v1',
    capture_profile: {
      id: params.captureProfileId || 'legacy-unreported',
      video_quality: params.captureVideoQuality || null,
      video_bitrate: finiteNumberOrNull(params.captureVideoBitrate),
    },
    // Venue-based capture protocol (archetype recipe) + evidence grade.
    // Stored columns on the production submission — deliberately NOT part of
    // the signed payload, which stays byte-identical with the server contract.
    capture_protocol: params.captureProtocol || 'unclassified',
    capture_protocol_version: params.captureProtocolVersion || null,
    evidence_grade: params.evidenceGrade === 'agent' ? 'agent' : 'crowd',
  };

  const entry: OutboxEntry = {
    id,
    captureDraftId,
    ownerUserId: auth.userId,
    installId: auth.installId,
    deviceKeyId: auth.deviceKeyId,
    origin,
    evidenceContractVersion: EVIDENCE_CONTRACT_VERSION,
    signedPayloadContractVersion: SIGNED_PAYLOAD_CONTRACT_VERSION,
    canonicalizationVersion: CANONICALIZATION_VERSION,
    appRelease: runtime.release,
    state: 'queued',
    createdAt: new Date().toISOString(),
    attempts: 0,
    nextRetryAt: 0,
    error: null,
    videoUri: durableUri,
    fileName,
    mimeType: params.mimeType || 'video/mp4',
    fileSize,
    mediaHash: params.mediaHash,
    hashMs: params.hashMs ? parseInt(params.hashMs, 10) : null,
    venuePhotoUri: durablePhotoUri,
    venuePhotoHash: null,
    subData,
    gpsTrack: typeof params.gpsTrack === 'string' ? params.gpsTrack : '',
    signingInputs: {
      installId: auth.installId,
      deviceKeyId: auth.deviceKeyId,
      sessionId: params.sessionId || '',
      sessionNonce: params.sessionNonce || '',
      startTime: params.startTime || '',
      endTime: params.endTime || '',
      duration: params.duration || '',
      startLat: params.startLat || '',
      startLng: params.startLng || '',
      endLat: params.endLat || '',
      endLng: params.endLng || '',
      preVenuePlaceProviderId: params.preVenuePlaceProviderId || '',
      captureMode: params.captureMode === 'discreet' ? 'discreet' : 'standard',
    },
    submissionId: null,
    reference: null,
    totalChunks: Math.max(1, Math.ceil(fileSize / CHUNK_SIZE)),
    uploadedChunks: [],
    createMs: null,
    uploadMs: 0,
    doneAt: null,
  };

  if (captureDraftId) {
    const activated = await activateCaptureDraft(captureDraftId, {
      ...entry,
      sessionId: entry.signingInputs.sessionId,
      mediaSha256: entry.mediaHash,
      totalChunks: entry.totalChunks,
    }, params.venuePhotoUri || null);
    if (!activated || activated.state !== 'QUEUED' || activated.mediaSha256 !== entry.mediaHash) {
      throw new Error('The native evidence queue did not confirm the durable outbox record.');
    }
    entry.videoUri = activated.mediaUri || durableUri;
    if (typeof activated.venuePhotoPath === 'string' && activated.venuePhotoPath) {
      entry.venuePhotoUri = `file://${activated.venuePhotoPath}`;
    }
  }

  entries.push(entry);
  await persist();
  emit();
  void processOutbox();
  return id;
};

// Spec D5: a capture whose signing key vanished mid-flow (reinstall / keystore
// wipe) can never be finalized — the new key won't verify against the key active
// when its session was issued. Invalidate every not-yet-finalized entry so the
// snitcher recaptures rather than watching it retry forever. Done entries are
// already committed and untouched. Returns the count invalidated.
export const invalidateUnfinishedForKeyLoss = async (): Promise<number> => {
  await load();
  let count = 0;
  for (const entry of entries) {
    if (entry.state !== 'done' && entry.state !== 'blocked') {
      entry.state = 'blocked';
      entry.error = 'Device signing key changed (app reinstall). This capture can no longer be verified — please record it again.';
      count += 1;
    }
  }
  if (count) {
    await persist();
    emit();
  }
  return count;
};

export const retryOutboxEntry = async (id: string) => {
  const entry = getOutboxEntry(id);
  if (!entry || entry.state !== 'blocked') return;
  const entryOrigin = normalizedOriginOrNull(entry.origin);
  const activeOrigin = normalizedOriginOrNull(api.getBackendUrl());
  if (entry.ownerUserId !== api.getTokenOwnerUserId()
      || !entryOrigin || !activeOrigin || entryOrigin !== activeOrigin) {
    throw new Error('Only the original account on the pinned evidence origin can resume this capture.');
  }
  if (entry.captureDraftId && nativeReliabilityAvailable) {
    await scheduleNativeEvidenceUploads(entry.ownerUserId);
    await syncNativeEntry(entry);
    await persist();
    emit();
    return;
  }
  entry.state = entry.submissionId ? 'uploading' : 'queued';
  entry.attempts = 0;
  entry.nextRetryAt = 0;
  entry.error = null;
  await persist();
  emit();
  void processOutbox();
};

// ── Engine steps ──

const uploadOneChunk = async (entry: OutboxEntry, index: number) => {
  const position = index * CHUNK_SIZE;
  const length = Math.min(CHUNK_SIZE, entry.fileSize - position);
  const base64 = await FileSystem.readAsStringAsync(entry.videoUri, {
    encoding: FileSystem.EncodingType.Base64,
    position,
    length,
  });
  // uploadAsync streams raw binary from a file — write the slice to a temp
  // chunk file so nothing base64-inflated crosses the network.
  const tempPath = `${FileSystem.cacheDirectory}outbox-chunk-${entry.id}`;
  await FileSystem.writeAsStringAsync(tempPath, base64, { encoding: FileSystem.EncodingType.Base64 });
  try {
    const result = await FileSystem.uploadAsync(
      `${MOBILE_BACKEND_URL}/api/mobile/v2/capture/submissions/${entry.submissionId}/upload/chunks/${index}`,
      tempPath,
      {
        httpMethod: 'PUT',
        uploadType: FileSystem.FileSystemUploadType.BINARY_CONTENT,
        headers: {
          Authorization: `Bearer ${api.getToken() || ''}`,
          'Content-Type': 'application/octet-stream',
        },
      },
    );
    if (result.status !== 200) {
      const error: any = new Error(`Chunk ${index} rejected (HTTP ${result.status}): ${String(result.body).slice(0, 140)}`);
      error.status = result.status;
      throw error;
    }
  } finally {
    await FileSystem.deleteAsync(tempPath, { idempotent: true }).catch(() => {});
  }
};

const stepEntry = async (entry: OutboxEntry) => {
  if (entry.state === 'queued') entry.state = 'creating';

  if (entry.state === 'creating') {
    const startedAt = Date.now();
    const res = await api.createSubmission(entry.subData);
    if (!res.submission_id) throw new Error('The server did not accept the submission.');
    entry.createMs = Date.now() - startedAt;
    entry.submissionId = res.submission_id;
    entry.reference = res.reference_id || null;
    entry.state = 'venuePhoto';
    await persist();
    emit();
  }

  if (entry.state === 'venuePhoto') {
    // Best-effort, optional evidence — a failure here never blocks the main
    // submission. venuePhotoHash stays null on failure, which signs as "no
    // photo" at finalize rather than a hash that never reached the server.
    if (entry.venuePhotoUri && !entry.venuePhotoHash) {
      try {
        const res = await api.uploadVenuePhoto(entry.submissionId as string, {
          uri: entry.venuePhotoUri,
          name: 'venue-photo.jpg',
          type: 'image/jpeg',
        });
        entry.venuePhotoHash = res.photo_sha256 || null;
      } catch {
        // Swallowed deliberately — see comment above.
      }
    }
    entry.state = 'uploading';
    await persist();
    emit();
  }

  if (entry.state === 'uploading') {
    // Resume point: ask the server which parts it already has (covers app
    // restarts mid-upload and even server restarts — chunks persist on disk).
    const remote = await api.getChunkStatus(entry.submissionId as string);
    if (remote.uploaded) {
      entry.state = 'finalizing';
    } else {
      entry.uploadedChunks = Array.isArray(remote.received) ? remote.received : [];
      await persist();
      emit();
      for (let i = 0; i < entry.totalChunks; i += 1) {
        if (entry.uploadedChunks.includes(i)) continue;
        const startedAt = Date.now();
        await uploadOneChunk(entry, i);
        entry.uploadMs += Date.now() - startedAt;
        entry.uploadedChunks = [...entry.uploadedChunks, i];
        await persist();
        emit();
      }
      entry.state = 'completing';
      await persist();
      emit();
    }
  }

  if (entry.state === 'completing') {
    const startedAt = Date.now();
    await api.completeChunkedUpload(entry.submissionId as string, {
      total_chunks: entry.totalChunks,
      file_name: entry.fileName,
      mime_type: entry.mimeType,
    });
    entry.uploadMs += Date.now() - startedAt;
    entry.state = 'finalizing';
    await persist();
    emit();
  }

  if (entry.state === 'finalizing') {
    const gpsTrack = parseGpsTrackString(entry.gpsTrack);
    const gpsTrackSha256 = await computeGpsTrackSha256(gpsTrack);
    const s = entry.signingInputs;
    // Same shared contract, same capture-time values as the old foreground
    // flow — the signature is over WHAT was captured, not when it uploads.
    const signed = buildSignedFinalizePayload({
      installId: s.installId,
      deviceKeyId: s.deviceKeyId,
      sessionId: s.sessionId,
      sessionNonce: s.sessionNonce,
      mediaSha256: entry.mediaHash,
      localStartTime: s.startTime,
      localEndTime: s.endTime,
      durationSeconds: s.duration,
      startLat: s.startLat,
      startLng: s.startLng,
      endLat: s.endLat,
      endLng: s.endLng,
      gpsTrackSha256,
      selectedVenuePlaceProviderId: s.preVenuePlaceProviderId,
      // Defaulting old persisted outbox rows to standard lets an upgraded app
      // finish their upload while making every newly-built signature explicit.
      captureMode: s.captureMode || 'standard',
      // Server-confirmed hash only — see the OutboxEntry field comment.
      venuePhotoSha256: entry.venuePhotoHash || null,
      ...(entry.subData?.evidence_contract_version === EVIDENCE_CONTRACT_VERSION ? {
        evidenceContractVersion: EVIDENCE_CONTRACT_VERSION,
        signedPayloadContractVersion: SIGNED_PAYLOAD_CONTRACT_VERSION,
        canonicalizationVersion: CANONICALIZATION_VERSION,
        submissionId: entry.submissionId,
      } : {}),
    });
    const attestation = await signPayload(signed)
      .then((signature) => ({ signature, signed }))
      .catch(() => null);
    await api.finalizeSubmission(entry.submissionId as string, entry.mediaHash, attestation, gpsTrack, {
      hash_ms: entry.hashMs,
      create_ms: entry.createMs,
      upload_ms: entry.uploadMs,
      file_size: entry.fileSize,
    });
    entry.state = 'done';
    entry.doneAt = Date.now();
    entry.error = null;
    await FileSystem.deleteAsync(entry.videoUri, { idempotent: true }).catch(() => {});
    if (entry.venuePhotoUri) {
      await FileSystem.deleteAsync(entry.venuePhotoUri, { idempotent: true }).catch(() => {});
    }
    await persist();
    emit();
  }
};

export const processOutbox = async () => {
  if (processing) { rerunRequested = true; return; }
  processing = true;
  try {
    await load();
    const now = Date.now();
    const activeOwner = api.getTokenOwnerUserId();
    const activeOrigin = normalizedOriginOrNull(api.getBackendUrl());
    for (const entry of entries) {
      if (entry.state === 'done' || entry.state === 'blocked') continue;
      if (entry.nextRetryAt > now) continue;
      const entryOrigin = normalizedOriginOrNull(entry.origin);
      // Includes the pre-native legacy queue: no metadata or bytes from one
      // account/origin may be attempted under another protected session.
      if (!activeOwner || entry.ownerUserId !== activeOwner
          || !activeOrigin || !entryOrigin || entryOrigin !== activeOrigin) continue;
      if (entry.captureDraftId && nativeReliabilityAvailable) {
        await syncNativeEntry(entry);
        await persist();
        emit();
        continue;
      }
      try {
        await stepEntry(entry);
      } catch (error: any) {
        entry.attempts += 1;
        entry.error = error?.message || 'Upload failed';
        if (isPermanent(error)) {
          entry.state = 'blocked';
          entry.nativeState = legacyTerminalState(error) || 'PERMANENT_REJECTION';
        } else {
          entry.nextRetryAt = Date.now() + backoffMs(entry.attempts);
        }
        await persist();
        emit();
      }
    }
    // Done-entry hygiene: keep them long enough for the evidence-saved screen,
    // then drop.
    const before = entries.length;
    entries = entries.filter((e) => !(e.state === 'done' && e.doneAt && Date.now() - e.doneAt > DONE_RETENTION_MS));
    if (entries.length !== before) await persist();
  } finally {
    processing = false;
    if (rerunRequested) {
      rerunRequested = false;
      void processOutbox();
    }
  }
};

// Call once from app bootstrap (AuthContext). Resumes anything left over from
// a previous app run, then keeps trying on an interval and whenever
// connectivity comes back.
export const startOutboxRuntime = () => {
  if (runtimeStarted) return;
  runtimeStarted = true;
  void (async () => {
    await load();
    const result = await reconcileEvidenceStore();
    await hydrateNativeEntries(result.items);
    await persist();
    if (result.recovered || result.missing) emit();
    await scheduleNativeEvidenceUploads(api.getTokenOwnerUserId());
    await processOutbox();
  })().catch(() => {});
  setInterval(() => { void processOutbox(); }, TICK_MS);
  NetInfo.addEventListener((state) => {
    if (state.isConnected) void processOutbox();
  });
};
