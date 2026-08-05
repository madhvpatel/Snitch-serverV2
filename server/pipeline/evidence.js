// Pipeline evidence leaf — audio → evidence signals (Phase G split from
// pipeline/index.js). Self-contained leaf: imports lower tiers only
// (config/stores/lib/services/node builtins), NEVER a sibling (context.js) —
// that would cycle. The orchestrator (pipeline/index.js) imports FROM here.

import fetch from 'node-fetch';
import FormData from 'form-data';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import {
    getAssetAbsolutePath,
    mutatePlatformData,
    saveAsset,
} from '../platformStore.js';
import { isDirectPilotPg, mutatePilotData } from '../repositories/pilotPgRepository.js';
import { buildDeterministicObjectKey, getObjectStorage } from '../storage/objectStorage.js';
import { appendCustodyEvent, CUSTODY_EVENT, recordAssetDerivation } from '../evidence/custody.js';
import crypto from 'node:crypto';
import {
    analyzeAudioSource,
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    toOperationalSourceLabel,
} from '../sourceAnalysis.js';
import {
    REPLICATE_DEMUCS_MODEL,
    requestAudioDeconstructionReplicate,
} from '../replicateDemucs.js';
import { blurFramesFailClosed } from '../faceBlur.js';
import { selectPeakWindows } from '../peakFrameAnalysis.js';
import {
    insertAsset as prodInsertAsset,
} from '../productionStore.js';
import {
    config,
    ffmpegPath,
    pythonAiBaseUrl,
} from '../config.js';
import {
    generateForensicReport,
    generateVisualEvidenceAssessment,
    generateSignageOcrAssessment,
} from '../services/aiAssessments.js';
import {
    summarizeSongIdentityAttempts,
    buildIsolationPasses,
    pickBetterFingerprintRun,
    buildBestSongIdentityRecord,
    pickBetterBestSongIdentityRecord,
    evaluateFingerprintRun,
} from '../lib/fingerprint.js';
import {
    executeProviderCall,
    ProviderCallError,
    PROVIDER_ERROR_CLASS,
} from '../audio/providerRuntime.js';
import { providerTelemetryHooks } from '../audio/providerTelemetry.js';
import { buildAudioOnlySourceTaxonomy } from '../audio/lightweight.js';

const bufferToDataUrl = (buffer, mimeType) => (
    buffer && mimeType
        ? `data:${mimeType};base64,${buffer.toString('base64')}`
        : null
);

let ffmpegVersionPromise = null;
const resolveFfmpegVersion = () => {
    if (!ffmpegVersionPromise) {
        ffmpegVersionPromise = new Promise((resolve) => {
            const process = spawn(ffmpegPath, ['-version']);
            let output = '';
            process.stdout.on('data', (chunk) => { output += chunk.toString('utf8'); });
            process.on('error', () => resolve('unavailable'));
            process.on('close', () => resolve(output.split(/\r?\n/)[0]?.trim() || 'unavailable'));
        });
    }
    return ffmpegVersionPromise;
};

const saveStemAssetsFromDeconstruction = async ({
    submissionId,
    reference,
    deconstructionResult,
    metadata = {},
    stageVersion = 1,
    parentAsset = null,
    isolationPass = null,
}) => Object.fromEntries(await Promise.all(
    Object.entries(deconstructionResult.stems).map(async ([stem, artifact]) => ([
        stem,
        await saveProductionAsset({
            buffer: artifact.buffer,
            fileName: `${reference}-${stem}.wav`,
            mimeType: artifact.mimeType || 'audio/wav',
            kind: 'audio-stem',
            metadata: {
                submissionId,
                stem,
                source: deconstructionResult.provider,
                model: deconstructionResult.model,
                device: deconstructionResult.device,
                pythonJobId: deconstructionResult.jobId,
                stageVersion,
                assetSlot: `stem-${stem}`,
                lineage: {
                    parentAssets: parentAsset ? [{ id: parentAsset.id, sha256: parentAsset.sha256 }] : [],
                    stageName: 'demucs_stem_separation',
                    toolName: 'demucs',
                    toolVersion: deconstructionResult.toolVersion || null,
                    provider: deconstructionResult.executionProvider || null,
                    modelVersion: deconstructionResult.model || null,
                    parameters: {
                        stem,
                        preferred_stem: deconstructionResult.preferredStem || null,
                        isolation_pass: isolationPass,
                        device: deconstructionResult.device || null,
                        runtime_versions: deconstructionResult.runtimeVersions || {},
                    },
                },
                ...metadata,
            },
        }),
    ]))
));

// Persists an asset's bytes + the legacy on-disk ledger row (saveAsset) AND a
// production.assets row, so production records reference production asset ids
// exclusively (no reach-back into legacy data.assets). Returns the legacy
// record augmented with { productionId } — callers store productionId on the
// production report/submission. data.assets remains the physical byte ledger.
const saveProductionAsset = async ({ buffer, fileName, mimeType, kind, metadata = {}, sha256 = null }) => {
    const digest = sha256 || crypto.createHash('sha256').update(buffer).digest('hex');
    if (isDirectPilotPg()) {
        const submissionId = metadata.submissionId ?? metadata.submission_id;
        const stageVersion = Number(metadata.stageVersion || 1);
        const assetSlot = metadata.assetSlot || kind;
        const assetId = `asset_${crypto.createHash('sha256').update(`${submissionId}:advanced:v${stageVersion}:${assetSlot}`).digest('hex').slice(0, 32)}`;
        const objectKey = buildDeterministicObjectKey({
            kind,
            assetId: submissionId,
            stage: 'advanced',
            stageVersion,
            sha256: digest,
            fileName,
            mimeType,
        });
        const stored = await getObjectStorage().putBuffer({ key: objectKey, buffer, contentType: mimeType });
        if (stored.sha256 !== digest) {
            throw new Error(`Derived ${kind} object hash does not match created bytes`);
        }
        const prodAsset = await mutatePilotData({ submissionId }, async (draft, client) => {
            const row = prodInsertAsset(draft, {
                id: assetId,
                kind,
                storage_provider: stored.provider,
                bucket: stored.bucket,
                object_key: stored.key,
                file_name: fileName,
                mime_type: mimeType,
                size_bytes: stored.sizeBytes,
                sha256: stored.sha256,
                state: 'ready',
                stage_version: stageVersion,
                idempotency_key: `${submissionId}:advanced:v${stageVersion}:${assetSlot}`,
                metadata: { ...metadata, lineage: undefined, submission_id: submissionId },
                retention_state: 'retained',
                legal_hold_status: metadata.legalHoldStatus === 'held' ? 'held' : 'none',
                deletion_status: 'not_requested',
            });
            const lineage = metadata.lineage || {};
            if (client) {
                const parentAssets = Array.isArray(lineage.parentAssets) ? lineage.parentAssets : [];
                await recordAssetDerivation(client, {
                    submissionId,
                    parentAssetIds: parentAssets.map((entry) => entry.id).filter(Boolean),
                    childAssetId: row.id,
                    stageName: lineage.stageName || 'advanced_processing',
                    stageVersion,
                    toolName: lineage.toolName || 'snitch-worker',
                    toolVersion: lineage.toolVersion || null,
                    provider: lineage.provider || null,
                    modelVersion: lineage.modelVersion || null,
                    inputHashes: parentAssets.map((entry) => ({ asset_id: entry.id, sha256: entry.sha256 || null })),
                    outputSha256: row.sha256,
                    parameters: lineage.parameters || {},
                    startedAt: lineage.startedAt || null,
                    completedAt: new Date().toISOString(),
                });
                await appendCustodyEvent(client, {
                    submissionId,
                    eventType: CUSTODY_EVENT.ARTIFACT_DERIVED,
                    actorType: 'worker',
                    actorId: process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`,
                    objectType: 'asset',
                    objectId: row.id,
                    objectSha256: row.sha256,
                    idempotencyKey: `${submissionId}:derived:${row.id}:${row.sha256}`,
                    payload: {
                        kind,
                        stage_name: lineage.stageName || 'advanced_processing',
                        stage_version: stageVersion,
                        parent_asset_ids: parentAssets.map((entry) => entry.id).filter(Boolean),
                    },
                });
            }
            return row;
        });
        return {
            id: prodAsset.id,
            productionId: prodAsset.id,
            relativePath: prodAsset.object_key,
            fileName: prodAsset.file_name,
            mimeType: prodAsset.mime_type,
            sizeBytes: Number(prodAsset.size_bytes || 0),
            sha256: prodAsset.sha256,
        };
    }
    const asset = await saveAsset({ buffer, fileName, mimeType, kind, metadata });
    const prodAsset = await mutatePlatformData((draft) => prodInsertAsset(draft, {
        kind,
        storage_provider: 'local',
        bucket: null,
        object_key: asset.relativePath,
        file_name: asset.fileName,
        mime_type: asset.mimeType,
        size_bytes: asset.sizeBytes,
        sha256: digest,
        metadata: { ...metadata, submission_id: metadata.submissionId ?? metadata.submission_id ?? null },
    }));
    return { ...asset, sha256: digest, productionId: prodAsset.id };
};

const loadHistoricalStemJobs = async ({ data, submissionId }) => {
    const groups = new Map();
    const sourceAssets = isDirectPilotPg()
        ? (data.production?.assets || []).map((entry) => ({
            ...entry,
            fileName: entry.file_name,
            mimeType: entry.mime_type,
            createdAt: entry.created_at,
            metadata: entry.metadata,
        }))
        : data.assets;
    for (const asset of sourceAssets.filter((entry) => (
        entry.kind === 'audio-stem'
        && (entry.metadata?.submissionId === submissionId || entry.metadata?.submission_id === submissionId)
    ))) {
        const jobId = asset.metadata?.pythonJobId || `asset-${asset.id}`;
        const group = groups.get(jobId) || {
            provider: asset.metadata?.source || 'demucs-historical',
            model: asset.metadata?.model || null,
            device: asset.metadata?.device || null,
            jobId,
            createdAt: asset.createdAt,
            stemAssets: {},
        };
        group.stemAssets[asset.metadata?.stem || asset.fileName] = asset;
        if (asset.createdAt > group.createdAt) {
            group.createdAt = asset.createdAt;
        }
        groups.set(jobId, group);
    }

    const loaded = [];
    const orderedGroups = [...groups.values()]
        .sort((left, right) => new Date(right.createdAt).getTime() - new Date(left.createdAt).getTime())
        .slice(0, 8);

    for (const group of orderedGroups) {
        const stems = {};
        for (const [stem, asset] of Object.entries(group.stemAssets)) {
            const materialized = isDirectPilotPg()
                ? await getObjectStorage().materialize(asset.object_key).catch(() => null)
                : null;
            const absolutePath = materialized?.filePath || await getAssetAbsolutePath(asset.id);
            if (!absolutePath) continue;
            stems[stem] = {
                buffer: await fs.readFile(absolutePath),
                mimeType: asset.mimeType || 'audio/wav',
                fileName: asset.fileName,
            };
            await materialized?.cleanup?.().catch(() => {});
        }

        const preferredStem = stems.music
            ? 'music'
            : stems.other
                ? 'other'
                : Object.keys(stems)[0] || null;
        if (!preferredStem) {
            continue;
        }

        loaded.push({
            provider: group.provider,
            model: group.model,
            device: group.device,
            jobId: group.jobId,
            preferredStem,
            stems,
        });
    }

    return loaded;
};

const fetchBinaryPayload = async (url, { signal } = {}) => {
    const response = await fetch(url, { signal });
    if (!response.ok) {
        throw new Error(`Failed to fetch separated audio artifact: ${response.status} ${response.statusText}`);
    }

    return {
        buffer: Buffer.from(await response.arrayBuffer()),
        mimeType: response.headers.get('content-type') || 'audio/wav',
    };
};

const requestAudioDeconstructionRaw = async ({
    audioBuffer,
    fileName = 'input.wav',
    mimeType = 'audio/wav',
    signal,
}) => {
    // DEMUCS_BACKEND=replicate routes stem separation to Replicate-hosted Demucs
    // (no local Python service needed). Default is the self-hosted backend, which
    // can also be pointed at a tunnel to a local box via PYTHON_AI_BASE_URL.
    if ((process.env.DEMUCS_BACKEND || 'local').toLowerCase() === 'replicate') {
        return requestAudioDeconstructionReplicate({ audioBuffer, fileName, mimeType, signal });
    }

    const formData = new FormData();
    formData.append('audio', audioBuffer, {
        filename: fileName,
        contentType: mimeType,
    });

    const response = await fetch(`${pythonAiBaseUrl}/api/isolate`, {
        method: 'POST',
        headers: formData.getHeaders(),
        body: formData,
        signal,
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new Error(payload?.error || `Python AI isolate failed with status ${response.status}`);
    }

    if (!payload?.stems || typeof payload.stems !== 'object') {
        throw new Error('Python AI isolate response did not include any stems');
    }

    const stems = {};
    for (const [stem, stemUrl] of Object.entries(payload.stems)) {
        if (!stemUrl || typeof stemUrl !== 'string') {
            continue;
        }

        const artifact = await fetchBinaryPayload(stemUrl, { signal });
        stems[stem] = {
            ...artifact,
            fileName: `${stem}.wav`,
            sourceUrl: stemUrl,
        };
    }

    const preferredStem = stems.music
        ? 'music'
        : stems.other
            ? 'other'
            : Object.keys(stems)[0] || null;

    if (!preferredStem) {
        throw new Error('Python AI isolate response did not include any downloadable stems');
    }

    return {
        provider: 'demucs',
        executionProvider: 'local-python',
        model: payload.model || null,
        toolVersion: payload.tool_version || null,
        runtimeVersions: payload.runtime_versions || {},
        device: payload.device || null,
        jobId: payload.job_id || null,
        preferredStem,
        stems,
    };
};

const envNumber = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const requestAudioDeconstruction = async ({
    audioBuffer,
    fileName = 'input.wav',
    mimeType = 'audio/wav',
    providerContext = {},
}) => {
    const executionProvider = (process.env.DEMUCS_BACKEND || 'local').toLowerCase() === 'replicate'
        ? 'replicate'
        : 'local-python';
    const estimatedCostMicrousd = executionProvider === 'replicate'
        ? envNumber('REPLICATE_DEMUCS_ESTIMATED_COST_MICROUSD_PER_CALL', 0)
        : envNumber('LOCAL_DEMUCS_ESTIMATED_COST_MICROUSD_PER_CALL', 0);
    const { result, attemptIds } = await executeProviderCall({
        provider: executionProvider === 'replicate' ? 'replicate' : 'demucs-service',
        operation: 'demucs_stem_separation',
        modelRevision: executionProvider === 'replicate'
            ? REPLICATE_DEMUCS_MODEL
            : (process.env.DEMUCS_MODEL_REVISION || 'service-reported'),
        stage: 'advanced_audio_analysis',
        stageVersion: Number(providerContext.stageVersion || 2),
        runId: providerContext.runId || null,
        submissionId: providerContext.submissionId || null,
        reportId: providerContext.reportId || null,
        inputAssetId: providerContext.inputAssetId || null,
        inputSha256: providerContext.inputSha256
            || crypto.createHash('sha256').update(audioBuffer).digest('hex'),
        inputBytes: audioBuffer.length,
        passLabel: providerContext.passLabel || 'original',
        estimatedCostMicrousd,
        timeoutMs: envNumber('DEMUCS_TIMEOUT_MS', 300_000),
        retryLimit: envNumber('DEMUCS_RETRY_LIMIT', 0),
        budget: {
            maxCallsPerSubmission: envNumber('DEMUCS_MAX_CALLS_PER_SUBMISSION_PER_DAY', 1),
            maxCallsPerDay: envNumber('DEMUCS_MAX_CALLS_PER_DAY', 50),
            maxCostMicrousdPerSubmission: envNumber('DEMUCS_MAX_COST_MICROUSD_PER_SUBMISSION', 1_000_000),
            maxCostMicrousdPerDay: envNumber('DEMUCS_MAX_COST_MICROUSD_PER_DAY', 10_000_000),
        },
        ...providerTelemetryHooks,
        call: ({ signal }) => requestAudioDeconstructionRaw({
            audioBuffer,
            fileName,
            mimeType,
            signal,
        }),
    });
    return { ...result, providerAttemptIds: attemptIds };
};

const buildAudioDeconstructionRecord = ({
    attempted = false,
    deconstruction = null,
    savedStemAssets = {},
    fingerprintStem = null,
    peakSelectionStem = null,
    fingerprintCandidates = [],
    fingerprintAttempts = [],
    error = null,
    summaryOverride = null,
}) => {
    const stemNames = Object.keys(savedStemAssets);
    const status = deconstruction
        ? 'completed'
        : attempted
            ? 'failed'
            : 'skipped';
    const summary = summaryOverride
        || (deconstruction
            ? `Demucs separated ${stemNames.join(', ')}. ${peakSelectionStem ? `${peakSelectionStem} was used for peak selection. ` : ''}${fingerprintStem ? `${fingerprintStem} was used for song identification. ` : 'Raw extracted audio remained the fingerprinting fallback. '}${fingerprintCandidates.length ? `${fingerprintCandidates.length} fingerprint candidate(s) were ranked before ACRCloud lookup.` : ''}`.trim()
            : attempted
                ? `Audio deconstruction was attempted but unavailable. Raw extracted audio was used instead. ${error || ''}`.trim()
                : 'Audio deconstruction was skipped. Raw extracted audio was used throughout.');

    return {
        status,
        provider: deconstruction?.provider || 'demucs',
        model: deconstruction?.model || null,
        device: deconstruction?.device || null,
        jobId: deconstruction?.jobId || null,
        preferredStem: deconstruction?.preferredStem || null,
        peakSelectionStem: peakSelectionStem || null,
        fingerprintStem: fingerprintStem || null,
        usedForPeakSelection: Boolean(peakSelectionStem),
        usedForFingerprinting: Boolean(fingerprintStem),
        summary,
        error: error || null,
        fingerprintCandidates: fingerprintCandidates.map((candidate) => ({
            stem: candidate.stem,
            type: candidate.type,
            startSeconds: candidate.startSeconds,
            endSeconds: candidate.endSeconds,
            score: candidate.score,
            vocalsRms: candidate.vocalsRms,
            sourceRms: candidate.sourceRms,
        })),
        fingerprintAttempts: summarizeSongIdentityAttempts(fingerprintAttempts),
        stems: Object.entries(savedStemAssets).map(([stem, asset]) => ({
            stem,
            assetId: asset.productionId || asset.id,
        })),
    };
};

const extractAudioFromFile = async (inputPath) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-capture-'));
    const outputPath = path.join(tempDir, 'audio.wav');

    try {
        await new Promise((resolve, reject) => {
            const ffmpeg = spawn(ffmpegPath, [
                '-i', inputPath,
                // iPhone MOV files can contain an ordinary AAC track alongside
                // an Apple spatial-audio track (for example `apac`) that many
                // FFmpeg builds cannot decode. Select the first audio stream
                // explicitly instead of asking FFmpeg to process every stream.
                '-map', '0:a:0',
                '-vn',
                '-acodec', 'pcm_s16le',
                '-ar', '44100',
                '-ac', '1',
                '-f', 'wav',
                outputPath
            ]);

            ffmpeg.on('close', (code) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg exited with code ${code}`));
                }
            });
            ffmpeg.on('error', reject);
        });

        return await fs.readFile(outputPath);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
};

const extractFrameAtTimestamp = async (inputPath, timestampSeconds) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-frame-'));
    const outputPath = path.join(tempDir, 'frame.jpg');

    try {
        await new Promise((resolve, reject) => {
            const ffmpeg = spawn(ffmpegPath, [
                '-ss', `${Math.max(0, Number(timestampSeconds || 0)).toFixed(2)}`,
                '-i', inputPath,
                '-frames:v', '1',
                '-q:v', '2',
                outputPath
            ]);

            ffmpeg.on('close', (code) => {
                if (code === 0) {
                    resolve();
                } else {
                    reject(new Error(`FFmpeg frame extraction exited with code ${code}`));
                }
            });
            ffmpeg.on('error', reject);
        });

        return await fs.readFile(outputPath);
    } finally {
        await fs.rm(tempDir, { recursive: true, force: true });
    }
};

const extractPeakFramesFromVideo = async (inputPath, peakWindows = []) => {
    const frames = [];

    for (const peakWindow of peakWindows) {
        try {
            const buffer = await extractFrameAtTimestamp(inputPath, peakWindow.timestampSeconds);
            frames.push({
                ...peakWindow,
                buffer,
                mimeType: 'image/jpeg',
                fileName: `peak-${peakWindow.rank}.jpg`
            });
        } catch (error) {
            console.warn(`Frame extraction failed at ${peakWindow.timestampSeconds}s:`, error.message);
        }
    }

    return frames;
};

const buildFallbackSignageOcr = () => ({
    detectedSignageText: '',
    rawTextSnippets: [],
    confidence: 0,
    modelVersion: 'signage-ocr-v1-fallback',
});

const buildFallbackVisualAnalysis = ({ peakWindows = [], sourceAnalysis, frames }) => ({
    playbackContext: 'inconclusive',
    confidence: 0.3,
    summary: frames.length
        ? 'Peak-aligned frames were extracted, but visual AI analysis was unavailable. Review the saved frames alongside the audio/source signals.'
        : 'Visual AI analysis was unavailable and no peak-aligned frames were extracted.',
    visibleEquipment: [],
    venueIdentitySignals: [],
    obstructionFlags: [],
    frameObservations: peakWindows.map((window) => ({
        timestampSeconds: window.timestampSeconds,
        observation: sourceAnalysis?.sourceClass
            ? `Frame captured at a higher-energy window while audio source scoring remained ${sourceAnalysis.operationalLabel || toOperationalSourceLabel(sourceAnalysis.sourceClass)}.`
            : 'Frame captured at a higher-energy window for manual review.'
    })),
    modelVersion: 'visual-v1-fallback',
});

const buildFallbackForensicSummary = (song, submission) => [
    `- Clip captured for ${submission.durationSeconds.toFixed(1)} seconds.`,
    song?.title ? `- Identified track candidate: ${song.title} by ${song.artist}.` : '- Track identification is unavailable.',
    `- Recorder clock skew stayed within ${Math.round(Math.max(Math.abs(submission.measuredStartOffsetMs || 0), Math.abs(submission.measuredEndOffsetMs || 0)))}ms.`,
    'Conclusion: Capture-derived signals are available for analyst review; legal sufficiency is not assessed.'
].join('\n');

// Core evidence pipeline shared by both legacy and v2 processing paths.
// Accepts a resolved rawAssetPath + metadata; returns all computed signals.
// Caller is responsible for: hash verification, venue resolution, and final writes.
const runEvidencePipeline = async ({
    rawAssetPath,
    reference,
    submissionId,
    data,
    durationSeconds,
    measuredStartOffsetMs,
    measuredEndOffsetMs,
    sourceClassifierMode,
    bestSongIdentity: initialBestSongIdentity,
    venue,
    stageVersion = 1,
    rawAsset = null,
    providerContext = {},
    retainDerivedArtifacts = false,
    derivedRetentionReason = null,
}) => {
    const ffmpegVersion = await resolveFfmpegVersion();
    const audioBuffer = await extractAudioFromFile(rawAssetPath);
    let audioAsset = null;
    let analysisAudioBuffer = audioBuffer;
    let analysisStem = null;
    let fingerprintStem = null;
    let audioDeconstruction = null;
    let deconstructionResult = null;
    let savedStemAssets = {};
    let audioDeconstructionError = null;
    let audioIdentityProviderError = null;
    let selectedIsolationPass = 'raw_only';
    let currentFingerprintRun = null;
    let historicalFingerprintRun = null;
    let historicalJobCount = 0;
    let allFingerprintAttempts = [];
    let allFingerprintCandidates = [];

    try {
        const isolationPasses = buildIsolationPasses({ audioBuffer, reference });
        let firstDeconstructionError = null;

        for (const pass of isolationPasses) {
            try {
                const passDeconstruction = await requestAudioDeconstruction({
                    audioBuffer: pass.audioBuffer,
                    fileName: pass.fileName,
                    mimeType: 'audio/wav',
                    providerContext: {
                        ...providerContext,
                        stageVersion,
                        submissionId,
                        inputAssetId: rawAsset?.id || null,
                        passLabel: pass.label,
                    },
                });
                let passRun = {
                    result: { ok: false },
                    matchedCandidate: null,
                    attempts: [],
                    candidates: [],
                    fingerprintStem: null,
                    sourceType: 'current',
                    passLabel: pass.label,
                    jobId: passDeconstruction.jobId || null,
                };

                if (config.host && config.access_key && config.access_secret) {
                    try {
                        passRun = await evaluateFingerprintRun({
                            audioBuffer,
                            reference,
                            deconstructionResult: passDeconstruction,
                            includeRawSource: true,
                            sourceType: 'current',
                            passLabel: pass.label,
                            maxProviderCalls: Number(process.env.AUDIO_ADVANCED_ACR_MAX_CALLS || 4),
                            providerContext: {
                                ...providerContext,
                                stage: 'advanced_audio_analysis',
                                stageVersion,
                                submissionId,
                                inputAssetId: rawAsset?.id || null,
                                passLabel: pass.label,
                            },
                        });
                    } catch (error) {
                        audioIdentityProviderError = error.errorClass || error.message;
                        passRun.identityProviderError = audioIdentityProviderError;
                    }
                }

                passRun.deconstructionResult = passDeconstruction;
                allFingerprintAttempts.push(...passRun.attempts);
                allFingerprintCandidates.push(...passRun.candidates);
                currentFingerprintRun = pickBetterFingerprintRun(currentFingerprintRun, passRun);
            } catch (error) {
                if (!firstDeconstructionError) {
                    firstDeconstructionError = error;
                }
            }
        }

        if (currentFingerprintRun?.deconstructionResult) {
            deconstructionResult = currentFingerprintRun.deconstructionResult;
            selectedIsolationPass = currentFingerprintRun.passLabel || 'original';
            if (deconstructionResult.preferredStem && deconstructionResult.stems[deconstructionResult.preferredStem]) {
                analysisStem = deconstructionResult.preferredStem;
                analysisAudioBuffer = deconstructionResult.stems[analysisStem].buffer;
            }
        } else if (firstDeconstructionError) {
            throw firstDeconstructionError;
        }
    } catch (error) {
        audioDeconstructionError = error.message;
        console.warn('Audio deconstruction unavailable:', error.message);
    }

    const peakWindows = selectPeakWindows(analysisAudioBuffer);
    let sourceAnalysis = null;
    try {
        const rawSourceAnalysis = analyzeAudioSource(audioBuffer, { mode: sourceClassifierMode || DEFAULT_SOURCE_CLASSIFIER_MODE });
        sourceAnalysis = {
            ...rawSourceAnalysis,
            confidenceSemantics: 'uncalibrated_analyst_assistance',
            calibratedProbability: null,
            taxonomy: buildAudioOnlySourceTaxonomy(rawSourceAnalysis.sourceClass),
        };
    } catch (error) {
        console.warn('Audio source analysis failed:', error.message);
    }

    // Blur bystander faces before ANY derived frame is persisted or sent to the
    // visual-analysis LLM (fail-closed: a frame that can't be blurred is dropped,
    // never shipped). The signed raw-video original is untouched. See faceBlur.js.
    const extractedFrames = await blurFramesFailClosed(
        await extractPeakFramesFromVideo(rawAssetPath, peakWindows),
    );
    const representativeFrameDataUrl = extractedFrames[0]
        ? bufferToDataUrl(extractedFrames[0].buffer, extractedFrames[0].mimeType)
        : null;

    const frameAssets = await Promise.all(extractedFrames.map((frame) => saveProductionAsset({
        buffer: frame.buffer,
        fileName: `${reference}-peak-${frame.rank}.jpg`,
        mimeType: frame.mimeType,
        kind: 'video-frame',
        metadata: {
            submissionId,
            timestampSeconds: frame.timestampSeconds,
            peakRank: frame.rank,
            relativeIntensity: frame.relativeIntensity,
            stageVersion,
            assetSlot: `frame-${frame.rank}`,
            lineage: {
                parentAssets: rawAsset ? [{ id: rawAsset.id, sha256: rawAsset.sha256 }] : [],
                stageName: 'peak_frame_extract_and_face_blur',
                toolName: 'ffmpeg+blazeface',
                toolVersion: `${ffmpegVersion}; blazeface@0.1.0`,
                parameters: { timestamp_seconds: frame.timestampSeconds, peak_rank: frame.rank, face_blur: 'fail_closed' },
            },
        },
    })));

    let songIdentity = { ok: false };
    let songIdentityCandidates = allFingerprintCandidates;
    let songIdentityAttempts = allFingerprintAttempts;
    let bestSongIdentityRecord = initialBestSongIdentity || null;
    let chosenFingerprintRun = currentFingerprintRun;

    if (config.host && config.access_key && config.access_secret) {
        if (!chosenFingerprintRun) {
            try {
                const rawFallbackRun = await evaluateFingerprintRun({
                    audioBuffer,
                    reference,
                    deconstructionResult: null,
                    includeRawSource: true,
                    sourceType: 'raw_fallback',
                    passLabel: 'raw_fallback',
                    maxProviderCalls: Number(process.env.AUDIO_ADVANCED_ACR_MAX_CALLS || 4),
                    providerContext: {
                        ...providerContext,
                        stage: 'advanced_audio_analysis',
                        stageVersion,
                        submissionId,
                        inputAssetId: rawAsset?.id || null,
                        passLabel: 'raw_fallback',
                    },
                });
                chosenFingerprintRun = rawFallbackRun;
                allFingerprintAttempts.push(...rawFallbackRun.attempts);
                allFingerprintCandidates.push(...rawFallbackRun.candidates);
                songIdentityCandidates = rawFallbackRun.candidates;
                songIdentityAttempts = rawFallbackRun.attempts;
            } catch (error) {
                audioIdentityProviderError = error.errorClass || error.message;
            }
        }

        if (
            !chosenFingerprintRun?.result?.ok
            && String(process.env.AUDIO_EXPERIMENTAL_HISTORICAL_STEM_REUSE || 'false').toLowerCase() === 'true'
        ) {
            const historicalStemJobs = await loadHistoricalStemJobs({ data, submissionId });
            historicalJobCount = historicalStemJobs.length;
            for (const historicalJob of historicalStemJobs) {
                const historicalRun = await evaluateFingerprintRun({
                    audioBuffer,
                    reference,
                    deconstructionResult: historicalJob,
                    includeRawSource: false,
                    sourceType: 'historical',
                    passLabel: historicalJob.jobId || 'historical',
                    maxProviderCalls: Number(process.env.AUDIO_ADVANCED_ACR_MAX_CALLS || 4),
                    providerContext: {
                        ...providerContext,
                        stage: 'advanced_audio_analysis',
                        stageVersion,
                        submissionId,
                        inputAssetId: rawAsset?.id || null,
                        passLabel: historicalJob.jobId || 'historical',
                    },
                });
                allFingerprintAttempts.push(...historicalRun.attempts);
                historicalFingerprintRun = pickBetterFingerprintRun(historicalFingerprintRun, historicalRun);
            }
        }

        chosenFingerprintRun = pickBetterFingerprintRun(chosenFingerprintRun, historicalFingerprintRun);
        songIdentity = chosenFingerprintRun?.result || { ok: false };
        songIdentityCandidates = currentFingerprintRun?.candidates || songIdentityCandidates;
        songIdentityAttempts = allFingerprintAttempts;
        if (chosenFingerprintRun?.matchedCandidate) {
            fingerprintStem = chosenFingerprintRun.matchedCandidate.stem === 'raw'
                ? null
                : chosenFingerprintRun.matchedCandidate.stem;
        }

        if (chosenFingerprintRun?.result?.ok) {
            bestSongIdentityRecord = pickBetterBestSongIdentityRecord(
                bestSongIdentityRecord,
                buildBestSongIdentityRecord({
                    song: chosenFingerprintRun.result.data,
                    matchedCandidate: chosenFingerprintRun.matchedCandidate,
                    sourceType: chosenFingerprintRun.sourceType,
                    jobId: chosenFingerprintRun.jobId,
                    passLabel: chosenFingerprintRun.passLabel,
                }),
            );
        }

        if (!songIdentity.ok && bestSongIdentityRecord?.song?.title) {
            songIdentity = { ok: true, data: bestSongIdentityRecord.song };
            fingerprintStem = bestSongIdentityRecord?.matchedCandidate?.stem === 'raw'
                ? null
                : (bestSongIdentityRecord?.matchedCandidate?.stem || fingerprintStem);
        }
    }

    const policyStoppedAttempt = songIdentityAttempts.find((attempt) => attempt.policyRejected === true);
    if (!audioIdentityProviderError && policyStoppedAttempt) {
        audioIdentityProviderError = policyStoppedAttempt.errorClass || policyStoppedAttempt.error;
    }

    const song = songIdentity.ok ? songIdentity.data : null;
    const advancedSong = chosenFingerprintRun?.result?.ok
        ? chosenFingerprintRun.result.data
        : null;
    const advancedIdentityRescue = Boolean(advancedSong?.title && !initialBestSongIdentity?.song?.title);
    const shouldRetainDerivedAudio = Boolean(
        retainDerivedArtifacts
        || advancedIdentityRescue
        || String(process.env.AUDIO_RETAIN_ADVANCED_DERIVATIVES || 'false').toLowerCase() === 'true'
    );
    const retentionReason = advancedIdentityRescue
        ? 'demonstrated_identity_rescue'
        : derivedRetentionReason
            || (String(process.env.AUDIO_RETAIN_ADVANCED_DERIVATIVES || 'false').toLowerCase() === 'true'
                ? 'explicit_policy'
                : 'authorized_active_review');
    if (shouldRetainDerivedAudio) {
        audioAsset = await saveProductionAsset({
            buffer: audioBuffer,
            fileName: `${reference}.wav`,
            mimeType: 'audio/wav',
            kind: 'derived-audio',
            metadata: {
                submissionId,
                stageVersion,
                assetSlot: 'derived-audio',
                retentionReason,
                legalHoldStatus: retentionReason === 'legal_hold' ? 'held' : 'none',
                lineage: {
                    parentAssets: rawAsset ? [{ id: rawAsset.id, sha256: rawAsset.sha256 }] : [],
                    stageName: 'ffmpeg_audio_extract',
                    toolName: 'ffmpeg',
                    toolVersion: ffmpegVersion,
                    parameters: { codec: 'pcm_s16le', sample_rate_hz: 44100, channels: 1 },
                },
            },
        });
        if (deconstructionResult) {
            savedStemAssets = await saveStemAssetsFromDeconstruction({
                submissionId,
                reference,
                deconstructionResult,
                stageVersion,
                parentAsset: audioAsset,
                isolationPass: selectedIsolationPass,
                metadata: {
                    retentionReason,
                    legalHoldStatus: retentionReason === 'legal_hold' ? 'held' : 'none',
                },
            });
        }
    }
    audioDeconstruction = buildAudioDeconstructionRecord({
        attempted: Boolean(deconstructionResult || audioDeconstructionError),
        deconstruction: deconstructionResult,
        savedStemAssets,
        fingerprintStem,
        peakSelectionStem: analysisStem,
        fingerprintCandidates: songIdentityCandidates,
        fingerprintAttempts: songIdentityAttempts,
        error: audioDeconstructionError,
        summaryOverride: deconstructionResult
            ? `Demucs ${selectedIsolationPass} pass completed. ${shouldRetainDerivedAudio ? `Retained ${Object.keys(savedStemAssets).join(', ') || 'no'} stems under policy. ` : 'Stem bytes were not retained. '}${analysisStem ? `${analysisStem} was used for peak selection. ` : ''}${fingerprintStem ? `${fingerprintStem} produced the strongest fingerprint result. ` : 'No current-pass fingerprint resolved cleanly. '}${historicalJobCount ? `${historicalJobCount} historical stem job(s) were also checked.` : ''}`.trim()
            : null,
    });

    const submissionForFallback = { durationSeconds, measuredStartOffsetMs, measuredEndOffsetMs };
    const forensicSummary = config.groq_key
        ? await generateForensicReport({
            mode: 'summary',
            peakTime: peakWindows[0]?.timestampSeconds ?? durationSeconds / 2,
            frameDataUrl: representativeFrameDataUrl,
        }).catch(() => buildFallbackForensicSummary(song, submissionForFallback))
        : buildFallbackForensicSummary(song, submissionForFallback);

    const visualAnalysis = config.groq_key
        ? await generateVisualEvidenceAssessment({
            frames: extractedFrames,
            peakWindows,
            song,
            venue,
            sourceAnalysis,
        }).catch(() => buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames: extractedFrames }))
        : buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames: extractedFrames });

    const signageOcr = config.groq_key
        ? await generateSignageOcrAssessment({ frames: extractedFrames }).catch(() => buildFallbackSignageOcr())
        : buildFallbackSignageOcr();

    return {
        song,
        audioBuffer,
        audioDeconstruction,
        audioAsset,
        frameAssets,
        extractedFrames,
        representativeFrameDataUrl,
        sourceAnalysis,
        peakWindows,
        forensicSummary,
        visualAnalysis,
        signageOcr,
        bestSongIdentityRecord,
        songIdentityAttempts,
        advancedSong,
        matchedFingerprintCandidate: chosenFingerprintRun?.matchedCandidate || null,
        identityProviderAttemptIds: chosenFingerprintRun?.result?.providerAttemptIds || [],
        demucsProviderAttemptIds: deconstructionResult?.providerAttemptIds || [],
        advancedIdentityRescue,
        derivedAudioRetained: shouldRetainDerivedAudio,
        audioIdentityProviderError,
    };
};

// ─── MusicBrainz ISRC lookup ───
// Free, no API key, no account. Called after ACRCloud identifies a song title +
// artist to resolve an ISRC and MusicBrainz recording ID. Respects the MB rate
// limit via a 1-second gap (handled by callers). Returns null on any error so
// the pipeline degrades gracefully to "ISRC unresolved".
const musicBrainzRequest = async (url, { operation, providerContext = {} }) => {
    const { result, attemptIds } = await executeProviderCall({
        provider: 'musicbrainz',
        operation,
        modelRevision: 'ws-2',
        stage: providerContext.stage || 'quick_identity',
        stageVersion: Number(providerContext.stageVersion || 1),
        runId: providerContext.runId || null,
        submissionId: providerContext.submissionId || null,
        reportId: providerContext.reportId || null,
        inputAssetId: providerContext.inputAssetId || null,
        inputSha256: providerContext.inputSha256 || null,
        estimatedCostMicrousd: 0,
        timeoutMs: envNumber('MUSICBRAINZ_TIMEOUT_MS', 8_000),
        retryLimit: envNumber('MUSICBRAINZ_RETRY_LIMIT', 0),
        budget: {
            maxCallsPerSubmission: envNumber('MUSICBRAINZ_MAX_CALLS_PER_SUBMISSION_PER_DAY', 4),
            maxCallsPerDay: envNumber('MUSICBRAINZ_MAX_CALLS_PER_DAY', 500),
            maxCostMicrousdPerSubmission: 0,
            maxCostMicrousdPerDay: 0,
        },
        ...providerTelemetryHooks,
        call: async ({ signal }) => {
            const response = await fetch(url, {
                headers: { 'User-Agent': process.env.MUSICBRAINZ_USER_AGENT || 'SnitchPlatform/1.0' },
                signal,
            });
            if (!response.ok) {
                throw new ProviderCallError(`MusicBrainz HTTP ${response.status}`, {
                    errorClass: response.status === 429
                        ? PROVIDER_ERROR_CLASS.RATE_LIMIT
                        : response.status >= 500
                            ? PROVIDER_ERROR_CLASS.UNAVAILABLE
                            : PROVIDER_ERROR_CLASS.INVALID_REQUEST,
                    transient: response.status === 429 || response.status >= 500,
                    statusCode: response.status,
                });
            }
            return { ok: true, data: await response.json() };
        },
    });
    return { data: result.data, attemptIds };
};

const lookupMusicBrainzIsrc = async (title, artist, providerContext = {}) => {
    if (!title || title === 'Unknown Track' || !artist || artist === 'Unknown Artist') {
        return null;
    }
    // MB rate limit: 1 req/sec. We do two steps:
    // 1. Search for recording MBIDs by title+artist (search API doesn't return ISRCs)
    // 2. Direct-lookup each candidate MBID with inc=isrcs until one has ISRCs
    try {
        const params = new URLSearchParams({
            query: `recording:"${title}" AND artist:"${artist}"`,
            fmt: 'json',
            limit: '25',
        });
        const search = await musicBrainzRequest(
            `https://musicbrainz.org/ws/2/recording/?${params}`,
            { operation: 'recording_search', providerContext },
        );
        const searchData = search.data;
        const candidates = (searchData.recordings || []).map((r) => ({ id: r.id, score: r.score || 0 }));
        if (!candidates.length) return null;

        for (const candidate of candidates.slice(0, envNumber('MUSICBRAINZ_MAX_CANDIDATES', 3))) {
            await new Promise((resolve) => setTimeout(resolve, 1100)); // MB rate limit
            const detailResult = await musicBrainzRequest(
                `https://musicbrainz.org/ws/2/recording/${candidate.id}?inc=isrcs&fmt=json`,
                { operation: 'recording_isrc_lookup', providerContext },
            );
            const detail = detailResult.data;
            if (Array.isArray(detail.isrcs) && detail.isrcs.length) {
                return {
                    mbid: candidate.id,
                    isrc: detail.isrcs[0],
                    allIsrcs: detail.isrcs,
                    mbScore: candidate.score,
                    providerAttemptIds: [...search.attemptIds, ...detailResult.attemptIds],
                };
            }
        }
        return null;
    } catch {
        return null;
    }
};

// ─────────────────────────────────────────────────────────────────────────────
// Public surface — the orchestrator (pipeline/index.js) imports these. Leaf
// module: never imports a sibling (context.js).
// ─────────────────────────────────────────────────────────────────────────────
export {
    runEvidencePipeline,
    extractAudioFromFile,
    lookupMusicBrainzIsrc,
    buildAudioDeconstructionRecord,
    requestAudioDeconstruction,
    buildFallbackVisualAnalysis,
};
