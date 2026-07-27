import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import fs from 'fs/promises';
import path from 'path';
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
import { clientActivityLogger } from './middleware/clientActivity.js';
import { runBootGuards } from './boot.js';
// Pipeline closure now lives in ./pipeline/index.js (Phase F.2). index → pipeline
// is one-directional (pipeline must never import back). Routes call the queue
// dispatchers + job entrypoints; the rescore path reuses the shared context
// builders. See docs/backend-modularization-plan.md.
import {
    runQuickIdJob,
    runAdvancedJob,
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
import legacyIdentifyRouter from './routes/legacyIdentify.js';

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

// Legacy identify (song ID, lyrics fallback, nearby-venues proxy,
// forensic report, video->audio extraction) — see routes/legacyIdentify.js.
app.use(legacyIdentifyRouter);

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
