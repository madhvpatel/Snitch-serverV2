import express from 'express';
import cors from 'cors';
import multer from 'multer';
import dotenv from 'dotenv';
import crypto from 'crypto';
import fetch from 'node-fetch';
import FormData from 'form-data';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import Groq from 'groq-sdk';
import { getCurrentTotpCode, getTotpExpiryEpochMs, loginPortalUser, requireAuth, requirePlatformAdmin } from './platformAuth.js';
import { completeAccountSetup, loginMobileUser, requireMobileAuth, signupMobileUser, toMobileUserPublic } from './mobileAuth.js';
import {
    MEDIA_DIR,
    buildAssetUrl,
    createReference,
    ensureAssetRecord,
    getAssetAbsolutePath,
    hashIp,
    listDemoUsers,
    mutatePlatformData,
    readPlatformData,
    removeAsset,
    saveAsset,
    saveAssetFromFile,
    stableHash,
} from './platformStore.js';
import { readCsvRecords } from './platformCsv.js';
import {
    REWARD_STAGE_KEYS,
    buildRewardHoldDate,
    calculateOutcomeBonus,
    estimateRecoverableValue,
    getCityTier,
    getStageOneAmount,
    getStageTwoAmount,
    getTrustTierPolicy,
    inferVenueType,
    isStatusActionableForRewards,
    normalizeInviteCode,
} from './platformRewards.js';
import {
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    normalizeSourceClassifierMode,
    toOperationalSourceLabel,
    sourceClassSupportsVenuePlayback,
    isNonMusicSourceClass,
} from './sourceAnalysis.js';
import {
    normalizeDeclaredContext,
} from './captureContext.js';
import {
    normalizeBssid,
    canonicalVenueKey,
} from './venueFingerprints.js';
import { stageToLabel, labelToStage, makeCaseEvent, CASE_EVENT_TYPE, ACTOR_TYPE } from './schema.js';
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
    getSubmissionById as prodGetSubmissionById,
    recordDeviceKeyEnrollment as prodRecordDeviceKeyEnrollment,
    approveDeviceKeyRotation as prodApproveDeviceKeyRotation,
    findDeviceKeys as prodFindDeviceKeys,
    insertIdentityEvent as prodInsertIdentityEvent,
    findActiveUserSim as prodFindActiveUserSim,
    keyFingerprint as prodKeyFingerprint,
    findSigningKeyForSession as prodFindSigningKeyForSession,
    upsertUserSim as prodUpsertUserSim,
    createEnrollmentChallenge as prodCreateEnrollmentChallenge,
    getLiveEnrollmentChallenge as prodGetLiveEnrollmentChallenge,
    activateReenrolledKey as prodActivateReenrolledKey,
} from './productionStore.js';
import { getOtpVerifier, assertOtpVerifierSafe } from './otpVerifier.js';
import {
    makeResolution,
    RESOLUTION_OWNER,
    RESOLUTION_STATUS,
    defaultVenueResolution,
    recomputeCrmReadiness,
    deriveResolutionsFromFks,
} from './reportContract.js';
import { buildMobileSignedFinalizePayload } from './signedPayloadContract.js';
import { getStoreDriver, query as pgQuery, startPgKeepWarm } from './db.js';
import {
    pipelineMode,
    startPipelineWorker,
    getPipelineStatus,
    runReconcilerOnce,
} from './jobQueue.js';
import { asyncRoute } from './lib/asyncRoute.js';
import { rewritePythonStemUrl, sendUpstreamResponse } from './lib/httpUpstream.js';
import {
    MAX_UPLOAD_BYTES,
    config,
    ffmpegPath,
    pythonAiBaseUrl,
    CAPTURE_POLICY,
    CLOCK_SKEW_TOLERANCE_MS,
    AI_TIMEOUT_MS,
    allowedOrigins,
    isAllowedOrigin,
} from './config.js';
import {
    toRadians,
    analyzeGpsTrack,
    namesLikelyMatch,
    buildGeoBucket,
    toLatLonPoint,
    summarizeVenueDistances,
    buildLocationDelta,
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
import { clientActivityLogger, connectedClients } from './middleware/clientActivity.js';
import { verifyInstallSignature } from './services/installSignature.js';
import { buildHealthPayload } from './lib/health.js';
import { runBootGuards } from './boot.js';
import {
    generateForensicReport,
    generateVisualEvidenceAssessment,
    generateApplicationAssessment,
    buildFallbackReviewBrief,
} from './services/aiAssessments.js';
import { resolveSongIdentity } from './services/audioIdentity.js';
import { processingSubmissions } from './state/processingSubmissions.js';
// Pipeline closure now lives in ./pipeline/index.js (Phase F.2). index → pipeline
// is one-directional (pipeline must never import back). Routes call the queue
// dispatchers + job entrypoints; the rescore path reuses the shared context
// builders. See docs/backend-modularization-plan.md.
import {
    runQuickIdJob,
    runAdvancedJob,
    queueQuickIdentify,
    queueAdvancedProcessing,
    AUTO_ADVANCED,
    lookupMusicBrainzIsrc,
    extractAudioFromFile,
    requestAudioDeconstruction,
    buildAudioDeconstructionRecord,
    buildFallbackVisualAnalysis,
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    findGoogleNearbyVenues,
    findFoursquareNearbyVenues,
    cleanString,
    getLatestRadioEntry,
    isUsableWifiCue,
    scoreVenueResolutionCandidates,
    summarizeRadioEntry,
} from './pipeline/index.js';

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
// Small payloads (CSV imports, legacy web captures) stay on memory storage.
const upload = multer({ storage: multer.memoryStorage() });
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
const demoForceSignatureVerified = String(process.env.DEMO_FORCE_SIGNATURE_VERIFIED || '').toLowerCase() === 'true';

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
    apis: [currentModuleFile], // Automatically generate spec from JSDoc blocks in this file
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


// Health check endpoint
app.get('/health', async (req, res) => {
    try {
        const payload = await buildHealthPayload({ ffmpegPath });
        res.status(payload.status === 'ok' ? 200 : 503).json(payload);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: 'Failed to build health payload',
            details: error.message
        });
    }
});

app.get('/python/health', async (req, res) => {
    try {
        const upstreamResponse = await fetch(`${pythonAiBaseUrl}/health`);
        await sendUpstreamResponse(res, upstreamResponse);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI service is unreachable',
            details: error.message
        });
    }
});

app.post('/python/api/isolate', upload.single('audio'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No audio file provided' });
    }

    try {
        const formData = new FormData();
        formData.append('audio', req.file.buffer, {
            filename: req.file.originalname || 'input.webm',
            contentType: req.file.mimetype || 'application/octet-stream'
        });

        const upstreamResponse = await fetch(`${pythonAiBaseUrl}/api/isolate`, {
            method: 'POST',
            headers: formData.getHeaders(),
            body: formData
        });

        const contentType = upstreamResponse.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            await sendUpstreamResponse(res, upstreamResponse);
            return;
        }

        const payload = await upstreamResponse.json();
        if (payload?.stems && typeof payload.stems === 'object') {
            payload.stems = Object.fromEntries(
                Object.entries(payload.stems).map(([stem, url]) => [stem, rewritePythonStemUrl(req, url, pythonAiBaseUrl)])
            );
        }

        res.status(upstreamResponse.status).json(payload);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI isolate proxy failed',
            details: error.message
        });
    }
});

app.get('/python/separated/:jobId/:fileName', async (req, res) => {
    try {
        const upstreamPath = `${pythonAiBaseUrl}/separated/${encodeURIComponent(req.params.jobId)}/${encodeURIComponent(req.params.fileName)}`;
        const upstreamResponse = await fetch(upstreamPath);
        await sendUpstreamResponse(res, upstreamResponse);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI media proxy failed',
            details: error.message
        });
    }
});

const getStoredAudioDeconstructionAssetIds = (audioDeconstruction) => (
    Array.isArray(audioDeconstruction?.stems)
        ? audioDeconstruction.stems
            .map((stem) => stem?.assetId)
            .filter(Boolean)
        : []
);

const hasCompletedAudioDeconstruction = (audioDeconstruction) => (
    audioDeconstruction?.status === 'completed'
    && Array.isArray(audioDeconstruction?.stems)
    && audioDeconstruction.stems.length > 0
);

const backfillSubmissionAudioDeconstruction = async (submissionId) => {
    if (processingSubmissions.has(submissionId)) {
        throw new Error('Submission is already processing');
    }

    processingSubmissions.add(submissionId);

    try {
        const data = await readPlatformData();
        const submission = data.submissions.find((item) => item.id === submissionId);
        if (!submission) {
            throw new Error('Submission not found');
        }

        const previousAudioDeconstruction = submission.audioDeconstruction || null;
        const previousStemAssetIds = getStoredAudioDeconstructionAssetIds(previousAudioDeconstruction);
        const hadCompletedDeconstruction = hasCompletedAudioDeconstruction(previousAudioDeconstruction);

        const rawAsset = await ensureAssetRecord({
            assetId: submission.rawVideoAssetId,
            kind: 'raw-video',
            fileName: submission.fileName,
            mimeType: submission.uploadedMimeType || submission.mimeType,
            metadata: { submissionId },
        });
        const rawAssetPath = await getAssetAbsolutePath(submission.rawVideoAssetId);
        if (!rawAsset || !rawAssetPath) {
            throw new Error('Raw video asset missing');
        }

        const audioBuffer = await extractAudioFromFile(rawAssetPath);
        let deconstructionResult = null;
        let savedStemAssets = {};
        let fingerprintStem = null;
        let errorMessage = null;

        try {
            deconstructionResult = await requestAudioDeconstruction({
                audioBuffer,
                fileName: `${submission.reference || submission.id}.wav`,
                mimeType: 'audio/wav',
            });

            const stemAssetEntries = await Promise.all(Object.entries(deconstructionResult.stems).map(async ([stem, artifact]) => ([
                stem,
                await saveAsset({
                    buffer: artifact.buffer,
                    fileName: `${submission.reference || submission.id}-${stem}.wav`,
                    mimeType: artifact.mimeType || 'audio/wav',
                    kind: 'audio-stem',
                    metadata: {
                        submissionId,
                        stem,
                        source: deconstructionResult.provider,
                        model: deconstructionResult.model,
                        device: deconstructionResult.device,
                        pythonJobId: deconstructionResult.jobId,
                        backfilledFromAuthorityPrototype: true,
                    },
                }),
            ])));

            savedStemAssets = Object.fromEntries(stemAssetEntries);

            if (
                config.host
                && config.access_key
                && config.access_secret
                && deconstructionResult.preferredStem
                && deconstructionResult.stems[deconstructionResult.preferredStem]
            ) {
                try {
                    const fingerprintResult = await resolveSongIdentity(
                        deconstructionResult.stems[deconstructionResult.preferredStem].buffer,
                        {
                            filename: `${submission.reference || submission.id}-${deconstructionResult.preferredStem}.wav`,
                            contentType: 'audio/wav',
                        }
                    );

                    if (fingerprintResult.ok) {
                        fingerprintStem = deconstructionResult.preferredStem;
                    }
                } catch (error) {
                    console.warn('Audio deconstruction fingerprint check failed:', error.message);
                }
            }

            const audioDeconstruction = buildAudioDeconstructionRecord({
                attempted: true,
                deconstruction: deconstructionResult,
                savedStemAssets,
                fingerprintStem,
                peakSelectionStem: null,
                error: null,
                summaryOverride: `Demucs backfill stored ${Object.keys(savedStemAssets).join(', ')} for authority-side forensic review.${fingerprintStem ? ` ${fingerprintStem} was also validated through song identification.` : ''}`.trim(),
            });

            const updatedAt = new Date().toISOString();
            await mutatePlatformData((draft) => {
                const submissionRecord = draft.submissions.find((item) => item.id === submissionId);
                if (!submissionRecord) {
                    throw new Error('Submission not found');
                }

                submissionRecord.audioDeconstruction = audioDeconstruction;
                submissionRecord.updatedAt = updatedAt;
            });

            if (previousStemAssetIds.length) {
                await Promise.all(previousStemAssetIds.map((assetId) => removeAsset(assetId).catch(() => null)));
            }

            return {
                ok: true,
                preservedExisting: false,
                audioDeconstruction,
                error: null,
            };
        } catch (error) {
            errorMessage = error.message;
            const savedStemAssetIds = Object.values(savedStemAssets).map((asset) => asset?.id).filter(Boolean);
            if (savedStemAssetIds.length) {
                await Promise.all(savedStemAssetIds.map((assetId) => removeAsset(assetId).catch(() => null)));
            }
            const failedAudioDeconstruction = buildAudioDeconstructionRecord({
                attempted: true,
                deconstruction: null,
                savedStemAssets: {},
                fingerprintStem: null,
                peakSelectionStem: null,
                error: errorMessage,
                summaryOverride: `Audio deconstruction backfill failed. ${errorMessage}`.trim(),
            });

            if (!hadCompletedDeconstruction) {
                const updatedAt = new Date().toISOString();
                await mutatePlatformData((draft) => {
                    const submissionRecord = draft.submissions.find((item) => item.id === submissionId);
                    if (!submissionRecord) {
                        throw new Error('Submission not found');
                    }

                    submissionRecord.audioDeconstruction = failedAudioDeconstruction;
                    submissionRecord.updatedAt = updatedAt;
                });
            }

            return {
                ok: false,
                preservedExisting: hadCompletedDeconstruction,
                audioDeconstruction: hadCompletedDeconstruction ? previousAudioDeconstruction : failedAudioDeconstruction,
                error: errorMessage,
            };
        }
    } finally {
        processingSubmissions.delete(submissionId);
    }
};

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
const isAcceptedCaptureMimeType = (mimeType) => CAPTURE_POLICY.acceptedMimeTypes.includes(normalizeMimeType(mimeType));

const deriveDeviceTrustBand = ({ abuseScore, startOffset, endOffset }) => {
    const maxSkew = Math.max(Math.abs(Number(startOffset || 0)), Math.abs(Number(endOffset || 0)));
    if (maxSkew > CLOCK_SKEW_TOLERANCE_MS || abuseScore >= 60) {
        return 'low';
    }
    if (abuseScore >= 25 || maxSkew > 2500) {
        return 'medium';
    }
    return 'high';
};

const getPresentationSignatureStatus = (submission) => {
    if (demoForceSignatureVerified) {
        return 'signed_and_verified';
    }

    return submission?.hasValidSignature ? 'signed_and_verified' : 'unsigned_or_unverified';
};

const formatMatchedSong = (song) => {
    if (!song?.title) {
        return null;
    }

    return song.artist
        ? `${song.title} - ${song.artist}`
        : song.title;
};

const looksLikeDegenerateVisualRefresh = (visualAnalysis) => {
    if (!visualAnalysis) {
        return true;
    }

    const summary = cleanString(visualAnalysis.summary || '');
    return !visualAnalysis.visibleEquipment?.length
        && !visualAnalysis.venueIdentitySignals?.length
        && (!summary || summary.includes('no still frames were provided') || summary.includes('visual analysis cannot be performed'));
};

const getStoredFrameAssetsForSubmission = (data, submission) => {
    const assetIds = Array.isArray(submission?.keyFrameAssetIds) && submission.keyFrameAssetIds.length
        ? submission.keyFrameAssetIds
        : Array.isArray(submission?.assetIds)
            ? submission.assetIds
            : [];

    return assetIds
        .map((assetId) => data.assets.find((asset) => asset.id === assetId) || null)
        .filter((asset) => asset?.kind === 'video-frame')
        .sort((left, right) => Number(left.metadata?.timestampSeconds || 0) - Number(right.metadata?.timestampSeconds || 0));
};

const buildStoredPeakWindows = ({ submission, reports = [], frameAssets = [] }) => {
    const existingPeakWindows = submission?.visualAnalysis?.peakWindows
        || reports.find((report) => Array.isArray(report.visualAnalysis?.peakWindows) && report.visualAnalysis.peakWindows.length)?.visualAnalysis?.peakWindows
        || null;
    if (existingPeakWindows?.length) {
        return existingPeakWindows;
    }

    return frameAssets.map((asset, index) => ({
        rank: Number(asset.metadata?.peakRank || index + 1),
        startSeconds: Number(asset.metadata?.startSeconds || asset.metadata?.timestampSeconds || 0),
        endSeconds: Number(asset.metadata?.endSeconds || asset.metadata?.timestampSeconds || 0),
        timestampSeconds: Number(asset.metadata?.timestampSeconds || 0),
        rms: Number(asset.metadata?.rms || 0),
        relativeIntensity: Number(asset.metadata?.relativeIntensity || 0),
        clipDurationSeconds: Number(asset.metadata?.clipDurationSeconds || submission?.durationSeconds || 0),
    }));
};

const loadStoredSubmissionFrames = async (data, submission) => {
    const frameAssets = getStoredFrameAssetsForSubmission(data, submission);
    const frames = [];

    for (const asset of frameAssets) {
        const assetPath = await getAssetAbsolutePath(asset.id);
        if (!assetPath) {
            continue;
        }

        try {
            const buffer = await fs.readFile(assetPath);
            frames.push({
                assetId: asset.id,
                buffer,
                mimeType: asset.mimeType || 'image/jpeg',
                fileName: asset.fileName || `${asset.id}.jpg`,
                timestampSeconds: Number(asset.metadata?.timestampSeconds || 0),
                rank: Number(asset.metadata?.peakRank || 0),
                relativeIntensity: Number(asset.metadata?.relativeIntensity || 0),
            });
        } catch (error) {
            console.warn(`Stored frame read failed for ${asset.id}:`, error.message);
        }
    }

    return {
        frameAssets,
        frames,
    };
};

const isSameCalendarMonth = (left, right) => {
    const leftDate = new Date(left);
    const rightDate = new Date(right);
    return leftDate.getUTCFullYear() === rightDate.getUTCFullYear()
        && leftDate.getUTCMonth() === rightDate.getUTCMonth();
};

const isDateWithinRange = (value, from, to) => {
    const target = new Date(value).getTime();
    if (from && target < new Date(from).getTime()) {
        return false;
    }
    if (to && target > new Date(to).getTime()) {
        return false;
    }
    return true;
};

const buildContributorPublicView = (contributor, data) => {
    if (!contributor) {
        return null;
    }

    const policy = getTrustTierPolicy(contributor.trustTier);
    const linkedInstalls = data.anonymousInstalls.filter((install) => install.contributorId === contributor.id).length;
    const currentMonthRewards = data.rewardLedger
        .filter((reward) => reward.contributorId === contributor.id && reward.status !== 'reversed' && isSameCalendarMonth(reward.createdAt, new Date().toISOString()))
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);

    return {
        id: contributor.id,
        displayName: contributor.displayName,
        trustTier: contributor.trustTier,
        trustTierLabel: policy.label,
        city: contributor.city || null,
        status: contributor.status,
        monthlyPayoutCapInr: policy.monthlyPayoutCapInr,
        linkedInstalls,
        currentMonthRewardsInr: currentMonthRewards
    };
};

const findContributorByInviteCode = (data, inviteCode) => {
    const normalized = normalizeInviteCode(inviteCode);
    if (!normalized) {
        return null;
    }
    return data.contributors.find((contributor) => contributor.status === 'active' && contributor.inviteCode === normalized) || null;
};

const getContributorByInstall = (data, installId) => {
    const install = (data.production?.device_installs || []).find((item) => item.install_id === installId);
    if (!install?.contributor_id) {
        return null;
    }
    return data.contributors.find((item) => item.id === install.contributor_id) || null;
};

const getContributorMonthRewardTotal = (data, contributorId, referenceDate = new Date().toISOString()) => data.rewardLedger
    .filter((reward) => reward.contributorId === contributorId && reward.status !== 'reversed' && isSameCalendarMonth(reward.createdAt, referenceDate))
    .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);

const createRewardLedgerEntry = ({ data, caseRecord, report, contributor, stage, amountInr, createdAt, notes = '', metadata = {} }) => {
    if (!contributor || !amountInr) {
        return null;
    }

    const policy = getTrustTierPolicy(contributor.trustTier);
    const currentTotal = getContributorMonthRewardTotal(data, contributor.id, createdAt);
    const remainingCap = Math.max(policy.monthlyPayoutCapInr - currentTotal, 0);
    const finalAmount = Math.min(Number(amountInr || 0), remainingCap);

    if (!finalAmount) {
        return null;
    }

    const holdDays = stage === REWARD_STAGE_KEYS.outcomeBonus ? policy.outcomeHoldDays : policy.stage1HoldDays;

    const reward = {
        id: crypto.randomUUID(),
        reference: createReference('RWD'),
        caseId: caseRecord.id,
        reportId: report?.id || caseRecord.primaryReportId,
        submissionId: report?.submissionId || caseRecord.primarySubmissionId,
        contributorId: contributor.id,
        stage,
        amountInr: finalAmount,
        status: 'held',
        holdUntil: buildRewardHoldDate({ createdAt, holdDays }),
        trustTier: contributor.trustTier,
        monthlyPayoutCapInr: policy.monthlyPayoutCapInr,
        notes,
        metadata,
        createdAt,
        paidAt: null,
        reversedAt: null,
        reversalReason: null
    };
    data.rewardLedger.push(reward);
    return reward;
};

const reverseRewardEntriesForCase = (data, caseId, reason) => {
    data.rewardLedger.forEach((reward) => {
        if (reward.caseId === caseId && reward.status === 'held') {
            reward.status = 'reversed';
            reward.reversedAt = new Date().toISOString();
            reward.reversalReason = reason;
        }
    });
};

const findMerchantRecord = (data, venue) => {
    if (!venue) {
        return null;
    }

    return data.merchantMaster.find((merchant) => merchant.venueId === venue.id)
        || data.merchantMaster.find((merchant) => merchant.placeProviderId && merchant.placeProviderId === venue.placeProviderId)
        || data.merchantMaster.find((merchant) => cleanString(merchant.venueName) === cleanString(venue.name) && cleanString(merchant.address) === cleanString(venue.address))
        || null;
};

const ensureMerchantRecord = (data, venue) => {
    if (!venue) {
        return null;
    }

    const existing = findMerchantRecord(data, venue);
    if (existing) {
        existing.venueId = existing.venueId || venue.id;
        existing.placeProviderId = existing.placeProviderId || venue.placeProviderId || null;
        existing.venueName = existing.venueName || venue.name;
        existing.address = existing.address || venue.address || '';
        existing.city = existing.city || venue.city || null;
        existing.cityTier = existing.cityTier || getCityTier(existing.city || venue.city || '');
        existing.venueType = existing.venueType || inferVenueType(existing);
        existing.updatedAt = new Date().toISOString();
        return existing;
    }

    const merchant = {
        id: crypto.randomUUID(),
        venueId: venue.id,
        placeProviderId: venue.placeProviderId || null,
        venueName: venue.name,
        address: venue.address || '',
        city: venue.city || null,
        legalEntityName: null,
        gstin: null,
        cityTier: getCityTier(venue.city || ''),
        venueType: inferVenueType(venue),
        hotelStarClass: null,
        outletCount: 1,
        eventCapability: inferVenueType(venue) === 'event_property' ? 'event-led' : 'standard',
        rightsLayersApplicable: ['label', 'collective'],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString()
    };

    data.merchantMaster.push(merchant);
    return merchant;
};

const resolveLicenseAssessment = (data, report, venue, capturedAt) => {
    if (!venue || !report.rightsOwnerOrgId) {
        return {
            status: 'unknown',
            source: 'unmatched-venue-or-org',
            validFrom: null,
            validTo: null,
            lastVerifiedAt: null
        };
    }

    const explicit = data.licenseStatus
        .filter((entry) => entry.venueId === venue.id && entry.orgId === report.rightsOwnerOrgId)
        .filter((entry) => isDateWithinRange(capturedAt, entry.validFrom || null, entry.validTo || null))
        .sort((left, right) => new Date(right.lastVerifiedAt || right.createdAt || 0) - new Date(left.lastVerifiedAt || left.createdAt || 0))[0];

    if (explicit) {
        return {
            status: explicit.status,
            source: explicit.evidenceSource || explicit.source || 'license-status',
            validFrom: explicit.validFrom || null,
            validTo: explicit.validTo || null,
            lastVerifiedAt: explicit.lastVerifiedAt || explicit.updatedAt || explicit.createdAt || null
        };
    }

    const coverage = data.venueCoverage.find((entry) => (
        entry.venueId === venue.id
        && entry.orgId === report.rightsOwnerOrgId
        && isDateWithinRange(capturedAt, entry.validFrom || null, entry.validTo || null)
    ));

    if (coverage) {
        return {
            status: 'licensed',
            source: coverage.source || 'venue-coverage',
            validFrom: coverage.validFrom || null,
            validTo: coverage.validTo || null,
            lastVerifiedAt: coverage.createdAt || null
        };
    }

    return {
        status: 'unknown',
        source: 'no-license-record',
        validFrom: null,
        validTo: null,
        lastVerifiedAt: null
    };
};

const resolveApplicableTariffs = (data, report, merchant, capturedAt) => {
    if (!merchant) {
        return [];
    }

    const venueType = merchant.venueType || inferVenueType(merchant);
    const cityTier = merchant.cityTier || getCityTier(merchant.city || '');

    return data.tariffTable.filter((tariff) => {
        if (tariff.orgId && tariff.orgId !== report.rightsOwnerOrgId) {
            return false;
        }
        if (tariff.rightsLayer && tariff.rightsLayer !== report.rightsType) {
            return false;
        }
        if (tariff.venueType && tariff.venueType !== venueType) {
            return false;
        }
        if (tariff.cityTier && tariff.cityTier !== cityTier) {
            return false;
        }
        return isDateWithinRange(capturedAt, tariff.effectiveFrom || null, tariff.effectiveTo || null);
    });
};

const findCaseForReport = (data, reportId) => data.caseLedger.find((entry) => entry.reportIds?.includes(reportId)) || null;

const buildCaseForReport = ({ data, report, submission, contributor, venue, createdAt }) => {
    const merchant = ensureMerchantRecord(data, venue);
    const licenseAssessment = resolveLicenseAssessment(data, report, venue, createdAt);
    const tariffs = resolveApplicableTariffs(data, report, merchant, createdAt);
    const valueModel = estimateRecoverableValue({
        merchant,
        tariffs,
        licenseStatus: licenseAssessment.status
    });
    const rewardEligible = Boolean(
        contributor
        && report.rightsOwnerOrgId
        && venue?.id
        && isStatusActionableForRewards(licenseAssessment.status)
    );
    const existingCase = data.caseLedger.find((entry) => (
        entry.venueId === venue?.id
        && entry.rightsOwnerOrgId === report.rightsOwnerOrgId
        && (Date.now() - new Date(entry.createdAt).getTime()) <= 30 * 24 * 60 * 60 * 1000
    )) || null;

    report.merchantMasterId = merchant?.id || null;
    report.licenseAssessment = licenseAssessment;
    report.estimatedRecoverableValueInr = valueModel.estimatedValueInr;
    report.rewardEligibility = rewardEligible;

    if (existingCase) {
        existingCase.reportIds = [...new Set([...(existingCase.reportIds || []), report.id])];
        existingCase.evidenceCount = existingCase.reportIds.length;
        existingCase.corroborationReportIds = [...new Set([...(existingCase.corroborationReportIds || []), report.id])];
        existingCase.updatedAt = createdAt;
        if (!existingCase.estimatedRecoverableValueInr || existingCase.estimatedRecoverableValueInr < valueModel.estimatedValueInr) {
            existingCase.estimatedRecoverableValueInr = valueModel.estimatedValueInr;
            existingCase.tariffIds = tariffs.map((tariff) => tariff.id);
            existingCase.collectionProbability = valueModel.collectionProbability;
            existingCase.nonComplianceMultiplier = valueModel.nonComplianceMultiplier;
            existingCase.planningBand = valueModel.planningBand.label;
        }

        report.caseId = existingCase.id;
        report.rewardDisposition = rewardEligible ? 'corroboration_manual_only' : 'not_reward_eligible';
        return { caseRecord: existingCase, merchant, rewardEligible: false, licenseAssessment };
    }

    const caseRecord = {
        id: crypto.randomUUID(),
        reference: createReference('CASE'),
        venueId: venue?.id || null,
        rightsOwnerOrgId: report.rightsOwnerOrgId,
        rightsType: report.rightsType,
        primaryContributorId: contributor?.id || null,
        primaryInstallId: submission.installId,
        primaryReportId: report.id,
        primarySubmissionId: submission.id,
        reportIds: [report.id],
        corroborationReportIds: [],
        evidenceCount: 1,
        merchantMasterId: merchant?.id || null,
        licenseStatus: licenseAssessment.status,
        licenseSource: licenseAssessment.source,
        rewardEligible,
        caseStatus: rewardEligible ? 'actionable' : licenseAssessment.status === 'licensed' ? 'licensed' : 'pending_license_verification',
        planningBand: valueModel.planningBand.label,
        estimatedRecoverableValueInr: valueModel.estimatedValueInr,
        realizedValueInr: 0,
        settlementSignedAt: null,
        outcomeType: null,
        tariffIds: tariffs.map((tariff) => tariff.id),
        collectionProbability: valueModel.collectionProbability,
        nonComplianceMultiplier: valueModel.nonComplianceMultiplier,
        createdAt,
        updatedAt: createdAt
    };
    data.caseLedger.push(caseRecord);

    report.caseId = caseRecord.id;
    report.rewardDisposition = rewardEligible ? 'primary' : 'not_reward_eligible';
    return { caseRecord, merchant, rewardEligible, licenseAssessment };
};

const ensureStageRewardsForCase = ({ data, caseRecord, report, contributor, merchant, createdAt, verdict }) => {
    if (!caseRecord.rewardEligible || !contributor) {
        return;
    }

    const existingStage1 = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.qualifiedProof && reward.status !== 'reversed');
    if (!existingStage1) {
        createRewardLedgerEntry({
            data,
            caseRecord,
            report,
            contributor,
            stage: REWARD_STAGE_KEYS.qualifiedProof,
            amountInr: getStageOneAmount(),
            createdAt,
            notes: 'Stage 1 qualified proof hold'
        });
    }

    if (verdict === 'confirmed') {
        const existingStage2 = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.confirmedActionable && reward.status !== 'reversed');
        if (!existingStage2) {
            createRewardLedgerEntry({
                data,
                caseRecord,
                report,
                contributor,
                stage: REWARD_STAGE_KEYS.confirmedActionable,
                amountInr: getStageTwoAmount(merchant),
                createdAt,
                notes: 'Stage 2 analyst-confirmed actionable proof'
            });
        }
    }
};

const getRewardBreakdownForCase = (data, caseId) => {
    const rewards = data.rewardLedger.filter((reward) => reward.caseId === caseId);
    return {
        rewards,
        heldAmountInr: rewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        paidAmountInr: rewards.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        reversedAmountInr: rewards.filter((reward) => reward.status === 'reversed').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0)
    };
};

const findOrCreateVenueFromRecord = (data, record) => {
    let venue = null;

    if (record.venue_id) {
        venue = data.venues.find((item) => item.id === record.venue_id) || null;
    }

    if (!venue && record.place_provider_id) {
        venue = data.venues.find((item) => item.placeProviderId === record.place_provider_id) || null;
    }

    if (!venue && record.venue_name) {
        venue = data.venues.find((item) => (
            cleanString(item.name) === cleanString(record.venue_name)
            && cleanString(item.address) === cleanString(record.address || item.address || '')
        )) || null;
    }

    if (!venue && record.venue_name) {
        venue = {
            id: crypto.randomUUID(),
            placeProviderId: record.place_provider_id || null,
            fallbackKey: stableHash(`${cleanString(record.venue_name)}:${cleanString(record.address || '')}`).slice(0, 12),
            name: record.venue_name,
            address: record.address || '',
            city: record.city || null,
            latitude: record.latitude ? Number(record.latitude) : null,
            longitude: record.longitude ? Number(record.longitude) : null,
            createdAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString()
        };
        data.venues.push(venue);
    }

    return venue;
};

const buildRewardProgramResponse = (data, contributor) => {
    const publicContributor = buildContributorPublicView(contributor, data);
    return {
        mode: 'invite_only',
        rewardsEligible: Boolean(publicContributor),
        contributor: publicContributor,
        criteria: [
            'Evidence must pass quality checks',
            'Venue must be matched with confidence',
            'Relevant rights layer must apply',
            'Venue must be unlicensed or expired for the matched rights owner',
            'Duplicates and low-value corroboration do not auto-pay'
        ]
    };
};

const buildCaseView = (data, caseRecord) => {
    if (!caseRecord) {
        return null;
    }

    const merchant = caseRecord.merchantMasterId ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null : null;
    const contributor = caseRecord.primaryContributorId ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null : null;
    const rewardBreakdown = getRewardBreakdownForCase(data, caseRecord.id);

    return {
        ...caseRecord,
        merchant,
        contributor: buildContributorPublicView(contributor, data),
        rewardSummary: {
            heldAmountInr: rewardBreakdown.heldAmountInr,
            paidAmountInr: rewardBreakdown.paidAmountInr,
            reversedAmountInr: rewardBreakdown.reversedAmountInr
        },
        rewards: rewardBreakdown.rewards
    };
};

const buildRewardsOverview = (data) => {
    const totalEstimatedRecoverableValueInr = data.caseLedger.reduce((sum, entry) => sum + Number(entry.estimatedRecoverableValueInr || 0), 0);
    const totalRealizedValueInr = data.caseLedger.reduce((sum, entry) => sum + Number(entry.realizedValueInr || 0), 0);
    const heldRewardsInr = data.rewardLedger.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);
    const paidRewardsInr = data.rewardLedger.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);
    const actionableCases = data.caseLedger.filter((entry) => entry.rewardEligible).length;
    const confirmedCases = data.caseLedger.filter((entry) => {
        const primaryReport = data.reports.find((report) => report.id === entry.primaryReportId);
        return primaryReport?.analystStatus === 'confirmed';
    }).length;
    const duplicateRate = data.caseLedger.length
        ? Number((data.caseLedger.filter((entry) => (entry.corroborationReportIds || []).length > 0).length / data.caseLedger.length).toFixed(2))
        : 0;
    const confirmationRate = actionableCases ? Number((confirmedCases / actionableCases).toFixed(2)) : 0;
    const unlicensedHitRate = data.reports.length
        ? Number((data.caseLedger.filter((entry) => entry.licenseStatus === 'unlicensed' || entry.licenseStatus === 'expired').length / data.reports.length).toFixed(2))
        : 0;

    return {
        summary: {
            contributors: data.contributors.length,
            linkedInstalls: data.anonymousInstalls.filter((install) => install.contributorId).length,
            actionableCases,
            totalEstimatedRecoverableValueInr,
            totalRealizedValueInr,
            heldRewardsInr,
            paidRewardsInr,
            duplicateRate,
            confirmationRate,
            unlicensedHitRate
        },
        contributors: data.contributors
            .map((contributor) => buildContributorPublicView(contributor, data))
            .sort((left, right) => right.currentMonthRewardsInr - left.currentMonthRewardsInr),
        recentCases: data.caseLedger
            .slice()
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .slice(0, 10)
            .map((entry) => buildCaseView(data, entry)),
        recentRewards: data.rewardLedger
            .slice()
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .slice(0, 10)
    };
};

const findMatchedTracks = (data, song) => data.catalogTracks.filter((track) => (
    cleanString(track.title) === cleanString(song?.title) &&
    cleanString(track.artist) === cleanString(song?.artist)
));

const buildReportTargets = (data, song, venue) => {
    const targets = [];
    const matchedTracks = findMatchedTracks(data, song);

    for (const track of matchedTracks) {
        targets.push({
            rightsOwnerOrgId: track.orgId,
            rightsType: 'label',
            matchedTrackId: track.id,
            matchedTrackConfidence: 0.95
        });
    }

    for (const org of data.orgs.filter((item) => item.type === 'collective')) {
        const orgCode = cleanString(org.portalSettings?.proCode || org.name);
        const songCode = cleanString(song?.rights_org);
        const hasVenueCoverage = venue && data.venueCoverage.some((coverage) => coverage.orgId === org.id && coverage.venueId === venue.id);

        if (orgCode && songCode && orgCode === songCode) {
            targets.push({
                rightsOwnerOrgId: org.id,
                rightsType: 'collective',
                matchedTrackId: null,
                matchedTrackConfidence: 0.7
            });
        } else if (hasVenueCoverage) {
            targets.push({
                rightsOwnerOrgId: org.id,
                rightsType: 'collective',
                matchedTrackId: null,
                matchedTrackConfidence: 0.45
            });
        }
    }

    if (!targets.length) {
        targets.push({
            rightsOwnerOrgId: null,
            rightsType: null,
            matchedTrackId: null,
            matchedTrackConfidence: 0.25
        });
    }

    const deduped = new Map();
    for (const target of targets) {
        const key = `${target.rightsOwnerOrgId || 'unassigned'}:${target.rightsType || 'unknown'}`;
        if (!deduped.has(key) || deduped.get(key).matchedTrackConfidence < target.matchedTrackConfidence) {
            deduped.set(key, target);
        }
    }

    return [...deduped.values()];
};

const pickFirstDefined = (...values) => values.find((value) => value !== undefined);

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

const pickBooleanLike = (value) => (value === true || value === false ? value : null);
const pickNumberLike = (value) => {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
};
const pickStringLike = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const SOURCE_REVIEW_LABELS = new Set([
    'likely_pa_system',
    'likely_small_speaker',
    'likely_personal_device',
    'inconclusive'
]);

const normalizeSourceReviewInput = (payload) => {
    const reviewedClass = pickStringLike(
        pickFirstDefined(
            payload?.reviewedClass,
            payload?.reviewed_class,
            payload?.label,
            payload?.sourceClass,
            payload?.source_class
        )
    );

    if (!reviewedClass) {
        throw new Error('Source review label is required');
    }

    if (!SOURCE_REVIEW_LABELS.has(reviewedClass)) {
        throw new Error(`Invalid source review label: ${reviewedClass}`);
    }

    return {
        reviewedClass,
        notes: String(pickFirstDefined(payload?.notes, payload?.note, '') || '').trim(),
    };
};

const getSourceReviewsForReport = (data, reportId) => (Array.isArray(data.sourceReviews)
    ? data.sourceReviews
        .filter((item) => item.reportId === reportId)
        .sort((left, right) => new Date(right.reviewedAt || 0) - new Date(left.reviewedAt || 0))
    : []);

const createSourceReviewEntry = ({ report, reviewerId, input, reviewedAt }) => {
    const predictedClass = report.sourceAnalysis?.sourceClass || null;
    return {
        id: crypto.randomUUID(),
        reportId: report.id,
        reviewerId,
        reviewedClass: input.reviewedClass,
        notes: input.notes || '',
        reviewedAt,
        predictedClass,
        predictedConfidence: report.sourceAnalysis?.confidence ?? null,
        predictedScore: report.sourceAnalysis?.score ?? null,
        predictedModelVersion: report.sourceAnalysis?.modelVersion || null,
        analystStatusAtReview: report.analystStatus || null,
        isOverride: Boolean(predictedClass) && input.reviewedClass !== predictedClass,
    };
};

const normalizeRadioEntry = (entry, fallbackStatus = 'unavailable') => {
    if (!entry || typeof entry !== 'object') {
        return {
            status: fallbackStatus,
            captureMode: null,
            supportLevel: null,
            supportsNearbyScan: false,
            capturedAt: null,
            platform: null,
            executionEnvironment: null,
            observedTransportType: null,
            isConnected: null,
            isInternetReachable: null,
            isConnectionExpensive: null,
            ssid: null,
            bssid: null,
            strength: null,
            frequency: null,
            deviceCount: null,
            devices: [],
            note: null,
        };
    }

    const devices = Array.isArray(entry.devices)
        ? entry.devices
            .filter((item) => item && typeof item === 'object')
            .map((device) => ({
                id: pickStringLike(device.id),
                name: pickStringLike(device.name),
                localName: pickStringLike(device.localName),
                rssi: pickNumberLike(device.rssi),
                serviceUUIDs: Array.isArray(device.serviceUUIDs)
                    ? device.serviceUUIDs.map((uuid) => pickStringLike(uuid)).filter(Boolean)
                    : [],
                manufacturerDataPresent: device.manufacturerDataPresent === true,
                txPowerLevel: pickNumberLike(device.txPowerLevel),
            }))
            .filter((device) => device.id)
        : [];

    return {
        status: pickStringLike(entry.status) || fallbackStatus,
        captureMode: pickStringLike(entry.captureMode),
        supportLevel: pickStringLike(entry.supportLevel),
        supportsNearbyScan: entry.supportsNearbyScan === true,
        capturedAt: pickStringLike(entry.capturedAt),
        platform: pickStringLike(entry.platform),
        executionEnvironment: pickStringLike(entry.executionEnvironment),
        observedTransportType: pickStringLike(entry.observedTransportType),
        isConnected: pickBooleanLike(entry.isConnected),
        isInternetReachable: pickBooleanLike(entry.isInternetReachable),
        isConnectionExpensive: pickBooleanLike(entry.isConnectionExpensive),
        ssid: pickStringLike(entry.ssid),
        bssid: pickStringLike(entry.bssid),
        strength: pickNumberLike(entry.strength),
        frequency: pickNumberLike(entry.frequency),
        deviceCount: pickNumberLike(entry.deviceCount) ?? devices.length,
        devices,
        note: pickStringLike(entry.note),
    };
};

const normalizeRadioEvidence = (value) => {
    const raw = parseMaybeJson(value);
    if (!raw || typeof raw !== 'object') {
        return null;
    }

    const limitations = Array.isArray(raw.limitations)
        ? raw.limitations.map((item) => pickStringLike(item)).filter(Boolean)
        : [];

    const normalizeSnapshot = (snapshot) => {
        if (!snapshot || typeof snapshot !== 'object') {
            return null;
        }

        return {
            phase: pickStringLike(snapshot.phase) || null,
            capturedAt: pickStringLike(snapshot.capturedAt) || null,
            wifi: normalizeRadioEntry(snapshot.wifi, 'unavailable'),
            bluetooth: normalizeRadioEntry(snapshot.bluetooth, 'unsupported'),
        };
    };

    const start = normalizeSnapshot(raw.start);
    const end = normalizeSnapshot(raw.end);

    if (!start && !end && limitations.length === 0) {
        return null;
    }

    return {
        collectionVersion: pickStringLike(raw.collectionVersion) || 'radio-evidence-v1',
        start,
        end,
        limitations,
    };
};

const toIdentifierList = (value) => (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry || '').trim())
    .filter(Boolean);

const findReportByIdentifier = (data, identifier) => data.reports.find((report) => report.id === identifier || report.reference === identifier) || null;

const findSubmissionByIdentifier = (data, identifier) => data.submissions.find((submission) => submission.id === identifier || submission.reference === identifier) || null;

const buildSongContextForAssessment = (submission, report) => submission?.songIdentity || {
    title: report?.title || 'Unknown Track',
    artist: report?.artist || 'Unknown Artist',
    label: report?.label || 'Unknown Label',
};

const shouldUseAIForRescore = (useGemini = true) => useGemini && Boolean(config.groq_key);

async function recomputeSubmissionAssessments({
    data,
    submission,
    refreshVisualAnalysis = true,
    useGemini = true,
    requestedAt = new Date().toISOString(),
}) {
    if (!submission) {
        throw new Error('Submission is required for rescore.');
    }

    const relatedReports = data.reports.filter((report) => report.submissionId === submission.id);
    if (!relatedReports.length) {
        throw new Error(`No reports found for submission ${submission.reference || submission.id}.`);
    }

    const contributor = submission.installId ? getContributorByInstall(data, submission.installId) : null;
    const sourceAnalysis = submission.sourceAnalysis || relatedReports.find((report) => report.sourceAnalysis)?.sourceAnalysis || null;
    const primaryReport = relatedReports[0];
    const primaryVenue = primaryReport?.venueId ? data.venues.find((venue) => venue.id === primaryReport.venueId) || null : null;
    const merchant = primaryReport?.merchantMasterId
        ? data.merchantMaster.find((entry) => entry.id === primaryReport.merchantMasterId) || null
        : null;
    const song = buildSongContextForAssessment(submission, primaryReport);
    const { frameAssets, frames } = await loadStoredSubmissionFrames(data, submission);
    const peakWindows = buildStoredPeakWindows({ submission, reports: relatedReports, frameAssets });

    let visualAnalysis = submission.visualAnalysis
        || primaryReport.visualAnalysis
        || buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames });
    let visualAnalysisRefreshed = false;

    if (refreshVisualAnalysis) {
        let refreshedVisualAnalysis = null;

        if (shouldUseAIForRescore(useGemini) && frames.length) {
            refreshedVisualAnalysis = await generateVisualEvidenceAssessment({
                frames,
                peakWindows,
                song,
                venue: primaryVenue,
                sourceAnalysis,
            }).catch((error) => {
                console.warn(`Visual rescore failed for ${submission.reference || submission.id}:`, error.message);
                return null;
            });
        }

        const normalizedRefresh = refreshedVisualAnalysis
            ? {
                ...refreshedVisualAnalysis,
                peakWindows,
            }
            : null;

        if (normalizedRefresh && !looksLikeDegenerateVisualRefresh(normalizedRefresh)) {
            visualAnalysis = normalizedRefresh;
            visualAnalysisRefreshed = true;
        } else if (!visualAnalysis) {
            visualAnalysis = {
                ...buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames }),
                peakWindows,
            };
        } else if (!visualAnalysis.peakWindows?.length) {
            visualAnalysis = {
                ...visualAnalysis,
                peakWindows,
            };
        }
    } else if (!visualAnalysis.peakWindows?.length) {
        visualAnalysis = {
            ...visualAnalysis,
            peakWindows,
        };
    }

    const reportSummaries = [];

    for (const report of relatedReports) {
        const venue = report.venueId ? data.venues.find((entry) => entry.id === report.venueId) || null : primaryVenue;
        const reportMerchant = report.merchantMasterId
            ? data.merchantMaster.find((entry) => entry.id === report.merchantMasterId) || null
            : merchant;
        const caseRecord = findCaseForReport(data, report.id);
        const context = buildApplicationAssessmentContext({
            data,
            report,
            submission,
            venue,
            merchant: reportMerchant,
            caseRecord,
            contributor,
            sourceAnalysis: report.sourceAnalysis || sourceAnalysis,
            visualAnalysis,
            forensicSummary: report.forensicSummary || '',
            radioEvidence: submission.radioEvidence || null,
        });

        const applicationAssessment = shouldUseAIForRescore(useGemini)
            ? await generateApplicationAssessment({ context, frames }).catch((error) => {
                console.warn(`Application rescore failed for ${report.reference || report.id}:`, error.message);
                return buildFallbackApplicationAssessment(context);
            })
            : buildFallbackApplicationAssessment(context);

        report.visualAnalysis = visualAnalysis;
        report.applicationAssessment = applicationAssessment;
        report.updatedAt = requestedAt;

        reportSummaries.push({
            reportId: report.id,
            reference: report.reference,
            locationContext: applicationAssessment.locationContext,
            recommendedDisposition: applicationAssessment.recommendedDisposition,
            privateSpaceRisk: applicationAssessment.privateSpaceRisk,
            replayRisk: applicationAssessment.replayRisk,
            farmingRisk: applicationAssessment.farmingRisk,
            modelVersion: applicationAssessment.modelVersion,
        });
    }

    submission.visualAnalysis = visualAnalysis;
    submission.applicationAssessment = relatedReports[0]?.applicationAssessment || submission.applicationAssessment || null;
    submission.updatedAt = requestedAt;

    return {
        submissionId: submission.id,
        submissionReference: submission.reference || null,
        reportCount: relatedReports.length,
        visualAnalysisRefreshed,
        visualAnalysisModelVersion: visualAnalysis?.modelVersion || null,
        frameCount: frames.length,
        reports: reportSummaries,
    };
}

export const rescoreStoredEvidence = async ({
    reportIdentifiers = [],
    submissionIdentifiers = [],
    refreshVisualAnalysis = true,
    useGemini = true,
} = {}) => mutatePlatformData(async (data) => {
    const targetSubmissionIds = new Set();

    toIdentifierList(reportIdentifiers).forEach((identifier) => {
        const report = findReportByIdentifier(data, identifier);
        if (!report) {
            throw new Error(`Report ${identifier} was not found.`);
        }
        targetSubmissionIds.add(report.submissionId);
    });

    toIdentifierList(submissionIdentifiers).forEach((identifier) => {
        const submission = findSubmissionByIdentifier(data, identifier);
        if (!submission) {
            throw new Error(`Submission ${identifier} was not found.`);
        }
        targetSubmissionIds.add(submission.id);
    });

    if (!targetSubmissionIds.size) {
        throw new Error('Provide at least one report or submission identifier to rescore.');
    }

    const requestedAt = new Date().toISOString();
    const summaries = [];

    for (const submissionId of targetSubmissionIds) {
        const submission = data.submissions.find((entry) => entry.id === submissionId) || null;
        summaries.push(await recomputeSubmissionAssessments({
            data,
            submission,
            refreshVisualAnalysis,
            useGemini,
            requestedAt,
        }));
    }

    return {
        rescoredAt: requestedAt,
        submissionCount: summaries.length,
        reportCount: summaries.reduce((sum, entry) => sum + Number(entry.reportCount || 0), 0),
        summaries,
    };
});

const buildVenueHistorySummary = (data, report) => {
    const sameVenueReports = data.reports.filter((item) => item.venueId === report.venueId);
    const reports30Days = sameVenueReports.filter((item) => Date.now() - new Date(item.createdAt).getTime() <= 30 * 24 * 60 * 60 * 1000).length;
    const reports90Days = sameVenueReports.filter((item) => Date.now() - new Date(item.createdAt).getTime() <= 90 * 24 * 60 * 60 * 1000).length;

    return {
        reports30Days,
        reports90Days,
        totalReportsAtVenue: sameVenueReports.length
    };
};

const buildEvidencePackage = (req, data, { report, submission, venue, merchant, org, caseRecord, reviews, rawAsset, audioAsset }) => {
    const contributor = submission?.installId ? getContributorByInstall(data, submission.installId) : null;
    const songIdentity = submission?.songIdentity || null;
    const sourceAnalysis = report.sourceAnalysis || submission?.sourceAnalysis || null;
    const sourceReview = report.sourceReview || null;
    const visualAnalysis = report.visualAnalysis || submission?.visualAnalysis || null;
    const radioEvidence = submission?.radioEvidence || null;
    const locationDelta = buildLocationDelta({ submission, venue });
    const applicationAssessment = report.applicationAssessment
        || submission?.applicationAssessment
        || buildFallbackApplicationAssessment(buildApplicationAssessmentContext({
            data,
            report,
            submission,
            venue,
            merchant,
            caseRecord,
            contributor,
            sourceAnalysis,
            visualAnalysis,
            forensicSummary: report.forensicSummary || '',
            radioEvidence,
        }));
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const keyFrameAssets = Array.isArray(submission?.keyFrameAssetIds)
        ? submission.keyFrameAssetIds
            .map((assetId) => data.assets.find((item) => item.id === assetId) || null)
            .filter(Boolean)
        : [];
    const audioDeconstructionAssets = Array.isArray(submission?.audioDeconstruction?.stems)
        ? submission.audioDeconstruction.stems
            .map((entry) => {
                const asset = entry?.assetId ? data.assets.find((item) => item.id === entry.assetId) || null : null;
                if (!asset) {
                    return null;
                }

                return {
                    stem: entry.stem || asset.metadata?.stem || null,
                    asset,
                };
            })
            .filter(Boolean)
        : [];

    return {
        packageVersion: 'evidence-package-v2',
        captureIntegrity: {
            submissionReference: submission?.reference || null,
            captureSessionId: submission?.captureSessionId || null,
            originSurface: submission?.source || null,
            consentVersion: submission?.consentVersion || null,
            durationSeconds: submission?.durationSeconds || null,
            mediaSha256: submission?.mediaSha256 || null,
            signatureStatus: getPresentationSignatureStatus(submission),
            clockSkewStatus: submission?.clockSkewFlag ? 'flagged' : 'clear',
            measuredOffsetsMs: {
                start: submission?.measuredStartOffsetMs ?? null,
                end: submission?.measuredEndOffsetMs ?? null,
            },
            timestamps: {
                localStartTime: submission?.localStartTime || null,
                localEndTime: submission?.localEndTime || null,
                finalizedAt: submission?.finalizedAt || null,
                processingStartedAt: submission?.processingStartedAt || null,
                processingCompletedAt: submission?.processingCompletedAt || null,
            },
            device: {
                model: submission?.deviceModel || null,
                osVersion: submission?.osVersion || null,
                appVersion: submission?.appVersion || null,
                deviceTrustBand: report.deviceTrustBand || null,
            },
            geolocation: {
                start: submission?.geolocationStart || null,
                end: submission?.geolocationEnd || null,
                trackAnalysis: submission?.gpsTrackAnalysis || null,
            },
            assets: {
                rawVideo: rawAsset ? {
                    assetId: rawAsset.id,
                    mimeType: rawAsset.mimeType,
                    sizeBytes: rawAsset.sizeBytes,
                    url: buildAssetUrl(req, rawAsset),
                } : null,
                derivedAudio: audioAsset ? {
                    assetId: audioAsset.id,
                    mimeType: audioAsset.mimeType,
                    sizeBytes: audioAsset.sizeBytes,
                    url: buildAssetUrl(req, audioAsset),
                } : null,
            },
        },
        radioContext: {
            collectionVersion: radioEvidence?.collectionVersion || null,
            limitations: radioEvidence?.limitations || [],
            wifi: wifiEvidence ? {
                ...wifiEvidence,
                summary: summarizeRadioEntry(wifiEvidence),
            } : null,
            bluetooth: bluetoothEvidence ? {
                ...bluetoothEvidence,
                summary: summarizeRadioEntry(bluetoothEvidence),
            } : null,
        },
        audioIdentification: {
            provider: 'ACRCloud',
            fingerprintSource: submission?.audioDeconstruction?.fingerprintStem
                ? 'audio_deconstruction_stem'
                : 'derived_audio',
            fingerprintStem: submission?.audioDeconstruction?.fingerprintStem || null,
            matchedSong: submission?.matchedSong || formatMatchedSong(songIdentity) || null,
            title: songIdentity?.title || report.title || null,
            artist: songIdentity?.artist || report.artist || null,
            label: songIdentity?.label || report.label || null,
            album: songIdentity?.album || null,
            releaseDate: songIdentity?.release_date || null,
            isrc: songIdentity?.external_ids?.isrc || null,
            upc: songIdentity?.external_ids?.upc || null,
            matchedTrackId: report.matchedTrackId || null,
            matchedTrackConfidence: report.matchedTrackConfidence ?? null,
        },
        audioDeconstruction: submission?.audioDeconstruction ? {
            status: submission.audioDeconstruction.status || 'unknown',
            provider: submission.audioDeconstruction.provider || 'demucs',
            model: submission.audioDeconstruction.model || null,
            device: submission.audioDeconstruction.device || null,
            jobId: submission.audioDeconstruction.jobId || null,
            preferredStem: submission.audioDeconstruction.preferredStem || null,
            peakSelectionStem: submission.audioDeconstruction.peakSelectionStem || null,
            fingerprintStem: submission.audioDeconstruction.fingerprintStem || null,
            usedForPeakSelection: Boolean(submission.audioDeconstruction.usedForPeakSelection),
            usedForFingerprinting: Boolean(submission.audioDeconstruction.usedForFingerprinting),
            summary: submission.audioDeconstruction.summary || '',
            error: submission.audioDeconstruction.error || null,
            artifacts: audioDeconstructionAssets.map(({ stem, asset }) => ({
                stem,
                assetId: asset.id,
                mimeType: asset.mimeType,
                sizeBytes: asset.sizeBytes,
                url: buildAssetUrl(req, asset),
            })),
        } : null,
        sourceAssessment: sourceAnalysis ? {
            ...sourceAnalysis,
            requestedMode: submission?.sourceClassifierMode || sourceAnalysis.classifierMode || null,
            analystNote: sourceAnalysis.explanation?.[0] || null,
            reviewedSource: sourceReview ? {
                reviewedClass: sourceReview.reviewedClass,
                notes: sourceReview.notes || '',
                reviewedAt: sourceReview.reviewedAt || null,
                reviewerId: sourceReview.reviewerId || null,
                isOverride: Boolean(sourceReview.isOverride),
            } : null,
        } : null,
        visualContext: visualAnalysis ? {
            ...visualAnalysis,
            peakWindows: visualAnalysis.peakWindows || [],
            frames: keyFrameAssets.map((asset) => ({
                assetId: asset.id,
                timestampSeconds: asset.metadata?.timestampSeconds ?? null,
                peakRank: asset.metadata?.peakRank ?? null,
                relativeIntensity: asset.metadata?.relativeIntensity ?? null,
                mimeType: asset.mimeType,
                url: buildAssetUrl(req, asset),
            })),
        } : (keyFrameAssets.length ? {
            peakWindows: [],
            frames: keyFrameAssets.map((asset) => ({
                assetId: asset.id,
                timestampSeconds: asset.metadata?.timestampSeconds ?? null,
                peakRank: asset.metadata?.peakRank ?? null,
                relativeIntensity: asset.metadata?.relativeIntensity ?? null,
                mimeType: asset.mimeType,
                url: buildAssetUrl(req, asset),
            })),
        } : null),
        locationDelta,
        applicationLayer: applicationAssessment ? {
            ...applicationAssessment,
        } : null,
        venueContext: {
            selectedVenue: submission?.selectedVenue || null,
            matchedVenue: venue ? {
                id: venue.id,
                name: venue.name,
                address: venue.address,
                city: venue.city || null,
                latitude: venue.latitude ?? null,
                longitude: venue.longitude ?? null,
                placeProviderId: venue.placeProviderId || null,
                placeProvider: venue.placeProvider || null,
            } : null,
            merchant: merchant ? {
                id: merchant.id,
                venueName: merchant.venueName,
                legalEntityName: merchant.legalEntityName || null,
                gstin: merchant.gstin || null,
                cityTier: merchant.cityTier || null,
                venueType: merchant.venueType || null,
                outletCount: merchant.outletCount || null,
                eventCapability: merchant.eventCapability || null,
            } : null,
            venueHistory: buildVenueHistorySummary(data, report),
        },
        rightsAndCaseContext: {
            org: org ? {
                id: org.id,
                name: org.name,
                type: org.type,
                slug: org.slug,
            } : null,
            rightsType: report.rightsType || null,
            rightsOrg: report.rightsOrg || null,
            licenseAssessment: report.licenseAssessment || null,
            analystStatus: report.analystStatus || null,
            estimatedRecoverableValueInr: report.estimatedRecoverableValueInr || 0,
            rewardEligibility: Boolean(report.rewardEligibility),
            rewardDisposition: report.rewardDisposition || null,
            case: caseRecord ? {
                id: caseRecord.id,
                reference: caseRecord.reference,
                caseStatus: caseRecord.caseStatus,
                licenseStatus: caseRecord.licenseStatus,
                evidenceCount: caseRecord.evidenceCount,
                planningBand: caseRecord.planningBand,
            } : null,
        },
        contributorContext: buildContributorPublicView(contributor, data),
        reviewTrail: {
            analystReviews: reviews.map((review) => ({
                id: review.id,
                reviewerId: review.reviewerId,
                verdict: review.verdict,
                tags: review.tags || [],
                notes: review.notes || '',
                reviewedAt: review.reviewedAt,
            })),
            sourceReviews: getSourceReviewsForReport(data, report.id).map((review) => ({
                id: review.id,
                reviewerId: review.reviewerId,
                reviewedClass: review.reviewedClass,
                notes: review.notes || '',
                reviewedAt: review.reviewedAt,
                predictedClass: review.predictedClass || null,
                predictedConfidence: review.predictedConfidence ?? null,
                predictedScore: review.predictedScore ?? null,
                predictedModelVersion: review.predictedModelVersion || null,
                isOverride: Boolean(review.isOverride),
            })),
        },
    };
};

const buildReportView = (req, data, report) => {
    const org = report.rightsOwnerOrgId ? data.orgs.find((item) => item.id === report.rightsOwnerOrgId) || null : null;
    const submission = data.submissions.find((item) => item.id === report.submissionId) || null;
    const venue = report.venueId ? data.venues.find((item) => item.id === report.venueId) || null : null;
    const rawAsset = submission?.rawVideoAssetId ? data.assets.find((item) => item.id === submission.rawVideoAssetId) || null : null;
    const audioAsset = submission?.derivedAudioAssetId ? data.assets.find((item) => item.id === submission.derivedAudioAssetId) || null : null;
    const reviews = data.analystReviews.filter((item) => item.reportId === report.id);
    const sourceReviews = getSourceReviewsForReport(data, report.id);
    const merchant = report.merchantMasterId ? data.merchantMaster.find((item) => item.id === report.merchantMasterId) || null : null;
    const caseRecord = findCaseForReport(data, report.id);
    const evidencePackage = buildEvidencePackage(req, data, {
        report,
        submission,
        venue,
        merchant,
        org,
        caseRecord,
        reviews,
        rawAsset,
        audioAsset
    });

    return {
        ...report,
        org,
        venue,
        merchant,
        case: buildCaseView(data, caseRecord),
        reviews,
        sourceReviews,
        evidencePackage,
        submission: submission ? {
            ...submission,
            rawVideoUrl: rawAsset ? buildAssetUrl(req, rawAsset) : null,
            derivedAudioUrl: audioAsset ? buildAssetUrl(req, audioAsset) : null
        } : null
    };
};

const PROTOTYPE_CASE_STAGES = ['New', 'Monitor / Enrich', 'Bad Case', 'Under Review', 'Agent Assignment', 'Ready For Legal', 'Recovery In Progress', 'Closed'];
const PROTOTYPE_STAGE_TRANSITIONS = {
    'New': ['Monitor / Enrich', 'Bad Case', 'Under Review'],
    'Monitor / Enrich': ['New', 'Under Review', 'Closed'],
    'Bad Case': ['New', 'Closed'],
    'Under Review': ['Agent Assignment', 'Ready For Legal', 'Recovery In Progress', 'Closed'],
    'Agent Assignment': ['Under Review', 'Recovery In Progress', 'Agent Assignment'],
    'Ready For Legal': ['Under Review', 'Closed', 'Ready For Legal'],
    'Recovery In Progress': ['Under Review', 'Closed', 'Ready For Legal', 'Recovery In Progress'],
    'Closed': ['Under Review'],
};

const isPrototypeCaseStage = (value) => PROTOTYPE_CASE_STAGES.includes(value);

const normalizePrototypeAssetUrl = (value) => {
    if (!value || typeof value !== 'string') {
        return value || '';
    }

    try {
        const parsed = new URL(value);
        return `${parsed.pathname}${parsed.search || ''}`;
    } catch {
        return value;
    }
};

const splitPrototypeArtists = (value) => {
    const raw = String(value || '').trim();
    if (!raw) {
        return ['Unknown Artist'];
    }

    const artists = raw
        .split(/\s*,\s*/)
        .map((entry) => entry.trim())
        .filter(Boolean);

    return artists.length ? artists : [raw];
};

const getPrototypeCaseRecordByIdentifier = (data, identifier) => {
    const directMatch = data.caseLedger.find((entry) => (
        entry.reference === identifier || entry.id === identifier
    )) || null;

    if (directMatch) {
        return directMatch;
    }

    const report = data.reports.find((entry) => (
        entry.reference === identifier
        || entry.id === identifier
        || `CASE-${String(entry.reference || '').replace(/^REP-?/i, '')}` === identifier
    )) || null;

    return report ? findCaseForReport(data, report.id) : null;
};

const getPrimaryReportForCaseRecord = (data, caseRecord) => {
    if (!caseRecord) {
        return null;
    }

    return (
        data.reports.find((report) => report.id === caseRecord.primaryReportId)
        || data.reports.find((report) => caseRecord.reportIds?.includes?.(report.id))
        || null
    );
};

const buildPrototypeCaseRecords = (data) => {
    const records = [];

    for (const report of data.reports) {
        const ledgerCase = findCaseForReport(data, report.id);
        const submission = data.submissions.find((entry) => entry.id === report.submissionId) || null;
        const reference = `CASE-${String(report.reference || report.id).replace(/^REP-?/i, '')}`;

        if (ledgerCase) {
            records.push({
                ...ledgerCase,
                id: report.id === ledgerCase.primaryReportId ? ledgerCase.id : `${ledgerCase.id}:${report.id}`,
                reference: report.id === ledgerCase.primaryReportId ? ledgerCase.reference : reference,
                primaryReportId: report.id,
                primarySubmissionId: report.submissionId,
                createdAt: report.createdAt || ledgerCase.createdAt,
                updatedAt: report.updatedAt || ledgerCase.updatedAt,
                isVirtualReportCase: report.id !== ledgerCase.primaryReportId,
                sourceCaseId: ledgerCase.id,
                sourceCaseReference: ledgerCase.reference,
            });
            continue;
        }

        records.push({
            id: `virtual:${report.id}`,
            reference,
            venueId: report.venueId || null,
            rightsOwnerOrgId: report.rightsOwnerOrgId || null,
            rightsType: report.rightsType || null,
            primaryContributorId: submission?.contributorId || null,
            primaryInstallId: submission?.installId || null,
            primaryReportId: report.id,
            primarySubmissionId: report.submissionId,
            reportIds: [report.id],
            corroborationReportIds: [],
            evidenceCount: 1,
            merchantMasterId: report.merchantMasterId || null,
            licenseStatus: report.licenseAssessment?.status || 'pending',
            licenseSource: report.licenseAssessment?.source || null,
            rewardEligible: Boolean(report.rewardEligibility),
            caseStatus: 'pending_license_verification',
            planningBand: report.planningBand || null,
            estimatedRecoverableValueInr: Number(report.estimatedRecoverableValueInr || 75000),
            realizedValueInr: 0,
            settlementSignedAt: null,
            outcomeType: null,
            tariffIds: [],
            collectionProbability: 0,
            nonComplianceMultiplier: 1,
            createdAt: report.createdAt || submission?.createdAt || new Date().toISOString(),
            updatedAt: report.updatedAt || report.createdAt || submission?.updatedAt || new Date().toISOString(),
            isVirtualReportCase: true,
            sourceCaseId: null,
            sourceCaseReference: null,
        });
    }

    return records;
};

const derivePrototypeStageFromCase = ({ caseRecord, primaryReport }) => {
    if (isPrototypeCaseStage(caseRecord?.authorityStage)) {
        return caseRecord.authorityStage;
    }

    const caseStatus = String(caseRecord?.caseStatus || '').toLowerCase();
    const analystStatus = String(primaryReport?.analystStatus || '').toLowerCase();

    if (
        caseStatus === 'realized'
        || caseStatus === 'licensed'
        || caseStatus === 'rejected'
        || Number(caseRecord?.realizedValueInr || 0) > 0
    ) {
        return 'Closed';
    }

    if (caseStatus === 'confirmed_actionable') {
        return 'Ready For Legal';
    }

    if (caseStatus === 'actionable' || analystStatus === 'confirmed') {
        return 'Under Review';
    }

    return 'New';
};

const buildPrototypeDefaultAuditTrail = ({ caseRecord, primaryReport, stage }) => {
    const createdAt = caseRecord?.createdAt || primaryReport?.createdAt || new Date().toISOString();
    const updatedAt = caseRecord?.updatedAt || primaryReport?.updatedAt || createdAt;
    const trail = [
        {
            id: `AUD-INIT-${caseRecord.id}`,
            timestamp: createdAt,
            action: 'Case Created',
            actor: 'System',
            newStage: 'New',
            details: 'Imported from the capture evidence pipeline.',
        },
    ];

    if (stage !== 'New') {
        trail.push({
            id: `AUD-SYNC-${caseRecord.id}`,
            timestamp: updatedAt,
            action: 'Stage Synced',
            actor: 'System',
            previousStage: 'New',
            newStage: stage,
            details: `Derived from legacy case state ${caseRecord.caseStatus || primaryReport?.analystStatus || 'unknown'}.`,
        });
    }

    return trail;
};

const getPrototypeAuditTrailForCase = ({ caseRecord, primaryReport, stage }) => {
    if (Array.isArray(caseRecord?.authorityAuditTrail) && caseRecord.authorityAuditTrail.length) {
        return caseRecord.authorityAuditTrail;
    }

    return buildPrototypeDefaultAuditTrail({ caseRecord, primaryReport, stage });
};

const buildPrototypeChainOfCustody = ({ reportView, caseRecord }) => {
    const capture = reportView?.evidencePackage?.captureIntegrity || {};
    const audio = reportView?.evidencePackage?.audioIdentification || {};
    const timeline = [];
    const deviceId = capture?.captureSessionId || capture?.device?.model || caseRecord?.primarySubmissionId || 'UNKNOWN-DEVICE';
    const mediaHash = capture?.mediaSha256 || 'sha256:pending';

    if (capture?.timestamps?.localStartTime || capture?.geolocation?.start?.capturedAt) {
        timeline.push({
            timestamp: capture.timestamps?.localStartTime || capture.geolocation.start.capturedAt,
            event: 'Initial Capture',
            actor: capture?.originSurface || 'Field Recorder',
            hash: mediaHash,
            deviceId,
            status: capture?.mediaSha256 ? 'Verified' : 'Pending',
        });
    }

    if (capture?.timestamps?.finalizedAt) {
        timeline.push({
            timestamp: capture.timestamps.finalizedAt,
            event: 'Payload Finalized',
            actor: capture?.signatureStatus === 'signed_and_verified' ? 'Integrity Service' : 'Finalize Service',
            hash: capture?.signatureStatus || 'unsigned_or_unverified',
            deviceId,
            status: capture?.signatureStatus === 'signed_and_verified' ? 'Verified' : 'Pending',
        });
    }

    if (capture?.timestamps?.processingCompletedAt) {
        timeline.push({
            timestamp: capture.timestamps.processingCompletedAt,
            event: 'Evidence Processing Completed',
            actor: 'Media Pipeline',
            hash: audio?.matchedTrackId ? `track:${audio.matchedTrackId}` : mediaHash,
            deviceId: 'PIPELINE',
            status: audio?.matchedTrackConfidence ? 'Verified' : 'Pending',
        });
    }

    if (!timeline.length) {
        timeline.push({
            timestamp: caseRecord?.createdAt || new Date().toISOString(),
            event: 'Case Created',
            actor: 'System',
            hash: mediaHash,
            deviceId,
            status: 'Pending',
        });
    }

    return timeline.sort((left, right) => new Date(left.timestamp) - new Date(right.timestamp));
};

// Two decoupled case scores replace the old qualityScore composite:
//   evidenceValidity   - is the capture real, trustworthy, and attributable to
//                        a venue? Independent of whether the song was identified.
//   enforcementReadiness - can we actually act? Requires a valid capture AND a
//                        resolved protected track AND a confirmed venue AND
//                        venue-scale playback AND no legal block. An unknown-track
//                        capture can be high-validity / low-readiness on purpose.
const BLOCKED_VENUE_STATUSES = ['wrong_venue_or_unit', 'coordinate_only', 'blocked', 'rejected'];
const AMBIGUOUS_VENUE_STATUSES = ['adjacent_venue_ambiguous'];

const toScoreBand = (score) => (score >= 67 ? 'high' : score >= 34 ? 'moderate' : 'low');

const computeEvidenceValidity = (signals) => {
    const tg = signals.trustGates || {};
    let score = 0;

    if (tg.mediaHashKey) score += 14;
    if (tg.payloadSignature) score += 14;
    if (tg.clockSkewDetection) score += 8;
    if (tg.geofencingContinuity) score += 6;
    if (tg.deviceTrustBand) score += 4;

    if (signals.sourceSupportsVenuePlayback) {
        score += 12 + Math.round(Math.min(1, Number(signals.sourceConfidence || 0)) * 6);
    } else if (signals.sourceIsNonMusic) {
        score -= 25;
    } else if (signals.sourceClass === 'likely_personal_device' || signals.sourceClass === 'personal_device') {
        score -= 6;
    }

    if (BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)) {
        score -= 30;
    } else if (AMBIGUOUS_VENUE_STATUSES.includes(signals.venueStatus)) {
        score += 4;
    } else {
        score += 14;
    }

    if (signals.withinEnvelope) score += 6;
    if (signals.selectedMatchedAligned) score += 4;
    if (signals.hasVenueCues) score += 8;

    const bounded = Math.max(0, Math.min(100, score));
    return signals.isBadCase ? Math.min(20, bounded) : bounded;
};

const computeEnforcementReadiness = (signals, validity) => {
    if (signals.isBadCase) return 0;

    let score = Math.round(validity * 0.5);
    if (signals.hasResolvedSong) score += 25;
    if (signals.sourceSupportsVenuePlayback) score += 12;
    if (!BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)
        && !AMBIGUOUS_VENUE_STATUSES.includes(signals.venueStatus)) {
        score += 8;
    }
    if (signals.hasRights) score += 6;
    if (['unlicensed', 'expired'].includes(signals.licenseStatus)) score += 8;

    let bounded = Math.max(0, Math.min(100, score));

    // Hard ceilings: nothing is enforcement-ready without these, regardless of
    // how strong the rest of the evidence is.
    if (!signals.hasResolvedSong) bounded = Math.min(bounded, 25);
    if (signals.sourceIsNonMusic) bounded = Math.min(bounded, 15);
    if (BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)) bounded = Math.min(bounded, 10);

    return bounded;
};

const buildCaseScores = (signals) => {
    const evidenceValidity = computeEvidenceValidity(signals);
    const enforcementReadiness = computeEnforcementReadiness(signals, evidenceValidity);
    return {
        evidenceValidity,
        evidenceValidityBand: toScoreBand(evidenceValidity),
        enforcementReadiness,
        enforcementReadinessBand: toScoreBand(enforcementReadiness),
    };
};

const deriveLiveCaseScores = ({ reportView, caseRecord }) => {
    const pkg = reportView?.evidencePackage || {};
    const capture = pkg.captureIntegrity || {};
    const audio = pkg.audioIdentification || {};
    const visual = pkg.visualContext || {};
    const rights = pkg.rightsAndCaseContext || {};
    const source = pkg.sourceAssessment || {};
    const locationDelta = pkg.locationDelta || {};
    const sourceClass = String(source?.sourceClass || '').toLowerCase();
    const hasResolvedSong = Number(audio?.matchedTrackConfidence || 0) > 0
        && Boolean(audio?.title && !/^unknown/i.test(String(audio.title)));

    return buildCaseScores({
        trustGates: {
            mediaHashKey: Boolean(capture?.mediaSha256),
            payloadSignature: capture?.signatureStatus === 'signed_and_verified',
            clockSkewDetection: capture?.clockSkewStatus === 'clear',
            geofencingContinuity: locationDelta?.withinAccuracyEnvelope !== false,
            deviceTrustBand: String(capture?.device?.deviceTrustBand || '').toLowerCase() === 'high',
        },
        sourceClass,
        sourceConfidence: Number(source?.confidence || 0),
        sourceSupportsVenuePlayback: source?.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceIsNonMusic: isNonMusicSourceClass(sourceClass),
        venueStatus: String(pkg?.venueContext?.attribution?.status || '').toLowerCase(),
        withinEnvelope: locationDelta?.withinAccuracyEnvelope === true,
        selectedMatchedAligned: locationDelta?.selectedMatchedAligned === true,
        hasVenueCues: (visual?.venueIdentitySignals || []).length > 0,
        hasResolvedSong,
        hasRights: Boolean(rights?.org?.name),
        licenseStatus: String(rights?.licenseAssessment?.status || '').toLowerCase() || null,
        isBadCase: false,
    });
};

const hasResolvedPrototypeSong = (song = {}) => {
    const title = String(song?.title || '').trim().toLowerCase();
    const isrc = String(song?.isrc || '').trim().toLowerCase();
    const upc = String(song?.upc || '').trim().toLowerCase();
    const hasTitle = title && !['unknown track', 'unknown', 'unavailable', 'n/a'].includes(title);
    const hasIdentifier = [isrc, upc].some((value) => value && !['unavailable', 'unknown', 'n/a', 'none'].includes(value));
    return Boolean(hasTitle && hasIdentifier);
};

// Venue-cue scoring (VENUE_TOKEN_STOPLIST, scoreVenueCueMatch) now lives in
// ./venueFingerprints.js so the server and the backfill script share one
// implementation. scoreVenueCueMatch is imported above.

const getImportedCaseWifiSummary = (caseData) => (
    caseData?.radioContext?.wifi?.summary
    || caseData?.radioContext?.wifi?.ssid
    || caseData?.scoring?.venueIdentityScore?.factors?.find((factor) => factor?.signal === 'Radio venue hint' || factor?.signal === 'Radio context captured')?.evidence?.wifiSummary
    || ''
);

// IMPORTANT: the AI narrative fields (performanceContext, visualSource) are NOT
// independent venue-identity evidence. The vision model is handed the claimed
// venue name and echoes it back ("the interior of 'Bean Theory Coffee'"), and it
// even names the venue while *contradicting* it ("an office, negating Maratha
// Katta"). Token-matching against them is circular and was producing false
// confirmations, so they are deliberately excluded. Real visual corroboration
// needs structured signage OCR (text actually read off signs in the frames);
// until that field exists, there is no trustworthy visual signal here.
const getImportedCaseVisualSignageText = (caseData) => cleanString(
    caseData?.absoluteProof?.detectedSignageText || ''
);

// Review-only venue resolver for imported prototype cases. POLICY: never
// rewrite the snitcher's selected venue; recommend only. See
// scoreVenueResolutionCandidates for the shared scoring logic.
const buildVenueResolutionReview = (caseData, fingerprintRegistry = []) => {
    const attribution = caseData?.venueAttribution || null;
    const status = String(attribution?.status || '').toLowerCase();
    const selectedName = attribution?.targetVenue || caseData?.location?.name || '';
    const rawCandidates = attribution?.nearbyVenueCandidates
        || caseData?.locationDelta?.nearbyVenueCandidates
        || [];

    const wifiText = getImportedCaseWifiSummary(caseData);
    const usableWifi = isUsableWifiCue(wifiText) ? wifiText : '';
    const wifiBssid = caseData?.radioContext?.wifi?.bssid || null;
    const visualText = getImportedCaseVisualSignageText(caseData);
    const caseId = caseData?.id || caseData?.reference || null;

    const scored = scoreVenueResolutionCandidates({
        selectedName,
        rawCandidates,
        usableWifi,
        wifiBssid,
        visualText,
        fingerprintRegistry,
        caseId,
    });

    return {
        evaluatedAt: new Date().toISOString(),
        policy: 'recommend_only_never_autocorrect',
        userSelectedVenue: selectedName || null,
        systemRecommendedVenue: scored.systemRecommendedVenue,
        recommendation: scored.recommendation,
        agreement: scored.agreement,
        confidence: scored.confidence,
        gpsVerdict: status || null,
        signalsAvailable: {
            wifiSsid: usableWifi || null,
            wifiBssid,
            visualSignage: Boolean(visualText),
            bssidFingerprint: Boolean(wifiBssid) && Array.isArray(fingerprintRegistry) && fingerprintRegistry.length > 0,
        },
        limitations: [
            'Venue identity is scored from the connected Wi-Fi SSID and the BSSID hardware fingerprint history.',
            'AI visual narrative is excluded as circular (it echoes the claimed venue name); independent signage OCR is not yet captured.',
            'BSSID corroboration requires at least one independent prior trusted case; a first-seen access point contributes no fingerprint signal until the registry is built.',
        ],
        candidates: scored.candidates,
        discrepancy: scored.discrepancy,
    };
};

const getImportedBadCaseReasons = (caseData) => {
    const reasons = [];
    const venueStatus = String(caseData?.venueAttribution?.status || '').toLowerCase();
    const venueName = String(caseData?.location?.name || '');
    const sourceAssessment = caseData?.sourceAssessment || null;
    const sourceClass = String(sourceAssessment?.sourceClass || '').toLowerCase();
    const sourceSignals = sourceAssessment?.signals || {};
    const silenceRatio = Number(sourceSignals.silenceRatio || 0);
    const overallRms = Number(sourceSignals.overallRms || 0);

    if (venueStatus === 'coordinate_only' || /^Approx\. Venue/i.test(venueName)) {
        reasons.push('coordinate_only_venue');
    }

    // Source determination is driven by the structured classifier first. The
    // narrative aiExplanation is only consulted when no structured source class
    // is available, so a text description of "music in a reverberant room" can
    // no longer override a classifier that says there is no music.
    if (sourceClass === 'no_music' || silenceRatio >= 0.9 || overallRms <= 0.0001) {
        reasons.push('silent_or_no_music_audio');
    }
    if (sourceClass === 'speech_ambience') {
        reasons.push('speech_or_ambience_no_music');
    }
    if (sourceClass === 'tv_screen') {
        reasons.push('tv_or_screen_media_source');
    }

    if (!sourceClass) {
        const visualText = cleanString([
            caseData?.absoluteProof?.performanceContext,
            caseData?.absoluteProof?.obstructionFlags,
            caseData?.aiExplanation,
        ].filter(Boolean).join(' '));
        if (visualText.includes('residential') || visualText.includes('living room') || visualText.includes('home')) {
            reasons.push('private_or_home_visual_context');
        }
        if (visualText.includes('checkerboard') || visualText.includes('television displaying')) {
            reasons.push('screen_or_test_pattern_visual');
        }
        if (visualText.includes('no audio') || visualText.includes('completely silent')) {
            reasons.push('silent_or_no_music_audio');
        }
    }

    return [...new Set(reasons)];
};

const deriveImportedCaseScores = (caseData, { hasResolvedSong, isBadCase, venueStatus }) => {
    const source = caseData?.sourceAssessment || {};
    const sourceClass = String(source?.sourceClass || '').toLowerCase();
    const trustGates = caseData?.trustGates || {};
    const locationDelta = caseData?.locationDelta || {};
    const frames = Array.isArray(caseData?.absoluteProof?.venueImages) ? caseData.absoluteProof.venueImages : [];
    const rightsAssociation = String(caseData?.songAssessment?.rightsAssociation || '');

    return buildCaseScores({
        trustGates: {
            mediaHashKey: Boolean(trustGates.mediaHashKey),
            payloadSignature: Boolean(trustGates.payloadSignature),
            clockSkewDetection: Boolean(trustGates.clockSkewDetection),
            geofencingContinuity: Boolean(trustGates.geofencingContinuity),
            deviceTrustBand: Boolean(trustGates.deviceTrustBand),
        },
        sourceClass,
        sourceConfidence: Number(source?.confidence || 0),
        sourceSupportsVenuePlayback: source?.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceIsNonMusic: isNonMusicSourceClass(sourceClass),
        venueStatus: String(venueStatus || caseData?.venueAttribution?.status || '').toLowerCase(),
        withinEnvelope: locationDelta?.withinAccuracyEnvelope === true,
        selectedMatchedAligned: locationDelta?.selectedMatchedAligned === true,
        hasVenueCues: frames.length > 0,
        hasResolvedSong,
        hasRights: Boolean(rightsAssociation) && !/pending/i.test(rightsAssociation),
        licenseStatus: String(caseData?.licenseResolution?.status || '').toLowerCase() || null,
        isBadCase,
    });
};

const buildSignalSummary = (sourceAssessment) => {
    if (!sourceAssessment) {
        return null;
    }
    const sourceClass = sourceAssessment.sourceClass || null;
    return {
        sourceClass,
        operationalLabel: sourceAssessment.operationalLabel || toOperationalSourceLabel(sourceClass),
        supportsVenuePlayback: sourceAssessment.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceScore: sourceAssessment.score ?? null,
        sourceConfidence: sourceAssessment.confidence ?? null,
        classifierMode: sourceAssessment.classifierMode || sourceAssessment.requestedMode || null,
    };
};

const normalizeImportedPrototypeCase = (caseData, fingerprintRegistry = []) => {
    // Drop the legacy score-sprawl fields so they cannot leak through the spread.
    // recoverableValue/expectedFine valuation is intentionally back-burnered (TBD)
    // until a real monetary model exists; we keep a single provisional value.
    const {
        qualityScore: _qualityScore,
        qualityScore10: _qualityScore10,
        scoreScale: _scoreScale,
        songEnforcementConfidence: _songEnforcementConfidence,
        venueSourceConfidence: _venueSourceConfidence,
        expectedFine: _expectedFine,
        readiness: _readiness,
        readiness_score: _readinessScore,
        readiness_band: _readinessBand,
        readiness_reasons: _readinessReasons,
        next_actions: _nextActions,
        prosecution_strength_score: _prosecutionScore,
        prosecution_strength_label: _prosecutionLabel,
        prosecution_strength_reasons: _prosecutionReasons,
        ...rest
    } = caseData;

    const sourceAssessment = caseData?.sourceAssessment || null;
    const hasResolvedSong = hasResolvedPrototypeSong(caseData?.songAssessment || {});
    const badCaseReasons = getImportedBadCaseReasons(caseData);
    const isBadCase = badCaseReasons.length >= 2;
    const stage = isBadCase ? 'Bad Case' : hasResolvedSong ? (caseData?.stage || 'New') : 'Monitor / Enrich';

    // Venue resolution is review-only: we never rewrite the snitcher's selected
    // venue or its GPS verdict. We attach what the system's identity signals
    // point to (and flag a mismatch for fraud review) and leave the original
    // selection intact for a human to confirm.
    const venueResolutionReview = buildVenueResolutionReview(caseData, fingerprintRegistry);

    const scores = deriveImportedCaseScores(caseData, {
        hasResolvedSong,
        isBadCase,
        venueStatus: caseData?.venueAttribution?.status,
    });

    return {
        ...rest,
        id: caseData?.id || caseData?.reference,
        venueResolutionReview,
        stage,
        isNew: stage === 'New',
        ...scores,
        recoverableValue: Number(caseData?.recoverableValue || 0),
        valuationStatus: 'tbd',
        badCaseReasons,
        enforcementBlockReason: isBadCase
            ? `Bad case: ${badCaseReasons.join(', ')}. Extract signals only; do not enrich for enforcement.`
            : hasResolvedSong ? null : 'Track identity is unresolved; keep monitoring/enriching before enforcement.',
        scoreRecomputedAt: caseData?.scoreRecomputedAt || new Date().toISOString(),
        signalSummary: buildSignalSummary(sourceAssessment),
    };
};

// Build the BSSID fingerprint registry from APPROVED venue identifiers only.
// This is what enforces the admin gate at resolution time: a proposed (not yet
// approved) identifier never influences venue resolution. Output shape matches
// what scoreBssidVenueMatch/lookupVenueByBssid expect (normalized bssid +
// venueKey + corroborating caseIds).
const buildFingerprintRegistryFromIdentifiers = (venueIdentifiers, venues) => {
    const venueById = new Map((venues || []).map((v) => [v.id, v]));
    const registry = [];
    for (const vid of venueIdentifiers || []) {
        if (vid.type !== 'wifi_bssid' || vid.status !== 'approved') continue;
        const venue = venueById.get(vid.venueId);
        if (!venue) continue;
        const normBssid = normalizeBssid(vid.normalizedValue || vid.value);
        if (!normBssid) continue;
        registry.push({
            bssid: normBssid,
            venueKey: canonicalVenueKey({ placeProviderId: venue.placeProviderId, name: venue.name }),
            placeProviderId: venue.placeProviderId || null,
            venueName: venue.name || null,
            caseIds: Array.isArray(vid.corroboratingCaseIds) ? vid.corroboratingCaseIds : [],
        });
    }
    return registry;
};

// Render a canonical case (cases + its primary evidenceSubmission) into the
// authority/CRM view. POLICY (workflow vs. diagnostics split):
//   - Derived diagnostics (scores, badCaseReasons, venueResolutionReview,
//     signalSummary) are recomputed on read from the preserved capture data.
//   - Workflow state (stage, statusFlags) is NOT recomputed: cases.stage is
//     authoritative and is passed through (mapped enum -> CRM label). We reuse
//     normalizeImportedPrototypeCase for the diagnostics + passthrough, then
//     overwrite the workflow fields with the canonical values.
const normalizeCanonicalCase = (caseRec, data, fingerprintRegistry) => {
    const primary = (data.evidenceSubmissions || []).find((s) => s.id === caseRec.primarySubmissionId);
    const legacyShape = primary?.raw?.legacyCase;
    if (!legacyShape) return null;

    const view = normalizeImportedPrototypeCase(legacyShape, fingerprintRegistry);

    // Canonical authority overrides (workflow state + cluster identity).
    view.id = caseRec.id;
    view.stage = stageToLabel(caseRec.stage);
    view.canonicalStage = caseRec.stage;
    view.isNew = caseRec.stage === 'new';
    view.statusFlags = Array.isArray(caseRec.statusFlags) ? caseRec.statusFlags : [];
    view.evidenceCount = caseRec.evidenceCount;
    view.submissionIds = caseRec.submissionIds;
    view.companyId = caseRec.companyId || null;
    view.resolvedVenueId = caseRec.resolvedVenueId || null;
    view.recoverableValue = Number(caseRec.recoverableValue || 0);
    view.timestamp = caseRec.openedAt || view.timestamp;
    return view;
};

// Map a production report (+ its submission/venue/asset) into the CRM's Case
// shape. Honesty rule (see ReportContract.md): never fabricate certainty.
// Monetary fields are 0 (no model exists), trust gates reflect only what the
// pipeline actually computes, aiExplanation is the disposition-free AI brief
// one-liner (never a synthesized verdict), and unresolved FKs surface as
// "pending analyst review" rather than invented ISRC/UPC/rights values.
const PROD_STATUS_TO_STAGE = {
    unreviewed: 'New',
    reviewing: 'Under Review',
    in_review: 'Under Review',
    confirmed: 'Ready For Legal',
    rejected: 'Closed',
    closed: 'Closed',
};

// Reverse map for the disposition write-path. The CRM speaks CaseStage labels;
// we persist the exact label on report.analyst_stage (lossless round-trip) AND
// the coarse analyst_status (so the contract and other consumers stay coherent).
const STAGE_TO_PROD_STATUS = {
    'New': 'unreviewed',
    'Under Review': 'reviewing',
    'Agent Assignment': 'reviewing',
    'Ready For Legal': 'confirmed',
    'Recovery In Progress': 'confirmed',
    'Closed': 'closed',
};

// The venue-selection delta is a deterministic, structured fact: when the
// corroboration engine's identity signals point at a DIFFERENT venue than the
// reporter selected, venue_resolution_review.discrepancy records both names +
// the reason. Surface it from there — never depend on the LLM brief to have
// mentioned it (it may not; see buildReviewBriefContext).
const buildVenueDelta = (vrr) => {
    const disc = vrr?.discrepancy || null;
    const selected = disc?.userSelectedVenue || vrr?.userSelectedVenue || null;
    const system = disc?.systemRecommendedVenue || vrr?.systemRecommendedVenue || null;
    if (!disc?.flagged || !system || system === selected) return null;
    return {
        flagged: true,
        userSelectedVenue: selected,
        systemRecommendedVenue: system,
        severity: disc.severity || null,
        basis: vrr?.signalsAvailable?.visualSignage ? 'visual_signage' : 'location_signals',
        note: disc.note || null,
    };
};

// "AI summary filter": deterministically relay the venue delta into the brief so
// it appears wherever the brief is shown — reflected in one_line (the prominent
// surface) AND as a cited conflict AND as a structured venue_delta field. If the
// LLM already named it, we still normalize a single canonical line.
const injectVenueDeltaIntoBrief = (brief, venueDelta) => {
    if (!venueDelta) return brief;
    const base = brief || buildFallbackReviewBrief();
    const deltaLine = `Reporter selected ${venueDelta.userSelectedVenue || 'a venue'}, but identity signals point to ${venueDelta.systemRecommendedVenue} (venue_resolution${venueDelta.basis === 'visual_signage' ? ', signage_ocr' : ''}).`;
    const priorConflicts = (Array.isArray(base.conflicts) ? base.conflicts : [])
        .filter((c) => !/identity signals point to|selected .* but/i.test(String(c)));
    const disputePrefix = `Venue disputed — ${venueDelta.userSelectedVenue} selected vs ${venueDelta.systemRecommendedVenue} identified. `;
    const priorOneLine = String(base.one_line || '');
    return {
        ...base,
        one_line: priorOneLine.startsWith('Venue disputed') ? priorOneLine : `${disputePrefix}${priorOneLine}`.trim(),
        conflicts: [deltaLine, ...priorConflicts],
        cited_signals: Array.from(new Set([...(base.cited_signals || []), 'venue_resolution'])),
        venue_delta: venueDelta,
    };
};

const joinWithAnd = (items) => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')}${items.length > 2 ? ',' : ''} and ${items[items.length - 1]}`);

// Deterministic, templated narrative — every line reads a real structured
// field, never an LLM call. A templated sentence is auditable and can't drift
// from the underlying facts the way asking a model to "narrate the case"
// could. Order matches the fixed story: integrity -> song -> source -> visual
// -> venue -> reviewable -> export.
const buildCaseNarrative = ({ submission, report, venueDelta, venueAttrStatus }) => {
    const lines = [];

    const integrityOk = Boolean(submission?.media_sha256) && submission?.signature_status === 'signed_and_verified';
    lines.push(integrityOk
        ? { id: 'integrity', tone: 'green', label: 'Trusted', text: 'This capture passed integrity checks.' }
        : { id: 'integrity', tone: 'red', label: 'Integrity gap', text: 'This capture has unresolved integrity gaps.' });

    const songIdentified = Boolean(report.title) && report.title !== 'Unknown Track';
    lines.push(songIdentified
        ? { id: 'song', tone: 'green', label: 'Identified', text: 'The song was identified.' }
        : { id: 'song', tone: 'red', label: 'Not identified', text: 'The song could not be identified.' });

    // Groq vision layer — NOT source_analysis (that's a deterministic audio
    // classifier; calling it "AI" would overclaim the same way the old
    // fabricated scores did).
    const playback = report.visual_analysis?.playbackContext;
    lines.push(
        playback === 'likely_installed_pa'
            ? { id: 'source', tone: 'green', label: 'PA likely', text: 'Advanced AI found signs of venue PA playback.' }
            : playback === 'likely_personal_device'
                ? { id: 'source', tone: 'amber', label: 'Personal device', text: 'Advanced AI found signs of personal-device playback.' }
                : playback
                    ? { id: 'source', tone: 'amber', label: 'Unclear', text: 'Advanced AI could not confirm venue playback.' }
                    : { id: 'source', tone: 'grey', label: 'Not run yet', text: 'Advanced playback analysis has not run yet.' }
    );

    // Visual line depends on AGREEMENT, not just presence — the same signage
    // signal that disputes the venue (below) must not also be reported as
    // "supporting" it. Mirrors what the venue line already concluded.
    const hasSignage = Boolean(report.visual_analysis?.signageOcr?.detectedSignageText);
    lines.push(
        !hasSignage
            ? { id: 'visual', tone: 'grey', label: 'No signage', text: 'No visual corroboration is available.' }
            : venueDelta?.flagged
                ? { id: 'visual', tone: 'red', label: 'Contradicts venue', text: 'Visual evidence points to a different venue than reported.' }
                : { id: 'visual', tone: 'green', label: 'Supports venue', text: 'Visual evidence supports the reported place.' }
    );

    // Network line ALWAYS renders, including the null case — "nullable is
    // allowed, silent null is not" (ReportContract.md). Most captures so far
    // have null wifiSsid/wifiBssid (Expo Go gates collection); say so plainly
    // rather than omitting the line when there's nothing to report.
    const vrrSignals = report.venue_resolution_review?.signalsAvailable || null;
    const selectedSignals = (report.venue_resolution_review?.nearbyVenueCandidates || [])
        .find((c) => c.isUserSelected)?.signals || [];
    const wifiContributed = selectedSignals.some((s) => s.signal === 'wifi_ssid' || s.signal === 'wifi_bssid');
    const wifiCaptured = Boolean(vrrSignals?.wifiSsid || vrrSignals?.wifiBssid);
    lines.push(
        wifiContributed
            ? { id: 'network', tone: 'green', label: 'Corroborates', text: 'Network signal (Wi-Fi) corroborates the venue.' }
            : wifiCaptured
                ? { id: 'network', tone: 'grey', label: 'No match', text: 'Network signal was captured but did not corroborate the venue.' }
                : { id: 'network', tone: 'grey', label: 'Not captured', text: 'No network signal was available for this capture.' }
    );

    const adjacentAmbiguity = Boolean(report.venue_resolution_review?.locationDelta?.adjacentVenueAmbiguity);
    const venueSupported = Boolean(venueAttrStatus) && venueAttrStatus.includes('supported');
    lines.push(
        venueDelta?.flagged
            ? { id: 'venue', tone: 'red', label: 'Disputed', text: `The declared venue is disputed — signals point to ${venueDelta.systemRecommendedVenue} instead.` }
            : venueSupported && adjacentAmbiguity
                ? { id: 'venue', tone: 'amber', label: 'Ambiguous', text: 'The declared venue is supported, but there is nearby-venue ambiguity.' }
                : venueSupported
                    ? { id: 'venue', tone: 'green', label: 'Supported', text: 'The declared venue is supported.' }
                    : { id: 'venue', tone: 'amber', label: 'Unresolved', text: 'Venue identity is unresolved.' }
    );

    lines.push(report.crm_readiness?.is_case_ready
        ? { id: 'reviewable', tone: 'green', label: 'Reviewable', text: 'The case is reviewable.' }
        : { id: 'reviewable', tone: 'red', label: 'Blocked', text: 'The case is not yet reviewable.' });

    // Export gate: analyst-owned gaps + license ONLY — deliberately excludes
    // matched_track_id (pipeline-owned per D3, not an analyst export blocker).
    const gateLabels = { resolve_rights_owner: 'ownership', resolve_merchant: 'merchant' };
    const blockers = (report.crm_readiness?.analyst_required_actions || [])
        .map((action) => gateLabels[action]).filter(Boolean);
    if (report.license_verdict?.status !== 'assessed') blockers.push('license');
    lines.push(blockers.length
        ? { id: 'export', tone: 'amber', label: 'Not ready', text: `It is not export-ready because ${joinWithAnd(blockers)} checks are unresolved.`, blockers }
        : { id: 'export', tone: 'green', label: 'Ready', text: 'It is export-ready.', blockers: [] });

    return lines;
};

const buildProductionAuthorityCase = (req, data, report) => {
    const prod = data.production || {};
    const submission = (prod.submissions || []).find((s) => s.id === report.submission_id) || null;
    const venue = report.venue_id ? (prod.venues || []).find((v) => v.id === report.venue_id) || null : null;
    const rawAsset = submission?.raw_video_asset_id
        ? (prod.assets || []).find((a) => a.id === submission.raw_video_asset_id) || null
        : null;
    // Relative /media URL — resolves same-origin in the CRM and through the tunnel.
    const videoUrl = rawAsset?.object_key ? `/media/${rawAsset.object_key}` : '';

    // Resolve any production asset id to its /media URL + metadata.
    const assetById = new Map((prod.assets || []).map((a) => [a.id, a]));
    const mediaUrlFor = (assetId) => {
        const a = assetId ? assetById.get(assetId) : null;
        return a?.object_key ? `/media/${a.object_key}` : '';
    };

    // ── Demucs: stem assets → CRM artifacts (resolve ids to playable URLs) ──
    // Persisted on the report as audio_deconstruction.stems [{stem, assetId}].
    const deconstruction = report.audio_deconstruction || null;
    const stemArtifacts = (deconstruction?.stems || [])
        .map((s) => {
            const a = assetById.get(s.assetId);
            if (!a?.object_key) return null;
            return {
                stem: s.stem,
                assetId: s.assetId,
                mimeType: a.mime_type || 'audio/wav',
                sizeBytes: a.size_bytes ?? null,
                url: `/media/${a.object_key}`,
            };
        })
        .filter(Boolean);
    // Expose the derived (full extracted) scene audio as a 'raw' lane so the CRM
    // can draw real raw-vs-isolated waveforms, not a synthetic one.
    const derivedAudioAsset = submission?.derived_audio_asset_id
        ? assetById.get(submission.derived_audio_asset_id) || null
        : null;
    if (derivedAudioAsset?.object_key) {
        stemArtifacts.unshift({
            stem: 'raw',
            assetId: derivedAudioAsset.id,
            mimeType: derivedAudioAsset.mime_type || 'audio/wav',
            sizeBytes: derivedAudioAsset.size_bytes ?? null,
            url: `/media/${derivedAudioAsset.object_key}`,
        });
    }
    const audioDeconstruction = deconstruction ? {
        status: deconstruction.status || 'unknown',
        provider: deconstruction.provider || 'demucs',
        model: deconstruction.model || null,
        device: deconstruction.device || null,
        jobId: deconstruction.jobId || null,
        preferredStem: deconstruction.preferredStem || null,
        peakSelectionStem: deconstruction.peakSelectionStem || null,
        fingerprintStem: deconstruction.fingerprintStem || null,
        usedForPeakSelection: Boolean(deconstruction.usedForPeakSelection),
        usedForFingerprinting: Boolean(deconstruction.usedForFingerprinting),
        summary: deconstruction.summary || '',
        error: deconstruction.error || null,
        artifacts: stemArtifacts,
    } : null;

    // ── Peak video frames → venueImages (CRM visual-enrichment surface) ──
    const frameUrls = (report.frame_asset_ids || []).map(mediaUrlFor).filter(Boolean);

    // ── Venue corroboration → flat locationDelta + venueAttribution gate ──
    const vrr = report.venue_resolution_review || null;
    const ld = vrr?.locationDelta || null;
    const selDist = ld?.selectedVenueDistanceMeters ?? null;
    const envelope = ld?.accuracyEnvelopeMeters ?? null;
    const withinEnvelope = (selDist != null && envelope != null) ? selDist <= envelope : null;
    const locationDelta = ld ? {
        selectedVenueDistanceStartMeters: selDist,
        selectedVenueDistanceEndMeters: selDist,
        accuracyStartMeters: ld.accuracyMeters ?? null,
        accuracyEndMeters: ld.accuracyMeters ?? null,
        accuracyEnvelopeMeters: envelope,
        withinAccuracyEnvelope: withinEnvelope,
        geoBucket: vrr?.recommendation || null,
    } : null;
    // Map the corroboration engine's recommendation to a status the CRM gate
    // reads. confirms_selected backed by a visual/signage signal is an honest
    // 'supported'; an alternate recommendation or discrepancy is 'adjacent
    // mismatch'. Never invent agreement the engine didn't report.
    const rec = String(vrr?.recommendation || '').toLowerCase();
    const hasVisualSignage = Boolean(vrr?.signalsAvailable?.visualSignage);
    const venueAttrStatus = !vrr ? null
        : rec.includes('confirms') ? (hasVisualSignage ? 'supported_by_visual_signage' : 'plausible_supported')
            : (rec.includes('alternate') || vrr?.discrepancy) ? 'adjacent_mismatch'
                : rec.includes('insufficient') ? 'unresolved'
                    : 'plausible';
    // Attribution confidence. The engine's raw confidence is GPS-geometry only;
    // when an independent visual/signage signal confirms the same venue, credit
    // it with a simple complement-product combination (never a fabricated 100%).
    // The GPS uncertainty stays visible via the deltas + adjacentCaptureRisk.
    const vrrConfidence = Number(vrr?.confidence);
    let attrConfidence = Number.isFinite(vrrConfidence) ? vrrConfidence : null;
    if (hasVisualSignage && rec.includes('confirms')) {
        const base = attrConfidence ?? 0.4;
        attrConfidence = 1 - (1 - base) * 0.5; // signage corroboration lifts it
    }
    const vrrDisc = vrr?.discrepancy || null;
    const vrrSelectedName = vrrDisc?.userSelectedVenue || vrr?.userSelectedVenue || submission?.selected_venue_context?.name || null;
    const vrrSystemName = vrrDisc?.systemRecommendedVenue || vrr?.systemRecommendedVenue || null;
    const venueAttribution = vrr ? {
        status: venueAttrStatus,
        // targetVenue = what the reporter selected; matchedVenue = what the
        // system's identity signals point to. When they differ (discrepancy
        // flagged) the venue gate renders the disagreement instead of a match.
        targetVenue: vrrSelectedName,
        actualSource: vrrSelectedName,
        matchedVenue: vrrSystemName,
        visualSource: hasVisualSignage
            ? (report.visual_analysis?.signageOcr?.detectedSignageText || 'visual signage')
            : null,
        selectedVenueDistanceStartMeters: selDist,
        selectedVenueDistanceEndMeters: selDist,
        accuracyEnvelopeMeters: envelope,
        withinAccuracyEnvelope: withinEnvelope,
        score: attrConfidence != null ? Math.round(attrConfidence * 100) : null,
        adjacentCaptureRisk: ld?.adjacentVenueAmbiguity
            ? `adjacent venue ~${Math.round(ld?.closestAlternateDeltaMeters ?? 0)}m away`
            : null,
        // Prefer the discrepancy note (names both venues + the reason) when the
        // reporter's selection is contradicted; else the engine's limitations.
        note: (vrrDisc?.flagged && vrrDisc?.note)
            ? vrrDisc.note
            : (typeof vrr?.limitations === 'string' ? vrr.limitations : null),
    } : null;

    const declaredVenue = submission?.selected_venue_context || null;
    const geo = submission?.geolocation_start || null;
    const locationName = venue?.name
        || declaredVenue?.name
        || submission?.capture_context?.business_name
        || 'Unverified location';

    const songResolved = Boolean(report.title) && report.title !== 'Unknown Track';
    const labelResolved = Boolean(report.label) && report.label !== 'Unknown Label';
    const rightsResolved = report.rights_owner_resolution?.status === 'resolved';
    const sigVerified = submission?.signature_status === 'signed_and_verified';
    const trackHasGps = Number(submission?.gps_track_analysis?.pointCount || 0) >= 2;
    // Compute the venue delta + AI-summary enrichment ONCE so every brief
    // surface (aiExplanation, contract.ai_review_brief, analysis.ai_review_brief)
    // tells the same story.
    const venueDelta = buildVenueDelta(vrr);
    const brief = injectVenueDeltaIntoBrief(report.ai_review_brief || null, venueDelta);
    const narrative = buildCaseNarrative({ submission, report, venueDelta, venueAttrStatus });
    // Persisted analyst stage round-trips losslessly; fall back to the coarse
    // analyst_status mapping for reports never touched by a reviewer.
    const stage = report.analyst_stage || PROD_STATUS_TO_STAGE[report.analyst_status || 'unreviewed'] || 'New';

    const chainOfCustody = [];
    if (submission) {
        chainOfCustody.push({
            timestamp: submission.created_at,
            event: 'Capture finalized & signed',
            actor: `Install ${String(submission.install_id || '').slice(0, 8)}`,
            hash: submission.media_sha256 ? `sha256:${submission.media_sha256.slice(0, 12)}…` : '—',
            deviceId: submission.install_id || '—',
            status: submission.has_valid_signature ? 'Verified' : 'Failed',
        });
    }
    chainOfCustody.push({
        timestamp: report.created_at,
        event: 'Phase 1 quick ID',
        actor: 'ACRCloud',
        hash: `match:${report.matched_track_confidence ?? 0}`,
        deviceId: 'pipeline',
        status: songResolved ? 'Verified' : 'Pending',
    });
    if (report.processing_stage === 'full') {
        chainOfCustody.push({
            timestamp: report.updated_at,
            event: 'Phase 2 analysis',
            actor: 'pipeline',
            hash: '—',
            deviceId: 'pipeline',
            status: 'Verified',
        });
    }

    return {
        id: report.id, // production report id — round-trips to the write path
        isNew: stage === 'New',
        timestamp: report.created_at,
        location: {
            name: locationName,
            lat: Number(venue?.location?.lat ?? geo?.lat ?? 0),
            lng: Number(venue?.location?.lng ?? geo?.lng ?? 0),
            city: venue?.city || '',
            address: venue?.address || declaredVenue?.address || '',
            phone: '',
            email: '',
        },
        pastOffences: 0,  // no corroboration/history model yet (single_report)
        expectedFine: 0,  // no monetary model — not assessed
        musicLabel: labelResolved ? report.label : '',
        videoProofUrl: videoUrl,
        aiExplanation: brief?.one_line || '', // disposition-free by construction
        trustGates: {
            mediaHashKey: Boolean(submission?.media_sha256),
            payloadSignature: sigVerified,
            clockSkewDetection: false,          // not computed in the pipeline
            geofencingContinuity: trackHasGps,  // real: continuous GPS track captured
            deviceTrustBand: false,             // device_trust_band is 'unscored' by design
            gpsTrackSigned: Boolean(submission?.gps_track_signed),      // GPS track hash was in the signed payload and verified at finalize
            venueCommitted: Boolean(submission?.venue_committed),      // venue was locked pre-capture and verified at finalize
        },
        songAssessment: {
            title: report.title || 'Unknown Track',
            artists: songResolved && report.artist !== 'Unknown Artist' ? [report.artist] : [],
            labelOwner: labelResolved ? report.label : '',
            isrc: report.isrc || '',
            upc: report.upc || '',
            rightsAssociation: rightsResolved ? (report.rights_org || 'Resolved') : 'Pending analyst review',
        },
        absoluteProof: {
            smallVideoUrl: videoUrl,
            venueImages: frameUrls,
            obstructionFlags: (report.visual_analysis?.obstructionFlags || []).join(', '),
            performanceContext: report.application_assessment?.locationContext || report.space_class || '',
        },
        // Phase 2 stem separation + venue corroboration, mapped into the flat
        // Case fields the detailed-evidence component reads (audioDeconstruction,
        // locationDelta, venueAttribution). Null until advanced processing ran.
        audioDeconstruction,
        locationDelta,
        venueAttribution,
        evidenceVaults: [{
            id: 'VAULT-1',
            name: 'Capture evidence',
            timestamp: report.created_at,
            videoUrl,
            images: [],
            notes: submission?.capture_context?.note || '',
        }],
        chainOfCustody,
        stage,
        qualityScore: 0,      // no quality model — not scored
        recoverableValue: 0,  // no monetary model — not assessed
        auditTrail: [
            {
                id: `AUD-${String(report.id).slice(0, 8)}`,
                timestamp: report.created_at,
                action: 'Case created from capture',
                actor: 'System',
                newStage: 'New',
            },
            ...(report.analyst_audit || []).map((entry) => ({
                id: entry.id,
                timestamp: entry.timestamp,
                action: entry.action,
                actor: entry.actor,
                previousStage: entry.previousStage,
                newStage: entry.newStage,
                details: entry.details || undefined,
            })),
        ],
        comments: [],
        // New contract surface — additive, consumed by the CRM UI in pass 2.
        contract: {
            capture_mode: submission?.capture_mode || 'standard',
            capture_mode_signed_supported: Boolean(submission?.capture_mode_signed_supported),
            processing_stage: report.processing_stage,
            space_class: report.space_class,
            license_verdict: report.license_verdict || null,
            crm_readiness: report.crm_readiness || null,
            ai_review_brief: brief,
            venue_delta: venueDelta,
            narrative,
            resolutions: {
                matched_track: report.matched_track_resolution || null,
                venue: report.venue_resolution || null,
                rights_owner: report.rights_owner_resolution || null,
                merchant: report.merchant_resolution || null,
            },
        },
        // Full Phase 2 analysis passthrough — every AI/forensic output the
        // pipeline produces, raw and unflattened. The flattened summaries above
        // (aiExplanation, absoluteProof.obstructionFlags/performanceContext) are
        // kept for back-compat; this block is the complete source so the CRM can
        // surface and arrange any of it. Null until Phase 2 (processing_stage
        // 'full') has run. signageOcr + peakWindows are nested in visual_analysis.
        analysis: {
            processing_stage: report.processing_stage,
            forensic_summary: report.forensic_summary || null,
            source_analysis: report.source_analysis || null,
            visual_analysis: report.visual_analysis || null,
            application_assessment: report.application_assessment || null,
            venue_resolution_review: report.venue_resolution_review || null,
            context_reconciliation: report.context_reconciliation || null,
            ai_review_brief: brief,
            venue_delta: venueDelta,
            license_verdict: report.license_verdict || null,
            space_class: report.space_class || null,
            audio_deconstruction: report.audio_deconstruction || null,
            // Radio evidence as captured. On the current iOS build wifi.ssid /
            // bssid / networks are null (Expo Go can't scan) — surfaced honestly
            // so the CRM can show "captured; SSID/BSSID pending native build"
            // rather than implying corroboration that isn't there.
            radio_context: submission?.radio_context || null,
        },
    };
};

const buildProductionAuthorityCases = (req, data) => (data.production?.reports || [])
    .map((report) => buildProductionAuthorityCase(req, data, report))
    .sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));

const buildAuthorityPrototypeCases = (req, data) => {
    // Production-first: the v2 capture pipeline writes to data.production.*.
    // Serve those as the CRM's cases (mapped to the Case shape) whenever any
    // exist. The legacy paths below remain only for pre-migration fixtures.
    if (Array.isArray(data.production?.reports) && data.production.reports.length) {
        return buildProductionAuthorityCases(req, data);
    }

    // Canonical path (preferred): serve from the new cases + evidenceSubmissions
    // collections once they are populated.
    if (Array.isArray(data.cases) && data.cases.length) {
        const fingerprintRegistry = buildFingerprintRegistryFromIdentifiers(data.venueIdentifiers, data.venues);
        return data.cases
            .map((caseRec) => normalizeCanonicalCase(caseRec, data, fingerprintRegistry))
            .filter(Boolean)
            .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
    }

    // Legacy fallback: imported prototypeCases blob (pre-migration).
    if (Array.isArray(data.prototypeCases) && data.prototypeCases.length) {
        return data.prototypeCases
            .map((caseData) => normalizeImportedPrototypeCase(caseData, data.venueFingerprints))
            .filter(Boolean)
            .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
    }

    const byId = new Map();

    for (const caseRecord of buildPrototypeCaseRecords(data)) {
        const caseView = buildPrototypeCaseView(req, data, caseRecord);
        if (caseView?.id) {
            byId.set(caseView.id, caseView);
        }
    }

    for (const importedCase of data.prototypeCases || []) {
        const caseView = normalizeImportedPrototypeCase(importedCase, data.venueFingerprints);
        if (caseView?.id) {
            byId.set(caseView.id, caseView);
        }
    }

    return [...byId.values()]
        .filter(Boolean)
        .sort((left, right) => new Date(right.timestamp) - new Date(left.timestamp));
};

const buildPrototypeCaseView = (req, data, caseRecord) => {
    const primaryReport = getPrimaryReportForCaseRecord(data, caseRecord);
    if (!primaryReport) {
        return null;
    }

    const reportView = buildReportView(req, data, primaryReport);
    const stage = derivePrototypeStageFromCase({ caseRecord, primaryReport });
    const auditTrail = getPrototypeAuditTrailForCase({ caseRecord, primaryReport, stage });
    const evidencePackage = reportView?.evidencePackage || {};
    const capture = evidencePackage?.captureIntegrity || {};
    const audio = evidencePackage?.audioIdentification || {};
    const visual = evidencePackage?.visualContext || {};
    const sourceAssessment = evidencePackage?.sourceAssessment || null;
    const venueContext = evidencePackage?.venueContext || {};
    const matchedVenue = venueContext?.matchedVenue || reportView?.venue || null;
    const selectedVenue = venueContext?.selectedVenue || reportView?.submission?.selectedVenue || null;
    const contributorPoint = capture?.geolocation?.end || capture?.geolocation?.start || null;
    const latitude = Number(
        matchedVenue?.latitude
        ?? selectedVenue?.latitude
        ?? contributorPoint?.lat
        ?? 20.5937
    );
    const longitude = Number(
        matchedVenue?.longitude
        ?? selectedVenue?.longitude
        ?? contributorPoint?.lon
        ?? 78.9629
    );
    const rawVideoUrl = normalizePrototypeAssetUrl(capture?.assets?.rawVideo?.url);
    const frameUrls = (visual?.frames || []).map((frame) => normalizePrototypeAssetUrl(frame.url)).filter(Boolean);
    const caseScores = deriveLiveCaseScores({ reportView, caseRecord });
    const pastOffences = Math.max(
        0,
        data.caseLedger.filter((entry) => entry.venueId === caseRecord.venueId && entry.reference !== caseRecord.reference).length,
    );
    const recoverableValue = Number(caseRecord?.estimatedRecoverableValueInr || reportView?.estimatedRecoverableValueInr || 0);
    const rightsAssociation = [
        evidencePackage?.rightsAndCaseContext?.org?.name,
        reportView?.rightsType,
    ].filter(Boolean).join(' / ') || 'Rights Context Pending';
    const vaultId = `${caseRecord.reference}-VAULT-1`;
    const audioDeconstruction = evidencePackage?.audioDeconstruction ? {
        ...evidencePackage.audioDeconstruction,
        artifacts: (evidencePackage.audioDeconstruction.artifacts || []).map((artifact) => ({
            ...artifact,
            url: normalizePrototypeAssetUrl(artifact.url),
        })),
    } : null;
    const existingAudit = Array.isArray(caseRecord?.authorityAuditTrail) ? caseRecord.authorityAuditTrail : [];
    const hasBeenSentToAgent = stage === 'Agent Assignment'
        || existingAudit.some((entry) => entry?.newStage === 'Agent Assignment');
    const assignmentType = caseRecord?.authorityAssignmentType
        || (stage === 'Agent Assignment' ? 'Agent' : null)
        || (stage === 'Ready For Legal' ? 'Lawyer' : null)
        || undefined;

    return {
        id: caseRecord.reference,
        isNew: stage === 'New',
        timestamp: reportView?.createdAt || caseRecord?.createdAt || new Date().toISOString(),
        location: {
            name: matchedVenue?.name || selectedVenue?.name || reportView?.submission?.matchedVenue || 'Venue Unresolved',
            lat: Number.isFinite(latitude) ? latitude : 20.5937,
            lng: Number.isFinite(longitude) ? longitude : 78.9629,
            city: matchedVenue?.city || selectedVenue?.city || 'Unknown City',
            address: matchedVenue?.address || selectedVenue?.address || 'Address unavailable',
            phone: 'Not available',
            email: 'Not available',
        },
        pastOffences,
        recoverableValue,
        valuationStatus: 'tbd',
        musicLabel: audio?.label || reportView?.label || evidencePackage?.rightsAndCaseContext?.org?.name || 'Unknown Label',
        videoProofUrl: rawVideoUrl || '',
        aiExplanation: reportView?.forensicSummary || '',
        trustGates: {
            mediaHashKey: Boolean(capture?.mediaSha256),
            payloadSignature: capture?.signatureStatus === 'signed_and_verified',
            clockSkewDetection: capture?.clockSkewStatus === 'clear',
            geofencingContinuity: evidencePackage?.locationDelta?.withinAccuracyEnvelope !== false,
            deviceTrustBand: String(capture?.device?.deviceTrustBand || '').toLowerCase() === 'high',
        },
        songAssessment: {
            title: audio?.title || reportView?.title || 'Unknown Track',
            artists: splitPrototypeArtists(audio?.artist || reportView?.artist),
            labelOwner: audio?.label || reportView?.label || evidencePackage?.rightsAndCaseContext?.org?.name || 'Unknown Label',
            isrc: audio?.isrc || 'Unavailable',
            upc: audio?.upc || 'Unavailable',
            rightsAssociation,
        },
        absoluteProof: {
            smallVideoUrl: rawVideoUrl || '',
            venueImages: frameUrls,
            obstructionFlags: (visual?.obstructionFlags || []).join('. ') || 'No major obstruction flags.',
            performanceContext: visual?.summary || reportView?.forensicSummary || 'Evidence context is still being synthesized.',
        },
        audioDeconstruction,
        sourceAssessment,
        signalSummary: buildSignalSummary(sourceAssessment),
        evidenceVaults: [
            {
                id: vaultId,
                name: 'Evidence Vault 1',
                timestamp: reportView?.createdAt || caseRecord?.createdAt || new Date().toISOString(),
                videoUrl: rawVideoUrl || '',
                images: frameUrls,
                notes: visual?.summary || reportView?.forensicSummary || 'Primary evidence package imported from the backend.',
                moreProofRequested: false,
            },
        ],
        selectedVaultIds: [vaultId],
        chainOfCustody: buildPrototypeChainOfCustody({ reportView, caseRecord }),
        stage,
        ...caseScores,
        assignedTo: caseRecord?.authorityAssignedTo || undefined,
        notes: caseRecord?.authorityNotes || undefined,
        assignmentType,
        agentResolutionNote: caseRecord?.authorityAgentResolutionNote || undefined,
        agentActionTaken: caseRecord?.authorityAgentActionTaken || undefined,
        hasBeenSentToAgent,
        resolvedByAgentName: caseRecord?.authorityResolvedByAgentName || undefined,
        auditTrail,
        comments: [],
        unreadComments: false,
        unreadMajorChanges: stage === 'New',
    };
};

const filterReportsForUser = (data, portalUser) => {
    if (portalUser.isPlatformAdmin) {
        return data.reports;
    }

    return data.reports.filter((report) => report.rightsOwnerOrgId === portalUser.orgId);
};

const computeRepeatOffenderScore = (reports) => {
    const now = Date.now();
    let score = 0;
    const songs = new Set();

    for (const report of reports) {
        const ageDays = (now - new Date(report.createdAt).getTime()) / (24 * 60 * 60 * 1000);
        if (ageDays <= 90 && report.analystStatus === 'confirmed') {
            score += 5;
        } else if (ageDays <= 30 && report.analystStatus === 'unreviewed' && report.matchedTrackConfidence >= 0.7) {
            score += 2;
        }
        if (ageDays <= 90) {
            songs.add(`${cleanString(report.title)}::${cleanString(report.artist)}`);
        }
    }

    score += songs.size;
    return score;
};

const buildDashboardPayload = (data, reports, portalUser) => {
    const reportsByVenue = new Map();
    const reportsBySong = new Map();
    const reportsByCity = new Map();
    const now = Date.now();
    const visibleCaseIds = new Set(reports.map((report) => report.caseId).filter(Boolean));
    const visibleCases = data.caseLedger.filter((entry) => visibleCaseIds.has(entry.id));
    const visibleRewards = data.rewardLedger.filter((reward) => visibleCases.some((entry) => entry.id === reward.caseId));

    for (const report of reports) {
        const venue = report.venueId ? data.venues.find((item) => item.id === report.venueId) || null : null;
        const venueKey = venue?.id || 'unmatched';
        const venueBucket = reportsByVenue.get(venueKey) || { venue, reports: [] };
        venueBucket.reports.push(report);
        reportsByVenue.set(venueKey, venueBucket);

        const songKey = `${report.title}::${report.artist}`;
        reportsBySong.set(songKey, (reportsBySong.get(songKey) || 0) + 1);

        const cityKey = venue?.city || 'Unknown';
        reportsByCity.set(cityKey, (reportsByCity.get(cityKey) || 0) + 1);
    }

    const topRepeatOffenders = [...reportsByVenue.values()]
        .map(({ venue, reports: venueReports }) => ({
            venue,
            reportCount: venueReports.length,
            confirmedCount: venueReports.filter((report) => report.analystStatus === 'confirmed').length,
            lastSeenAt: venueReports.reduce((latest, report) => latest > report.createdAt ? latest : report.createdAt, venueReports[0]?.createdAt || null),
            repeatOffenderScore: computeRepeatOffenderScore(venueReports),
            uniqueSongs: new Set(venueReports.map((report) => `${report.title}::${report.artist}`)).size
        }))
        .sort((left, right) => right.repeatOffenderScore - left.repeatOffenderScore)
        .slice(0, 10);

    const topSongs = [...reportsBySong.entries()]
        .map(([key, count]) => {
            const [title, artist] = key.split('::');
            return { title, artist, count };
        })
        .sort((left, right) => right.count - left.count)
        .slice(0, 10);

    const topCities = [...reportsByCity.entries()]
        .map(([city, count]) => ({ city, count }))
        .sort((left, right) => right.count - left.count)
        .slice(0, 10);

    const reportsLastDays = (days) => reports.filter((report) => now - new Date(report.createdAt).getTime() <= days * 24 * 60 * 60 * 1000).length;
    const casePackets = portalUser.isPlatformAdmin
        ? data.casePackets
        : data.casePackets.filter((packet) => packet.orgId === portalUser.orgId);

    return {
        totals: {
            totalReports: reports.length,
            confirmedReports: reports.filter((report) => report.analystStatus === 'confirmed').length,
            uniqueVenues: new Set(reports.map((report) => report.venueId || 'unmatched')).size,
            exportedCasePackets: casePackets.length,
            eligibleCases: visibleCases.filter((entry) => entry.rewardEligible).length,
            estimatedRecoverableValueInr: visibleCases.reduce((sum, entry) => sum + Number(entry.estimatedRecoverableValueInr || 0), 0),
            realizedValueInr: visibleCases.reduce((sum, entry) => sum + Number(entry.realizedValueInr || 0), 0),
            heldRewardLiabilityInr: visibleRewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
            confirmationRate: reports.length ? Number((reports.filter((report) => report.analystStatus === 'confirmed').length / reports.length).toFixed(2)) : 0,
            reportsLast7Days: reportsLastDays(7),
            reportsLast30Days: reportsLastDays(30),
            reportsLast90Days: reportsLastDays(90)
        },
        topRepeatOffenders,
        topSongs,
        topCities
    };
};

const getImportPayload = (req) => req.file?.buffer || req.body.csv || '';

const getMobileUserInstalls = (data, mobileUserId) => (data.production?.device_installs || []).filter((install) => install.mobile_user_id === mobileUserId);

// Submissions live in two stores depending on which capture pipeline wrote
// them: legacy /api/mobile/capture/submissions writes camelCase rows into
// data.submissions; the v2 pipeline (/api/mobile/v2/capture/submissions)
// writes snake_case rows into data.production.submissions. Every user-facing
// read (list, trust, rewards) needs both, or v2 captures are invisible.
const getMobileUserSubmissions = (data, mobileUserId) => (
    (data.production?.submissions || []).filter((submission) => submission.mobile_user_id === mobileUserId)
);

// Production submission rows are snake_case and store derived fields
// (matched song, source analysis, analyst status) on a linked report row
// rather than on the submission itself. Legacy rows are camelCase and carry
// all of that inline. This distinguishes them without mutating either.
const isProductionSubmission = (submission) => Object.prototype.hasOwnProperty.call(submission, 'mobile_user_id');

const getSubmissionCreatedAt = (submission) => submission.createdAt || submission.created_at;

const findProductionReportForSubmission = (data, submission) => (
    (submission.report_ids || [])
        .map((reportId) => data.production?.reports?.find((report) => report.id === reportId))
        .find(Boolean) || null
);

const getMobileSubmissionRewardTotals = (data, submissionId) => ({
    held: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'held')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
    paid: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'paid')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
    reversed: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'reversed')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
});

const getMobileSubmissionRewardState = (data, submission) => {
    const totals = getMobileSubmissionRewardTotals(data, submission.id);
    if (totals.paid > 0) {
        return 'paid';
    }
    if (totals.held > 0) {
        return 'held';
    }
    if (totals.reversed > 0) {
        return 'reversed';
    }
    return submission.rewardState || 'pending';
};

const buildLegacyMobileSubmissionSummary = (data, submission) => {
    const rewardTotals = getMobileSubmissionRewardTotals(data, submission.id);
    const sourceAnalysis = submission.sourceAnalysis || null;
    const radioEvidence = submission.radioEvidence || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    return {
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.createdAt,
        duration_seconds: Number(submission.durationSeconds || 0),
        file_size: Number(submission.fileSize || 0),
        media_hash: submission.mediaSha256 || null,
        start_lat: submission.geolocationStart?.lat ?? null,
        start_lng: submission.geolocationStart?.lon ?? null,
        start_accuracy: submission.geolocationStart?.accuracy ?? null,
        end_lat: submission.geolocationEnd?.lat ?? null,
        end_lng: submission.geolocationEnd?.lon ?? null,
        end_accuracy: submission.geolocationEnd?.accuracy ?? null,
        device_model: submission.deviceModel || submission.deviceSnapshot?.deviceModel || null,
        app_version: submission.appVersion || null,
        business_name: submission.businessName || null,
        gstin: submission.gstin || null,
        note: submission.note || null,
        selected_venue_name: submission.selectedVenue?.name || null,
        selected_venue_address: submission.selectedVenue?.address || null,
        selected_venue_place_provider_id: submission.selectedVenue?.placeProviderId || null,
        selected_venue_provider: submission.selectedVenue?.provider || null,
        matched_venue: submission.matchedVenue || null,
        matched_song: submission.matchedSong || formatMatchedSong(submission.songIdentity) || null,
        analyst_result: submission.analystResult || null,
        source_classifier_mode: submission.sourceClassifierMode || null,
        source_model_version: sourceAnalysis?.modelVersion || null,
        source_class: sourceAnalysis?.sourceClass || null,
        source_confidence: sourceAnalysis?.confidence ?? null,
        source_score: sourceAnalysis?.score ?? null,
        source_summary: sourceAnalysis?.explanation?.[0] || null,
        radio_evidence: radioEvidence,
        wifi_status: wifiEvidence?.status || null,
        wifi_summary: summarizeRadioEntry(wifiEvidence),
        bluetooth_status: bluetoothEvidence?.status || null,
        bluetooth_summary: summarizeRadioEntry(bluetoothEvidence),
        reward_state: getMobileSubmissionRewardState(data, submission),
        reward_amount: rewardTotals.paid || rewardTotals.held || 0,
        rejection_reason: submission.processingError || null,
    };
};

// Mirrors buildLegacyMobileSubmissionSummary's output shape so the frontend
// (which only knows the response JSON, not which pipeline wrote it) renders
// v2/production submissions identically to legacy ones. Derived analysis
// fields (matched song, source class, analyst status) live on the linked
// report row, not the submission row -- see productionSchema.js.
const buildProductionSubmissionSummary = (data, submission) => {
    const rewardTotals = getMobileSubmissionRewardTotals(data, submission.id);
    const report = findProductionReportForSubmission(data, submission);
    const sourceAnalysis = report?.source_analysis || null;
    const radioEvidence = submission.radio_context || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const venueContext = submission.selected_venue_context || null;
    const recognized = Boolean(report?.title && report.title !== 'Unknown Track');
    return {
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.created_at,
        duration_seconds: Number(submission.duration_seconds || 0),
        capture_mode: submission.capture_mode || 'standard',
        capture_mode_signed_supported: Boolean(submission.capture_mode_signed_supported),
        file_size: Number(submission.file_size || 0),
        media_hash: submission.media_sha256 || null,
        start_lat: submission.geolocation_start?.lat ?? null,
        start_lng: submission.geolocation_start?.lng ?? null,
        start_accuracy: submission.geolocation_start_raw?.accuracy ?? null,
        end_lat: submission.geolocation_end?.lat ?? null,
        end_lng: submission.geolocation_end?.lng ?? null,
        end_accuracy: submission.geolocation_end_raw?.accuracy ?? null,
        device_model: submission.device_model || null,
        app_version: submission.app_version || null,
        business_name: submission.capture_context?.business_name || null,
        gstin: submission.capture_context?.gstin || null,
        note: submission.capture_context?.note || null,
        selected_venue_name: venueContext?.name || null,
        selected_venue_address: venueContext?.address || null,
        selected_venue_place_provider_id: venueContext?.place_provider_id || null,
        selected_venue_provider: venueContext?.place_provider || null,
        matched_venue: venueContext?.name || null,
        matched_song: recognized ? formatMatchedSong({ title: report.title, artist: report.artist }) : null,
        analyst_result: report && report.analyst_status !== 'unreviewed' ? report.analyst_status : null,
        source_classifier_mode: submission.capture_context?.source_classifier_mode || null,
        source_model_version: sourceAnalysis?.modelVersion || null,
        source_class: sourceAnalysis?.sourceClass || null,
        source_confidence: sourceAnalysis?.confidence ?? null,
        source_score: sourceAnalysis?.score ?? null,
        source_summary: sourceAnalysis?.explanation?.[0] || null,
        radio_evidence: radioEvidence,
        wifi_status: wifiEvidence?.status || null,
        wifi_summary: summarizeRadioEntry(wifiEvidence),
        bluetooth_status: bluetoothEvidence?.status || null,
        bluetooth_summary: summarizeRadioEntry(bluetoothEvidence),
        reward_state: getMobileSubmissionRewardState(data, submission),
        reward_amount: rewardTotals.paid || rewardTotals.held || 0,
        rejection_reason: null,
    };
};

const buildMobileSubmissionSummary = (data, submission) => (
    isProductionSubmission(submission)
        ? buildProductionSubmissionSummary(data, submission)
        : buildLegacyMobileSubmissionSummary(data, submission)
);

const buildMobileTrustPayload = (data, mobileUser) => {
    const submissions = getMobileUserSubmissions(data, mobileUser.id);
    const confirmedCount = submissions.filter((submission) => (
        submission.status === 'confirmed_actionable'
        || submission.status === 'paid'
    )).length;
    const confirmationRate = submissions.length
        ? Number(((confirmedCount / submissions.length) * 100).toFixed(0))
        : 0;
    const limits = {
        new: { daily_limit: 3, hold_days: 14 },
        trusted: { daily_limit: 10, hold_days: 7 },
        'high-trust': { daily_limit: 25, hold_days: 3 },
        restricted: { daily_limit: 0, hold_days: 30 },
        banned: { daily_limit: 0, hold_days: 0 },
    };

    return {
        trust_tier: mobileUser.trustTier || 'new',
        limits: limits[mobileUser.trustTier] || limits.new,
        submission_count: submissions.length,
        confirmed_count: confirmedCount,
        confirmation_rate: confirmationRate,
        restrictions: mobileUser.restrictions || [],
    };
};

const buildMobileRewardsPayload = (data, mobileUser) => {
    const submissions = getMobileUserSubmissions(data, mobileUser.id);
    const submissionIds = new Set(submissions.map((submission) => submission.id));
    const rewards = data.rewardLedger.filter((reward) => submissionIds.has(reward.submissionId));

    return {
        pending: rewards.filter((reward) => reward.status === 'pending').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        held: rewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        paid: rewards.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        ...buildMobileTrustPayload(data, mobileUser),
        reward_items: rewards
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
            .map((reward) => ({
                reference_id: submissions.find((submission) => submission.id === reward.submissionId)?.reference || reward.submissionId,
                stage: reward.stage || 'stage_1',
                amount: Number(reward.amountInr || 0),
                state: reward.status,
            })),
    };
};

app.post('/api/auth/login', async (req, res) => {
    try {
        const session = await loginPortalUser(req.body);
        res.json(session);
    } catch (error) {
        res.status(401).json({ error: error.message });
    }
});

app.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.portalUser });
});

app.get('/api/auth/demo-accounts', async (req, res) => {
    if (process.env.NODE_ENV === 'production') {
        return res.status(404).json({ error: 'Unavailable in production' });
    }

    const accounts = await listDemoUsers();
    res.json({
        accounts: accounts.map((account) => ({
            ...account,
            currentTotpCode: getCurrentTotpCode(account.totpSecret),
            currentTotpExpiresAt: new Date(getTotpExpiryEpochMs()).toISOString()
        }))
    });
});

// Verified-phone status for a session/user payload. Signup binds a phone
// (continuity-of-person, spec addendum 2026-07-15); the app gates on this.
const buildPhoneStatus = (data, mobileUserId) => {
    const sim = prodFindActiveUserSim(data, mobileUserId);
    return {
        phone_verified: Boolean(sim),
        phone_e164_masked: sim ? maskPhone(sim.phone_e164) : null,
    };
};

app.post('/api/mobile/auth/signup', async (req, res) => {
    try {
        const session = await signupMobileUser(req.body);
        // Phone-primary signup: the number is stored on the account but not yet
        // verified — the app routes straight to the verify-phone step.
        res.json({ ...session, phone_verified: false, phone_e164_masked: null });
    } catch (error) {
        const status = ['Email already registered', 'Phone already registered'].includes(error.message) ? 409 : 400;
        res.status(status).json({ error: error.message });
    }
});

// "Finish account setup" (post-signup, optional): attach email / display name.
// Email is contact info, not the identifier — skippable, repeatable.
app.post('/api/mobile/auth/complete-setup', requireMobileAuth, async (req, res) => {
    try {
        const user = await completeAccountSetup(req.mobileUser.id, req.body || {});
        res.json({ user });
    } catch (error) {
        const status = error.message === 'Email already registered' ? 409 : 400;
        res.status(status).json({ error: error.message });
    }
});

app.post('/api/mobile/auth/login', async (req, res) => {
    try {
        const session = await loginMobileUser(req.body);
        const data = await readPlatformData();
        res.json({ ...session, ...buildPhoneStatus(data, session.user_id) });
    } catch (error) {
        if (error?.message === 'Invalid credentials') {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        // Database/schema/network failures are service failures, not bad
        // passwords. Do not turn them into 401s or leak SQL details to clients.
        console.error('[mobile-auth] login service failure:', error);
        res.status(503).json({
            code: 'auth_service_unavailable',
            error: 'Authentication service is temporarily unavailable. Please retry shortly.',
        });
    }
});

app.get('/api/mobile/auth/me', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    res.json({
        user: toMobileUserPublic(req.mobileUser),
        ...buildPhoneStatus(data, req.mobileUser.id),
    });
}));

app.get('/api/health', async (req, res) => {
    try {
        const payload = await buildHealthPayload({ ffmpegPath });
        res.status(payload.status === 'ok' ? 200 : 503).json(payload);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: 'Failed to build health payload',
            details: error.message
        });
    }
});

app.get('/api/user/profile', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    const installs = getMobileUserInstalls(data, req.mobileUser.id);
    const trust = buildMobileTrustPayload(data, req.mobileUser);

    res.json({
        ...toMobileUserPublic(req.mobileUser),
        install_count: installs.length,
        install_ids: installs.map((install) => install.install_id),
        submission_count: trust.submission_count,
        confirmed_count: trust.confirmed_count,
    });
}));

app.get('/api/user/trust', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    res.json(buildMobileTrustPayload(data, req.mobileUser));
}));

app.get('/api/user/rewards', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    res.json(buildMobileRewardsPayload(data, req.mobileUser));
}));

app.get('/api/user/submissions', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPlatformData();
    const requestedStatus = String(req.query.status || 'all');
    const normalizedStatus = requestedStatus.replace(/\s+/g, '_');
    let submissions = getMobileUserSubmissions(data, req.mobileUser.id);

    if (requestedStatus && requestedStatus !== 'all') {
        submissions = submissions.filter((submission) => (
            submission.status === requestedStatus
            || submission.status === normalizedStatus
            || submission.status.replace(/_/g, ' ') === requestedStatus
        ));
    }

    res.json(
        submissions
            .sort((a, b) => new Date(getSubmissionCreatedAt(b)).getTime() - new Date(getSubmissionCreatedAt(a)).getTime())
            .map((submission) => buildMobileSubmissionSummary(data, submission))
    );
}));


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
app.post('/api/admin/installs/:installId/keys/:keyId/approve', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    const approved = await mutatePlatformData((data) => prodApproveDeviceKeyRotation(data, {
        installId: req.params.installId,
        keyRowId: req.params.keyId,
        approvedBy: req.portalUser?.id || req.user?.id || 'platform_admin',
    }));

    if (!approved) {
        return res.status(404).json({ error: 'No matching pending key for this install' });
    }
    res.json({
        install_id: req.params.installId,
        device_key_id: approved.id,
        status: approved.status,
        activated_at: approved.activated_at,
    });
}));

// Key history for an install — admin visibility into enrollment/rotations.
app.get('/api/admin/installs/:installId/keys', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    const keys = prodFindDeviceKeys(data, req.params.installId).map((row) => ({
        ...row,
        public_key: `${String(row.public_key || '').slice(0, 24)}…`,
    }));
    res.json({ install_id: req.params.installId, keys });
});

// ─── OTP-gated re-enrollment (Device Identity & Key Lifecycle v1) ────────────

const E164_RE = /^\+[1-9]\d{6,14}$/;
const maskPhone = (phone) => (typeof phone === 'string' && phone.length >= 4
    ? `${phone.slice(0, 3)}••••${phone.slice(-2)}` : '••••');

// Resolve which phone a re-enrollment OTP may go to. Once a verified phone is
// on file, the OTP MUST go to that number — a reinstalling attacker with stolen
// account credentials cannot redirect the code to their own phone (this is the
// continuity-of-person upgrade, spec addendum 2026-07-15). Accounts with no
// phone on file (pre-addendum signups) fall back to the supplied number.
const resolveReenrollPhone = (data, mobileUser, suppliedPhone) => {
    const sim = prodFindActiveUserSim(data, mobileUser.id);
    // Strongest anchor first: the verified sim, then the phone the account was
    // created with (phone-primary identity), then — legacy email accounts with
    // neither — the supplied number.
    const anchor = sim?.phone_e164 || mobileUser.phoneE164 || null;
    if (anchor) {
        if (suppliedPhone && suppliedPhone !== anchor) {
            return { error: 'phone_mismatch', masked: maskPhone(anchor) };
        }
        return { phone: anchor, onFile: true, masked: maskPhone(anchor) };
    }
    if (!E164_RE.test(String(suppliedPhone || ''))) {
        return { error: 'phone_required' };
    }
    return { phone: suppliedPhone, onFile: false, masked: maskPhone(suppliedPhone) };
};

// Send an OTP to the phone for a live re-enrollment challenge. The verifier is
// fail-closed (mock only in dev; none = reject). Emits phone_verification_requested.
app.post('/api/mobile/identity/otp/request', requireMobileAuth, asyncRoute(async (req, res) => {
    const p = (a, b) => pickFirstDefined(req.body?.[a], req.body?.[b]);
    const challengeId = p('challenge_id', 'challengeId');
    const installId = p('install_id', 'installId');
    const suppliedPhone = p('phone_e164', 'phoneE164');
    if (!challengeId || !installId) {
        return res.status(400).json({ error: 'challenge_id and install_id are required' });
    }

    const data = await readPlatformData();
    const { challenge, reason } = prodGetLiveEnrollmentChallenge(data, {
        challengeId, installId, mobileUserId: req.mobileUser.id,
    });
    if (!challenge) {
        return res.status(reason === 'binding_mismatch' ? 403 : 409)
            .json({ code: `challenge_${reason}`, error: `Enrollment challenge is ${reason.replace('_', ' ')}.` });
    }

    const resolved = resolveReenrollPhone(data, req.mobileUser, suppliedPhone || null);
    if (resolved.error === 'phone_mismatch') {
        return res.status(403).json({
            code: 'phone_mismatch',
            error: `Re-enrollment codes go to your verified number ${resolved.masked}. Use that number.`,
            phone_e164_masked: resolved.masked,
        });
    }
    if (resolved.error) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required.' });
    }
    const phone = resolved.phone;

    await getOtpVerifier().send(challengeId, phone);
    await mutatePlatformData((draft) => prodInsertIdentityEvent(draft, {
        mobile_user_id: req.mobileUser.id,
        install_id: installId,
        event_type: 'phone_verification_requested',
        actor_type: 'snitcher',
        actor_id: req.mobileUser.id,
        payload: { challenge_id: challengeId, phone_e164_masked: resolved.masked, verifier: getOtpVerifier().name, phone_on_file: resolved.onFile },
    }));
    res.json({ sent: true, challenge_id: challengeId, phone_e164_masked: resolved.masked, phone_on_file: resolved.onFile });
}));

// Verify the OTP and, on success, activate the re-enrolled key (retire the old
// one) and record the verified phone. Idempotent for the missed-response retry.
app.post('/api/mobile/identity/otp/verify', requireMobileAuth, asyncRoute(async (req, res) => {
    const p = (a, b) => pickFirstDefined(req.body?.[a], req.body?.[b]);
    const challengeId = p('challenge_id', 'challengeId');
    const installId = p('install_id', 'installId');
    const suppliedPhone = p('phone_e164', 'phoneE164');
    const code = p('code', 'otp');
    if (!challengeId || !installId || !code) {
        return res.status(400).json({ error: 'challenge_id, install_id and code are required' });
    }

    const data = await readPlatformData();
    // Same on-file rule as /otp/request: the code is only ever checked against
    // the verified number when one exists.
    const resolved = resolveReenrollPhone(data, req.mobileUser, suppliedPhone || null);
    if (resolved.error === 'phone_mismatch') {
        return res.status(403).json({ code: 'phone_mismatch', error: 'Codes are sent to your verified number only.', phone_e164_masked: resolved.masked });
    }
    if (resolved.error) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required.' });
    }
    const phone = resolved.phone;
    const live = prodGetLiveEnrollmentChallenge(data, { challengeId, installId, mobileUserId: req.mobileUser.id });
    // Missed-response retry: challenge already consumed but the new key is
    // active → idempotent success (spec §7).
    if (!live.challenge && live.reason === 'binding_mismatch') {
        return res.status(403).json({ code: 'challenge_binding_mismatch', error: 'This challenge does not belong to this device/account.' });
    }
    if (live.reason === 'already_consumed') {
        const active = prodFindDeviceKeys(data, installId).find((k) => k.status === 'active');
        if (active && prodKeyFingerprint(active.public_key) === live.challenge.new_public_key_fp) {
            return res.json({ enrolled: true, device_key_id: active.id, idempotent: true });
        }
        return res.status(409).json({ code: 'challenge_already_consumed', error: 'Enrollment challenge was already used.' });
    }
    if (!live.challenge) {
        return res.status(409).json({ code: `challenge_${live.reason}`, error: `Enrollment challenge is ${live.reason.replace('_', ' ')}.` });
    }

    const ok = await getOtpVerifier().check(challengeId, phone, code);
    if (!ok) {
        return res.status(401).json({ code: 'otp_invalid', error: 'That code is incorrect or expired.' });
    }

    const result = await mutatePlatformData((draft) => {
        // Re-validate inside the transaction (TOCTOU): another verify may have
        // consumed it. activateReenrolledKey is idempotent on an already-active key.
        const fresh = prodGetLiveEnrollmentChallenge(draft, { challengeId, installId, mobileUserId: req.mobileUser.id });
        const challenge = fresh.challenge || draft.production.enrollment_challenges.find((c) => c.id === challengeId);
        if (!challenge) return { error: 'challenge_vanished' };
        prodUpsertUserSim(draft, { mobileUserId: req.mobileUser.id, phoneE164: phone, verifiedAt: new Date().toISOString() });
        prodInsertIdentityEvent(draft, {
            mobile_user_id: req.mobileUser.id,
            install_id: installId,
            event_type: 'phone_verified',
            actor_type: 'snitcher',
            actor_id: req.mobileUser.id,
            payload: { challenge_id: challengeId },
        });
        return prodActivateReenrolledKey(draft, { installId, challenge, reason: 'reinstall', authorizationMethod: 'otp' });
    });

    if (result.error || result.outcome === 'no_pending_key') {
        return res.status(409).json({ code: 'reenrollment_failed', error: 'No pending key to activate for this challenge.' });
    }
    res.json({ enrolled: true, device_key_id: result.activeKey.id });
}));

// ─── Signup phone verification (spec addendum 2026-07-15) ───────────────────
// Binds a verified phone to the account at signup so later re-enrollments are
// continuity-of-person (the reinstall OTP goes to THIS number). Same verifier,
// same user_sims/identity_events plumbing as re-enrollment; no challenge row is
// needed — the account is already authenticated and no key is being swapped.
// Verification is keyed `phone:<user_id>` (Twilio Verify keys on the number).

app.post('/api/mobile/identity/phone/request', requireMobileAuth, asyncRoute(async (req, res) => {
    const phone = pickFirstDefined(req.body?.phone_e164, req.body?.phoneE164);
    if (!E164_RE.test(String(phone || ''))) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required, e.g. +919812345678.' });
    }

    const data = await readPlatformData();
    const sim = prodFindActiveUserSim(data, req.mobileUser.id);
    // v1: changing an already-verified number is out of scope (would need
    // possession proof of the OLD number). Re-verifying the same number is fine.
    if (sim && sim.phone_e164 !== phone) {
        return res.status(403).json({
            code: 'phone_change_not_allowed',
            error: `This account is verified with ${maskPhone(sim.phone_e164)}. Changing numbers requires support.`,
            phone_e164_masked: maskPhone(sim.phone_e164),
        });
    }
    // Phone-primary identity: the verification target must be the number the
    // account was created with — it IS the account identifier.
    if (!sim && req.mobileUser.phoneE164 && req.mobileUser.phoneE164 !== phone) {
        return res.status(403).json({
            code: 'phone_mismatch',
            error: `Verify the number this account was created with (${maskPhone(req.mobileUser.phoneE164)}).`,
            phone_e164_masked: maskPhone(req.mobileUser.phoneE164),
        });
    }

    await getOtpVerifier().send(`phone:${req.mobileUser.id}`, phone);
    await mutatePlatformData((draft) => prodInsertIdentityEvent(draft, {
        mobile_user_id: req.mobileUser.id,
        install_id: null,
        event_type: 'phone_verification_requested',
        actor_type: 'snitcher',
        actor_id: req.mobileUser.id,
        payload: { context: 'signup', phone_e164_masked: maskPhone(phone), verifier: getOtpVerifier().name },
    }));
    res.json({ sent: true, phone_e164_masked: maskPhone(phone) });
}));

app.post('/api/mobile/identity/phone/verify', requireMobileAuth, asyncRoute(async (req, res) => {
    const phone = pickFirstDefined(req.body?.phone_e164, req.body?.phoneE164);
    const code = pickFirstDefined(req.body?.code, req.body?.otp);
    if (!E164_RE.test(String(phone || '')) || !code) {
        return res.status(400).json({ error: 'phone_e164 and code are required' });
    }

    const data = await readPlatformData();
    const sim = prodFindActiveUserSim(data, req.mobileUser.id);
    if (sim && sim.phone_e164 === phone) {
        // Already verified with this number — idempotent success (client retry).
        return res.json({ phone_verified: true, phone_e164_masked: maskPhone(phone), idempotent: true });
    }
    if (sim && sim.phone_e164 !== phone) {
        return res.status(403).json({ code: 'phone_change_not_allowed', error: 'This account already has a verified number.', phone_e164_masked: maskPhone(sim.phone_e164) });
    }
    if (!sim && req.mobileUser.phoneE164 && req.mobileUser.phoneE164 !== phone) {
        return res.status(403).json({ code: 'phone_mismatch', error: 'Verify the number this account was created with.', phone_e164_masked: maskPhone(req.mobileUser.phoneE164) });
    }

    const ok = await getOtpVerifier().check(`phone:${req.mobileUser.id}`, phone, code);
    if (!ok) {
        return res.status(401).json({ code: 'otp_invalid', error: 'That code is incorrect or expired.' });
    }

    await mutatePlatformData((draft) => {
        // FK rule: production.mobile_users must exist before user_sims references it.
        const legacyUser = draft.mobileUsers.find((u) => u.id === req.mobileUser.id) || req.mobileUser;
        mirrorMobileUser(draft, legacyUser);
        const simRow = prodUpsertUserSim(draft, { mobileUserId: req.mobileUser.id, phoneE164: phone, verifiedAt: new Date().toISOString() });
        prodInsertIdentityEvent(draft, {
            mobile_user_id: req.mobileUser.id,
            install_id: null,
            event_type: 'phone_verified',
            actor_type: 'snitcher',
            actor_id: req.mobileUser.id,
            payload: { context: 'signup', user_sim_id: simRow.id },
        });
    });
    res.json({ phone_verified: true, phone_e164_masked: maskPhone(phone) });
}));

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

app.get('/api/portal/dashboard', requireAuth, async (req, res) => {
    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser);
    res.json({
        org: req.portalUser.org,
        ...buildDashboardPayload(data, reports, req.portalUser)
    });
});

app.get('/api/portal/reports', requireAuth, async (req, res) => {
    const data = await readPlatformData();
    let reports = filterReportsForUser(data, req.portalUser);

    if (req.query.status) {
        reports = reports.filter((report) => report.analystStatus === req.query.status);
    }
    if (req.query.venueId) {
        reports = reports.filter((report) => report.venueId === req.query.venueId);
    }

    res.json({
        reports: reports
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .map((report) => buildReportView(req, data, report))
    });
});

app.get('/api/portal/reports/:id', requireAuth, async (req, res) => {
    const data = await readPlatformData();
    const report = filterReportsForUser(data, req.portalUser).find((item) => item.id === req.params.id);
    if (!report) {
        return res.status(404).json({ error: 'Report not found' });
    }

    res.json({ report: buildReportView(req, data, report) });
});

app.post('/api/portal/reports/:id/review', requireAuth, async (req, res) => {
    const result = await mutatePlatformData((data) => {
        const visible = filterReportsForUser(data, req.portalUser);
        const report = visible.find((item) => item.id === req.params.id);
        if (!report) {
            throw new Error('Report not found');
        }

        report.analystStatus = req.body.verdict;
        report.updatedAt = new Date().toISOString();

        const review = {
            id: crypto.randomUUID(),
            reportId: report.id,
            reviewerId: req.portalUser.sub,
            verdict: req.body.verdict,
            tags: req.body.tags || [],
            notes: req.body.notes || '',
            reviewedAt: new Date().toISOString()
        };
        data.analystReviews.push(review);

        const caseRecord = report.caseId ? data.caseLedger.find((entry) => entry.id === report.caseId) || null : null;
        if (caseRecord) {
            caseRecord.updatedAt = new Date().toISOString();
            if (req.body.verdict === 'confirmed') {
                caseRecord.caseStatus = caseRecord.rewardEligible ? 'confirmed_actionable' : caseRecord.caseStatus;
                const contributor = caseRecord.primaryContributorId
                    ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null
                    : null;
                const merchant = caseRecord.merchantMasterId
                    ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null
                    : null;
                ensureStageRewardsForCase({
                    data,
                    caseRecord,
                    report,
                    contributor,
                    merchant,
                    createdAt: new Date().toISOString(),
                    verdict: 'confirmed'
                });
            } else if (req.body.verdict === 'rejected' && caseRecord.primaryReportId === report.id) {
                caseRecord.caseStatus = 'rejected';
                reverseRewardEntriesForCase(data, caseRecord.id, 'Primary report rejected during analyst review');
            }
        }
        return report;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({ ok: true, reportId: result.id, analystStatus: result.analystStatus });
});

app.post('/api/portal/reports/:id/source-review', requireAuth, async (req, res) => {
    let sourceReviewInput;
    try {
        sourceReviewInput = normalizeSourceReviewInput(req.body);
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    const result = await mutatePlatformData((data) => {
        const visible = filterReportsForUser(data, req.portalUser);
        const report = visible.find((item) => item.id === req.params.id);
        if (!report) {
            throw new Error('Report not found');
        }

        const reviewedAt = new Date().toISOString();
        const sourceReview = createSourceReviewEntry({
            report,
            reviewerId: req.portalUser.sub,
            input: sourceReviewInput,
            reviewedAt,
        });

        data.sourceReviews.push(sourceReview);
        report.sourceReview = sourceReview;
        report.updatedAt = reviewedAt;

        return {
            reportId: report.id,
            sourceReview,
        };
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({
        ok: true,
        reportId: result.reportId,
        sourceReview: result.sourceReview,
    });
});

app.get('/api/portal/venues/:id', requireAuth, async (req, res) => {
    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser).filter((report) => report.venueId === req.params.id);
    const venue = data.venues.find((item) => item.id === req.params.id);
    const coverage = data.venueCoverage.filter((item) => item.venueId === req.params.id);
    const merchant = data.merchantMaster.find((item) => item.venueId === req.params.id) || null;
    const licenseStatuses = data.licenseStatus.filter((item) => item.venueId === req.params.id);
    const cases = data.caseLedger.filter((entry) => entry.venueId === req.params.id);

    if (!venue) {
        return res.status(404).json({ error: 'Venue not found' });
    }

    res.json({
        venue,
        merchant,
        coverage,
        licenseStatuses,
        metrics: {
            totalReports: reports.length,
            confirmedReports: reports.filter((report) => report.analystStatus === 'confirmed').length,
            repeatOffenderScore: computeRepeatOffenderScore(reports),
            uniqueSongs: new Set(reports.map((report) => `${report.title}::${report.artist}`)).size,
            lastSeenAt: reports.reduce((latest, report) => latest > report.createdAt ? latest : report.createdAt, venue.lastSeenAt || null)
        },
        reports: reports.map((report) => buildReportView(req, data, report)),
        cases: cases.map((entry) => buildCaseView(data, entry))
    });
});

app.post('/api/portal/case-packets', requireAuth, async (req, res) => {
    const reportIds = req.body.reportIds || [];
    if (!Array.isArray(reportIds) || !reportIds.length) {
        return res.status(400).json({ error: 'reportIds is required' });
    }

    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser).filter((report) => reportIds.includes(report.id));
    if (!reports.length) {
        return res.status(404).json({ error: 'No reports available for export' });
    }

    const exportReports = reports.map((report) => {
        const view = buildReportView(req, data, report);
        return {
            ...view,
            venueHistory: buildVenueHistorySummary(data, report)
        };
    });
    const exportedAt = new Date().toISOString();
    const exportPayload = {
        casePacketVersion: 'case-packet-v2',
        exportedAt,
        exportedBy: {
            userId: req.portalUser.sub,
            orgId: req.portalUser.orgId,
        },
        reportCount: exportReports.length,
        reports: exportReports,
    };

    const asset = await saveAsset({
        buffer: Buffer.from(JSON.stringify(exportPayload, null, 2)),
        fileName: `case-packet-${Date.now()}.json`,
        mimeType: 'application/json',
        kind: 'case-packets',
        metadata: { reportIds, casePacketVersion: exportPayload.casePacketVersion, reportCount: exportReports.length }
    });

    const casePacket = await mutatePlatformData((draft) => {
        const packet = {
            id: crypto.randomUUID(),
            orgId: req.portalUser.orgId,
            reportIds,
            exportAssetId: asset.id,
            exportedBy: req.portalUser.sub,
            exportedAt
        };
        draft.casePackets.push(packet);
        draft.reports.forEach((report) => {
            if (reportIds.includes(report.id)) {
                report.exportStatus = 'exported';
                report.updatedAt = new Date().toISOString();
            }
        });
        return packet;
    });

    res.json({
        casePacketId: casePacket.id,
        exportUrl: buildAssetUrl(req, asset)
    });
});

app.post('/api/portal/cases/:id/outcome', requireAuth, async (req, res) => {
    const realizedValueInr = Number(req.body.realizedValueInr || 0);
    if (!Number.isFinite(realizedValueInr) || realizedValueInr <= 0) {
        return res.status(400).json({ error: 'realizedValueInr must be a positive number' });
    }

    const result = await mutatePlatformData((data) => {
        const visibleReportIds = new Set(filterReportsForUser(data, req.portalUser).map((report) => report.id));
        const caseRecord = data.caseLedger.find((entry) => entry.id === req.params.id && entry.reportIds?.some((reportId) => visibleReportIds.has(reportId)));
        if (!caseRecord) {
            throw new Error('Case not found');
        }
        if (!caseRecord.rewardEligible) {
            throw new Error('Case is not reward eligible');
        }

        caseRecord.realizedValueInr = realizedValueInr;
        caseRecord.settlementSignedAt = req.body.settlementSignedAt || new Date().toISOString().slice(0, 10);
        caseRecord.outcomeType = req.body.outcomeType || 'license_signed';
        caseRecord.caseStatus = 'realized';
        caseRecord.updatedAt = new Date().toISOString();

        const primaryReport = data.reports.find((report) => report.id === caseRecord.primaryReportId) || null;
        const contributor = caseRecord.primaryContributorId
            ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null
            : null;
        const merchant = caseRecord.merchantMasterId
            ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null
            : null;
        const existingReward = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.outcomeBonus && reward.status !== 'reversed');

        if (!existingReward && contributor && merchant) {
            createRewardLedgerEntry({
                data,
                caseRecord,
                report: primaryReport,
                contributor,
                stage: REWARD_STAGE_KEYS.outcomeBonus,
                amountInr: calculateOutcomeBonus({ merchant, realizedValueInr }),
                createdAt: new Date().toISOString(),
                notes: 'Stage 3 realized outcome bonus',
                metadata: {
                    outcomeType: caseRecord.outcomeType
                }
            });
        }

        return caseRecord;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(400).json({ error: result.error.message });
    }

    const data = await readPlatformData();
    const updatedCase = data.caseLedger.find((entry) => entry.id === result.id) || null;
    res.json({ case: buildCaseView(data, updatedCase) });
});

app.get('/api/authority-prototype/cases', asyncRoute(async (req, res) => {
    const data = await readPlatformData();

    res.json({
        cases: buildAuthorityPrototypeCases(req, data),
        generatedAt: new Date().toISOString(),
    });
}));

app.post('/api/authority-prototype/cases/:id/stage', async (req, res) => {
    const nextStage = req.body?.stage;
    const actorRole = String(req.body?.actorRole || 'Admin').trim() || 'Admin';
    const details = String(req.body?.note || '').trim();

    if (!isPrototypeCaseStage(nextStage)) {
        return res.status(400).json({ error: 'Invalid prototype case stage' });
    }

    const result = await mutatePlatformData((data) => {
        // Production-first: if the id is a production report, persist the analyst
        // stage there. We store the exact CaseStage label (analyst_stage) for a
        // lossless round-trip plus the coarse analyst_status for the contract.
        // Stage changes do not touch FK resolutions, so no crm_readiness recompute
        // is needed here (FK resolution is a separate action).
        const prodReport = (data.production?.reports || []).find((entry) => entry.id === req.params.id);
        if (prodReport) {
            const currentStage = prodReport.analyst_stage
                || PROD_STATUS_TO_STAGE[prodReport.analyst_status || 'unreviewed']
                || 'New';
            if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
            }
            if (currentStage !== nextStage) {
                const now = new Date().toISOString();
                prodReport.analyst_stage = nextStage;
                prodReport.analyst_status = STAGE_TO_PROD_STATUS[nextStage] || prodReport.analyst_status || 'unreviewed';
                prodReport.updated_at = now;
                if (details) prodReport.analyst_note = details;
                if (!Array.isArray(prodReport.analyst_audit)) prodReport.analyst_audit = [];
                prodReport.analyst_audit.push({
                    id: crypto.randomUUID(),
                    timestamp: now,
                    action: 'Stage Updated',
                    actor: actorRole,
                    previousStage: currentStage,
                    newStage: nextStage,
                    details: details || null,
                });
            }
            return { production: true, id: prodReport.id };
        }

        // Canonical path: stage lives on cases.stage (enum). The frontend speaks
        // CRM labels; we validate the transition in label space (existing graph)
        // then persist the enum + append a caseEvent. This is the authoritative
        // write once cases are populated -- no split-brain with the read path.
        const canonicalCase = (data.cases || []).find((entry) => entry.id === req.params.id || entry.reference === req.params.id);
        if (canonicalCase) {
            const currentLabel = stageToLabel(canonicalCase.stage);
            if (currentLabel !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentLabel]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentLabel} -> ${nextStage}`);
            }
            if (currentLabel !== nextStage) {
                const now = new Date().toISOString();
                const fromStage = canonicalCase.stage;
                canonicalCase.stage = labelToStage(nextStage);
                canonicalCase.updatedAt = now;
                if (details) canonicalCase.notes = details;
                if (!Array.isArray(data.caseEvents)) data.caseEvents = [];
                data.caseEvents.push(makeCaseEvent({
                    caseId: canonicalCase.id,
                    eventType: CASE_EVENT_TYPE.STAGE_CHANGE,
                    fromStage,
                    toStage: canonicalCase.stage,
                    actorType: ACTOR_TYPE.STAFF,
                    actorId: actorRole,
                    payload: { note: details || null, fromLabel: currentLabel, toLabel: nextStage },
                }));
            }
            return { canonical: true, id: canonicalCase.id };
        }

        const importedCase = (data.prototypeCases || []).find((entry) => entry.id === req.params.id);
        if (importedCase) {
            const currentStage = importedCase.stage || 'New';
            if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
            }

            const now = new Date().toISOString();
            const auditTrail = Array.isArray(importedCase.auditTrail) ? importedCase.auditTrail : [];
            if (!auditTrail.length) {
                auditTrail.push({
                    id: `AUD-INIT-${importedCase.id}`,
                    timestamp: importedCase.timestamp || importedCase.createdAt || now,
                    action: 'Case Created',
                    actor: 'System',
                    newStage: currentStage,
                    details: 'Imported from the latest prototype case export.',
                });
            }

            if (currentStage !== nextStage) {
                importedCase.stage = nextStage;
                importedCase.isNew = nextStage === 'New';
                importedCase.updatedAt = now;
                if (details) {
                    importedCase.notes = details;
                }
                auditTrail.push({
                    id: crypto.randomUUID(),
                    timestamp: now,
                    action: 'Stage Updated',
                    actor: actorRole,
                    previousStage: currentStage,
                    newStage: nextStage,
                    details: details || 'No additional notes provided.',
                });
            }
            importedCase.auditTrail = auditTrail;
            return { imported: true, id: importedCase.id };
        }

        const caseRecord = getPrototypeCaseRecordByIdentifier(data, req.params.id);
        const primaryReport = getPrimaryReportForCaseRecord(data, caseRecord);
        if (!caseRecord || !primaryReport) {
            throw new Error('Case not found');
        }

        const currentStage = derivePrototypeStageFromCase({ caseRecord, primaryReport });
        if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
            throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
        }

        if (!Array.isArray(caseRecord.authorityAuditTrail) || !caseRecord.authorityAuditTrail.length) {
            caseRecord.authorityAuditTrail = buildPrototypeDefaultAuditTrail({
                caseRecord,
                primaryReport,
                stage: currentStage,
            });
        }

        if (currentStage !== nextStage) {
            const now = new Date().toISOString();
            caseRecord.authorityStage = nextStage;
            caseRecord.authorityStageUpdatedAt = now;
            caseRecord.updatedAt = now;
            if (details) {
                caseRecord.authorityNotes = details;
            }
            caseRecord.authorityAuditTrail.push({
                id: crypto.randomUUID(),
                timestamp: now,
                action: 'Stage Updated',
                actor: actorRole,
                previousStage: currentStage,
                newStage: nextStage,
                details: details || 'No additional notes provided.',
            });
        }

        return caseRecord;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(400).json({ error: result.error.message });
    }

    const data = await readPlatformData();
    const updatedCase = buildAuthorityPrototypeCases(req, data).find((entry) => entry.id === req.params.id) || null;
    res.json({
        ok: true,
        case: updatedCase,
    });
});

// CRM-reachable Phase 2 trigger. Mirrors the unauthenticated /stage posture
// above (collaborative pilot threat model — same surface, no portal auth). The
// case id IS the production report id; we resolve its submission_id and queue
// the same advanced pass the admin endpoints use. Idempotent/re-runnable: a
// repeat call re-enriches in place (processing_stage stays 'full'). /re-evaluate
// is an alias matching the old CRM call name.
const triggerAuthorityPrototypeAdvanced = async (req, res) => {
    const data = await readPlatformData();
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report?.submission_id) {
        return res.status(404).json({ error: 'Case not found or has no submission to process' });
    }
    queueAdvancedProcessing(report.submission_id);
    res.json({
        queued: true,
        submission_id: report.submission_id,
        auto_advanced: AUTO_ADVANCED,
        demucs_backend: process.env.DEMUCS_BACKEND || 'local',
    });
};
app.post('/api/authority-prototype/cases/:id/process-advanced', triggerAuthorityPrototypeAdvanced);
app.post('/api/authority-prototype/cases/:id/re-evaluate', triggerAuthorityPrototypeAdvanced);

// Analyst FK resolution: write rights_owner_org_id or merchant_master_id onto
// a production report, derive the resolution object, and recompute crm_readiness.
// This closes the two analyst-owned export blockers (D3) without touching pipeline
// fields. Returns the updated case so the CRM can apply it without a full refresh.
app.post('/api/authority-prototype/cases/:id/resolve-field', async (req, res) => {
    const { field, value, reason } = req.body || {};
    const allowedFields = { rights_owner: 'rights_owner_org_id', merchant: 'merchant_master_id' };
    const fkField = allowedFields[field];
    if (!fkField) {
        return res.status(400).json({ error: `field must be one of: ${Object.keys(allowedFields).join(', ')}` });
    }
    if (!value || typeof value !== 'string' || !value.trim()) {
        return res.status(400).json({ error: 'value is required' });
    }

    const data = await readPlatformData();
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report) {
        return res.status(404).json({ error: 'Case not found' });
    }

    await mutatePlatformData((draft) => {
        const r = (draft.production?.reports || []).find((entry) => entry.id === req.params.id);
        if (!r) return;
        r[fkField] = value.trim();
        // Rebuild resolution objects from the updated FK values
        const derived = deriveResolutionsFromFks(r);
        r.rights_owner_resolution = derived.rights_owner_resolution;
        r.merchant_resolution = derived.merchant_resolution;
        r.updated_at = new Date().toISOString();
        if (reason) r.analyst_note = String(reason).trim();
        // Recompute crm_readiness so missing_resolution_fields + analyst_required_actions
        // are immediately accurate for the CRM's export-gate rendering.
        r.crm_readiness = recomputeCrmReadiness(r);
    });

    const refreshed = await readPlatformData();
    const updatedReport = (refreshed.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    const updatedCase = updatedReport ? buildProductionAuthorityCase(req, refreshed, updatedReport) : null;
    res.json({ ok: true, case: updatedCase });
});

// Backfill ISRC + MusicBrainz ID for existing reports that were written before the
// isrc/musicbrainz_id schema fields existed. Runs MusicBrainz lookups for every
// production report where isrc is null/undefined and a title+artist is known.
app.post('/api/admin/v2/backfill-isrc', async (req, res) => {
    const data = await readPlatformData();
    const reports = data.production?.reports || [];
    const targets = reports.filter((r) => !r.isrc && r.title && r.title !== 'Unknown Track');
    const results = [];

    for (const report of targets) {
        const mb = await lookupMusicBrainzIsrc(report.title, report.artist);
        if (!mb) {
            results.push({ id: report.id, title: report.title, result: 'not_found' });
            continue;
        }
        await mutatePlatformData((draft) => {
            const r = (draft.production?.reports || []).find((entry) => entry.id === report.id);
            if (!r) return;
            r.isrc = mb.isrc;
            r.musicbrainz_id = mb.mbid;
            r.matched_track_id = mb.mbid;
            r.matched_track_resolution = makeResolution({
                status: RESOLUTION_STATUS.RESOLVED,
                owner: RESOLUTION_OWNER.PIPELINE,
                reason: 'isrc_resolved_via_musicbrainz_backfill',
                resolved_at: new Date().toISOString(),
                value: mb.mbid,
                resolved_value: mb.isrc,
            });
            r.crm_readiness = recomputeCrmReadiness(r);
            r.updated_at = new Date().toISOString();
        });
        results.push({ id: report.id, title: report.title, isrc: mb.isrc, mbid: mb.mbid, result: 'resolved' });
    }

    res.json({ backfilled: results.filter((r) => r.result === 'resolved').length, total: targets.length, results });
});

app.post('/api/admin/catalog/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const inserted = await mutatePlatformData((data) => {
            const created = records.map((record) => ({
                id: crypto.randomUUID(),
                orgId: data.orgs.find((org) => org.slug === record.org_slug)?.id || null,
                title: record.title,
                artist: record.artist,
                isrc: record.isrc || null,
                externalIds: record.external_ids ? [record.external_ids] : [],
                activeFrom: record.active_from || new Date().toISOString().slice(0, 10),
                activeTo: record.active_to || null,
                createdAt: new Date().toISOString()
            })).filter((record) => record.orgId && record.title && record.artist);
            data.catalogTracks.push(...created);
            return created.length;
        });

        res.json({ imported: inserted });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/rights/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const updated = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.slug);
                if (!org) {
                    continue;
                }
                org.type = record.type || org.type;
                org.name = record.name || org.name;
                org.portalSettings = {
                    ...org.portalSettings,
                    proCode: record.pro_code || org.portalSettings?.proCode || null
                };
                count += 1;
            }
            return count;
        });

        res.json({ imported: updated });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/venue-coverage/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.org_slug);
                if (!org) {
                    continue;
                }

                let venue = data.venues.find((item) => item.placeProviderId === record.place_provider_id);
                if (!venue && record.venue_name) {
                    venue = {
                        id: crypto.randomUUID(),
                        placeProviderId: record.place_provider_id || null,
                        fallbackKey: record.venue_name ? stableHash(record.venue_name.toLowerCase()) : null,
                        name: record.venue_name,
                        address: record.address || '',
                        city: record.city || null,
                        latitude: record.latitude ? Number(record.latitude) : null,
                        longitude: record.longitude ? Number(record.longitude) : null,
                        createdAt: new Date().toISOString(),
                        lastSeenAt: new Date().toISOString()
                    };
                    data.venues.push(venue);
                }

                if (!venue) {
                    continue;
                }

                data.venueCoverage.push({
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    orgId: org.id,
                    coverageType: record.coverage_type || 'performance',
                    validFrom: record.valid_from || new Date().toISOString().slice(0, 10),
                    validTo: record.valid_to || null,
                    source: 'admin-import',
                    createdAt: new Date().toISOString()
                });
                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/merchant-master/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const venue = findOrCreateVenueFromRecord(data, record);
                if (!venue) {
                    continue;
                }

                const existing = data.merchantMaster.find((merchant) => merchant.venueId === venue.id)
                    || (record.gstin ? data.merchantMaster.find((merchant) => merchant.gstin === record.gstin) : null);

                const next = existing || {
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    placeProviderId: venue.placeProviderId || null,
                    createdAt: new Date().toISOString()
                };

                next.venueId = venue.id;
                next.placeProviderId = record.place_provider_id || venue.placeProviderId || null;
                next.venueName = record.venue_name || venue.name;
                next.address = record.address || venue.address || '';
                next.city = record.city || venue.city || null;
                next.legalEntityName = record.legal_entity_name || next.legalEntityName || null;
                next.gstin = record.gstin || next.gstin || null;
                next.cityTier = record.city_tier || next.cityTier || getCityTier(next.city || '');
                next.venueType = record.venue_type || next.venueType || inferVenueType(next);
                next.hotelStarClass = record.hotel_star_class ? Number(record.hotel_star_class) : next.hotelStarClass || null;
                next.outletCount = record.outlet_count ? Number(record.outlet_count) : next.outletCount || 1;
                next.eventCapability = record.event_capability || next.eventCapability || 'standard';
                next.rightsLayersApplicable = record.rights_layers
                    ? record.rights_layers.split('|').map((value) => value.trim()).filter(Boolean)
                    : next.rightsLayersApplicable || ['label', 'collective'];
                next.updatedAt = new Date().toISOString();

                if (!existing) {
                    data.merchantMaster.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/license-status/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.org_slug);
                const venue = findOrCreateVenueFromRecord(data, record);
                if (!org || !venue) {
                    continue;
                }

                const existing = data.licenseStatus.find((entry) => (
                    entry.venueId === venue.id
                    && entry.orgId === org.id
                    && (record.rights_layer ? entry.rightsLayer === record.rights_layer : true)
                ));

                const next = existing || {
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    orgId: org.id,
                    createdAt: new Date().toISOString()
                };

                next.venueId = venue.id;
                next.orgId = org.id;
                next.rightsLayer = record.rights_layer || next.rightsLayer || org.type;
                next.status = record.status || next.status || 'unknown';
                next.evidenceSource = record.evidence_source || next.evidenceSource || 'admin-import';
                next.validFrom = record.valid_from || next.validFrom || null;
                next.validTo = record.valid_to || next.validTo || null;
                next.lastVerifiedAt = record.last_verified_at || new Date().toISOString();
                next.updatedAt = new Date().toISOString();

                if (!existing) {
                    data.licenseStatus.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/tariffs/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = record.org_slug ? data.orgs.find((item) => item.slug === record.org_slug) || null : null;
                const existing = data.tariffTable.find((entry) => (
                    entry.id === record.id
                    || (
                        entry.orgId === (org?.id || entry.orgId)
                        && entry.rightsLayer === (record.rights_layer || entry.rightsLayer)
                        && entry.venueType === (record.venue_type || entry.venueType)
                        && entry.cityTier === (record.city_tier || entry.cityTier)
                        && entry.basis === (record.basis || entry.basis)
                    )
                ));

                const next = existing || {
                    id: record.id || crypto.randomUUID(),
                    createdAt: new Date().toISOString()
                };

                next.orgId = org?.id || next.orgId || null;
                next.rightsLayer = record.rights_layer || next.rightsLayer || 'collective';
                next.venueType = record.venue_type || next.venueType || 'restaurant_bar_lounge';
                next.cityTier = record.city_tier || next.cityTier || 'tier_1';
                next.basis = record.basis || next.basis || 'annual';
                next.minimumFeeInr = record.minimum_fee_inr ? Number(record.minimum_fee_inr) : Number(next.minimumFeeInr || 0);
                next.sourceUrl = record.source_url || next.sourceUrl || null;
                next.effectiveFrom = record.effective_from || next.effectiveFrom || new Date().toISOString().slice(0, 10);
                next.effectiveTo = record.effective_to || next.effectiveTo || null;
                next.notes = record.notes || next.notes || '';

                if (!existing) {
                    data.tariffTable.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.get('/api/admin/abuse-queue', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    const abuseInstalls = (data.production?.device_installs || [])
        .filter((install) => (install.abuse_score || 0) >= 25)
        .sort((left, right) => (right.abuse_score || 0) - (left.abuse_score || 0));
    const rejectedSubmissions = (data.production?.submissions || []).filter((submission) => submission.status === 'rejected_abuse');

    res.json({
        installs: abuseInstalls,
        rejectedSubmissions
    });
});

app.get('/api/admin/rewards/overview', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    res.json(buildRewardsOverview(data));
});

// Phase 2 trigger: run the deferred advanced pass (Demucs + full forensic
// analysis) on a v2 submission. Enriches the existing Phase 1 quick-ID report in
// place — does NOT delete it, so the song stays even if the heavy pass re-IDs.
// Safe to re-run (re-enriches). Demucs backend is chosen by DEMUCS_BACKEND.
app.post('/api/admin/v2/submissions/:id/process-advanced', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const submissionId = req.params.id;
        const data = await readPlatformData();
        const sub = prodFindSubmission(data, submissionId);
        if (!sub) throw new Error(`Production submission not found: ${submissionId}`);
        queueAdvancedProcessing(submissionId);
        res.json({ queued: true, submission_id: submissionId, demucs_backend: process.env.DEMUCS_BACKEND || 'local' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Batch Phase 2: trigger advanced processing for every submission still awaiting
// it (status 'identified' or 'needs_advanced'). Optional ?status= filter.
app.post('/api/admin/v2/process-advanced/batch', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const data = await readPlatformData();
        const wanted = req.query.status
            ? new Set(String(req.query.status).split(','))
            : new Set(['identified', 'needs_advanced']);
        const pending = (data.production?.submissions || []).filter((s) => wanted.has(s.status));
        pending.forEach((s) => queueAdvancedProcessing(s.id));
        res.json({ queued: pending.length, references: pending.map((s) => s.reference), demucs_backend: process.env.DEMUCS_BACKEND || 'local' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Pipeline visibility: queue depths, DLQ retention counts, reconciler stats.
// In queue mode the DLQ queues holding jobs = submissions that exhausted
// retries and need a human look (the submission row also carries status
// 'failed' + processingError from the last attempt).
app.get('/api/admin/v2/pipeline', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    res.json(await getPipelineStatus());
}));

// Manual reconciler sweep — same logic the worker runs on its interval.
// Useful right after an incident instead of waiting for the next tick.
app.post('/api/admin/v2/pipeline/reconcile', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    if (pipelineMode() !== 'queue') {
        return res.status(409).json({ error: 'Reconciler requires PIPELINE_MODE=queue (inline mode recovery is the process-advanced batch endpoint)' });
    }
    res.json(await runReconcilerOnce());
}));

// Fleet-wide adoption audit for the GPS-track-signing / venue-commitment
// hardening: counts derived directly from what each finalize call actually
// verified (see /api/mobile/v2/capture/submissions/:id/finalize), not
// inferred from client version or indirect signals. `*_supported` = the
// client build sent the key at all; the bare flag = it sent a real,
// verified value for that capture.
app.get('/api/admin/v2/hardening-summary', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    const finalized = (data.production?.submissions || []).filter((s) => s.has_valid_signature);

    const countWhere = (pred) => finalized.filter(pred).length;

    res.json({
        total_finalized_submissions: finalized.length,
        gps_track_signed: {
            client_supported: countWhere((s) => s.gps_track_signed_supported),
            verified: countWhere((s) => s.gps_track_signed),
        },
        venue_committed: {
            client_supported: countWhere((s) => s.venue_committed_supported),
            verified: countWhere((s) => s.venue_committed),
        },
        by_submission: finalized
            .map((s) => ({
                submission_id: s.id,
                reference: s.reference,
                install_id: s.install_id,
                created_at: s.created_at,
                gps_track_signed_supported: Boolean(s.gps_track_signed_supported),
                gps_track_signed: Boolean(s.gps_track_signed),
                venue_committed_supported: Boolean(s.venue_committed_supported),
                venue_committed: Boolean(s.venue_committed),
            }))
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
    });
});

// Back-compat alias: /reprocess now means "run advanced processing in place".
app.post('/api/admin/v2/submissions/:id/reprocess', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const submissionId = req.params.id;
        const data = await readPlatformData();
        if (!prodFindSubmission(data, submissionId)) throw new Error(`Production submission not found: ${submissionId}`);
        queueAdvancedProcessing(submissionId);
        res.json({ queued: true, submission_id: submissionId });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/admin/reports/:id/rescore', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const summary = await rescoreStoredEvidence({
            reportIdentifiers: [req.params.id],
            refreshVisualAnalysis: req.body?.refreshVisualAnalysis !== false,
            useGemini: req.body?.useGemini !== false,
        });

        res.json(summary);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

/**
 * @swagger
 * /api/admin/health/dependencies:
 *   get:
 *     summary: Retrieve health dependencies
 *     description: Returns the status of required services like ACRCloud, Foursquare, Gemini, etc.
 *     tags:
 *       - Admin
 *     responses:
 *       200:
 *         description: OK
 */
app.get('/api/admin/health/dependencies', requireAuth, requirePlatformAdmin, async (req, res) => {
    res.json({
        ...(await buildHealthPayload({ ffmpegPath })),
        demoAccounts: process.env.NODE_ENV === 'production' ? [] : await listDemoUsers()
    });
});

app.get('/api/admin/client-activity', requireAuth, requirePlatformAdmin, (req, res) => {
    const clients = Array.from(connectedClients.values())
        .sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime())
        .map((client) => ({
            ...client,
            routes: Object.entries(client.routes || {})
                .sort((a, b) => b[1] - a[1])
                .reduce((summary, [routeFamily, count]) => {
                    summary[routeFamily] = count;
                    return summary;
                }, {}),
        }));

    res.json({
        generatedAt: new Date().toISOString(),
        loggingEnabled: clientActivityLoggingEnabled,
        logFile: clientActivityLoggingEnabled ? clientActivityLogFile : null,
        clientCount: clients.length,
        clients,
    });
});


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
