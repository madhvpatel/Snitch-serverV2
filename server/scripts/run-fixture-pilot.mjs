// Explicit-target replay harness for the approved field-video fixture cohort.
//
// This exercises the live mobile capture contract end-to-end (signup, device
// key enrolment, session, create, upload, signed finalize, quick ID, advanced
// processing, and provider telemetry) without pretending that a fixture is a
// fresh camera capture. It never defaults to executing: --execute plus an
// explicit target confirmation are both required before it sends media.
//
// Examples:
//   npm --prefix server run fixture:pilot -- --dry-run
//   FIXTURE_PILOT_TARGET=staging FIXTURE_PILOT_CONFIRM=staging-real-provider \
//     FIXTURE_PILOT_BASE=https://staging.example FIXTURE_PILOT_ADMIN_TOKEN=... \
//     npm --prefix server run fixture:pilot -- --execute
//   FIXTURE_PILOT_TARGET=local-uat FIXTURE_PILOT_CONFIRM=local-uat-real-provider \
//     npm --prefix server run fixture:pilot -- --execute
//   FIXTURE_PILOT_BASE=https://staging.example FIXTURE_PILOT_ADMIN_TOKEN=... \
//     npm --prefix server run fixture:pilot -- --scorecard fixtures/runs/<run>.json

import crypto, { webcrypto } from 'node:crypto';
import { execFile } from 'node:child_process';
import dotenv from 'dotenv';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

import { buildMobileSignedFinalizePayload, canonicalizePayload } from '../signedPayloadContract.js';
import {
    CANONICALIZATION_VERSION,
    EVIDENCE_CONTRACT,
    hashGpsTrackCommitment,
} from '../evidence/contract.js';
import {
    TRUTH_DIMENSIONS,
    buildGroundTruthSnapshot,
    groundTruthManifestSha256,
    parseTruthDimensions,
    requireScorableTruth,
    shouldWithholdVenueInputs,
    truthForCase,
    validateGroundTruthManifest,
} from '../fixtures/groundTruth.js';

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
// Local UAT uses the same explicitly configured non-production credentials as
// the locally started API. Environment variables supplied by the caller win.
dotenv.config({ path: path.resolve(scriptDir, '../.env') });
const repoRoot = path.resolve(scriptDir, '../..');
const defaultFixtureDirectory = path.join(repoRoot, 'fixtures');
const defaultRunDirectory = path.join(defaultFixtureDirectory, 'runs');
const supportedMusicStatuses = new Set(['identified', 'no_music', 'human_unknown']);
const supportedEmitters = new Set([
    'pa_system', 'small_speaker', 'television', 'live_performer',
    'personal_device', 'other', 'inconclusive',
]);
const supportedContentOrigins = new Set([
    'recorded_music', 'television_broadcast', 'radio_broadcast',
    'live_performance', 'other', 'inconclusive',
]);
const execFileAsync = promisify(execFile);

// The cohort confirmed by the operator. All ten samples meet the 15–20 second
// mobile capture window. Keep the selection explicit: changing the cohort
// changes the measured denominator and must produce a new run id.
const defaultSelection = Object.freeze([
    'khar-social-001',
    'bastian-001',
    'twister-khar-001',
    'juhu-tara-001',
    'hammerzz-001',
    'goa-vagator-001',
    'sol-bar-002',
    'concert-svp-001',
    'linking-khar-001',
    'party-indoor-001',
]);

const parseArgs = (argv) => {
    const args = { positional: [] };
    for (let index = 0; index < argv.length; index += 1) {
        const value = argv[index];
        if (!value.startsWith('--')) {
            args.positional.push(value);
            continue;
        }
        const [key, inline] = value.slice(2).split('=', 2);
        if (['execute', 'dry-run', 'allow-variable-duration', 'require-complete-ground-truth',
            'require-independent-ground-truth'].includes(key)) {
            args[key] = true;
            continue;
        }
        args[key] = inline ?? argv[++index];
    }
    return args;
};

const args = parseArgs(process.argv.slice(2));
const executionRequested = args.execute === true;
const pilotTarget = String(args.target || process.env.FIXTURE_PILOT_TARGET || '').trim();
const fixtureDirectory = path.resolve(args.fixtures || process.env.FIXTURE_PILOT_FIXTURES || defaultFixtureDirectory);
const originalSourceDirectoryValue = String(
    args['original-source-dir'] || process.env.FIXTURE_PILOT_ORIGINAL_SOURCE_DIR || '',
).trim();
const originalSourceDirectory = originalSourceDirectoryValue
    ? path.resolve(originalSourceDirectoryValue)
    : null;
const allowVariableDuration = args['allow-variable-duration'] === true
    || String(process.env.FIXTURE_PILOT_ALLOW_VARIABLE_DURATION || '').toLowerCase() === 'true';
const requireCompleteGroundTruth = args['require-complete-ground-truth'] === true
    || String(process.env.FIXTURE_PILOT_REQUIRE_COMPLETE_GROUND_TRUTH || '').toLowerCase() === 'true';
const requireIndependentGroundTruth = requireCompleteGroundTruth
    || args['require-independent-ground-truth'] === true
    || String(process.env.FIXTURE_PILOT_REQUIRE_INDEPENDENT_GROUND_TRUTH || '').toLowerCase() === 'true';
const truthDimensions = requireCompleteGroundTruth
    ? [...TRUTH_DIMENSIONS]
    : parseTruthDimensions(args['truth-dimensions'] || process.env.FIXTURE_PILOT_TRUTH_DIMENSIONS || '');
const truthManifestArgument = String(
    args['truth-manifest'] || process.env.FIXTURE_PILOT_TRUTH_MANIFEST || '',
).trim();
const truthManifestPath = truthManifestArgument
    ? (path.isAbsolute(truthManifestArgument)
        ? truthManifestArgument
        : path.resolve(repoRoot, truthManifestArgument))
    : path.join(fixtureDirectory, 'ground-truth-v1.json');
const outputDirectory = path.resolve(args.output || process.env.FIXTURE_PILOT_OUTPUT || defaultRunDirectory);
const localUatBase = pilotTarget === 'local-uat' ? `http://127.0.0.1:${process.env.PORT || 3001}` : '';
const baseUrl = String(args.base || process.env.FIXTURE_PILOT_BASE || localUatBase).replace(/\/+$/, '');
let adminToken = String(process.env.FIXTURE_PILOT_ADMIN_TOKEN || '').trim();
const runId = String(args['run-id'] || process.env.FIXTURE_PILOT_RUN_ID || `fixture-pilot-${new Date().toISOString().replace(/[:.]/g, '-')}`);
const pollIntervalMs = Math.max(500, Number(args['poll-interval-ms'] || process.env.FIXTURE_PILOT_POLL_INTERVAL_MS || 3_000));
const timeoutMs = Math.max(60_000, Number(args['timeout-ms'] || process.env.FIXTURE_PILOT_TIMEOUT_MS || 20 * 60_000));
const appVersion = String(process.env.FIXTURE_PILOT_APP_VERSION || '99.0.0-fixture');

if (!/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(runId)) {
    throw new Error('FIXTURE_PILOT_RUN_ID must be a safe filename (letters, numbers, dot, underscore, or hyphen)');
}

const json = async (response, context) => {
    const text = await response.text();
    let body;
    try {
        body = text ? JSON.parse(text) : {};
    } catch {
        throw new Error(`${context}: expected JSON (HTTP ${response.status}): ${text.slice(0, 300)}`);
    }
    if (!response.ok) {
        throw new Error(`${context}: HTTP ${response.status}: ${body.error || body.detail || text.slice(0, 300)}`);
    }
    return body;
};

const requestJson = async (pathname, { method = 'GET', token = null, body = null } = {}) => {
    const headers = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body != null) headers['Content-Type'] = 'application/json';
    return json(await fetch(`${baseUrl}${pathname}`, {
        method,
        headers,
        body: body == null ? undefined : JSON.stringify(body),
    }), `${method} ${pathname}`);
};

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const sha256File = async (filePath) => {
    const hash = crypto.createHash('sha256');
    for await (const chunk of createReadStream(filePath)) hash.update(chunk);
    return hash.digest('hex');
};
const base64 = (value) => Buffer.from(value).toString('base64');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const nowIso = () => new Date().toISOString();

const finiteNumber = (value, label) => {
    if (value === null || value === undefined || value === '') {
        throw new Error(`${label} must be a finite number`);
    }
    const number = Number(value);
    if (!Number.isFinite(number)) throw new Error(`${label} must be a finite number`);
    return number;
};

const nullableFiniteNumber = (value, label) => (
    value === null || value === undefined || value === '' ? null : finiteNumber(value, label)
);

const normalizedCaptureCoordinates = (metadata) => {
    const normalizePoint = (point, label) => {
        const lat = nullableFiniteNumber(point?.lat, `${label}.lat`);
        const lng = nullableFiniteNumber(point?.lng, `${label}.lng`);
        if ((lat === null) !== (lng === null)) {
            throw new Error(`${label} must include both latitude and longitude, or neither`);
        }
        return { lat, lng, accuracy: nullableFiniteNumber(point?.accuracy_m, `${label}.accuracy_m`) };
    };
    const start = normalizePoint(metadata.capture?.start, 'capture.start');
    const end = normalizePoint(metadata.capture?.end, 'capture.end');
    if ((start.lat === null) !== (end.lat === null)) {
        throw new Error('capture start and end coordinates must either both be present or both be absent');
    }
    return { start, end, hasTrack: start.lat !== null };
};

const signedCoordinate = (value, label) => value === null ? null : String(finiteNumber(value, label));

const mean = (values) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const percent = (numerator, denominator) => denominator ? Number(((100 * numerator) / denominator).toFixed(2)) : null;

const normalizeText = (value) => String(value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

const mediaTypeFromFileName = (fileName) => {
    const extension = path.extname(fileName || '').toLowerCase();
    if (extension === '.mov' || extension === '.qt') return 'video/quicktime';
    if (extension === '.webm') return 'video/webm';
    return 'video/mp4';
};

const probeDurationSeconds = async (filePath) => {
    const { stdout } = await execFileAsync(process.env.FFPROBE_PATH || 'ffprobe', [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
    ]);
    return finiteNumber(stdout.trim(), `${path.basename(filePath)} duration`);
};

const selectionFromArgs = () => {
    const raw = args.selection || process.env.FIXTURE_PILOT_SELECTION || '';
    if (!raw) return [...defaultSelection];
    return raw.split(',').map((entry) => entry.trim()).filter(Boolean);
};

const readFixtureSet = async () => {
    const indexPath = path.join(fixtureDirectory, 'index.json');
    const index = JSON.parse(await fs.readFile(indexPath, 'utf8'));
    if (index.schema_version !== 'fixture-v1' || !Array.isArray(index.fixtures)) {
        throw new Error('fixtures/index.json must be a fixture-v1 index with a fixtures array');
    }
    const selection = selectionFromArgs();
    if (!selection.length || selection.length > 100 || new Set(selection).size !== selection.length) {
        throw new Error('Fixture pilot selection must contain 1–100 unique fixture IDs');
    }

    const selected = [];
    for (const fixtureId of selection) {
        const entry = index.fixtures.find((candidate) => candidate.fixture_id === fixtureId);
        if (!entry) throw new Error(`Fixture ${fixtureId} is absent from fixtures/index.json`);
        const jsonPath = path.resolve(fixtureDirectory, entry.json);
        if (!jsonPath.startsWith(`${fixtureDirectory}${path.sep}`)) {
            throw new Error(`Fixture ${fixtureId} escapes the fixture directory`);
        }
        const metadataText = await fs.readFile(jsonPath, 'utf8');
        const metadata = JSON.parse(metadataText);
        if (metadata.fixture_id !== fixtureId) throw new Error(`Fixture ${fixtureId} sidecar fixture_id does not match`);
        if (metadata.consent?.approved_for_automated_testing !== true) {
            throw new Error(`Fixture ${fixtureId} is not approved for automated testing`);
        }
        const legacyMusicStatus = metadata.ground_truth?.music_status;
        if (legacyMusicStatus != null && !supportedMusicStatuses.has(legacyMusicStatus)) {
            throw new Error(`Fixture ${fixtureId} has an unsupported music_status`);
        }
        if (legacyMusicStatus === 'identified'
            && (!metadata.ground_truth.track?.title || !metadata.ground_truth.track?.artist)) {
            throw new Error(`Fixture ${fixtureId} has identified music_status without title and artist ground truth`);
        }
        const legacyEmitter = metadata.human_source_label?.acoustic_emitter;
        if (legacyEmitter != null && !supportedEmitters.has(legacyEmitter)) {
            throw new Error(`Fixture ${fixtureId} has an unsupported acoustic emitter label`);
        }
        const legacyContentOrigin = metadata.human_source_label?.content_origin;
        if (legacyContentOrigin != null && !supportedContentOrigins.has(legacyContentOrigin)) {
            throw new Error(`Fixture ${fixtureId} has an unsupported content-origin label`);
        }
        const sourceFileName = originalSourceDirectory
            ? String(metadata.source?.original_filename || entry.source_file || '').trim()
            : String(entry.mp4 || '').trim();
        if (!sourceFileName || path.basename(sourceFileName) !== sourceFileName) {
            throw new Error(`Fixture ${fixtureId} has an unsafe or missing media filename`);
        }
        const mediaRoot = originalSourceDirectory || fixtureDirectory;
        const mediaPath = path.resolve(mediaRoot, sourceFileName);
        if (!mediaPath.startsWith(`${mediaRoot}${path.sep}`)) {
            throw new Error(`Fixture ${fixtureId} media escapes its configured source directory`);
        }
        const mediaStat = await fs.stat(mediaPath);
        if (!mediaStat.isFile()) throw new Error(`Fixture ${fixtureId} media is not a regular file`);
        const [mediaSha256, durationSeconds] = await Promise.all([
            sha256File(mediaPath),
            originalSourceDirectory
                ? probeDurationSeconds(mediaPath)
                : Promise.resolve(finiteNumber(metadata.media?.duration_s, `${fixtureId}.media.duration_s`)),
        ]);
        if (!originalSourceDirectory
            && (mediaSha256 !== entry.video_sha256 || mediaSha256 !== metadata.video_sha256)) {
            throw new Error(`Fixture ${fixtureId} media hash does not match its index and sidecar metadata`);
        }
        if (!allowVariableDuration && (durationSeconds < 15 || durationSeconds > 20)) {
            throw new Error(`Fixture ${fixtureId} duration does not meet the strict 15–20 second mobile profile`);
        }
        normalizedCaptureCoordinates(metadata);
        selected.push({
            fixtureId,
            entry,
            metadata,
            durationSeconds,
            mediaPath,
            mediaSha256,
            mediaSizeBytes: mediaStat.size,
            mediaFileName: sourceFileName,
            mediaMimeType: mediaTypeFromFileName(sourceFileName),
            mediaSource: originalSourceDirectory ? 'original' : 'fixture_transcode',
        });
    }
    return { index, fixtures: selected };
};

const readIndependentGroundTruth = async (fixtureIds) => {
    let bytes;
    try {
        bytes = await fs.readFile(truthManifestPath);
    } catch (error) {
        if (error?.code === 'ENOENT' && !requireIndependentGroundTruth && truthDimensions.length === 0) {
            return { snapshot: null, manifestPath: null };
        }
        throw new Error(`Independent ground-truth manifest is unavailable at ${truthManifestPath}`);
    }
    const raw = JSON.parse(bytes.toString('utf8'));
    const configuredProviders = String(
        args['providers-under-test'] || process.env.FIXTURE_PILOT_PROVIDERS_UNDER_TEST || '',
    ).split(',').map((entry) => entry.trim()).filter(Boolean);
    const validated = validateGroundTruthManifest(raw, {
        providersUnderTest: configuredProviders.length ? configuredProviders : raw.providers_under_test,
    });
    if (requireIndependentGroundTruth) {
        requireScorableTruth({ validatedManifest: validated, fixtureIds, dimensions: truthDimensions });
    }
    return {
        manifestPath: truthManifestPath,
        snapshot: buildGroundTruthSnapshot({
            validatedManifest: validated,
            manifestSha256: groundTruthManifestSha256(bytes),
            fixtureIds,
            dimensions: truthDimensions,
            capturedAt: nowIso(),
        }),
    };
};

const assertExecutionSafety = () => {
    if (!executionRequested) return;
    const expectedConfirmation = pilotTarget === 'staging'
        ? 'staging-real-provider'
        : pilotTarget === 'local-uat' ? 'local-uat-real-provider' : null;
    if (!expectedConfirmation) {
        throw new Error('Refusing to send fixture media: set FIXTURE_PILOT_TARGET to staging or local-uat');
    }
    if (process.env.FIXTURE_PILOT_CONFIRM !== expectedConfirmation) {
        throw new Error(`Refusing to call providers: set FIXTURE_PILOT_CONFIRM=${expectedConfirmation}`);
    }
    if (!baseUrl || !/^https?:\/\//.test(baseUrl)) {
        throw new Error('FIXTURE_PILOT_BASE must be an explicit http(s) target URL');
    }
    const host = new URL(baseUrl).hostname;
    if (pilotTarget === 'local-uat' && !['127.0.0.1', 'localhost', '::1'].includes(host)) {
        throw new Error('local-uat may only target localhost, 127.0.0.1, or ::1');
    }
    if (pilotTarget === 'staging' && !adminToken) {
        throw new Error('FIXTURE_PILOT_ADMIN_TOKEN is required to queue advanced processing and read the scorecard');
    }
};

const createPilotIdentity = async () => {
    const subtle = globalThis.crypto?.subtle || webcrypto.subtle;
    const keyPair = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const suffix = String(Number.parseInt(crypto.randomBytes(4).toString('hex'), 16) % 10_000_000).padStart(7, '0');
    const signup = await requestJson('/api/mobile/auth/signup', {
        method: 'POST',
        body: {
            phone_e164: `+1555${suffix}`,
            password: crypto.randomBytes(24).toString('base64url'),
            displayName: `Fixture Pilot ${runId.slice(-12)}`,
        },
    });
    if (!signup.token) throw new Error('Fixture-pilot mobile signup did not issue a token');
    const publicKey = base64(await subtle.exportKey('spki', keyPair.publicKey));
    const install = await requestJson('/api/mobile/capture/install', {
        method: 'POST',
        token: signup.token,
        body: {
            device_model: 'fixture-pilot-cli',
            os_version: 'staging-fixture-runner',
            app_version: appVersion,
            public_key: publicKey,
        },
    });
    if (!install.install_id || !install.device_key_id) {
        throw new Error('Fixture-pilot device installation did not return an install or device key ID');
    }
    return { token: signup.token, install, keyPair, subtle };
};

const captureTimes = (durationSeconds) => {
    const end = new Date();
    const start = new Date(end.getTime() - Math.round(durationSeconds * 1_000));
    return { start: start.toISOString(), end: end.toISOString() };
};

const buildGpsTrack = (coordinates, times) => {
    if (!coordinates.hasTrack) return null;
    return [
        {
            lat: coordinates.start.lat,
            lon: coordinates.start.lng,
            accuracy: coordinates.start.accuracy,
            capturedAt: times.start,
        },
        {
            lat: coordinates.end.lat,
            lon: coordinates.end.lng,
            accuracy: coordinates.end.accuracy,
            capturedAt: times.end,
        },
    ];
};

const declaredContext = (eventType) => ({
    event_type: eventType || 'other',
    music_control: 'venue',
    ticketed: 'unknown',
    audience: 'public',
    crowd_band: 'unknown',
});

const uploadFixture = async ({ fixture, identity, groundTruthSnapshot }) => {
    const {
        metadata,
        durationSeconds,
        fixtureId,
        mediaPath,
        mediaSha256,
        mediaSizeBytes,
        mediaFileName,
        mediaMimeType,
        mediaSource,
    } = fixture;
    const media = await fs.readFile(mediaPath);
    if (media.length !== mediaSizeBytes || sha256(media) !== mediaSha256) {
        throw new Error(`${fixtureId}: media changed after preflight validation`);
    }
    const coordinates = normalizedCaptureCoordinates(metadata);
    const { start, end } = coordinates;
    const reportedLocation = metadata.reported_location || {};
    const blindVenueEvaluation = shouldWithholdVenueInputs(groundTruthSnapshot, fixtureId);
    const submittedVenue = blindVenueEvaluation ? {} : reportedLocation;
    const times = captureTimes(durationSeconds);
    const session = await requestJson('/api/mobile/capture/session', {
        method: 'POST',
        token: identity.token,
        body: {
            install_id: identity.install.install_id,
            location_lat: start.lat,
            location_lng: start.lng,
        },
    });
    if (!session.session_id || !session.session_nonce) {
        throw new Error(`${fixtureId}: capture session did not return its ID and nonce`);
    }
    await requestJson(`/api/mobile/capture/session/${encodeURIComponent(session.session_id)}/start`, {
        method: 'POST', token: identity.token, body: {},
    });

    const mediaHash = mediaSha256;
    const sub = await requestJson('/api/mobile/v2/capture/submissions', {
        method: 'POST',
        token: identity.token,
        body: {
            session_id: session.session_id,
            install_id: identity.install.install_id,
            device_key_id: identity.install.device_key_id,
            evidence_contract_version: EVIDENCE_CONTRACT.V2,
            signed_payload_contract_version: 2,
            canonicalization_version: CANONICALIZATION_VERSION,
            local_start_time: times.start,
            local_end_time: times.end,
            start_lat: start.lat,
            start_lng: start.lng,
            start_accuracy: start.accuracy,
            end_lat: end.lat,
            end_lng: end.lng,
            end_accuracy: end.accuracy,
            media_hash: mediaHash,
            file_size: media.length,
            mime_type: mediaMimeType,
            file_name: mediaFileName,
            duration_seconds: durationSeconds,
            note: `Fixture pilot ${runId}; ${fixtureId}; staging automation only.`,
            business_name: submittedVenue.venue_name || null,
            declared_context: declaredContext(reportedLocation.event_type),
            selected_venue_name: submittedVenue.venue_name || null,
            selected_venue_address: submittedVenue.address || null,
            selected_venue_place_provider_id: submittedVenue.place_provider_id || null,
            selected_venue_latitude: start.lat,
            selected_venue_longitude: start.lng,
            capture_mode: 'standard',
            capture_protocol: 'unclassified',
            evidence_grade: 'crowd',
            radio_evidence: null,
            device_context: {
                fixture_pilot: true,
                fixture_id: fixtureId,
                capture_source: 'approved_field_fixture',
                media_source: mediaSource,
                original_filename: metadata.source?.original_filename || null,
                fixture_schema_version: metadata.schema_version,
                blind_venue_evaluation: blindVenueEvaluation,
            },
            source_classifier_mode: 'source-v1',
            capture_profile: {
                id: mediaSource === 'original'
                    ? 'fixture-original-variable-duration-v1'
                    : (metadata.media?.target_profile || 'fixture-pilot-v1'),
                video_quality: mediaSource === 'original' ? 'source' : '1080p',
                video_bitrate: mediaSource === 'original' ? null : 8_000_000,
            },
        },
    });
    if (!sub.submission_id) throw new Error(`${fixtureId}: server did not return a submission_id`);

    const form = new FormData();
    form.append('video', new Blob([media], { type: mediaMimeType }), mediaFileName);
    await json(await fetch(`${baseUrl}/api/mobile/v2/capture/submissions/${encodeURIComponent(sub.submission_id)}/upload`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${identity.token}` },
        body: form,
    }), `upload ${fixtureId}`);

    const gpsTrack = buildGpsTrack(coordinates, times);
    const signedPayload = buildMobileSignedFinalizePayload({
        installId: identity.install.install_id,
        deviceKeyId: identity.install.device_key_id,
        sessionId: session.session_id,
        sessionNonce: session.session_nonce,
        mediaSha256: mediaHash,
        localStartTime: times.start,
        localEndTime: times.end,
        durationSeconds: String(durationSeconds),
        startLat: signedCoordinate(start.lat, 'capture.start.lat'),
        startLng: signedCoordinate(start.lng, 'capture.start.lng'),
        endLat: signedCoordinate(end.lat, 'capture.end.lat'),
        endLng: signedCoordinate(end.lng, 'capture.end.lng'),
        gpsTrackSha256: hashGpsTrackCommitment(gpsTrack),
        selectedVenuePlaceProviderId: submittedVenue.place_provider_id || null,
        captureMode: 'standard',
        venuePhotoSha256: null,
        evidenceContractVersion: EVIDENCE_CONTRACT.V2,
        signedPayloadContractVersion: 2,
        canonicalizationVersion: CANONICALIZATION_VERSION,
        submissionId: sub.submission_id,
    });
    const signature = base64(await identity.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        identity.keyPair.privateKey,
        new TextEncoder().encode(canonicalizePayload(signedPayload)),
    ));
    const finalized = await requestJson(`/api/mobile/v2/capture/submissions/${encodeURIComponent(sub.submission_id)}/finalize`, {
        method: 'POST',
        token: identity.token,
        body: {
            media_hash: mediaHash,
            signature,
            signed_payload: signedPayload,
            gps_track: gpsTrack,
            client_timings: {
                hash_ms: 0,
                create_ms: 0,
                upload_ms: 0,
                file_size: media.length,
                capture_duration_seconds: Math.round(durationSeconds),
                network_type: 'ethernet',
            },
        },
    });
    if (!finalized.has_valid_signature) throw new Error(`${fixtureId}: signed finalize did not verify`);
    return {
        fixture_id: fixtureId,
        submission_id: sub.submission_id,
        submission_reference: sub.reference_id || finalized.reference_id || null,
        finalized_at: nowIso(),
        video_sha256: mediaHash,
        media_source: mediaSource,
        media_file_name: mediaFileName,
        duration_seconds: durationSeconds,
        size_bytes: media.length,
    };
};

const queueAdvancedProcessing = async (submissionId) => requestJson(
    `/api/admin/v2/submissions/${encodeURIComponent(submissionId)}/process-advanced`,
    { method: 'POST', token: adminToken, body: {} },
);

const fetchScopedMetrics = async (submissionIds) => requestJson(
    `/api/admin/v2/audio/metrics?submission_id=${encodeURIComponent(submissionIds.join(','))}`,
    { token: adminToken },
);

const pollMetricsUntil = async (submissionId, predicate, description) => {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const metrics = await fetchScopedMetrics([submissionId]);
        last = (metrics.cases || []).find((entry) => entry.submission_id === submissionId) || null;
        if (predicate(last)) return last;
        await sleep(pollIntervalMs);
    }
    throw new Error(`${submissionId}: timed out waiting for ${description}; last state ${JSON.stringify(last)}`);
};

const loginLocalUatAdmin = async () => {
    const password = String(process.env.SNITCH_DEMO_PASSWORD || '').trim();
    if (!password) throw new Error('Local UAT login requires SNITCH_DEMO_PASSWORD in server/.env');
    const demo = await requestJson('/api/auth/demo-accounts');
    const admin = (demo.accounts || []).find((account) => account.email === 'admin@snitch.local')
        || (demo.accounts || []).find((account) => account.role === 'admin');
    if (!admin?.email || !admin.currentTotpCode) {
        throw new Error('Local UAT admin account is unavailable; start the API with SNITCH_ENABLE_DEMO_ACCOUNTS=true');
    }
    const session = await requestJson('/api/auth/login', {
        method: 'POST',
        body: { email: admin.email, password, totpCode: admin.currentTotpCode },
    });
    if (!session.token || session.user?.isPlatformAdmin !== true) {
        throw new Error('Local UAT admin login did not yield a platform-admin session');
    }
    return session.token;
};

const resolveAdminToken = async () => {
    if (adminToken) return adminToken;
    if (pilotTarget === 'local-uat') {
        adminToken = await loginLocalUatAdmin();
        return adminToken;
    }
    throw new Error('FIXTURE_PILOT_ADMIN_TOKEN is required');
};

// This runs before an account is created or media is uploaded. It proves that
// the target exposes the protected pilot metrics endpoint (and therefore uses
// the direct PostgreSQL schema) while also recording the queue's current view.
const preflightTarget = async () => {
    const [pipeline, metrics] = await Promise.all([
        requestJson('/api/admin/v2/pipeline', { token: adminToken }),
        fetchScopedMetrics(['fixture-pilot-preflight']),
    ]);
    if (metrics.schemaVersion !== 'audio-operational-metrics-v1') {
        throw new Error('Target preflight returned an unexpected audio metrics schema');
    }
    return {
        checked_at: nowIso(),
        pipeline_mode: pipeline.pipeline_mode || pipeline.mode || null,
        metrics_scope: metrics.scope?.kind || null,
    };
};

const identityMatchesTruth = (identityTruth, row) => {
    if (!identityTruth) return null;
    const expectedTrack = identityTruth.value?.track || {};
    if (expectedTrack.isrc && row.isrc) {
        return String(expectedTrack.isrc).trim().toUpperCase() === String(row.isrc).trim().toUpperCase();
    }
    return normalizeText(expectedTrack.title) === normalizeText(row.title)
        && normalizeText(expectedTrack.artist) === normalizeText(row.artist);
};

const normalizePredictedEmitter = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    const aliases = {
        likely_pa_system: 'pa_system',
        likely_small_speaker: 'small_speaker',
        likely_television: 'television',
        likely_live_performer: 'live_performer',
        likely_personal_device: 'personal_device',
    };
    return aliases[normalized] || normalized || null;
};

const buildScorecard = ({ fixtures, run, runManifestSha256, metrics }) => {
    const groundTruthSnapshot = run.ground_truth_snapshot || null;
    const casesBySubmission = new Map((metrics.cases || []).map((row) => [row.submission_id, row]));
    const cases = run.cases.map((caseRun) => {
        const fixture = fixtures.find((item) => item.fixtureId === caseRun.fixture_id);
        const record = casesBySubmission.get(caseRun.submission_id) || null;
        const identityTruth = truthForCase(groundTruthSnapshot, caseRun.fixture_id, 'identity');
        const emitterTruth = truthForCase(groundTruthSnapshot, caseRun.fixture_id, 'acoustic_emitter');
        const contentOriginTruth = truthForCase(groundTruthSnapshot, caseRun.fixture_id, 'content_origin');
        const venueTruth = truthForCase(groundTruthSnapshot, caseRun.fixture_id, 'venue');
        const full = record?.processing_stage === 'full';
        const finalizedAt = record?.finalized_at || caseRun.finalized_at || null;
        const analystReadyAt = record?.analyst_ready_at || null;
        const latencyMs = finalizedAt && analystReadyAt
            ? Math.max(0, Date.parse(analystReadyAt) - Date.parse(finalizedAt))
            : null;
        const providerCostMicrousd = record?.provider_cost_microusd == null
            ? null
            : Number(record.provider_cost_microusd);
        return {
            fixture_id: caseRun.fixture_id,
            submission_id: caseRun.submission_id,
            report_id: record?.report_id || null,
            processing_stage: record?.processing_stage || null,
            pipeline_completed: full,
            finalized_at: finalizedAt,
            analyst_ready_at: analystReadyAt,
            time_to_analyst_ready_ms: latencyMs,
            provider_calls: Number(record?.provider_calls || 0),
            priced_provider_attempts: Number(record?.priced_provider_attempts || 0),
            unpriced_provider_attempts: Number(record?.unpriced_provider_attempts || 0),
            provider_cost_microusd: providerCostMicrousd,
            provider_cost_usd: providerCostMicrousd === null
                ? null
                : Number((providerCostMicrousd / 1_000_000).toFixed(6)),
            media_source: fixture?.mediaSource || caseRun.media_source || null,
            media_file_name: fixture?.mediaFileName || caseRun.media_file_name || null,
            duration_seconds: fixture?.durationSeconds ?? caseRun.duration_seconds ?? null,
            size_bytes: fixture?.mediaSizeBytes ?? caseRun.size_bytes ?? null,
            truth_dimensions_scored: [
                identityTruth && 'identity',
                emitterTruth && 'acoustic_emitter',
                contentOriginTruth && 'content_origin',
                venueTruth && 'venue',
            ].filter(Boolean),
            truth_records: Object.fromEntries([
                ['identity', identityTruth],
                ['acoustic_emitter', emitterTruth],
                ['content_origin', contentOriginTruth],
                ['venue', venueTruth],
            ].filter(([, value]) => value)),
            expected_music_status: identityTruth?.value?.music_status || null,
            expected_track: identityTruth?.value?.track || null,
            predicted_track: record ? { title: record.title, artist: record.artist, isrc: record.isrc } : null,
            identity_correct: record ? identityMatchesTruth(identityTruth, record) : null,
            predicted_source_class: record?.predicted_source_class || null,
            predicted_source_confidence: record?.predicted_source_confidence == null
                ? null
                : Number(record.predicted_source_confidence),
            expected_acoustic_emitter: emitterTruth?.value?.acoustic_emitter || null,
            acoustic_emitter_correct: emitterTruth && record?.predicted_source_class
                ? normalizePredictedEmitter(record.predicted_source_class)
                    === emitterTruth.value.acoustic_emitter
                : emitterTruth ? false : null,
            predicted_content_origin: record?.predicted_content_origin || null,
            expected_content_origin: contentOriginTruth?.value?.content_origin || null,
            content_origin_correct: contentOriginTruth && record?.predicted_content_origin
                ? normalizeText(record.predicted_content_origin)
                    === normalizeText(contentOriginTruth.value.content_origin)
                : contentOriginTruth ? false : null,
            source_correct: emitterTruth && contentOriginTruth
                && record?.predicted_source_class && record?.predicted_content_origin
                ? normalizePredictedEmitter(record.predicted_source_class)
                    === emitterTruth.value.acoustic_emitter
                    && normalizeText(record.predicted_content_origin)
                        === normalizeText(contentOriginTruth.value.content_origin)
                : emitterTruth && contentOriginTruth ? false : null,
            visual_model_version: record?.visual_model_version || null,
            resolved_venue_name: record?.resolved_venue_name || null,
            venue_resolution_status: record?.venue_resolution_status || null,
            expected_venue_id: venueTruth?.value?.venue_id || null,
            expected_venue_name: venueTruth?.value?.venue_name || null,
            blind_venue_input_withholding_applied: venueTruth
                ? shouldWithholdVenueInputs(groundTruthSnapshot, caseRun.fixture_id)
                : null,
            independent_venue_correct: venueTruth && record?.resolved_venue_name
                ? normalizeText(record.resolved_venue_name)
                    === normalizeText(venueTruth.value.venue_name)
                : venueTruth ? false : null,
            operations_actionable: record?.operations_actionable === true || record?.operations_actionable === 'true',
            analyst_status: record?.analyst_status || null,
            analyst_action_count: Number(record?.analyst_action_count || 0),
            changed_identity_selection_count: Number(record?.changed_identity_selection_count || 0),
            source_correction_count: Number(record?.source_correction_count || 0),
            analyst_minutes: null,
            analyst_minutes_status: 'not_measured: this requires an active-review timer, not audit timestamps',
        };
    });
    const completed = cases.filter((entry) => entry.pipeline_completed);
    const readyLatencies = completed.map((entry) => entry.time_to_analyst_ready_ms).filter(Number.isFinite);
    const identityLabels = cases.filter((entry) => entry.identity_correct !== null);
    const predictedIdentityLabels = identityLabels.filter((entry) => (
        entry.predicted_track?.title || entry.predicted_track?.artist || entry.predicted_track?.isrc
    ));
    const identityCorrect = identityLabels.filter((entry) => entry.identity_correct === true).length;
    const emitterLabels = cases.filter((entry) => entry.expected_acoustic_emitter);
    const emitterCorrect = emitterLabels.filter((entry) => entry.acoustic_emitter_correct).length;
    const contentOriginLabels = cases.filter((entry) => entry.expected_content_origin);
    const contentOriginCorrect = contentOriginLabels.filter((entry) => entry.content_origin_correct).length;
    const sourceLabels = cases.filter((entry) => entry.expected_acoustic_emitter && entry.expected_content_origin);
    const sourceCorrect = sourceLabels.filter((entry) => entry.source_correct).length;
    const venueLabels = cases.filter((entry) => entry.independent_venue_correct !== null);
    const venueMatches = venueLabels.filter((entry) => entry.independent_venue_correct).length;
    const identityCorrections = cases.reduce((sum, entry) => sum + entry.changed_identity_selection_count, 0);
    const actionable = completed.filter((entry) => entry.operations_actionable).length;
    const providerCalls = cases.reduce((sum, entry) => sum + entry.provider_calls, 0);
    const pricedProviderAttempts = cases.reduce((sum, entry) => sum + entry.priced_provider_attempts, 0);
    const unpricedProviderAttempts = cases.reduce((sum, entry) => sum + entry.unpriced_provider_attempts, 0);
    const providerCostInstrumented = providerCalls === pricedProviderAttempts && unpricedProviderAttempts === 0;
    const totalProviderCost = providerCostInstrumented
        ? cases.reduce((sum, entry) => sum + (entry.provider_cost_microusd || 0), 0)
        : null;
    return {
        schema_version: 'fixture-pilot-scorecard-v3',
        run_id: run.run_id,
        run_manifest_sha256: runManifestSha256,
        generated_at: nowIso(),
        ground_truth_contract: groundTruthSnapshot ? {
            status: groundTruthSnapshot.requested_dimensions?.length
                ? 'snapshotted_independent_truth'
                : 'not_measured_no_dimensions_requested',
            schema_version: groundTruthSnapshot.schema_version,
            manifest_id: groundTruthSnapshot.manifest_id,
            manifest_revision: groundTruthSnapshot.manifest_revision,
            manifest_sha256: groundTruthSnapshot.manifest_sha256,
            providers_under_test: groundTruthSnapshot.providers_under_test,
            requested_dimensions: groundTruthSnapshot.requested_dimensions,
            captured_at: groundTruthSnapshot.captured_at,
        } : {
            status: 'not_measured',
            reason: 'run artifact has no independent ground-truth snapshot',
        },
        definitions: {
            pipeline_completion_rate: 'full processing stage / selected fixtures',
            time_to_analyst_ready: 'processing_jobs.full_pipeline first finished_at - submission.finalized_at',
            provider_cost: 'billed cost, falling back to a positive estimated cost, for non-policy-blocked provider attempts; null when a provider call is unpriced (a configured zero means unknown, not free)',
            identity_precision: 'correct exact identities / returned identities within the verified independent identity cohort',
            identity_recall: 'exact identity match across only the independently labelled identity cohort',
            identity_coverage: 'returned identities / independently labelled identity cases',
            acoustic_emitter_accuracy: 'normalized pipeline emitter versus verified independent acoustic-emitter truth',
            content_origin_accuracy: 'pipeline content origin versus verified independent content-origin truth',
            source_accuracy: 'joint accuracy where both independent emitter and content-origin truth exist',
            independent_venue_accuracy: 'resolved venue versus verified venue truth after venue name, address, and place-provider ID were withheld from pipeline input',
            identity_correction_rate: 'human changes to the selected provider candidate; requires analyst action',
            actionable_case_rate: 'rights_actionability.operations_actionable among fully processed cases',
            analyst_minutes_per_case: 'not available until active review sessions are instrumented',
        },
        metrics: {
            selected_cases: cases.length,
            pipeline_completed_cases: completed.length,
            pipeline_completion_rate_percent: percent(completed.length, cases.length),
            analyst_ready_time_mean_ms: mean(readyLatencies),
            analyst_ready_time_median_ms: median(readyLatencies),
            provider_calls: providerCalls,
            priced_provider_attempts: pricedProviderAttempts,
            unpriced_provider_attempts: unpricedProviderAttempts,
            provider_cost_status: providerCostInstrumented ? 'instrumented' : 'not_instrumented',
            provider_cost_total_microusd: totalProviderCost,
            provider_cost_per_selected_case_microusd: totalProviderCost === null ? null : Math.round(totalProviderCost / cases.length),
            provider_cost_per_selected_case_usd: totalProviderCost === null ? null : Number((totalProviderCost / cases.length / 1_000_000).toFixed(6)),
            identity_precision_denominator: predictedIdentityLabels.length,
            identity_precision_percent: percent(identityCorrect, predictedIdentityLabels.length),
            identity_recall_denominator: identityLabels.length,
            identity_recall_percent: percent(identityCorrect, identityLabels.length),
            identity_coverage_denominator: identityLabels.length,
            identity_coverage_percent: percent(predictedIdentityLabels.length, identityLabels.length),
            acoustic_emitter_accuracy_denominator: emitterLabels.length,
            acoustic_emitter_accuracy_percent: percent(emitterCorrect, emitterLabels.length),
            content_origin_accuracy_denominator: contentOriginLabels.length,
            content_origin_accuracy_percent: percent(contentOriginCorrect, contentOriginLabels.length),
            source_accuracy_denominator: sourceLabels.length,
            source_accuracy_percent: percent(sourceCorrect, sourceLabels.length),
            independent_venue_accuracy_denominator: venueLabels.length,
            independent_venue_accuracy_percent: percent(venueMatches, venueLabels.length),
            identity_correction_count: identityCorrections,
            identity_correction_rate_percent: percent(
                cases.filter((entry) => entry.changed_identity_selection_count > 0).length,
                cases.filter((entry) => entry.analyst_action_count > 0).length,
            ),
            actionable_cases: actionable,
            actionable_case_rate_percent: percent(actionable, completed.length),
            analyst_minutes_per_case: null,
        },
        provider_telemetry: metrics,
        cases,
    };
};

const writeJson = async (filePath, value) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
};

const resolveRunPath = (runPath) => path.isAbsolute(runPath)
    ? runPath
    : path.resolve(repoRoot, runPath);

const loadRun = async (runPath) => JSON.parse(await fs.readFile(resolveRunPath(runPath), 'utf8'));

const scoreExistingRun = async (fixtures, runPath = args.scorecard) => {
    if (!runPath) return null;
    if (!baseUrl) throw new Error('--scorecard requires FIXTURE_PILOT_BASE');
    await resolveAdminToken();
    const resolvedRunPath = resolveRunPath(runPath);
    const runBytes = await fs.readFile(resolvedRunPath);
    const run = JSON.parse(runBytes.toString('utf8'));
    const metrics = await fetchScopedMetrics(run.cases.map((entry) => entry.submission_id));
    const scorecard = buildScorecard({
        fixtures: fixtures.fixtures,
        run,
        runManifestSha256: sha256(runBytes),
        metrics,
    });
    const preferredPath = path.join(path.dirname(resolvedRunPath), `${run.run_id}.scorecard.json`);
    let scorecardPath = preferredPath;
    try {
        await fs.access(preferredPath);
        scorecardPath = path.join(
            path.dirname(resolvedRunPath),
            `${run.run_id}.scorecard.rescore-${new Date().toISOString().replace(/[:.]/g, '-')}.json`,
        );
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
    }
    await writeJson(scorecardPath, scorecard);
    console.log(`Scorecard written to ${scorecardPath}`);
    console.log(JSON.stringify(scorecard.metrics, null, 2));
    return scorecard;
};

const main = async () => {
    const fixtureSet = await readFixtureSet();
    const independentTruth = await readIndependentGroundTruth(
        fixtureSet.fixtures.map((fixture) => fixture.fixtureId),
    );
    console.log(`Validated ${fixtureSet.fixtures.length} fixture(s) for run ${runId}.`);
    console.log(`Cohort: ${fixtureSet.fixtures.map((entry) => entry.fixtureId).join(', ')}`);
    console.log(`Durations: ${fixtureSet.fixtures.map((entry) => `${entry.fixtureId}=${entry.durationSeconds.toFixed(3)}s`).join(', ')}`);
    console.log(`Independent truth dimensions: ${truthDimensions.join(', ') || 'none (accuracy not measured)'}`);
    if (independentTruth.snapshot) {
        console.log(`Truth manifest: ${independentTruth.snapshot.manifest_id} revision ${independentTruth.snapshot.manifest_revision} (${independentTruth.snapshot.manifest_sha256})`);
    }
    if (args.scorecard) {
        await scoreExistingRun(fixtureSet);
        return;
    }
    if (!executionRequested) {
        console.log('Dry run only. Use --execute with the explicit target environment guards to submit media.');
        return;
    }

    assertExecutionSafety();
    await resolveAdminToken();
    const preflight = await preflightTarget();
    console.log(`${pilotTarget} preflight passed (pipeline: ${preflight.pipeline_mode || 'unreported'}).`);
    const identity = await createPilotIdentity();
    const runPath = args.resume
        ? resolveRunPath(args.resume)
        : path.join(outputDirectory, `${runId}.json`);
    const run = args.resume ? await loadRun(runPath) : {
        schema_version: 'fixture-pilot-run-v2',
        run_id: runId,
        started_at: nowIso(),
        target: pilotTarget,
        base_url: baseUrl,
        preflight,
        cohort_contract: truthDimensions.length ? 'independent-per-dimension-ground-truth-v1' : 'unscored-fixture-v1',
        ground_truth_snapshot: independentTruth.snapshot,
        media_source: originalSourceDirectory ? 'original' : 'fixture_transcode',
        allow_variable_duration: allowVariableDuration,
        fixture_index_sha256: sha256(await fs.readFile(path.join(fixtureDirectory, 'index.json'))),
        cases: [],
    };
    if (!Array.isArray(run.cases)) throw new Error('Run manifest cases must be an array');
    if (args.resume && run.cases.length && requireIndependentGroundTruth && !run.ground_truth_snapshot) {
        throw new Error('Refusing to attach post-hoc truth to a resumed historical run; start a new run ID');
    }
    if (args.resume && !run.cases.length && !run.ground_truth_snapshot) {
        run.ground_truth_snapshot = independentTruth.snapshot;
    }
    if (args.resume && run.ground_truth_snapshot && independentTruth.snapshot
        && run.ground_truth_snapshot.manifest_sha256 !== independentTruth.snapshot.manifest_sha256) {
        console.warn('Resume uses the truth snapshot already embedded in the run; current manifest changes are ignored.');
    }
    run.target = pilotTarget;
    run.base_url = baseUrl;
    run.preflight = preflight;
    run.cohort_contract = run.ground_truth_snapshot
        ? 'independent-per-dimension-ground-truth-v1'
        : 'unscored-fixture-v1';
    run.media_source = originalSourceDirectory ? 'original' : 'fixture_transcode';
    run.allow_variable_duration = allowVariableDuration;
    await writeJson(runPath, run);

    for (const fixture of fixtureSet.fixtures) {
        const previous = run.cases.find((caseRun) => caseRun.fixture_id === fixture.fixtureId && caseRun.finalized_at);
        if (previous) {
            console.log(`Keeping previously finalized ${fixture.fixtureId} as ${previous.submission_id}`);
            continue;
        }
        process.stdout.write(`Submitting ${fixture.fixtureId}... `);
        try {
            const caseRun = await uploadFixture({
                fixture,
                identity,
                groundTruthSnapshot: run.ground_truth_snapshot,
            });
            run.cases = run.cases.filter((caseRun) => caseRun.fixture_id !== fixture.fixtureId);
            run.cases.push(caseRun);
            await writeJson(runPath, run);
            console.log(`accepted as ${caseRun.submission_id}`);
        } catch (error) {
            run.last_error = { fixture_id: fixture.fixtureId, at: nowIso(), message: error.message };
            await writeJson(runPath, run);
            throw error;
        }
    }
    run.submitted_at = nowIso();
    await writeJson(runPath, run);

    console.log('Waiting for quick identification before requesting the advanced pass...');
    for (const caseRun of run.cases) {
        const status = await pollMetricsUntil(caseRun.submission_id, (status) => (
            status?.processing_stage === 'quick_id'
            || status?.processing_stage === 'full'
            || ['identified', 'needs_advanced', 'failed'].includes(status?.submission_status)
        ), 'quick identification');
        // A previous interrupted runner may already have triggered the
        // advanced job. Never request it twice: it can incur provider cost.
        if (!status?.analyst_ready_at
            && status?.processing_stage !== 'full'
            && status?.submission_status !== 'failed') {
            await queueAdvancedProcessing(caseRun.submission_id);
        }
    }

    console.log('Waiting for advanced processing to become analyst-ready...');
    for (const caseRun of run.cases) {
        const status = await pollMetricsUntil(caseRun.submission_id, (current) => (
            Boolean(current?.analyst_ready_at)
            || current?.processing_stage === 'full'
            || current?.submission_status === 'failed'
        ), 'advanced processing');
        caseRun.final_status = status.submission_status || null;
        caseRun.final_processing_stage = status.processing_stage || null;
        await writeJson(runPath, run);
        console.log(`${caseRun.fixture_id}: ${caseRun.final_processing_stage || caseRun.final_status}`);
    }
    run.completed_at = nowIso();
    await writeJson(runPath, run);
    await scoreExistingRun(fixtureSet, runPath);
};

main().catch((error) => {
    console.error(`Fixture pilot failed: ${error.message}`);
    process.exitCode = 1;
});
