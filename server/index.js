import express from 'express';
import cors from 'cors';
import multer from 'multer';
import dotenv from 'dotenv';
import crypto from 'crypto';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import Groq from 'groq-sdk';
import { requireMobileAuth } from './mobileAuth.js';
import {
    MEDIA_DIR,
    buildAssetUrl,
    createReference,
    hashIp,
    mutatePlatformData,
    readPlatformData,
    saveAssetFromFile,
    stableHash,
} from './platformStore.js';
import {
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    normalizeSourceClassifierMode,
} from './sourceAnalysis.js';
import {
    normalizeDeclaredContext,
} from './captureContext.js';
import {
    mirrorMobileUser,
    upsertDeviceInstall as prodUpsertDeviceInstall,
    upsertCaptureSession as prodUpsertCaptureSession,
    upsertVenue as prodUpsertVenue,
    insertSubmission as prodInsertSubmission,
    insertRadioObservations as prodInsertRadioObservations,
    insertAsset as prodInsertAsset,
    findSubmission as prodFindSubmission,
    findCaptureSession as prodFindCaptureSession,
    findDeviceInstall as prodFindDeviceInstall,
    recordDeviceKeyEnrollment as prodRecordDeviceKeyEnrollment,
    findDeviceKeys as prodFindDeviceKeys,
    findActiveUserSim as prodFindActiveUserSim,
    keyFingerprint as prodKeyFingerprint,
    findSigningKeyForSession as prodFindSigningKeyForSession,
    createEnrollmentChallenge as prodCreateEnrollmentChallenge,
} from './productionStore.js';
import { assertOtpVerifierSafe } from './otpVerifier.js';
import { buildMobileSignedFinalizePayload } from './signedPayloadContract.js';
import { getStoreDriver, startPgKeepWarm } from './db.js';
import {
    pipelineMode,
    startPipelineWorker,
} from './jobQueue.js';
import { asyncRoute } from './lib/asyncRoute.js';
import {
    MAX_UPLOAD_BYTES,
    config,
    ffmpegPath,
    CAPTURE_POLICY,
    CLOCK_SKEW_TOLERANCE_MS,
    AI_TIMEOUT_MS,
    allowedOrigins,
    isAllowedOrigin,
} from './config.js';
import {
    analyzeGpsTrack,
    namesLikelyMatch,
    buildGeoBucket,
    toLatLonPoint,
    summarizeVenueDistances,
} from './lib/geo.js';
import {
    summarizeSourceAnalysisSignals,
} from './lib/aiPrompts.js';
import {
    PROVIDER_KEYS,
    normalizeVenueProvider,
    getAvailableVenueProviders,
    getVenueProviderLabel,
} from './lib/venueProviders.js';
import { clientActivityLogger } from './middleware/clientActivity.js';
import { verifyInstallSignature } from './services/installSignature.js';
import { runBootGuards } from './boot.js';
import { generateForensicReport } from './services/aiAssessments.js';
import { resolveSongIdentity } from './services/audioIdentity.js';
// Pipeline closure now lives in ./pipeline/index.js (Phase F.2). index → pipeline
// is one-directional (pipeline must never import back). Routes call the queue
// dispatchers + job entrypoints; the rescore path reuses the shared context
// builders. See docs/backend-modularization-plan.md.
import {
    runQuickIdJob,
    runAdvancedJob,
    queueQuickIdentify,
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
} from './pipeline/index.js';
import healthRouter from './routes/health.js';
import pythonProxyRouter from './routes/pythonProxy.js';
import userRouter from './routes/user.js';
import mobileAuthRouter from './routes/mobileAuth.js';
import mobileIdentityRouter from './routes/mobileIdentity.js';
import portalRouter from './routes/portal.js';
import adminRouter from './routes/admin.js';
import authorityPrototypeRouter from './routes/authorityPrototype.js';
import { buildMobileSubmissionSummary } from './services/mobileSummary.js';
import { upload } from './lib/uploads.js';
import { maskPhone } from './lib/phoneMask.js';
import { pickFirstDefined } from './lib/pickFirstDefined.js';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const currentModuleFile = fileURLToPath(import.meta.url);

// Load environment variables explicitly from server/.env first, then root .env as fallback.
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

const app = express();
app.set('trust proxy', true);

// Resilience guard. Node's default is to CRASH the process on an unhandled
// promise rejection. Since the read path can now throw on a Postgres blip
// (SNITCH_STORE_DRIVER=pg reads are fail-closed — see pgRead.js), a transient
// Neon hiccup reaching an un-asyncRoute-wrapped async handler would otherwise
// take the whole server down (observed live: a Neon connect-timeout in the
// /api/authority-prototype/cases read crashed the process). Keep the process
// alive and log loudly — fail-closed must mean "500 that request", never
// "outage for everyone". This also covers background timers and the pg-boss
// error path, which no route wrapper can reach.
process.on('unhandledRejection', (reason) => {
    console.error('[unhandledRejection] kept process alive:', reason?.stack || reason?.message || reason);
});

// Express 4 does not catch async handler rejections — an unawaited throw
// becomes an unhandledRejection. Wrap async handlers so a storage/read failure
// (e.g. fail-closed pg read or mirror write) is a clean 500 for that request
// rather than a dangling connection. Defined here so every route below — the
// mobile read cluster included — can use it. The process guard above is the
// backstop for any route that isn't wrapped.
// Test-only fault-injection route: proves the resilience guard + asyncRoute
// turn a throwing read into a 500 + a live process (never a crash). Never
// registered in production or by default. See scripts/verify-read-resilience.mjs.
if (process.env.ENABLE_THROW_TEST === '1') {
    app.get('/__throwtest', asyncRoute(async () => { throw new Error('boom (wrapped)'); }));
    app.get('/__throwtest-raw', async () => { throw new Error('boom (unwrapped — guard must keep process alive)'); });
}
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

app.use(clientActivityLogger);
const isMainModule = process.argv[1] ? path.resolve(process.argv[1]) === currentModuleFile : false;

// Fail-closed boot guards (prod-secret + pg store-driver) — see boot.js.
// Runs on import so the worker (which imports index.js) gets them too; keep-warm
// and assertOtpVerifierSafe stay in the isMainModule listen block below.
await runBootGuards();
// Enable CORS for frontend
app.use(cors({
    origin(origin, callback) {
        if (isAllowedOrigin(origin)) {
            callback(null, true);
            return;
        }

        callback(new Error(`Origin ${origin} is not allowed by CORS`));
    }
}));

app.use(express.json());

const swaggerOptions = {
    definition: {
        openapi: '3.0.0',
        info: {
            title: 'Snitch API',
            version: '1.0.0',
            description: 'Backend server API documentation',
        },
    },
    apis: [currentModuleFile, path.join(serverDir, 'routes', '*.js')], // JSDoc blocks in this file + routes/*.js
};
const swaggerSpecs = swaggerJsdoc(swaggerOptions);
app.use('/api-docs', swaggerUi.serve, swaggerUi.setup(swaggerSpecs));

if (isMainModule) {
    console.log('🔐 ACRCloud Configuration:');
    console.log('Host:', config.host);
    console.log('Access Key:', config.access_key ? 'configured' : 'MISSING');
    console.log('Access Secret:', config.access_secret ? 'configured' : 'MISSING');
}

app.use('/media', express.static(MEDIA_DIR));

// Health check endpoints (/health, /api/health) — see routes/health.js
app.use(healthRouter);

// Python AI proxy endpoints (/python/health, /python/api/isolate,
// /python/separated/:jobId/:fileName) — see routes/pythonProxy.js.
app.use(pythonProxyRouter);

// Song identification endpoint
app.post('/api/identify', upload.single('audio'), async (req, res) => {
    try {
        if (!req.file) {
            return res.status(400).json({ error: 'No audio file provided' });
        }

        console.log('Received audio file:', req.file.originalname, 'Size:', req.file.size);

        const resolved = await resolveSongIdentity(req.file.buffer, {
            filename: req.file.originalname,
            contentType: req.file.mimetype
        });

        if (!resolved.ok) {
            return res.status(resolved.statusCode).json({
                error: resolved.error,
                details: resolved.details,
                code: resolved.code
            });
        }

        res.json(resolved.data);

    } catch (error) {
        console.error('Error identifying song:', error);
        res.status(500).json({
            error: 'Failed to identify song',
            details: error.message
        });
    }
});

// Lyrics-based identification endpoint (fallback)
app.post('/api/identify-lyrics', async (req, res) => {
    try {
        const { lyrics } = req.body;

        if (!lyrics || lyrics.trim().length < 5) {
            return res.status(400).json({ error: 'Lyrics text is too short or missing' });
        }

        console.log('Received lyrics search request:', lyrics.substring(0, 50) + '...');

        // Simple keyword matching (in production, use Genius API)
        const mockSongDatabase = [
            { keywords: ['shape', 'you', 'mesmerize'], title: 'Shape of You', artist: 'Ed Sheeran', label: 'Atlantic Records', album: '÷ (Divide)' },
            { keywords: ['blinding', 'lights', 'vegas'], title: 'Blinding Lights', artist: 'The Weeknd', label: 'Republic Records', album: 'After Hours' },
            { keywords: ['levitating', 'moonlight'], title: 'Levitating', artist: 'Dua Lipa', label: 'Warner Records', album: 'Future Nostalgia' },
            { keywords: ['never', 'gonna', 'give'], title: 'Never Gonna Give You Up', artist: 'Rick Astley', label: 'RCA Records', album: 'Whenever You Need Somebody' }
        ];

        const lyricsLower = lyrics.toLowerCase();
        let bestMatch = null;
        let maxScore = 0;

        for (const song of mockSongDatabase) {
            let score = 0;
            for (const keyword of song.keywords) {
                if (lyricsLower.includes(keyword)) score++;
            }
            if (score > maxScore) {
                maxScore = score;
                bestMatch = song;
            }
        }

        if (!bestMatch || maxScore === 0) {
            return res.status(404).json({ error: 'No song found matching those lyrics' });
        }

        const mockPros = ["ASCAP", "BMI", "SESAC", "GMR"];
        const rightsOrg = mockPros[Math.floor(Math.random() * mockPros.length)];
        const response = {
            title: bestMatch.title,
            artist: bestMatch.artist,
            label: bestMatch.label,
            rights_org: rightsOrg,
            rights_text: rightsOrg,
            pro: rightsOrg,
            album: bestMatch.album,
            cover: null
        };

        console.log('Lyrics match:', response.title, 'by', response.artist);
        res.json(response);

    } catch (error) {
        console.error('Error in lyrics search:', error);
        res.status(500).json({ error: 'Lyrics search failed', details: error.message });
    }
});
// Nearby Venues Proxy
app.get('/api/nearby-venues', async (req, res) => {
    try {
        const { ll, hacc, altitude } = req.query;
        const availableProviders = getAvailableVenueProviders();

        if (!ll) {
            return res.status(400).json({ error: 'Latitude and longitude are required (ll=lat,lon)' });
        }

        if (!availableProviders.length) {
            return res.status(503).json({ error: 'No venue lookup providers are configured on the server' });
        }

        // Google Maps is the primary venue provider. Foursquare is kept only as
        // a secondary fallback — it never breaks the request: if the primary
        // provider errors or returns nothing, we try the next available one.
        // Ordered try-list: Google first (when configured), then the rest.
        const orderedProviders = [];
        if (availableProviders.includes(PROVIDER_KEYS.googleMaps)) {
            orderedProviders.push(PROVIDER_KEYS.googleMaps);
        }
        for (const candidate of availableProviders) {
            if (!orderedProviders.includes(candidate)) orderedProviders.push(candidate);
        }

        const fetchByProvider = (key) => (key === PROVIDER_KEYS.googleMaps
            ? findGoogleNearbyVenues({ ll, hacc })
            : findFoursquareNearbyVenues({ ll, hacc, altitude }));

        let suggestions = [];
        let usedProvider = orderedProviders[0];
        for (const candidate of orderedProviders) {
            try {
                const result = await fetchByProvider(candidate);
                usedProvider = candidate;
                if (result && result.length) {
                    suggestions = result;
                    break;
                }
            } catch (providerError) {
                console.error(`Nearby venue lookup via ${candidate} failed:`, providerError.message);
                // fall through to the next provider rather than failing the request
            }
        }

        res.json({
            provider: usedProvider,
            providerLabel: getVenueProviderLabel(usedProvider),
            availableProviders,
            bestMatch: suggestions[0]?.name || null,
            suggestions
        });
    } catch (error) {
        console.error('Nearby venue lookup error:', error);
        res.status(error.status || 500).json({ error: error.message || 'Failed to fetch venues' });
    }
});

app.post('/api/forensic-report', upload.fields([{ name: 'audio', maxCount: 1 }]), async (req, res) => {
    try {
        if (!config.groq_key) {
            return res.status(503).json({ error: 'AI API key is not configured on the server' });
        }

        const audioFile = req.files?.audio?.[0];
        if (!audioFile) {
            return res.status(400).json({ error: 'No audio snippet provided' });
        }

        const report = await generateForensicReport({
            frameDataUrl: req.body.frame_data_url,
            mode: req.body.mode || 'detail',
            peakTime: Number(req.body.peak_time || 0)
        });

        res.json({ report });
    } catch (error) {
        console.error('Forensic report error:', error);
        res.status(500).json({ error: 'Failed to generate forensic report', details: error.message });
    }
});

app.post('/api/extract-audio', upload.single('video'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No video file uploaded' });
    }

    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-audio-'));
    const inputPath = path.join(tempDir, 'input' + path.extname(req.file.originalname));
    const outputPath = path.join(tempDir, 'output.wav');

    try {
        // Write uploaded file to temp location
        await fs.writeFile(inputPath, req.file.buffer);

        // Extract audio using FFmpeg
        await new Promise((resolve, reject) => {
            const ffmpeg = spawn(ffmpegPath, [
                '-i', inputPath,
                '-vn', // No video
                '-acodec', 'pcm_s16le', // PCM 16-bit
                '-ar', '44100', // Sample rate
                '-ac', '2', // Stereo
                '-f', 'wav', // WAV format
                outputPath
            ]);

            ffmpeg.stderr.on('data', (data) => {
                // FFmpeg outputs progress to stderr
                console.log(`FFmpeg: ${data.toString().trim()}`);
            });

            ffmpeg.on('close', (code) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg exited with code ${code}`));
                }
            });

            ffmpeg.on('error', reject);
        });

        // Read the extracted WAV file
        const wavBuffer = await fs.readFile(outputPath);

        // Clean up temp files
        await fs.unlink(inputPath);
        await fs.unlink(outputPath);
        await fs.rmdir(tempDir);

        // Return WAV binary
        res.set('Content-Type', 'audio/wav');
        res.set('Content-Length', wavBuffer.length);
        res.send(wavBuffer);

    } catch (error) {
        console.error('Audio extraction error:', error);

        // Clean up on error
        try {
            await fs.unlink(inputPath).catch(() => { });
            await fs.unlink(outputPath).catch(() => { });
            await fs.rmdir(tempDir).catch(() => { });
        } catch (cleanupError) {
            console.warn('Temp cleanup failed:', cleanupError.message);
        }

        res.status(500).json({ error: 'Failed to extract audio', details: error.message });
    }
});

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

// Portal auth (/api/auth/*) + dashboard/reports/venues/case-packets/cases —
// see routes/portal.js.
app.use(portalRouter);

// Mobile auth (signup/login/complete-setup/me) — see routes/mobileAuth.js.
app.use(mobileAuthRouter);

// Mobile user reads (/api/user/profile, /trust, /rewards, /submissions) —
// see routes/user.js.
app.use(userRouter);

// (asyncRoute is defined near app creation so every route can use it.)

app.post('/api/mobile/capture/install', requireMobileAuth, asyncRoute(async (req, res) => {
    const payload = req.body || {};
    const device_model = pickFirstDefined(payload.device_model, payload.deviceModel);
    const os_version = pickFirstDefined(payload.os_version, payload.osVersion);
    const app_version = pickFirstDefined(payload.app_version, payload.appVersion);
    const public_key = pickFirstDefined(payload.public_key, payload.publicKey);
    const now = new Date().toISOString();
    const nextDeviceKeyId = crypto.randomUUID();

    const { install, keyEnrollment, challenge, phoneSim } = await mutatePlatformData((data) => {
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

// Approve a pending device-key rotation (see the write-once policy at the
// install endpoint). Platform-admin only; append-only identity_events records
// who approved what. The previously active key is retired, never deleted —
// historical signatures must remain verifiable against it.
// Admin: device-key visibility/CSV imports/rewards/pipeline v2/rescore/health —
// see routes/admin.js.
app.use(adminRouter);

// Mobile identity — OTP re-enrollment + signup phone verification
// (/api/mobile/identity/*). See routes/mobileIdentity.js.
app.use(mobileIdentityRouter);

app.post('/api/mobile/capture/session', requireMobileAuth, asyncRoute(async (req, res) => {
    const payload = req.body || {};
    const install_id = pickFirstDefined(payload.install_id, payload.installId);
    const location_lat = pickFirstDefined(payload.location_lat, payload.locationLat);
    const location_lng = pickFirstDefined(payload.location_lng, payload.locationLng);
    const data = await readPlatformData();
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
    const geoStart = location_lat != null && location_lng != null
        ? { lat: Number(location_lat), lng: Number(location_lng), capturedAt: now.toISOString() }
        : null;
    const session = await mutatePlatformData((draft) => {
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
            geolocation_start: geoStart,
            status: 'session_created',
        });
    });

    res.json({
        session_id: session.id,
        session_nonce: session.session_nonce,
        server_time: session.issued_server_time,
        expires_at: new Date(now.getTime() + 10 * 60 * 1000).toISOString(),
    });
}));

app.post('/api/mobile/capture/session/:id/start', requireMobileAuth, asyncRoute(async (req, res) => {
    const sessionId = req.params.id;
    const result = await mutatePlatformData((data) => {
        const session = prodFindCaptureSession(data, sessionId);
        if (!session || session.mobile_user_id !== req.mobileUser.id) {
            throw new Error('Session not found');
        }

        session.status = 'recording_started';
        session.start_server_time = new Date().toISOString();
        return session;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({ status: 'recording', session_id: sessionId });
}));

const numOrNull = (value) => {
    const n = Number(value);
    return Number.isFinite(n) ? n : null;
};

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

app.post('/api/mobile/v2/capture/submissions', requireMobileAuth, asyncRoute(async (req, res) => {
    const body = req.body || {};
    const p = (snake, camel) => pickFirstDefined(body[snake], body[camel]);
    const sessionId = p('session_id', 'sessionId');
    const installId = p('install_id', 'installId');
    const rawCaptureMode = p('capture_mode', 'captureMode');
    const captureMode = rawCaptureMode == null || rawCaptureMode === '' ? 'standard' : String(rawCaptureMode);
    if (!CAPTURE_POLICY.acceptedCaptureModes.includes(captureMode)) {
        return res.status(400).json({ error: 'capture_mode must be standard or discreet' });
    }

    const data = await readPlatformData();
    const prodSession = prodFindCaptureSession(data, sessionId);
    const prodInstall = prodFindDeviceInstall(data, installId);
    if (!prodSession || prodSession.mobile_user_id !== req.mobileUser.id
        || !prodInstall || prodInstall.mobile_user_id !== req.mobileUser.id) {
        return res.status(404).json({ error: 'Submission context is invalid' });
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

    const submission = await mutatePlatformData((draft) => {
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
            status: 'stored',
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
            media_sha256: p('media_hash', 'mediaHash') || null,
            duration_seconds: numOrNull(p('duration_seconds', 'durationSeconds')) ?? 0,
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

        return submissionRow;
    });

    res.json({
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.created_at,
    });
}));

app.post('/api/mobile/v2/capture/submissions/:id/upload', requireMobileAuth, videoUploadMiddleware, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    if (!req.file) {
        return res.status(400).json({ error: 'Video file is required' });
    }
    // Size cap is enforced by videoUpload's multer limits (400 before we get
    // here); the temp file on disk must be cleaned up on every reject path.
    const discardTempFile = () => fs.unlink(req.file.path).catch(() => {});

    const data = await readPlatformData();
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        await discardTempFile();
        return res.status(404).json({ error: 'Submission not found' });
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

    // Moves the multer temp file into the asset store — the video bytes never
    // sit in this process's heap.
    const asset = await saveAssetFromFile({
        sourcePath: req.file.path,
        fileName: req.file.originalname || submission.file_name || `${submission.reference}.mp4`,
        mimeType: acceptedMimeType,
        kind: 'raw-video',
        metadata: { submissionId, source: 'snitchv1_v2_capture' },
    });

    const result = await attachRawVideoAsset({ submissionId, mobileUserId: req.mobileUser.id, asset, acceptedMimeType });
    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({
        status: 'uploaded',
        submission_id: submissionId,
        asset_id: result.asset.id,
        asset_url: buildAssetUrl(req, { relativePath: result.asset.object_key }),
    });
}));

// Shared by the single-POST multipart route above and the chunked `complete`
// route below: registers the stored raw-video asset on the production
// submission row and flips it to 'uploaded'.
const attachRawVideoAsset = ({ submissionId, mobileUserId, asset, acceptedMimeType }) => mutatePlatformData((draft) => {
    const row = prodFindSubmission(draft, submissionId, mobileUserId);
    if (!row) {
        throw new Error('Submission not found');
    }
    const assetRow = prodInsertAsset(draft, {
        kind: 'raw-video',
        storage_provider: 'local',
        bucket: null,
        object_key: asset.relativePath,
        file_name: asset.fileName,
        mime_type: acceptedMimeType,
        size_bytes: asset.sizeBytes,
        sha256: row.media_sha256 || null,
        metadata: { submission_id: submissionId },
    });
    row.raw_video_asset_id = assetRow.id;
    row.mime_type = acceptedMimeType;
    row.file_name = asset.fileName;
    row.file_size = asset.sizeBytes;
    row.status = 'uploaded';
    row.updated_at = new Date().toISOString();
    return { submission: row, asset: assetRow };
}).catch((error) => ({ error }));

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
const CHUNK_UPLOAD_DIR = path.join(MEDIA_DIR, '..', 'tmp-uploads');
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

app.put('/api/mobile/v2/capture/submissions/:id/upload/chunks/:index', requireMobileAuth, chunkRawBody, asyncRoute(async (req, res) => {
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

    const data = await readPlatformData();
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    if (submission.raw_video_asset_id) {
        return res.status(409).json({ error: 'already_uploaded' });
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

app.get('/api/mobile/v2/capture/submissions/:id/upload/chunks', requireMobileAuth, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    const data = await readPlatformData();
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    res.json({
        uploaded: Boolean(submission.raw_video_asset_id),
        received: await listReceivedChunks(submissionId),
    });
}));

app.post('/api/mobile/v2/capture/submissions/:id/upload/complete', requireMobileAuth, asyncRoute(async (req, res) => {
    const submissionId = req.params.id;
    const totalChunks = Number(pickFirstDefined(req.body?.total_chunks, req.body?.totalChunks));
    if (!Number.isInteger(totalChunks) || totalChunks < 1 || totalChunks > CHUNK_MAX_COUNT) {
        return res.status(400).json({ error: `total_chunks must be an integer in [1, ${CHUNK_MAX_COUNT}]` });
    }

    const data = await readPlatformData();
    const submission = prodFindSubmission(data, submissionId, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }
    if (submission.raw_video_asset_id) {
        // Client crashed after a successful complete and retried — that's a
        // success from its point of view, not a conflict.
        return res.json({ status: 'uploaded', submission_id: submissionId, already: true });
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
    if (submission.media_sha256 && assembledHash !== submission.media_sha256) {
        await fs.rm(assembledPath, { force: true });
        return res.status(400).json({
            error: 'hash_mismatch',
            detail: 'Assembled bytes do not match the hash committed at createSubmission — re-upload from scratch.',
        });
    }

    const asset = await saveAssetFromFile({
        sourcePath: assembledPath,
        fileName,
        mimeType: acceptedMimeType,
        kind: 'raw-video',
        metadata: { submissionId, source: 'snitchv1_v2_capture_chunked', chunks: totalChunks },
    });
    const result = await attachRawVideoAsset({ submissionId, mobileUserId: req.mobileUser.id, asset, acceptedMimeType });
    if (result.error) {
        return res.status(404).json({ error: result.error.message });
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

app.post('/api/mobile/v2/capture/submissions/:id/finalize', requireMobileAuth, async (req, res) => {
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
        for (const key of ['hash_ms', 'create_ms', 'upload_ms', 'file_size']) {
            const value = Number(raw[key]);
            if (Number.isFinite(value) && value >= 0) sanitized[key] = Math.round(value);
        }
        return Object.keys(sanitized).length ? sanitized : null;
    })();

    const result = await mutatePlatformData(async (draft) => {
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
        if (!session?.session_nonce || signedPayload.sessionNonce !== session.session_nonce) {
            throw new Error('Capture session nonce mismatch');
        }
        if (signedPayload.sessionId !== submission.capture_session_id || signedPayload.installId !== submission.install_id) {
            throw new Error('Signed payload does not match submission');
        }
        const committedHash = media_hash || submission.media_sha256 || null;
        if (signedPayload.mediaSha256 !== committedHash) {
            throw new Error('Signed media hash does not match finalize hash');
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
        const valid = await verifyInstallSignature({
            publicKey: signingKey.public_key,
            payload: buildMobileSignedFinalizePayload(signedPayload),
            signature,
        });
        if (!valid) {
            throw new Error('Invalid finalize signature');
        }
        // Pin the exact key that verified, so re-verification (CRM, §63 pack)
        // uses it forever instead of "whatever is active now".
        submission.signing_device_key_id = signingKey.id;
        submission.signing_public_key_fp = prodKeyFingerprint(signingKey.public_key);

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
        if (Array.isArray(rawGpsTrack) && rawGpsTrack.length >= 2 && signedPayload.gpsTrackSha256) {
            const canonical = rawGpsTrack
                .map((p) => `${p.capturedAt}|${Number(p.lat).toFixed(8)}|${Number(p.lng ?? p.lon).toFixed(8)}`)
                .join('\n');
            const expectedHash = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
            if (expectedHash !== signedPayload.gpsTrackSha256) {
                throw new Error('GPS track hash does not match signed payload');
            }
        }

        // Venue commitment: if a venue was locked before capture (non-null in signed payload),
        // the submitted venue must match exactly — post-capture venue switching is rejected.
        if (signedPayload.selectedVenuePlaceProviderId) {
            const submittedVenueId = submission.selected_venue_context?.place_provider_id ?? null;
            if (submittedVenueId !== signedPayload.selectedVenuePlaceProviderId) {
                throw new Error('Venue commitment mismatch: submitted venue does not match pre-capture commitment');
            }
        }

        submission.media_sha256 = media_hash || submission.media_sha256 || null;
        submission.has_valid_signature = true;
        submission.signature_status = 'signed_and_verified';
        submission.payload_signature = true;
        submission.signature_verified_at = new Date().toISOString();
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
        if (clientTimings) {
            submission.client_timings = clientTimings;
        }
        submission.status = 'stored';
        submission.updated_at = new Date().toISOString();
        return submission;
    }).catch((error) => ({ error }));

    if (result.error) {
        const message = result.error.message || 'Finalize failed';
        const status = /not found/i.test(message) ? 404 : 400;
        return res.status(status).json({ error: message });
    }

    // Latency baseline: one greppable line per finalized capture.
    if (clientTimings) {
        console.log(`[latency] ${result.reference} hash=${clientTimings.hash_ms ?? '-'}ms create=${clientTimings.create_ms ?? '-'}ms upload=${clientTimings.upload_ms ?? '-'}ms size=${clientTimings.file_size ?? '-'}B`);
    }

    // Phase 1 only: a single quick ACRCloud pass so the snitcher gets the track +
    // ownership fast. The heavy pass (Demucs/source/visual/reconciliation) is
    // deferred to Phase 2, triggered later/manually.
    queueQuickIdentify(result.id);

    res.json({
        submission_id: result.id,
        reference_id: result.reference,
        status: result.status,
        has_valid_signature: result.has_valid_signature,
    });
});

app.get('/api/mobile/v2/capture/submissions/:id/status', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    const submission = prodFindSubmission(data, req.params.id, req.mobileUser.id);
    if (!submission) {
        return res.status(404).json({ error: 'Submission not found' });
    }

    // Surface the quick-ID result so the snitcher sees the track + ownership.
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
        match_score: report.matched_track_confidence,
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
        clockSkewToleranceMs: CLOCK_SKEW_TOLERANCE_MS
    };
};

app.get('/api/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

app.post('/api/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

app.get('/api/mobile/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

app.post('/api/mobile/capture/time', async (req, res) => {
    res.json(buildTimeSyncPayload());
});

// AuthorityPrototype (case list/stage/process-advanced/re-evaluate/resolve-field)
// — see routes/authorityPrototype.js. Unauthenticated by design.
app.use(authorityPrototypeRouter);

// Backfill ISRC + MusicBrainz ID for existing reports that were written before the
// isrc/musicbrainz_id schema fields existed. Runs MusicBrainz lookups for every
// production report where isrc is null/undefined and a title+artist is known.
const PORT = process.env.PORT || 3001;

if (isMainModule) {
    // Sweep abandoned chunk-upload dirs (captures whose outbox never completed
    // — e.g. a reinstalled app). 7 days is generous: the outbox retries far
    // sooner, and a resumed upload recreates anything it still needs.
    (async () => {
        const dirs = await fs.readdir(CHUNK_UPLOAD_DIR).catch(() => []);
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        for (const dir of dirs) {
            const dirPath = path.join(CHUNK_UPLOAD_DIR, dir);
            const stats = await fs.stat(dirPath).catch(() => null);
            if (stats?.isDirectory() && stats.mtimeMs < cutoff) {
                await fs.rm(dirPath, { recursive: true, force: true }).catch(() => {});
                console.log(`[upload] swept stale chunk dir ${dir}`);
            }
        }
    })().catch(() => {});

    // Durable pipeline: in queue mode this process consumes jobs too unless
    // PIPELINE_WORKER=off (set that on the web service once a separate
    // `node worker.js` deploy exists, so there is exactly one consumer role).
    const workerRole = (process.env.PIPELINE_WORKER || 'embedded').toLowerCase();
    if (pipelineMode() === 'queue' && workerRole !== 'off') {
        startPipelineWorker({ runQuickIdJob, runAdvancedJob }).catch((error) => {
            console.error('[pipeline] worker failed to start:', error.message);
            if (getStoreDriver() === 'pg') {
                // pg store mode is fail-closed infrastructure; a dead queue on
                // the same DB means something is deeply wrong — don't limp.
                process.exit(1);
            }
        });
    }

    // Keep Neon's serverless compute warm so fail-closed reads don't eat a
    // cold-start after an idle lull (no-op unless pg mode; disable via PG_KEEPWARM_MS=0).
    startPgKeepWarm();

    // Fail closed at boot on a prod-unsafe OTP config (mock under prod/pg),
    // mirroring the demo-signature boot refusal — never start with a backdoor
    // code path (Device Identity & Key Lifecycle v1 §8).
    assertOtpVerifierSafe();

    app.listen(PORT, () => {
        console.log(`🎵 Snitch API running on http://localhost:${PORT}`);
        console.log(`🔑 Using ACRCloud host: ${config.host}`);
        console.log(`🎚️  Allowed origin(s): ${allowedOrigins.join(', ')}`);
        console.log(`🧵 Pipeline mode: ${pipelineMode()}${pipelineMode() === 'queue' ? ` (worker: ${workerRole})` : ''}`);
    });
}

export { app };
