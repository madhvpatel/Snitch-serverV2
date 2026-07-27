import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';

import swaggerUi from 'swagger-ui-express';
import swaggerJsdoc from 'swagger-jsdoc';
import Groq from 'groq-sdk';
import {
    MEDIA_DIR,
} from './platformStore.js';
import { CHUNK_UPLOAD_DIR } from './lib/chunkUploadDir.js';
import { assertOtpVerifierSafe } from './otpVerifier.js';
import { getStoreDriver, startPgKeepWarm } from './db.js';
import {
    pipelineMode,
    startPipelineWorker,
} from './jobQueue.js';
import { asyncRoute } from './lib/asyncRoute.js';
import {
    config,
    ffmpegPath,
    AI_TIMEOUT_MS,
    allowedOrigins,
    isAllowedOrigin,
} from './config.js';
import {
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
    getAvailableVenueProviders,
    getVenueProviderLabel,
} from './lib/venueProviders.js';
import { clientActivityLogger } from './middleware/clientActivity.js';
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
import mobileCaptureRouter from './routes/mobileCapture.js';
import { upload } from './lib/uploads.js';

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

// Portal auth (/api/auth/*) + dashboard/reports/venues/case-packets/cases —
// see routes/portal.js.
app.use(portalRouter);

// Mobile auth (signup/login/complete-setup/me) — see routes/mobileAuth.js.
app.use(mobileAuthRouter);

// Mobile user reads (/api/user/profile, /trust, /rewards, /submissions) —
// see routes/user.js.
app.use(userRouter);

// Mobile capture (device install/key-enrollment, capture sessions, v2
// submission create/upload/chunked-upload/finalize/status, capture time-sync)
// — see routes/mobileCapture.js.
app.use(mobileCaptureRouter);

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
