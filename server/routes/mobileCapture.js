// MobileCapture router — device install/key-enrollment, capture session
// lifecycle, v2 submission create/upload (single + chunked resumable)/
// finalize/status, and the capture time-sync endpoints. Extracted from
// index.js (routes phase). Absolute paths, mounted via app.use(router)
// with no prefix.
import crypto from 'crypto';
import express from 'express';
import multer from 'multer';
import fs from 'fs/promises';
import { createReadStream } from 'node:fs';
import path from 'path';
import { requireMobileAuth } from '../mobileAuth.js';
import {
    buildAssetUrl,
    createReference,
    hashIp,
    saveAssetFromFile,
    stableHash,
} from '../platformStore.js';
import {
    appendStructuredEvent,
    createPipelineIntent,
    isDirectPilotPg,
    readPilotData,
    mutatePilotData,
} from '../repositories/pilotPgRepository.js';
import { buildDeterministicObjectKey, getObjectStorage } from '../storage/objectStorage.js';
import {
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    normalizeSourceClassifierMode,
} from '../sourceAnalysis.js';
import { normalizeDeclaredContext } from '../captureContext.js';
import {
    mirrorMobileUser,
    upsertDeviceInstall as prodUpsertDeviceInstall,
    upsertCaptureSession as prodUpsertCaptureSession,
    upsertVenue as prodUpsertVenue,
    insertSubmission as prodInsertSubmission,
    insertRadioObservations as prodInsertRadioObservations,
    insertAsset as prodInsertAsset,
    insertProcessingJob as prodInsertProcessingJob,
    findSubmission as prodFindSubmission,
    findCaptureSession as prodFindCaptureSession,
    findDeviceInstall as prodFindDeviceInstall,
    recordDeviceKeyEnrollment as prodRecordDeviceKeyEnrollment,
    findDeviceKeys as prodFindDeviceKeys,
    findActiveUserSim as prodFindActiveUserSim,
    keyFingerprint as prodKeyFingerprint,
    findSigningKeyForSession as prodFindSigningKeyForSession,
    createEnrollmentChallenge as prodCreateEnrollmentChallenge,
} from '../productionStore.js';
import { buildMobileSignedFinalizePayload, canonicalizePayload } from '../signedPayloadContract.js';
import {
    EVIDENCE_CONTRACT,
    EVIDENCE_STRENGTH_VERSION,
    SIGNATURE_ALGORITHM,
    assertCaptureSessionUsable,
    assertMinimumEvidenceContract,
    assertReceivedMediaHash,
    evaluateEvidenceStrength,
    hashGpsTrackCommitment,
    normalizeSha256,
    reconcileSignedPayload,
    validateNewSubmissionContract,
} from '../evidence/contract.js';
import { appendCustodyEvent, CUSTODY_EVENT } from '../evidence/custody.js';
import { asyncRoute } from '../lib/asyncRoute.js';
import { MAX_UPLOAD_BYTES, CAPTURE_POLICY, CLOCK_SKEW_TOLERANCE_MS } from '../config.js';
import { analyzeGpsTrack } from '../lib/geo.js';
import { normalizeVenueProvider } from '../lib/venueProviders.js';
import { verifyInstallSignature } from '../services/installSignature.js';
import { queueQuickIdentify } from '../pipeline/index.js';
import { publishPendingOutboxSoon } from '../jobQueue.js';
import { buildMobileSubmissionSummary } from '../services/mobileSummary.js';
import { pickFirstDefined } from '../lib/pickFirstDefined.js';
import { maskPhone } from '../lib/phoneMask.js';
import { CHUNK_UPLOAD_DIR } from '../lib/chunkUploadDir.js';

const router = express.Router();
const minimumMobileAppVersion = () => process.env.MIN_MOBILE_APP_VERSION || '0.0.0';
const versionParts = (value) => String(value || '0.0.0').split('+')[0].split('-')[0]
    .split('.').slice(0, 3).map((part) => Number.parseInt(part, 10) || 0);
const isVersionBelow = (actual, minimum) => {
    const left = versionParts(actual);
    const right = versionParts(minimum);
    for (let index = 0; index < 3; index += 1) {
        if ((left[index] || 0) !== (right[index] || 0)) return (left[index] || 0) < (right[index] || 0);
    }
    return false;
};

// Small payloads (CSV imports, legacy web captures) use the shared memory-storage
// multer instance — see lib/uploads.js.
// Videos go to disk temp files — buffering whole 20–30MB captures in RAM per
// concurrent upload was the A2 memory-pressure risk in the migration plan.
const videoUpload = multer({
    storage: multer.diskStorage({}),
    limits: { fileSize: MAX_UPLOAD_BYTES },
});
// Multer errors (oversize etc.) surface through the callback, not as route
// throws — translate to the 400 JSON shape clients already expect.
const videoUploadMiddleware = (req, res, next) => {
    videoUpload.single('video')(req, res, (error) => {
        if (error) {
            const message = error.code === 'LIMIT_FILE_SIZE'
                ? `Video exceeds ${MAX_UPLOAD_BYTES} byte upload limit`
                : `Upload failed: ${error.message}`;
            return res.status(400).json({ error: message });
        }
        next();
    });
};

const normalizeMimeType = (mimeType) => String(mimeType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
const inferMimeTypeFromFileName = (fileName) => {
    const extension = path.extname(fileName || '').toLowerCase();
    if (extension === '.webm') {
        return 'video/webm';
    }
    if (extension === '.mp4') {
        return 'video/mp4';
    }
    if (extension === '.mov' || extension === '.qt') {
        return 'video/quicktime';
    }
    return null;
};

const deterministicAssetId = (submissionId, kind) => (
    `asset_${kind.replace(/[^a-z0-9]+/gi, '_')}_${crypto.createHash('sha256').update(`${submissionId}:${kind}:v1`).digest('hex').slice(0, 24)}`
);

const hashFileSha256 = async (filePath) => {
    const hash = crypto.createHash('sha256');
    let sizeBytes = 0;
    for await (const chunk of createReadStream(filePath)) {
        hash.update(chunk);
        sizeBytes += chunk.length;
    }
    return { sha256: hash.digest('hex'), sizeBytes };
};

const saveCaptureAssetFromFile = async ({ submissionId, sourcePath, fileName, mimeType, kind, metadata }) => {
    if (!isDirectPilotPg()) {
        return saveAssetFromFile({ sourcePath, fileName, mimeType, kind, metadata });
    }
    const id = deterministicAssetId(submissionId, kind);
    const objectKey = buildDeterministicObjectKey({ kind, assetId: id, fileName, mimeType });
    try {
        const stored = await getObjectStorage().putFile({ key: objectKey, sourcePath, contentType: mimeType });
        return {
            id,
            relativePath: stored.key,
            fileName,
            mimeType,
            sizeBytes: stored.sizeBytes,
            sha256: stored.sha256,
            storageProvider: stored.provider,
            bucket: stored.bucket,
            metadata,
        };
    } finally {
        await fs.unlink(sourcePath).catch(() => {});
    }
};
const resolveAcceptedCaptureMimeType = ({ requestedMimeType, fallbackMimeType, fileName }) => {
    const normalizedRequested = normalizeMimeType(requestedMimeType);
    if (CAPTURE_POLICY.acceptedMimeTypes.includes(normalizedRequested)) {
        return normalizedRequested;
    }

    const normalizedFallback = normalizeMimeType(fallbackMimeType);
    if (CAPTURE_POLICY.acceptedMimeTypes.includes(normalizedFallback)) {
        return normalizedFallback;
    }

    const inferred = inferMimeTypeFromFileName(fileName);
    if (CAPTURE_POLICY.acceptedMimeTypes.includes(inferred)) {
        return inferred;
    }

    return null;
};

const parseMaybeJson = (value) => {
    if (value == null) {
        return null;
    }

    if (typeof value === 'object') {
        return value;
    }

    if (typeof value !== 'string') {
        return null;
    }

    try {
        return JSON.parse(value);
    } catch {
        return null;
    }
};

router.post('/api/mobile/capture/install', requireMobileAuth, asyncRoute(async (req, res) => {
    const payload = req.body || {};
    const device_model = pickFirstDefined(payload.device_model, payload.deviceModel);
    const os_version = pickFirstDefined(payload.os_version, payload.osVersion);
    const app_version = pickFirstDefined(payload.app_version, payload.appVersion);
    const public_key = pickFirstDefined(payload.public_key, payload.publicKey);
    const now = new Date().toISOString();
    const nextDeviceKeyId = crypto.randomUUID();

    const { install, keyEnrollment, challenge, phoneSim } = await mutatePilotData({ userId: req.mobileUser.id }, (data) => {
        // Project the authed user into production.mobile_users BEFORE writing
        // rows that FK-reference it (device_installs.mobile_user_id). Without
        // this, the pg mirror's flush hits an FK violation — found live when
        // the dual-mode e2e left device_keys/identity_events unmirrored.
        const legacyUser = data.mobileUsers.find((u) => u.id === req.mobileUser.id) || req.mobileUser;
        mirrorMobileUser(data, legacyUser);

        // Single source of truth is production.device_installs. Preserve the
        // "one install per (user, device model)" semantics by reusing an
        // existing row's install_id; otherwise mint a fresh one.
        const prod = data.production || {};
        const existing = (prod.device_installs || []).find(
            (item) => item.mobile_user_id === req.mobileUser.id && item.device_model === (device_model || null),
        ) || null;
        const installId = existing?.install_id || crypto.randomUUID();

        const row = prodUpsertDeviceInstall(data, {
            install_id: installId,
            mobile_user_id: req.mobileUser.id,
            // Key binding is owned by recordDeviceKeyEnrollment below (device_keys
            // ledger + identity_events + write-once policy) — never bound here,
            // or first enrollments would bypass the ledger's key_enrolled event.
            public_key: null,
            device_key_id: existing?.device_key_id || nextDeviceKeyId,
            device_profile_hash: stableHash({ device_model, os_version, app_version }),
            user_agent_hash: stableHash(req.headers['user-agent'] || ''),
            ip_hash: hashIp(req.ip),
            device_traits: { device_model, os_version, app_version },
            device_model: device_model || null,
            os_version: os_version || null,
            app_version: app_version || 'unknown',
            capture_mode: 'mobile_pilot',
        });

        // Write-once key policy: first key binds and activates; the same key is
        // a no-op; a DIFFERENT key is recorded as a pending rotation (audited)
        // and does NOT replace the active key until an admin approves it. This
        // closes the silent key-rebind hole where any bearer of a valid mobile
        // JWT could re-register and swap the signing key.
        const enrollment = prodRecordDeviceKeyEnrollment(data, {
            install: row,
            publicKey: public_key || null,
            actorId: req.mobileUser.id,
        });
        // Reinstall path: a differing key parks as pending. Issue a single-use,
        // replay-protected challenge (idempotent by install+new-key) so the app
        // can complete an OTP-gated re-enrollment (Device Identity & Key
        // Lifecycle v1). The key does NOT activate until OTP verifies.
        let challenge = null;
        if (enrollment.outcome === 'rotation_pending') {
            challenge = prodCreateEnrollmentChallenge(data, {
                install: row,
                newPublicKey: public_key,
                mobileUserId: req.mobileUser.id,
            });
        }
        return {
            install: row,
            keyEnrollment: enrollment,
            challenge,
            phoneSim: prodFindActiveUserSim(data, req.mobileUser.id),
        };
    });

    if (keyEnrollment.outcome === 'rotation_pending') {
        // 409: the app must complete OTP re-enrollment before captures will
        // verify (finalize verifies against the active key, not the pending one).
        // When a verified phone is on file the code goes there — the app skips
        // phone entry and just shows the masked number.
        return res.status(409).json({
            code: 'device_key_rotation_required',
            requires: 'otp',
            error: 'This device presented a new signing key (app reinstall?). Verify a phone code to re-enroll before capturing.',
            install_id: install.install_id,
            device_key_id: install.device_key_id,
            pending_key_id: keyEnrollment.pendingKey.id,
            challenge_id: challenge?.id || null,
            challenge_expires_at: challenge?.expires_at || null,
            phone_on_file: Boolean(phoneSim || req.mobileUser.phoneE164),
            phone_e164_masked: phoneSim
                ? maskPhone(phoneSim.phone_e164)
                : (req.mobileUser.phoneE164 ? maskPhone(req.mobileUser.phoneE164) : null),
        });
    }

    res.json({
        install_id: install.install_id,
        device_key_id: install.device_key_id,
        registered_at: now,
    });
}));

router.post('/api/mobile/capture/session', requireMobileAuth, asyncRoute(async (req, res) => {
    const payload = req.body || {};
    const install_id = pickFirstDefined(payload.install_id, payload.installId);
    const location_lat = pickFirstDefined(payload.location_lat, payload.locationLat);
    const location_lng = pickFirstDefined(payload.location_lng, payload.locationLng);
    const data = await readPilotData({ userId: req.mobileUser.id, installId: install_id });
    const install = prodFindDeviceInstall(data, install_id);
    if (!install || install.mobile_user_id !== req.mobileUser.id) {
        return res.status(404).json({ error: 'Install not found' });
    }

    // Capture gating (spec §5, requirement #6): a device mid-re-enrollment (a
    // pending key, not yet OTP-confirmed) cannot start a capture — its signature
    // would not verify anyway.
    const pendingKey = prodFindDeviceKeys(data, install_id).find((k) => k.status === 'pending');
    if (pendingKey) {
        return res.status(409).json({
            code: 'enrollment_incomplete',
            requires: 'otp',
            error: 'Complete phone re-enrollment before capturing.',
        });
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + 10 * 60 * 1000).toISOString();
    const geoStart = location_lat != null && location_lng != null
        ? { lat: Number(location_lat), lng: Number(location_lng), capturedAt: now.toISOString() }
        : null;
    const session = await mutatePilotData({ userId: req.mobileUser.id, installId: install_id }, (draft) => {
        // Same FK rule as the install endpoint: the production user row must
        // exist before capture_sessions.mobile_user_id references it.
        const legacyUser = draft.mobileUsers.find((u) => u.id === req.mobileUser.id) || req.mobileUser;
        mirrorMobileUser(draft, legacyUser);

        return prodUpsertCaptureSession(draft, {
            id: crypto.randomUUID(),
            install_id,
            mobile_user_id: req.mobileUser.id,
            session_nonce: crypto.randomBytes(12).toString('hex'),
            issued_server_time: now.toISOString(),
            expires_at: expiresAt,
            geolocation_start: geoStart,
            status: 'session_created',
        });
    });

    res.json({
        session_id: session.id,
        session_nonce: session.session_nonce,
        server_time: session.issued_server_time,
        expires_at: expiresAt,
        supported_evidence_contracts: Object.values(EVIDENCE_CONTRACT),
        preferred_evidence_contract: EVIDENCE_CONTRACT.V2,
    });
}));

router.post('/api/mobile/capture/session/:id/start', requireMobileAuth, asyncRoute(async (req, res) => {
    const sessionId = req.params.id;
    const result = await mutatePilotData({ userId: req.mobileUser.id, sessionId }, (data) => {
        const session = prodFindCaptureSession(data, sessionId);
        if (!session || session.mobile_user_id !== req.mobileUser.id) {
            throw new Error('Session not found');
        }

        if (session.status !== 'session_created') {
            const error = new Error('Capture session cannot be started again');
            error.code = 'session_state_invalid';
            throw error;
        }
        if (session.expires_at && Date.now() >= new Date(session.expires_at).getTime()) {
            const error = new Error('Capture session has expired');
            error.code = 'session_expired';
            throw error;
        }

        session.status = 'recording_started';
        session.start_server_time = new Date().toISOString();
        return session;
    }).catch((error) => ({ error }));

    if (result.error) {
        const status = result.error.code === 'session_expired' ? 410
            : result.error.code === 'session_state_invalid' ? 409 : 404;
        return res.status(status).json({ code: result.error.code || undefined, error: result.error.message });
    }

    res.json({ status: 'recording', session_id: sessionId });
}));

const numOrNull = (value) => {
    if (value == null || value === '') return null;
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

const assertSubmissionSessionUsable = (data, submission) => {
    const session = prodFindCaptureSession(data, submission?.capture_session_id);
    assertCaptureSessionUsable(session, {
        expectedStatus: 'submission_created',
        installId: submission?.install_id || null,
    });
    return session;
};

const captureSessionErrorStatus = (error) => (
    error?.code === 'session_expired' ? 410
        : ['session_replay', 'session_state_invalid'].includes(error?.code) ? 409
            : 400
);

const buildGeoRaw = ({ lat, lng, accuracy, altitude, speed, heading, capturedAt }) => {
    if (numOrNull(lat) == null || numOrNull(lng) == null) {
        return null;
    }
    return {
        lat: numOrNull(lat),
        lng: numOrNull(lng),
        accuracy: numOrNull(accuracy),
        altitude: numOrNull(altitude),
        speed: numOrNull(speed),
        heading: numOrNull(heading),
        captured_at: capturedAt || null,
    };
};

const geoPoint = (raw) => (raw ? { lat: raw.lat, lng: raw.lng } : null);

// Preserve the FULL radio bundle — wifi.networks[] and the BLE enrichment fields
// (displayName/inferredType/manufacturerId/manufacturerName) that the legacy
// normalizeRadioEntry strips. Light array caps guard payload size.
const extractRadioContextLossless = (value) => {
    const raw = parseMaybeJson(value);
    if (!raw || typeof raw !== 'object') {
        return null;
    }
    const cap = (arr, n) => (Array.isArray(arr) ? arr.slice(0, n) : []);
    const snapshot = (snap) => {
        if (!snap || typeof snap !== 'object') {
            return null;
        }
        const wifi = snap.wifi && typeof snap.wifi === 'object'
            ? { ...snap.wifi, networks: cap(snap.wifi.networks, 40) }
            : null;
        const bluetooth = snap.bluetooth && typeof snap.bluetooth === 'object'
            ? { ...snap.bluetooth, devices: cap(snap.bluetooth.devices, 40) }
            : null;
        return { ...snap, wifi, bluetooth };
    };
    return {
        collectionVersion: typeof raw.collectionVersion === 'string' ? raw.collectionVersion : 'radio-evidence-v1',
        start: snapshot(raw.start),
        end: snapshot(raw.end),
        limitations: Array.isArray(raw.limitations) ? raw.limitations.filter((item) => typeof item === 'string') : [],
    };
};

// Venue-based capture protocols the app can declare (see the client's
// captureProtocols.ts). Unknown values fall back to 'unclassified' rather than
// rejecting — the protocol is routing metadata, never a gate.
const KNOWN_CAPTURE_PROTOCOLS = new Set([
    'fixed_premise_background', 'nightlife_featured_use', 'hotel_multizone',
    'wedding_exemption_risk', 'community_event', 'small_commercial',
    'private_space', 'unclassified',
]);
const normalizeCaptureProtocol = (value) => (
    KNOWN_CAPTURE_PROTOCOLS.has(String(value || '')) ? String(value) : 'unclassified'
);
const normalizeEvidenceGrade = (value) => (String(value || '') === 'agent' ? 'agent' : 'crowd');

const extractDeviceSnapshot = (value) => {
    const raw = parseMaybeJson(value);
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
};

const cleanEnvelope = (value) => {
    const raw = parseMaybeJson(value);
    if (!Array.isArray(raw)) {
        return null;
    }
    const nums = raw.filter((n) => typeof n === 'number' && Number.isFinite(n)).slice(0, 256);
    return nums.length ? nums : null;
};

router.post('/api/mobile/v2/capture/submissions', requireMobileAuth, asyncRoute(async (req, res) => {
    const body = req.body || {};
    const p = (snake, camel) => pickFirstDefined(body[snake], body[camel]);
    let evidenceContract;
    try {
        evidenceContract = validateNewSubmissionContract(body);
        assertMinimumEvidenceContract(
            evidenceContract.evidenceContractVersion,
            process.env.MIN_EVIDENCE_CONTRACT_VERSION || EVIDENCE_CONTRACT.LEGACY_V1,
        );
    } catch (error) {
        return res.status(error.code === 'evidence_contract_upgrade_required' ? 426 : 400).json({
            code: error.code || 'invalid_evidence_contract',
            error: error.message,
        });
    }
    const appVersion = p('app_version', 'appVersion');
    const minimumAppVersion = minimumMobileAppVersion();
    if (isVersionBelow(appVersion, minimumAppVersion)) {
        return res.status(426).json({
            code: 'app_upgrade_required',
            error: `Mobile app ${appVersion || 'unknown'} is below the required ${minimumAppVersion}`,
            minimum_app_version: minimumAppVersion,
        });
    }
    const sessionId = p('session_id', 'sessionId');
    const installId = p('install_id', 'installId');
    const rawCaptureMode = p('capture_mode', 'captureMode');
    const captureMode = rawCaptureMode == null || rawCaptureMode === '' ? 'standard' : String(rawCaptureMode);
    if (!CAPTURE_POLICY.acceptedCaptureModes.includes(captureMode)) {
        return res.status(400).json({ error: 'capture_mode must be standard or discreet' });
    }
    const durationSeconds = numOrNull(p('duration_seconds', 'durationSeconds'));
    if (durationSeconds == null || durationSeconds < CAPTURE_POLICY.minSeconds || durationSeconds > CAPTURE_POLICY.maxSeconds) {
        return res.status(400).json({
            code: 'capture_duration_out_of_policy',
            error: `duration_seconds must be between ${CAPTURE_POLICY.minSeconds} and ${CAPTURE_POLICY.maxSeconds}`,
        });
    }

    const data = await readPilotData({ userId: req.mobileUser.id, sessionId, installId });
    const prodSession = prodFindCaptureSession(data, sessionId);
    const prodInstall = prodFindDeviceInstall(data, installId);
    if (!prodSession || prodSession.mobile_user_id !== req.mobileUser.id
        || !prodInstall || prodInstall.mobile_user_id !== req.mobileUser.id) {
        return res.status(404).json({ error: 'Submission context is invalid' });
    }
    if (prodInstall.binding_status && prodInstall.binding_status !== 'active') {
        return res.status(403).json({ code: 'install_not_active', error: 'Device install is not active' });
    }
    const existingSubmission = (data.production?.submissions || []).find((entry) => (
        entry.capture_session_id === sessionId && entry.mobile_user_id === req.mobileUser.id
    ));
    if (existingSubmission) {
        try {
            assertCaptureSessionUsable(prodSession, { expectedStatus: 'submission_created', installId });
        } catch (error) {
            const status = error.code === 'session_expired' ? 410 : error.code === 'session_replay' ? 409 : 400;
            return res.status(status).json({ code: error.code, error: error.message });
        }
        // Preserve the 409 replay signal while returning only the immutable
        // fields a client needs to prove that an ambiguous create response
        // already produced this exact submission. The client must compare the
        // media hash and evidence contract before adopting the id.
        return res.status(409).json({
            code: 'session_already_used',
            error: 'Capture session already has a submission',
            submission_id: existingSubmission.id,
            reference_id: existingSubmission.reference,
            media_sha256: existingSubmission.media_sha256,
            evidence_contract_version: existingSubmission.evidence_contract_version,
            signed_payload_contract_version: existingSubmission.signed_payload_contract_version,
        });
    }
    try {
        assertCaptureSessionUsable(prodSession, { expectedStatus: 'recording_started', installId });
    } catch (error) {
        const status = error.code === 'session_expired' ? 410 : error.code === 'session_replay' ? 409 : 400;
        return res.status(status).json({ code: error.code, error: error.message });
    }

    const createdAt = new Date().toISOString();
    const startRaw = buildGeoRaw({
        lat: p('start_lat', 'startLat'), lng: p('start_lng', 'startLng'), accuracy: p('start_accuracy', 'startAccuracy'),
        altitude: p('start_altitude', 'startAltitude'), speed: p('start_speed', 'startSpeed'), heading: p('start_heading', 'startHeading'),
        capturedAt: p('local_start_time', 'localStartTime') || createdAt,
    });
    const endRaw = buildGeoRaw({
        lat: p('end_lat', 'endLat'), lng: p('end_lng', 'endLng'), accuracy: p('end_accuracy', 'endAccuracy'),
        altitude: p('end_altitude', 'endAltitude'), speed: p('end_speed', 'endSpeed'), heading: p('end_heading', 'endHeading'),
        capturedAt: p('local_end_time', 'localEndTime') || createdAt,
    });

    const selectedVenueName = p('selected_venue_name', 'selectedVenueName');
    const selectedVenueContext = selectedVenueName ? {
        place_provider_id: p('selected_venue_place_provider_id', 'selectedVenuePlaceProviderId') || null,
        place_provider: normalizeVenueProvider(p('selected_venue_provider', 'selectedVenueProvider')) || null,
        name: selectedVenueName,
        address: p('selected_venue_address', 'selectedVenueAddress') || '',
        city: p('selected_venue_city', 'selectedVenueCity') || null,
        latitude: numOrNull(p('selected_venue_latitude', 'selectedVenueLatitude')),
        longitude: numOrNull(p('selected_venue_longitude', 'selectedVenueLongitude')),
    } : null;

    const deviceSnapshot = extractDeviceSnapshot(p('device_context', 'deviceContext'));
    const radioContext = extractRadioContextLossless(p('radio_evidence', 'radioEvidence'));
    const audioEnvelope = cleanEnvelope(p('audio_level_envelope', 'audioLevelEnvelope'));

    const submission = await mutatePilotData({
        userId: req.mobileUser.id,
        sessionId,
        installId,
        placeProviderId: selectedVenueContext?.place_provider_id || null,
    }, async (draft, client, flushDraft) => {
        // Auth still owns the canonical user in data.mobileUsers; project it into
        // production.mobile_users for the FK. Install + session already live in
        // production.* (written by the install/session endpoints) — no mirror.
        const legacyUser = draft.mobileUsers.find((u) => u.id === req.mobileUser.id) || req.mobileUser;
        mirrorMobileUser(draft, legacyUser);

        // Merge capture timing/geo/device context onto the existing production
        // session. session_nonce / issued_server_time / start_server_time are
        // intentionally omitted so the values set at session-create persist.
        prodUpsertCaptureSession(draft, {
            id: sessionId,
            install_id: installId,
            mobile_user_id: req.mobileUser.id,
            local_start_time: p('local_start_time', 'localStartTime') || null,
            measured_start_offset_ms: numOrNull(p('server_offset_start_ms', 'serverOffsetStartMs')),
            measured_end_offset_ms: numOrNull(p('server_offset_end_ms', 'serverOffsetEndMs')),
            geolocation_start: geoPoint(startRaw),
            geolocation_end: geoPoint(endRaw),
            geolocation_start_raw: startRaw,
            geolocation_end_raw: endRaw,
            device_snapshot: deviceSnapshot,
            status: 'submission_created',
            evidence_contract_version: evidenceContract.evidenceContractVersion,
        });

        let venueRow = null;
        if (selectedVenueContext) {
            const fallbackKey = stableHash(`${(selectedVenueContext.name || '').toLowerCase()}:${(selectedVenueContext.address || '').toLowerCase()}`).slice(0, 12);
            venueRow = prodUpsertVenue(draft, {
                place_provider: selectedVenueContext.place_provider,
                place_provider_id: selectedVenueContext.place_provider_id,
                fallback_key: fallbackKey,
                name: selectedVenueContext.name,
                address: selectedVenueContext.address,
                city: selectedVenueContext.city,
                location: selectedVenueContext.latitude != null && selectedVenueContext.longitude != null
                    ? { lat: selectedVenueContext.latitude, lng: selectedVenueContext.longitude }
                    : geoPoint(endRaw || startRaw),
            });
        }

        const submissionRow = prodInsertSubmission(draft, {
            reference: createReference('SC'),
            capture_session_id: sessionId,
            install_id: installId,
            mobile_user_id: req.mobileUser.id,
            media_sha256: evidenceContract.mediaSha256,
            evidence_contract_version: evidenceContract.evidenceContractVersion,
            signed_payload_contract_version: evidenceContract.signedPayloadContractVersion,
            canonicalization_version: evidenceContract.canonicalizationVersion,
            local_start_time: p('local_start_time', 'localStartTime') || null,
            local_end_time: p('local_end_time', 'localEndTime') || null,
            duration_seconds: durationSeconds,
            capture_mode: captureMode,
            capture_protocol: normalizeCaptureProtocol(p('capture_protocol', 'captureProtocol')),
            evidence_grade: normalizeEvidenceGrade(p('evidence_grade', 'evidenceGrade')),
            mime_type: p('mime_type', 'mimeType') || 'video/mp4',
            file_name: p('file_name', 'fileName') || `${createReference('CAPTURE')}.mp4`,
            file_size: numOrNull(p('file_size', 'fileSize')) ?? 0,
            status: 'received',
            upload_token_hash: stableHash(crypto.randomBytes(16).toString('hex')),
            geolocation_start: geoPoint(startRaw),
            geolocation_end: geoPoint(endRaw),
            geolocation_start_raw: startRaw,
            geolocation_end_raw: endRaw,
            radio_context: radioContext,
            selected_venue_context: venueRow ? { ...selectedVenueContext, venue_id: venueRow.id } : selectedVenueContext,
            capture_context: {
                note: body.note || null,
                business_name: p('business_name', 'businessName') || null,
                gstin: body.gstin || null,
                capture_profile: body.capture_profile && typeof body.capture_profile === 'object'
                    ? {
                        id: String(body.capture_profile.id || 'unreported').slice(0, 80),
                        video_quality: body.capture_profile.video_quality || null,
                        video_bitrate: numOrNull(body.capture_profile.video_bitrate),
                    }
                    : null,
                source_classifier_mode: normalizeSourceClassifierMode(p('source_classifier_mode', 'sourceClassifierMode'), DEFAULT_SOURCE_CLASSIFIER_MODE),
                // Snitcher's structured declaration — a CLAIM, attributed to this
                // contributor. Quarantined under `declared`; routing reads only the
                // derived report.context_reconciliation, never this block directly.
                declared: normalizeDeclaredContext(p('declared_context', 'declaredContext')),
            },
            audio_level_envelope: audioEnvelope,
            created_at: createdAt,
        });

        // Flatten the constellation into relational observation rows (the jsonb
        // radio_context stays as the lossless original alongside).
        prodInsertRadioObservations(draft, {
            submissionId: submissionRow.id,
            radioContext,
        });

        if (client) {
            // The custody ledger has a database FK to submissions. Persist the
            // new submission and its observations inside this same transaction
            // before appending the first immutable custody facts.
            await flushDraft();
            await appendCustodyEvent(client, {
                submissionId: submissionRow.id,
                eventType: CUSTODY_EVENT.SESSION_ISSUED,
                actorType: 'system',
                objectType: 'capture_session',
                objectId: sessionId,
                occurredAt: prodSession.issued_server_time || createdAt,
                idempotencyKey: `${submissionRow.id}:session-issued`,
                payload: { expires_at: prodSession.expires_at || null },
            });
            await appendCustodyEvent(client, {
                submissionId: submissionRow.id,
                eventType: CUSTODY_EVENT.SESSION_STARTED,
                actorType: 'mobile_user',
                actorId: req.mobileUser.id,
                objectType: 'capture_session',
                objectId: sessionId,
                occurredAt: prodSession.start_server_time || createdAt,
                idempotencyKey: `${submissionRow.id}:session-started`,
            });
            await appendCustodyEvent(client, {
                submissionId: submissionRow.id,
                eventType: CUSTODY_EVENT.SUBMISSION_CREATED,
                actorType: 'mobile_user',
                actorId: req.mobileUser.id,
                requestId: req.id || req.headers['x-request-id'] || null,
                objectType: 'submission',
                objectId: submissionRow.id,
                objectSha256: submissionRow.media_sha256,
                occurredAt: createdAt,
                idempotencyKey: `${submissionRow.id}:created`,
                payload: { evidence_contract_version: evidenceContract.evidenceContractVersion },
            });
        }

        return submissionRow;
    });

    res.json({
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.created_at,
        evidence_contract_version: submission.evidence_contract_version,
        signed_payload_contract_version: submission.signed_payload_contract_version,
    });
}));

router.post('/api/mobile/v2/capture/submissions/:id/upload', requireMobileAuth, videoUploadMiddleware, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    if (!req.file) {
        return res.status(400).json({ error: 'Video file is required' });
    }
    // Size cap is enforced by videoUpload's multer limits (400 before we get
    // here); the temp file on disk must be cleaned up on every reject path.
    const discardTempFile = () => fs.unlink(req.file.path).catch(() => {});

    const data = await readPilotData({ userId: req.mobileUser.id, submissionId });
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        await discardTempFile();
        return res.status(404).json({ error: 'Submission not found' });
    }
    if (submission.raw_video_asset_id) {
        await discardTempFile();
        return res.status(409).json({ code: 'raw_asset_already_uploaded', error: 'Raw video is already uploaded' });
    }
    try {
        assertSubmissionSessionUsable(data, submission);
    } catch (error) {
        await discardTempFile();
        return res.status(captureSessionErrorStatus(error)).json({ code: error.code, error: error.message });
    }

    const acceptedMimeType = resolveAcceptedCaptureMimeType({
        requestedMimeType: req.file.mimetype,
        fallbackMimeType: submission.mime_type,
        fileName: req.file.originalname || submission.file_name,
    });
    if (!acceptedMimeType) {
        await discardTempFile();
        return res.status(400).json({ error: `Unsupported video type: ${req.file.mimetype}` });
    }

    // Hash the exact received temp file before it is moved into private object
    // storage. This check is independent of the device commitment and applies
    // equally to local compatibility and direct-PG storage adapters.
    const receivedDigest = await hashFileSha256(req.file.path);
    try {
        assertReceivedMediaHash(submission.media_sha256, receivedDigest.sha256);
    } catch (error) {
        await discardTempFile();
        return res.status(400).json({
            code: error.code,
            error: error.message,
        });
    }

    // Moves the multer temp file into the asset store — the video bytes never
    // sit in this process's heap.
    const storedAsset = await saveCaptureAssetFromFile({
        submissionId,
        sourcePath: req.file.path,
        fileName: req.file.originalname || submission.file_name || `${submission.reference}.mp4`,
        mimeType: acceptedMimeType,
        kind: 'raw-video',
        metadata: { submissionId, source: 'snitchv1_v2_capture' },
    });
    const asset = { ...storedAsset, sha256: storedAsset.sha256 || receivedDigest.sha256, sizeBytes: receivedDigest.sizeBytes };

    const result = await attachRawVideoAsset({
        submissionId,
        mobileUserId: req.mobileUser.id,
        asset,
        acceptedMimeType,
        requestId: req.id || req.headers['x-request-id'] || null,
    });
    if (result.error) {
        return res.status(result.error.code ? captureSessionErrorStatus(result.error) : 400)
            .json({ code: result.error.code || undefined, error: result.error.message });
    }

    res.json({
        status: 'uploaded',
        submission_id: submissionId,
        asset_id: result.asset.id,
        asset_url: buildAssetUrl(req, { relativePath: result.asset.object_key }),
        sha256: result.asset.sha256,
    });
}));

// Shared by the single-POST multipart route above and the chunked `complete`
// route below: registers the stored raw-video asset on the production
// submission row and flips it to 'uploaded'.
const attachRawVideoAsset = ({ submissionId, mobileUserId, asset, acceptedMimeType, requestId = null }) => mutatePilotData({ userId: mobileUserId, submissionId }, async (draft, client) => {
    const row = prodFindSubmission(draft, submissionId, mobileUserId);
    if (!row) {
        throw new Error('Submission not found');
    }
    if (!asset.sha256 || asset.sha256 !== row.media_sha256) {
        throw new Error('Received asset hash does not match submission commitment');
    }
    assertSubmissionSessionUsable(draft, row);
    const assetRow = prodInsertAsset(draft, {
        id: isDirectPilotPg() ? asset.id : undefined,
        kind: 'raw-video',
        storage_provider: asset.storageProvider || 'local',
        bucket: asset.bucket || null,
        object_key: asset.relativePath,
        file_name: asset.fileName,
        mime_type: acceptedMimeType,
        size_bytes: asset.sizeBytes,
        sha256: asset.sha256 || row.media_sha256 || null,
        state: 'ready',
        idempotency_key: `${submissionId}:raw-video:v1`,
        stage_version: 1,
        metadata: { submission_id: submissionId },
        retention_state: 'retained',
        legal_hold_status: 'none',
        deletion_status: 'not_requested',
    });
    row.raw_video_asset_id = assetRow.id;
    row.mime_type = acceptedMimeType;
    row.file_name = asset.fileName;
    row.file_size = asset.sizeBytes;
    row.server_media_sha256 = asset.sha256;
    row.ingestion_verified_at = new Date().toISOString();
    row.status = 'uploaded';
    row.updated_at = new Date().toISOString();
    if (client) {
        await appendCustodyEvent(client, {
            submissionId,
            eventType: CUSTODY_EVENT.UPLOAD_HASH_VERIFIED,
            actorType: 'system',
            requestId,
            objectType: 'asset',
            objectId: assetRow.id,
            objectSha256: assetRow.sha256,
            occurredAt: row.ingestion_verified_at,
            idempotencyKey: `${submissionId}:raw-upload-verified`,
            payload: { size_bytes: assetRow.size_bytes, mime_type: assetRow.mime_type },
        });
    }
    return { submission: row, asset: assetRow };
}).catch((error) => ({ error }));

// ─── Bonus venue-evidence photo (optional, non-blocking) ───
//
// The one optional identity ask captureProtocols.ts's per-archetype bonusAsk
// prompts for (bill/UPI QR, event poster, entrance signage, ...). Deliberately
// a single-shot upload, not the chunked/resumable path: it's one photo well
// under a chunk, and unlike the video it's optional, so a simple upload that
// can just be skipped on failure is the right size for it — see docs/
// capture-features-and-hardening-plan.md Part C for the fuller (unbuilt)
// multi-photo design this is the one-photo slice of.
const MAX_VENUE_PHOTO_BYTES = 10 * 1024 * 1024;
const venuePhotoUpload = multer({
    storage: multer.diskStorage({}),
    limits: { fileSize: MAX_VENUE_PHOTO_BYTES },
});
const venuePhotoUploadMiddleware = (req, res, next) => {
    venuePhotoUpload.single('photo')(req, res, (error) => {
        if (error) {
            const message = error.code === 'LIMIT_FILE_SIZE'
                ? `Photo exceeds ${MAX_VENUE_PHOTO_BYTES} byte upload limit`
                : `Upload failed: ${error.message}`;
            return res.status(400).json({ error: message });
        }
        next();
    });
};
const ACCEPTED_VENUE_PHOTO_MIME_TYPES = new Set(['image/jpeg', 'image/png', 'image/heic', 'image/webp']);

// Re-hashes the received bytes server-side — the client's locally computed
// hash is never trusted directly — and stores that as the authoritative
// submission.venue_photo_sha256, which finalize cross-checks against the
// signed payload's venuePhotoSha256 when the client sent one.
router.post('/api/mobile/v2/capture/submissions/:id/venue-photo', requireMobileAuth, venuePhotoUploadMiddleware, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    if (!req.file) {
        return res.status(400).json({ error: 'Photo file is required' });
    }
    const discardTempFile = () => fs.unlink(req.file.path).catch(() => {});

    const mimeType = normalizeMimeType(req.file.mimetype);
    if (!ACCEPTED_VENUE_PHOTO_MIME_TYPES.has(mimeType)) {
        await discardTempFile();
        return res.status(400).json({ error: `Unsupported photo type: ${req.file.mimetype}` });
    }

    const preCheck = await readPilotData({ userId: req.mobileUser.id, submissionId });
    const preCheckSubmission = prodFindSubmission(preCheck, submissionId, req.mobileUser.id);
    if (!preCheckSubmission) {
        await discardTempFile();
        return res.status(404).json({ error: 'Submission not found' });
    }
    try {
        assertSubmissionSessionUsable(preCheck, preCheckSubmission);
    } catch (error) {
        await discardTempFile();
        return res.status(captureSessionErrorStatus(error)).json({ code: error.code, error: error.message });
    }

    const fileBytes = await fs.readFile(req.file.path);
    const sha256 = crypto.createHash('sha256').update(fileBytes).digest('hex');

    const asset = await saveCaptureAssetFromFile({
        submissionId,
        sourcePath: req.file.path,
        fileName: req.file.originalname || `venue-photo-${submissionId}.jpg`,
        mimeType,
        kind: 'venue-photo',
        metadata: { submissionId, source: 'snitchv1_v2_capture_bonus_ask' },
    });

    const result = await mutatePilotData({ userId: req.mobileUser.id, submissionId }, (draft) => {
        const row = prodFindSubmission(draft, submissionId, req.mobileUser.id);
        if (!row) {
            throw new Error('Submission not found');
        }
        assertSubmissionSessionUsable(draft, row);
        const assetRow = prodInsertAsset(draft, {
            id: isDirectPilotPg() ? asset.id : undefined,
            kind: 'venue-photo',
            storage_provider: asset.storageProvider || 'local',
            bucket: asset.bucket || null,
            object_key: asset.relativePath,
            file_name: asset.fileName,
            mime_type: mimeType,
            size_bytes: asset.sizeBytes,
            sha256: asset.sha256 || sha256,
            state: 'ready',
            idempotency_key: `${submissionId}:venue-photo:v1`,
            stage_version: 1,
            metadata: { submission_id: submissionId },
            retention_state: 'retained',
            legal_hold_status: 'none',
            deletion_status: 'not_requested',
        });
        row.venue_photo_asset_id = assetRow.id;
        row.venue_photo_sha256 = sha256;
        row.updated_at = new Date().toISOString();
        return { submission: row, asset: assetRow };
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(result.error.code ? captureSessionErrorStatus(result.error) : 400)
            .json({ code: result.error.code || undefined, error: result.error.message });
    }

    res.json({
        status: 'uploaded',
        submission_id: submissionId,
        asset_id: result.asset.id,
        photo_sha256: sha256,
    });
}));

// ─── Chunked / resumable upload (Phase 5 — field networks) ───
//
// Venue basements get 1–2 Mbps up; a single 25MB POST that dies at 95% used
// to restart from zero (and the 180s client timeout guaranteed it would).
// Protocol, driven by the mobile outbox:
//   PUT  …/:id/upload/chunks/:index   raw octet-stream body (≤ CHUNK_MAX_BYTES)
//   GET  …/:id/upload/chunks          → { uploaded, received: [indexes] }  (resume point)
//   POST …/:id/upload/complete        { total_chunks, file_name, mime_type }
// Chunks persist on disk under tmp-uploads/<submissionId>/, so resume works
// across BOTH client retries and server restarts. `complete` streams the parts
// together while computing SHA-256 and rejects on mismatch with the hash the
// client committed at createSubmission — corruption is caught before the
// asset ever enters the store (Phase 1 re-verifies against the same hash).
const CHUNK_MAX_BYTES = 5 * 1024 * 1024;
const CHUNK_MAX_COUNT = 64;
const chunkDirFor = (submissionId) => path.join(CHUNK_UPLOAD_DIR, submissionId);
const chunkRawBody = express.raw({ type: 'application/octet-stream', limit: CHUNK_MAX_BYTES + 1024 });

const listReceivedChunks = async (submissionId) => {
    const entries = await fs.readdir(chunkDirFor(submissionId)).catch(() => []);
    return entries
        .filter((name) => /^\d+\.part$/.test(name))
        .map((name) => Number(name.split('.')[0]))
        .sort((a, b) => a - b);
};

router.put('/api/mobile/v2/capture/submissions/:id/upload/chunks/:index', requireMobileAuth, chunkRawBody, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    const index = Number(req.params.index);
    if (!Number.isInteger(index) || index < 0 || index >= CHUNK_MAX_COUNT) {
        return res.status(400).json({ error: `Chunk index must be an integer in [0, ${CHUNK_MAX_COUNT})` });
    }
    if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        return res.status(400).json({ error: 'Chunk body must be a non-empty application/octet-stream' });
    }
    if (req.body.length > CHUNK_MAX_BYTES) {
        return res.status(400).json({ error: `Chunk exceeds ${CHUNK_MAX_BYTES} bytes` });
    }

    const data = await readPilotData({ userId: req.mobileUser.id, submissionId });
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    if (submission.raw_video_asset_id) {
        return res.status(409).json({ error: 'already_uploaded' });
    }
    try {
        assertSubmissionSessionUsable(data, submission);
    } catch (error) {
        return res.status(captureSessionErrorStatus(error)).json({ code: error.code, error: error.message });
    }

    // Cumulative cap: existing parts + this one must stay within the limit.
    const received = await listReceivedChunks(submissionId);
    let cumulative = req.body.length;
    for (const existing of received) {
        if (existing === index) continue; // re-upload of the same part replaces it
        const stats = await fs.stat(path.join(chunkDirFor(submissionId), `${existing}.part`)).catch(() => null);
        cumulative += stats?.size || 0;
    }
    if (cumulative > CAPTURE_POLICY.maxUploadBytes) {
        return res.status(400).json({ error: `Upload exceeds ${CAPTURE_POLICY.maxUploadBytes} byte limit` });
    }

    await fs.mkdir(chunkDirFor(submissionId), { recursive: true });
    // Write-then-rename so a torn write never leaves a corrupt .part behind.
    const finalPath = path.join(chunkDirFor(submissionId), `${index}.part`);
    await fs.writeFile(`${finalPath}.tmp`, req.body);
    await fs.rename(`${finalPath}.tmp`, finalPath);
    res.json({ received: index, bytes: req.body.length });
}));

router.get('/api/mobile/v2/capture/submissions/:id/upload/chunks', requireMobileAuth, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    const data = await readPilotData({ userId: req.mobileUser.id, submissionId });
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    try {
        assertSubmissionSessionUsable(data, submission);
    } catch (error) {
        return res.status(captureSessionErrorStatus(error)).json({ code: error.code, error: error.message });
    }
    res.json({
        uploaded: Boolean(submission.raw_video_asset_id),
        received: await listReceivedChunks(submissionId),
    });
}));

router.post('/api/mobile/v2/capture/submissions/:id/upload/complete', requireMobileAuth, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    const totalChunks = Number(pickFirstDefined(req.body?.total_chunks, req.body?.totalChunks));
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > CHUNK_MAX_COUNT) {
        return res.status(400).json({ error: `total_chunks must be an integer in [1, ${CHUNK_MAX_COUNT}]` });
    }

    const data = await readPilotData({ userId: req.mobileUser.id, submissionId });
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    if (submission.raw_video_asset_id) {
        // Client crashed after a successful complete and retried — that's a
        // success from its point of view, not a conflict.
        return res.json({ status: 'uploaded', submission_id: submissionId, already: true });
    }
    try {
        assertSubmissionSessionUsable(data, submission);
    } catch (error) {
        return res.status(captureSessionErrorStatus(error)).json({ code: error.code, error: error.message });
    }

    const received = new Set(await listReceivedChunks(submissionId));
    const missing = [];
    for (let i = 0; i < totalChunks; i += 1) {
        if (!received.has(i)) missing.push(i);
    }
    if (missing.length) {
        return res.status(400).json({ error: 'missing_chunks', missing });
    }

    const fileName = pickFirstDefined(req.body?.file_name, req.body?.fileName) || submission.file_name || `${submission.reference}.mp4`;
    const acceptedMimeType = resolveAcceptedCaptureMimeType({
        requestedMimeType: pickFirstDefined(req.body?.mime_type, req.body?.mimeType),
        fallbackMimeType: submission.mime_type,
        fileName,
    });
    if (!acceptedMimeType) {
        return res.status(400).json({ error: 'Unsupported video type' });
    }

    // Assemble in index order, hashing as we go — one chunk in memory at a time.
    const assembledPath = path.join(chunkDirFor(submissionId), 'assembled.bin');
    const hash = crypto.createHash('sha256');
    await fs.rm(assembledPath, { force: true });
    for (let i = 0; i < totalChunks; i += 1) {
        const part = await fs.readFile(path.join(chunkDirFor(submissionId), `${i}.part`));
        hash.update(part);
        await fs.appendFile(assembledPath, part);
    }
    const assembledHash = hash.digest('hex');
    try {
        assertReceivedMediaHash(submission.media_sha256, assembledHash);
    } catch {
        await fs.rm(assembledPath, { force: true });
        return res.status(400).json({
            error: 'hash_mismatch',
            detail: 'Assembled bytes do not match the hash committed at createSubmission — re-upload from scratch.',
        });
    }

    const storedAsset = await saveCaptureAssetFromFile({
        submissionId,
        sourcePath: assembledPath,
        fileName,
        mimeType: acceptedMimeType,
        kind: 'raw-video',
        metadata: { submissionId, source: 'snitchv1_v2_capture_chunked', chunks: totalChunks },
    });
    const asset = { ...storedAsset, sha256: storedAsset.sha256 || assembledHash };
    const result = await attachRawVideoAsset({
        submissionId,
        mobileUserId: req.mobileUser.id,
        asset,
        acceptedMimeType,
        requestId: req.id || req.headers['x-request-id'] || null,
    });
    if (result.error) {
        return res.status(result.error.code ? captureSessionErrorStatus(result.error) : 400)
            .json({ code: result.error.code || undefined, error: result.error.message });
    }
    await fs.rm(chunkDirFor(submissionId), { recursive: true, force: true });

    res.json({
        status: 'uploaded',
        submission_id: submissionId,
        asset_id: result.asset.id,
        sha256: assembledHash,
    });
}));

// analyzeGpsTrack() expects {lat, lon}; the mobile client (like the rest of
// v2) sends {lat, lng}. Normalize locally rather than touching the shared
// legacy helper, which other callers still feed {lat, lon} directly.
const normalizeGpsTrackPoint = (p) => ({
    lat: Number(p?.lat),
    lon: Number(pickFirstDefined(p?.lon, p?.lng)),
    accuracy: p?.accuracy,
    capturedAt: pickFirstDefined(p?.captured_at, p?.capturedAt) || null,
});

router.post('/api/mobile/v2/capture/submissions/:id/finalize', requireMobileAuth, async (req, res) => {
    const submissionId = req.params.id;
    const media_hash = pickFirstDefined(req.body?.media_hash, req.body?.mediaHash);
    const signature = req.body?.signature || null;
    const signedPayload = pickFirstDefined(req.body?.signed_payload, req.body?.signedPayload) || null;
    const rawGpsTrack = pickFirstDefined(req.body?.gps_track, req.body?.gpsTrack);
    const gpsTrack = Array.isArray(rawGpsTrack) && rawGpsTrack.length >= 2
        ? rawGpsTrack.map(normalizeGpsTrackPoint).filter((p) => Number.isFinite(p.lat) && Number.isFinite(p.lon))
        : null;
    const gpsTrackAnalysis = gpsTrack && gpsTrack.length >= 2 ? analyzeGpsTrack(gpsTrack) : null;
    // On-device stage timings (latency baseline). Telemetry only — unsigned,
    // sanitized to a small set of finite numbers so a client can't stuff blobs.
    const clientTimings = (() => {
        const raw = pickFirstDefined(req.body?.client_timings, req.body?.clientTimings);
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
        const sanitized = {};
        for (const key of [
            'hash_ms', 'create_ms', 'upload_ms', 'file_size', 'capture_duration_seconds',
            'durable_save_ms', 'queue_age_ms', 'upload_attempts', 'resume_attempts', 'bytes_sent',
        ]) {
            const value = Number(raw[key]);
            if (Number.isFinite(value) && value >= 0) sanitized[key] = Math.round(value);
        }
        if (['wifi', 'cellular', 'ethernet', 'other', 'none'].includes(raw.network_type)) {
            sanitized.network_type = raw.network_type;
        }
        if (typeof raw.os_termination_recovered === 'boolean') {
            sanitized.os_termination_recovered = raw.os_termination_recovered;
        }
        return Object.keys(sanitized).length ? sanitized : null;
    })();

    const result = await mutatePilotData({ userId: req.mobileUser.id, submissionId }, async (draft, client) => {
        const submission = prodFindSubmission(draft, submissionId, req.mobileUser.id);
        if (!submission) {
            throw new Error('Submission not found');
        }
        if (!submission.raw_video_asset_id) {
            throw new Error('Raw video must be uploaded before finalize');
        }

        // Signature is mandatory on v2 finalize — no silent degrade to
        // unsigned. A capture without a verified device signature carries no
        // provenance value, so it is rejected outright rather than stored as
        // an unscored/unsigned report.
        if (!signature || !signedPayload) {
            throw new Error('Finalize requires a device signature');
        }
        const install = prodFindDeviceInstall(draft, submission.install_id);
        if (!install?.public_key) {
            throw new Error('Device install is not enrolled for signing');
        }
        const session = prodFindCaptureSession(draft, submission.capture_session_id);
        if (!session?.session_nonce) {
            throw new Error('Capture session is unavailable');
        }
        assertCaptureSessionUsable(session, { expectedStatus: 'submission_created', installId: submission.install_id });
        if (media_hash != null && normalizeSha256(media_hash) !== submission.media_sha256) {
            throw new Error('Finalize media hash does not match the create commitment');
        }
        const rawAsset = (draft.production?.assets || []).find((entry) => entry.id === submission.raw_video_asset_id) || null;
        if (!rawAsset?.sha256 || rawAsset.sha256 !== submission.media_sha256
            || submission.server_media_sha256 !== submission.media_sha256) {
            throw new Error('Raw video bytes were not independently verified against the committed hash');
        }
        // Historical verification (Device Identity & Key Lifecycle v1 §6): verify
        // against the device_keys row whose active window covered this capture
        // session's issued time — NOT install.public_key (the current active key,
        // which changes on rotation). This keeps a retired key verifying its own
        // captures while the active-window bound stops it verifying anything
        // issued after it was retired (no permanent signing oracle).
        const signingKey = prodFindSigningKeyForSession(draft, submission.install_id, session.issued_server_time);
        if (!signingKey?.public_key) {
            throw new Error('invalid_signature_no_window_key: no device key active at capture-session time');
        }
        const canonicalSignedPayloadObject = buildMobileSignedFinalizePayload(signedPayload);
        const canonicalSignedPayload = canonicalizePayload(canonicalSignedPayloadObject);
        const valid = await verifyInstallSignature({
            publicKey: signingKey.public_key,
            payload: canonicalSignedPayloadObject,
            signature,
        });
        if (!valid) {
            throw new Error('Invalid finalize signature');
        }
        // Pin the exact key that verified, so re-verification (CRM, §63 pack)
        // uses it forever instead of "whatever is active now".
        submission.signing_device_key_id = signingKey.id;
        submission.signing_public_key_fp = prodKeyFingerprint(signingKey.public_key);

        reconcileSignedPayload({
            signedPayload,
            submission,
            session,
            install,
            asset: rawAsset,
        });

        // Evidence presentation mode is signed by newer clients. This direct
        // submission field is distinct from device_installs.capture_mode,
        // which identifies the transport surface (for example, mobile_pilot).
        if ('captureMode' in signedPayload) {
            if (!CAPTURE_POLICY.acceptedCaptureModes.includes(signedPayload.captureMode)) {
                throw new Error('Signed capture mode is invalid');
            }
            if (signedPayload.captureMode !== (submission.capture_mode || 'standard')) {
                throw new Error('Signed capture mode does not match submission');
            }
        }
        submission.capture_mode_signed_supported = 'captureMode' in signedPayload;

        // GPS track integrity: if the client signed a track hash, the submitted track must match it.
        if (signedPayload.gpsTrackSha256) {
            if (!Array.isArray(rawGpsTrack) || rawGpsTrack.length < 2) {
                throw new Error('Signed GPS track is missing from finalize payload');
            }
            const expectedHash = hashGpsTrackCommitment(rawGpsTrack);
            if (expectedHash !== normalizeSha256(signedPayload.gpsTrackSha256)) {
                throw new Error('GPS track hash does not match signed payload');
            }
        }

        // Bonus venue-photo integrity: if a newer client signed a photo hash,
        // it must match the hash recorded when the photo was actually
        // uploaded (server-verified at /venue-photo, never client-claimed) —
        // never trust a hash for a photo that never arrived. Optional and
        // non-blocking: both sides null (no photo taken) is a pass, not a gap.
        if ('venuePhotoSha256' in signedPayload
            && signedPayload.venuePhotoSha256 !== (submission.venue_photo_sha256 || null)) {
            throw new Error('Signed venue-photo hash does not match uploaded photo');
        }

        // Venue commitment: if a venue was locked before capture (non-null in signed payload),
        // the submitted venue must match exactly — post-capture venue switching is rejected.
        if (signedPayload.selectedVenuePlaceProviderId) {
            const submittedVenueId = submission.selected_venue_context?.place_provider_id ?? null;
            if (submittedVenueId !== signedPayload.selectedVenuePlaceProviderId) {
                throw new Error('Venue commitment mismatch: submitted venue does not match pre-capture commitment');
            }
        }

        submission.has_valid_signature = true;
        submission.signature_status = 'signed_and_verified';
        submission.payload_signature = true;
        submission.signature_verified_at = new Date().toISOString();
        submission.signed_payload = canonicalSignedPayloadObject;
        submission.signed_payload_canonical = canonicalSignedPayload;
        submission.signature_base64 = signature;
        submission.signature_algorithm = SIGNATURE_ALGORITHM;
        submission.signature_verification = {
            result: 'verified',
            verified_at: submission.signature_verified_at,
            signing_device_key_id: signingKey.id,
            signing_public_key_fingerprint: submission.signing_public_key_fp,
            verifier_release: process.env.RELEASE_SHA || 'unversioned',
        };
        submission.finalized_at = submission.signature_verified_at;
        submission.gps_track = gpsTrack;
        submission.gps_track_analysis = gpsTrackAnalysis;
        // Fleet-auditable hardening signals — set ONLY after the checks above
        // already passed (or were not applicable), so `true` here always means
        // "this capture was actually protected by the mechanism," never an
        // inferred/assumed state. `*_supported` distinguishes "client build is
        // new enough to send this" from "client build sent a real value" (e.g.
        // a new client at a venue Google can't see has supported=true,
        // signed=false).
        submission.gps_track_signed = Boolean(signedPayload.gpsTrackSha256);
        submission.gps_track_signed_supported = 'gpsTrackSha256' in signedPayload;
        submission.venue_committed = Boolean(signedPayload.selectedVenuePlaceProviderId);
        submission.venue_committed_supported = 'selectedVenuePlaceProviderId' in signedPayload;
        const strength = evaluateEvidenceStrength({ submission, signedPayload, install });
        submission.evidence_strength_version = EVIDENCE_STRENGTH_VERSION;
        submission.evidence_strength_grade = strength.grade;
        submission.evidence_strength = strength;
        submission.hardware_attestation_status = strength.controls.hardwareAttestation;
        submission.trusted_timestamp_status = strength.controls.trustedTimestamp;
        if (clientTimings) {
            submission.client_timings = clientTimings;
        }
        submission.status = 'stored';
        submission.updated_at = new Date().toISOString();
        session.consumed_at = submission.finalized_at;
        session.finalized_submission_id = submission.id;
        session.end_server_time = submission.finalized_at;
        session.status = 'finalized';

        if (client) {
            const stageVersion = 1;
            const inputFingerprint = submission.media_sha256 || null;
            const idempotencyKey = `${submission.id}:quick_id:v${stageVersion}:${inputFingerprint || 'no-hash'}`;
            let stageRun = (draft.production.processing_jobs || []).find((job) => job.idempotency_key === idempotencyKey);
            if (!stageRun) {
                stageRun = prodInsertProcessingJob(draft, {
                    submission_id: submission.id,
                    job_type: 'quick_id',
                    provider: 'acrcloud',
                    status: 'pending',
                    attempt: 0,
                    attempt_count: 0,
                    input_asset_id: submission.raw_video_asset_id,
                    stage_version: stageVersion,
                    input_fingerprint: inputFingerprint,
                    idempotency_key: idempotencyKey,
                    request_payload: { source: 'capture_finalize', schema_version: 1 },
                });
            }
            const payload = {
                schemaVersion: 1,
                submissionId: submission.id,
                stage: 'quick_id',
                stageVersion,
                runId: stageRun.id,
                inputSha256: inputFingerprint,
                idempotencyKey,
            };
            await createPipelineIntent(client, stageRun, payload);
            await appendStructuredEvent(client, {
                eventType: 'submission_finalized',
                aggregateType: 'submission',
                aggregateId: submission.id,
                actorType: 'mobile_user',
                actorId: req.mobileUser.id,
                requestId: req.id || req.headers['x-request-id'] || null,
                idempotencyKey: `${submission.id}:finalized:${inputFingerprint}`,
                payload: { stage_version: stageVersion, input_fingerprint: inputFingerprint },
            });
            await appendCustodyEvent(client, {
                submissionId: submission.id,
                eventType: CUSTODY_EVENT.SIGNATURE_VERIFIED,
                actorType: 'system',
                requestId: req.id || req.headers['x-request-id'] || null,
                objectType: 'signed_payload',
                objectId: submission.id,
                objectSha256: crypto.createHash('sha256').update(canonicalSignedPayload, 'utf8').digest('hex'),
                occurredAt: submission.signature_verified_at,
                idempotencyKey: `${submission.id}:signature-verified`,
                payload: {
                    algorithm: SIGNATURE_ALGORITHM,
                    signing_device_key_id: signingKey.id,
                    evidence_contract_version: submission.evidence_contract_version,
                },
            });
            await appendCustodyEvent(client, {
                submissionId: submission.id,
                eventType: CUSTODY_EVENT.SUBMISSION_SEALED,
                actorType: 'system',
                requestId: req.id || req.headers['x-request-id'] || null,
                objectType: 'submission',
                objectId: submission.id,
                objectSha256: submission.server_media_sha256,
                occurredAt: submission.finalized_at,
                idempotencyKey: `${submission.id}:sealed`,
                payload: { evidence_strength_grade: submission.evidence_strength_grade },
            });
        }
        return submission;
    }).catch((error) => ({ error }));

    if (result.error) {
        const message = result.error.message || 'Finalize failed';
        const status = result.error.code === 'session_expired'
            ? 410
            : (result.error.code === 'session_replay' || result.error.code === 'session_state_invalid')
                ? 409
                : /not found/i.test(message) ? 404 : 400;
        return res.status(status).json({ code: result.error.code || undefined, error: message });
    }

    // Latency baseline: one greppable line per finalized capture.
    if (clientTimings) {
        console.log(`[latency] ${result.reference} hash=${clientTimings.hash_ms ?? '-'}ms create=${clientTimings.create_ms ?? '-'}ms upload=${clientTimings.upload_ms ?? '-'}ms size=${clientTimings.file_size ?? '-'}B`);
    }

    // Phase 1 only: a single quick ACRCloud pass so the snitcher gets a
    // provider identity candidate fast. The heavy pass
    // (Demucs/source/visual/reconciliation) is deferred and policy-gated.
    if (isDirectPilotPg()) publishPendingOutboxSoon();
    else queueQuickIdentify(result.id);

    res.json({
        submission_id: result.id,
        reference_id: result.reference,
        status: result.status,
        has_valid_signature: result.has_valid_signature,
    });
});

router.get('/api/mobile/v2/capture/submissions/:id/status', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id, submissionId: req.params.id });
    const submission = prodFindSubmission(data, req.params.id, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }

    // Surface the quick-ID provider candidate; this is not a rights assertion.
    const report = (submission.report_ids || [])
        .map((rid) => data.production?.reports?.find((r) => r.id === rid))
        .find(Boolean) || null;
    const recognized = submission.status === 'identified'
        || (submission.status === 'ready' && report?.title && report.title !== 'Unknown Track');
    const song = recognized && report ? {
        title: report.title,
        artist: report.artist,
        label: report.label,
        rights_org: report.rights_org,
        // Deprecated compatibility mirror; use provider_score below.
        match_score: report.matched_track_confidence,
        provider_score: report.matched_track_provider_score == null ? null : {
            provider: 'acrcloud',
            value: Number(report.matched_track_provider_score),
            scale: '0-100',
            semantics: 'provider_match_score_not_probability',
        },
        dsp_ranking_score: report.matched_track_dsp_ranking_score,
        calibrated_probability: report.matched_track_calibrated_probability,
        calibration_status: report.matched_track_calibrated_probability == null
            ? 'not_validated'
            : 'externally_validated_required',
        identity_semantics: 'candidate_only',
    } : null;

    res.set('Cache-Control', 'no-store');
    res.json({
        ...buildMobileSubmissionSummary(data, submission),
        has_valid_signature: submission.has_valid_signature,
        recognized: Boolean(song),
        song,
        processing_stage: report?.processing_stage || null,
    });
}));

const buildTimeSyncPayload = () => {
    const now = new Date();
    return {
        serverTime: now.toISOString(),
        server_time: now.toISOString(),
        unix_ms: now.getTime(),
        clockSkewToleranceMs: CLOCK_SKEW_TOLERANCE_MS,
        minimum_mobile_app_version: minimumMobileAppVersion(),
        minimum_evidence_contract_version: process.env.MIN_EVIDENCE_CONTRACT_VERSION || EVIDENCE_CONTRACT.LEGACY_V1,
        minimum_signed_payload_contract_version: 2,
    };
};

router.get('/api/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

router.post('/api/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

router.get('/api/mobile/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

router.post('/api/mobile/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

export default router;
