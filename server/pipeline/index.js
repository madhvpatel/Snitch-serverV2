// Pipeline module — the capture→enrichment job closure, extracted from index.js
// so the dedicated worker (worker.js) can run quick-id / advanced-processing
// WITHOUT importing the HTTP entrypoint and its route surface.
//
// Direction rule: index.js imports FROM here (routes call queueQuickIdentify /
// queueAdvancedProcessing; the embedded worker calls runQuickIdJob /
// runAdvancedJob). This module must NEVER import from ./index.js — that would be
// a cycle. Everything the job bodies need lives here or in a lower tier
// (config, db, stores, lib/*, services/*, state/*, node builtins).

import crypto from 'crypto';
import fetch from 'node-fetch';
import FormData from 'form-data';
import { spawn } from 'child_process';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';

import {
    MEDIA_DIR,
    createReference,
    getAssetAbsolutePath,
    mutatePlatformData,
    readPlatformData,
    saveAsset,
} from '../platformStore.js';
import {
    analyzeAudioSource,
    DEFAULT_SOURCE_CLASSIFIER_MODE,
    toOperationalSourceLabel,
    sourceClassSupportsVenuePlayback,
    isNonMusicSourceClass,
} from '../sourceAnalysis.js';
import { reconcileContext } from '../captureContext.js';
import { requestAudioDeconstructionReplicate } from '../replicateDemucs.js';
import { blurFramesFailClosed } from '../faceBlur.js';
import { selectPeakWindows } from '../peakFrameAnalysis.js';
import { scoreBssidVenueMatch, scoreVenueCueMatch } from '../venueFingerprints.js';
import {
    makeResolution,
    RESOLUTION_OWNER,
    RESOLUTION_STATUS,
    defaultMatchedTrackResolution,
    defaultRightsOwnerResolution,
    defaultMerchantResolution,
    buildCrmReadiness,
} from '../reportContract.js';
import {
    insertAsset as prodInsertAsset,
    insertReport as prodInsertReport,
    insertProcessingJob as prodInsertProcessingJob,
    updateProcessingJob as prodUpdateProcessingJob,
    updateReportFields as prodUpdateReportFields,
    updateSubmissionFields as prodUpdateSubmissionFields,
    findSubmission as prodFindSubmission,
} from '../productionStore.js';
import {
    pipelineMode,
    enqueueQuickId,
    enqueueAdvanced,
    noteEnqueueFailure,
} from '../jobQueue.js';
import {
    config,
    ffmpegPath,
    pythonAiBaseUrl,
} from '../config.js';
import {
    haversineDistanceMeters,
    analyzeGpsTrack,
    averageFiniteNumbers,
    scoreZeroToOne,
    buildLocationDelta,
} from '../lib/geo.js';
import {
    PROVIDER_KEYS,
    getAvailableVenueProviders,
    getVenueProviderLabel,
} from '../lib/venueProviders.js';
import {
    generateForensicReport,
    generateVisualEvidenceAssessment,
    generateSignageOcrAssessment,
    generateApplicationAssessment,
    sanitizeApplicationAssessment,
    buildFallbackReviewBrief,
    generateAiReviewBrief,
} from '../services/aiAssessments.js';
import { resolveSongIdentity } from '../services/audioIdentity.js';
import {
    summarizeSongIdentityAttempts,
    buildIsolationPasses,
    pickBetterFingerprintRun,
    buildBestSongIdentityRecord,
    pickBetterBestSongIdentityRecord,
    evaluateFingerprintRun,
} from '../lib/fingerprint.js';
import { processingSubmissions } from '../state/processingSubmissions.js';

// ─────────────────────────────────────────────────────────────────────────────
// Moved bodies (extracted from index.js). The explicit re-export block at the
// bottom is what index.js imports back (index → pipeline, one direction).
// ─────────────────────────────────────────────────────────────────────────────

const bufferToDataUrl = (buffer, mimeType) => (
    buffer && mimeType
        ? `data:${mimeType};base64,${buffer.toString('base64')}`
        : null
);

// canonicalizePayload now lives in signedPayloadContract.js (shared contract
// with the mobile client — see the contract test before touching it).

const saveStemAssetsFromDeconstruction = async ({
    submissionId,
    reference,
    deconstructionResult,
    metadata = {},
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
    const asset = await saveAsset({ buffer, fileName, mimeType, kind, metadata });
    const prodAsset = await mutatePlatformData((draft) => prodInsertAsset(draft, {
        kind,
        storage_provider: 'local',
        bucket: null,
        object_key: asset.relativePath,
        file_name: asset.fileName,
        mime_type: asset.mimeType,
        size_bytes: asset.sizeBytes,
        sha256,
        metadata: { ...metadata, submission_id: metadata.submissionId ?? metadata.submission_id ?? null },
    }));
    return { ...asset, productionId: prodAsset.id };
};

const loadHistoricalStemJobs = async ({ data, submissionId }) => {
    const groups = new Map();
    for (const asset of data.assets.filter((entry) => (
        entry.kind === 'audio-stem'
        && entry.metadata?.submissionId === submissionId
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
            const absolutePath = await getAssetAbsolutePath(asset.id);
            if (!absolutePath) {
                continue;
            }
            stems[stem] = {
                buffer: await fs.readFile(absolutePath),
                mimeType: asset.mimeType || 'audio/wav',
                fileName: asset.fileName,
            };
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

const fetchBinaryPayload = async (url) => {
    const response = await fetch(url);
    if (!response.ok) {
        throw new Error(`Failed to fetch separated audio artifact: ${response.status} ${response.statusText}`);
    }

    return {
        buffer: Buffer.from(await response.arrayBuffer()),
        mimeType: response.headers.get('content-type') || 'audio/wav',
    };
};

const requestAudioDeconstruction = async ({ audioBuffer, fileName = 'input.wav', mimeType = 'audio/wav' }) => {
    // DEMUCS_BACKEND=replicate routes stem separation to Replicate-hosted Demucs
    // (no local Python service needed). Default is the self-hosted backend, which
    // can also be pointed at a tunnel to a local box via PYTHON_AI_BASE_URL.
    if ((process.env.DEMUCS_BACKEND || 'local').toLowerCase() === 'replicate') {
        return requestAudioDeconstructionReplicate({ audioBuffer, fileName, mimeType });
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

        const artifact = await fetchBinaryPayload(stemUrl);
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
        model: payload.model || null,
        device: payload.device || null,
        jobId: payload.job_id || null,
        preferredStem,
        stems,
    };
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

const findFoursquareNearbyVenues = async ({ ll, hacc, altitude }) => {
    if (!config.foursquare_key) {
        const error = new Error('Foursquare is not configured on the server');
        error.status = 503;
        throw error;
    }

    console.log('Foursquare proxy request for:', ll, 'Accuracy:', hacc);

    let url = `https://places-api.foursquare.com/places/search?ll=${ll}&limit=15&radius=1000&sort=DISTANCE&categories=13000,10000,16000,19000&open_now=true`;
    if (hacc) url += `&hacc=${hacc}`;
    if (altitude) url += `&altitude=${altitude}`;

    const response = await fetch(url, {
        headers: {
            Authorization: `Bearer ${config.foursquare_key}`,
            Accept: 'application/json',
            'X-Places-Api-Version': '2025-06-17'
        }
    });

    if (response.status === 429) {
        const error = new Error('Foursquare credits exceeded');
        error.status = 429;
        throw error;
    }

    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const error = new Error(payload.message || 'Foursquare API failed');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    return (data.results || []).map((fsq) => ({
        provider: PROVIDER_KEYS.foursquare,
        provider_label: getVenueProviderLabel(PROVIDER_KEYS.foursquare),
        place_provider_id: fsq.fsq_place_id || fsq.id || null,
        name: fsq.name,
        address: fsq.location?.formatted_address || 'Nearby',
        city: fsq.location?.locality || fsq.location?.region || null,
        latitude: fsq.geocodes?.main?.latitude ?? null,
        longitude: fsq.geocodes?.main?.longitude ?? null,
        distance: fsq.distance,
        categories: (fsq.categories || []).map((entry) => entry.name)
    }));
};

const findGoogleNearbyVenues = async ({ ll, hacc }) => {
    if (!config.google_places_key) {
        const error = new Error('Google Maps is not configured on the server');
        error.status = 503;
        throw error;
    }

    const [latRaw, lonRaw] = String(ll).split(',');
    const lat = Number(latRaw);
    const lon = Number(lonRaw);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
        const error = new Error('Latitude and longitude are required (ll=lat,lon)');
        error.status = 400;
        throw error;
    }

    const radius = Math.min(Math.max(Number(hacc || 120), 60), 1200);
    const response = await fetch('https://places.googleapis.com/v1/places:searchNearby', {
        method: 'POST',
        headers: {
            'Content-Type': 'application/json',
            'X-Goog-Api-Key': config.google_places_key,
            'X-Goog-FieldMask': 'places.id,places.displayName,places.formattedAddress,places.location,places.primaryTypeDisplayName,places.types,places.addressComponents'
        },
        body: JSON.stringify({
            maxResultCount: 20,
            includedTypes: ['restaurant', 'bar', 'night_club', 'cafe', 'hotel', 'shopping_mall'],
            rankPreference: 'DISTANCE',
            locationRestriction: {
                circle: {
                    center: {
                        latitude: lat,
                        longitude: lon
                    },
                    radius
                }
            }
        })
    });

    if (!response.ok) {
        const payload = await response.json().catch(() => ({}));
        const error = new Error(payload.error?.message || payload.message || 'Google Places API failed');
        error.status = response.status;
        throw error;
    }

    const data = await response.json();
    return (data.places || []).map((place) => {
        const cityComponent = place.addressComponents?.find((component) => component.types?.includes('locality'));
        const target = {
            lat: place.location?.latitude ?? null,
            lon: place.location?.longitude ?? null,
        };

        return {
            provider: PROVIDER_KEYS.googleMaps,
            provider_label: getVenueProviderLabel(PROVIDER_KEYS.googleMaps),
            place_provider_id: place.id || null,
            name: place.displayName?.text || 'Nearby venue',
            address: place.formattedAddress || 'Nearby',
            city: cityComponent?.longText || null,
            latitude: place.location?.latitude ?? null,
            longitude: place.location?.longitude ?? null,
            distance: haversineDistanceMeters({ lat, lon }, target),
            categories: [
                place.primaryTypeDisplayName?.text,
                ...(place.types || [])
            ].filter(Boolean).slice(0, 4)
        };
    });
};

const extractAudioFromFile = async (inputPath) => {
    const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-capture-'));
    const outputPath = path.join(tempDir, 'audio.wav');

    try {
        await new Promise((resolve, reject) => {
            const ffmpeg = spawn(ffmpegPath, [
                '-i', inputPath,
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
    `Conclusion: Evidence package is ready for analyst review.`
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
}) => {
    const audioBuffer = await extractAudioFromFile(rawAssetPath);
    let analysisAudioBuffer = audioBuffer;
    let analysisStem = null;
    let fingerprintStem = null;
    let audioDeconstruction = null;
    let deconstructionResult = null;
    let savedStemAssets = {};
    let audioDeconstructionError = null;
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
                    passRun = await evaluateFingerprintRun({
                        audioBuffer,
                        reference,
                        deconstructionResult: passDeconstruction,
                        includeRawSource: true,
                        sourceType: 'current',
                        passLabel: pass.label,
                    });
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
            savedStemAssets = await saveStemAssetsFromDeconstruction({
                submissionId,
                reference,
                deconstructionResult,
            });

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
        sourceAnalysis = analyzeAudioSource(audioBuffer, { mode: sourceClassifierMode || DEFAULT_SOURCE_CLASSIFIER_MODE });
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

    const audioAsset = await saveProductionAsset({
        buffer: audioBuffer,
        fileName: `${reference}.wav`,
        mimeType: 'audio/wav',
        kind: 'derived-audio',
        metadata: { submissionId },
    });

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
        },
    })));

    let songIdentity = { ok: false };
    let songIdentityCandidates = allFingerprintCandidates;
    let songIdentityAttempts = allFingerprintAttempts;
    let bestSongIdentityRecord = initialBestSongIdentity || null;
    let chosenFingerprintRun = currentFingerprintRun;

    if (config.host && config.access_key && config.access_secret) {
        if (!chosenFingerprintRun) {
            const rawFallbackRun = await evaluateFingerprintRun({
                audioBuffer,
                reference,
                deconstructionResult: null,
                includeRawSource: true,
                sourceType: 'raw_fallback',
                passLabel: 'raw_fallback',
            });
            chosenFingerprintRun = rawFallbackRun;
            allFingerprintAttempts.push(...rawFallbackRun.attempts);
            allFingerprintCandidates.push(...rawFallbackRun.candidates);
            songIdentityCandidates = rawFallbackRun.candidates;
            songIdentityAttempts = rawFallbackRun.attempts;
        }

        if (!chosenFingerprintRun?.result?.ok) {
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

    const song = songIdentity.ok ? songIdentity.data : null;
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
            ? `Demucs ${selectedIsolationPass} pass separated ${Object.keys(savedStemAssets).join(', ')}. ${analysisStem ? `${analysisStem} was used for peak selection. ` : ''}${fingerprintStem ? `${fingerprintStem} produced the strongest fingerprint result. ` : 'No current-pass fingerprint resolved cleanly. '}${historicalJobCount ? `${historicalJobCount} historical stem job(s) were also checked.` : ''}`.trim()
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
    };
};

// ─── MusicBrainz ISRC lookup ───
// Free, no API key, no account. Called after ACRCloud identifies a song title +
// artist to resolve an ISRC and MusicBrainz recording ID. Respects the MB rate
// limit via a 1-second gap (handled by callers). Returns null on any error so
// the pipeline degrades gracefully to "ISRC unresolved".
const lookupMusicBrainzIsrc = async (title, artist) => {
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
        const searchRes = await fetch(`https://musicbrainz.org/ws/2/recording/?${params}`, {
            headers: { 'User-Agent': 'SnitchPlatform/1.0 (maadhav1208@gmail.com)' },
            signal: AbortSignal.timeout(8000),
        });
        if (!searchRes.ok) return null;
        const searchData = await searchRes.json();
        const candidates = (searchData.recordings || []).map((r) => ({ id: r.id, score: r.score || 0 }));
        if (!candidates.length) return null;

        for (const candidate of candidates) {
            await new Promise((resolve) => setTimeout(resolve, 1100)); // MB rate limit
            const detailRes = await fetch(
                `https://musicbrainz.org/ws/2/recording/${candidate.id}?inc=isrcs&fmt=json`,
                {
                    headers: { 'User-Agent': 'SnitchPlatform/1.0 (maadhav1208@gmail.com)' },
                    signal: AbortSignal.timeout(8000),
                },
            );
            if (!detailRes.ok) continue;
            const detail = await detailRes.json();
            if (Array.isArray(detail.isrcs) && detail.isrcs.length) {
                return {
                    mbid: candidate.id,
                    isrc: detail.isrcs[0],
                    allIsrcs: detail.isrcs,
                    mbScore: candidate.score,
                };
            }
        }
        return null;
    } catch (_err) {
        return null;
    }
};

// ─── Phase 1: Quick ID (runs at submit, light) ───
// A SINGLE ACRCloud pass on the raw extracted audio — just enough to show the
// snitcher the track + who owns it. No Demucs, source/visual/application
// analysis, or reconciliation (that is Phase 2, deferred). Sets the submission
// to 'identified' (song found) or 'needs_advanced' (the quick pass couldn't
// decode it — advanced techniques required later).
const quickIdentifySubmission = async (submissionId) => {
    if (processingSubmissions.has(submissionId)) {
        return;
    }
    processingSubmissions.add(submissionId);

    let jobId = null;
    try {
        await mutatePlatformData((draft) => {
            const sub = prodFindSubmission(draft, submissionId);
            if (sub) {
                sub.status = 'identifying';
                sub.updated_at = new Date().toISOString();
            }
            const job = prodInsertProcessingJob(draft, {
                submission_id: submissionId,
                job_type: 'quick_id',
                provider: 'acrcloud',
                status: 'running',
                started_at: new Date().toISOString(),
            });
            jobId = job.id;
        });

        const data = await readPlatformData();
        const submission = prodFindSubmission(data, submissionId);
        if (!submission) {
            throw new Error('V2 submission not found');
        }
        const rawAssetRow = data.production?.assets?.find((a) => a.id === submission.raw_video_asset_id) || null;
        if (!rawAssetRow?.object_key) {
            throw new Error('Raw video asset missing from production store');
        }
        const rawAssetPath = path.join(MEDIA_DIR, rawAssetRow.object_key);

        // Hash integrity check (cheap, keep it on the fast path).
        if (submission.media_sha256) {
            const rawFileBuffer = await fs.readFile(rawAssetPath);
            const computedHash = crypto.createHash('sha256').update(rawFileBuffer).digest('hex');
            if (computedHash !== submission.media_sha256) {
                await mutatePlatformData((draft) => {
                    prodUpdateSubmissionFields(draft, submissionId, { status: 'failed', integrity_flag: 'hash_mismatch' });
                    if (jobId) prodUpdateProcessingJob(draft, jobId, { status: 'failed', error_message: 'hash_mismatch', finished_at: new Date().toISOString() });
                });
                throw new Error('Media integrity check failed: hash mismatch');
            }
        }

        // Extract audio in-memory and run ONE ACRCloud pass on the raw audio.
        const audioBuffer = await extractAudioFromFile(rawAssetPath);
        const acrConfigured = Boolean(config.host && config.access_key && config.access_secret);
        const songResult = acrConfigured
            ? await resolveSongIdentity(audioBuffer, { filename: `${submission.reference}.wav`, contentType: 'audio/wav' })
                .catch((err) => ({ ok: false, error: err.message }))
            : { ok: false, error: 'ACRCloud not configured' };
        const song = songResult.ok ? songResult.data : null;

        // ISRC resolution: prefer ACRCloud's own external_ids (free, instant), fall
        // back to MusicBrainz if not present. Both are pipeline-owned per D3.
        let isrcResult = null;
        if (song) {
            const acrIsrc = song.external_ids?.isrc || null;
            if (acrIsrc) {
                isrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(song.title, song.artist);
                if (mb) isrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }
        const matchedTrackResolution = isrcResult
            ? makeResolution({
                owner: RESOLUTION_OWNER.PIPELINE,
                status: RESOLUTION_STATUS.RESOLVED,
                reason: `isrc_resolved_via_${isrcResult.source}`,
                value: isrcResult.mbid || isrcResult.isrc,
                resolvedAt: new Date().toISOString(),
            })
            : defaultMatchedTrackResolution();

        await mutatePlatformData((draft) => {
            const reportCreatedAt = new Date().toISOString();
            const reportRow = prodInsertReport(draft, {
                reference: createReference('REP'),
                submission_id: submissionId,
                processing_stage: 'quick_id',
                matched_track_confidence: Number(song?.matchScore ?? 0),
                title: song?.title || 'Unknown Track',
                artist: song?.artist || 'Unknown Artist',
                label: song?.label || 'Unknown Label',
                rights_org: song?.rights_org || null,
                isrc: isrcResult?.isrc || null,
                musicbrainz_id: isrcResult?.mbid || null,
                matched_track_id: isrcResult?.mbid || null,
                matched_track_resolution: matchedTrackResolution,
                created_at: reportCreatedAt,
                updated_at: reportCreatedAt,
            });
            prodUpdateSubmissionFields(draft, submissionId, {
                status: song ? 'identified' : 'needs_advanced',
                report_ids: [reportRow.id],
            });
            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    report_id: reportRow.id,
                    response_payload: {
                        recognized: Boolean(song),
                        song_title: song?.title || null,
                        artist: song?.artist || null,
                        label: song?.label || null,
                        rights_org: song?.rights_org || null,
                        match_score: Number(song?.matchScore ?? 0),
                    },
                    status: 'done',
                    finished_at: new Date().toISOString(),
                });
            }
        });
    } catch (error) {
        console.error('Quick-ID failed:', error);
        await mutatePlatformData((draft) => {
            const sub = prodFindSubmission(draft, submissionId);
            // Don't clobber a hash-mismatch 'failed'; otherwise mark needs_advanced
            // so the snitcher still gets a result and Phase 2 can retry.
            if (sub && sub.status === 'identifying') {
                prodUpdateSubmissionFields(draft, submissionId, { status: 'needs_advanced' });
            }
            if (jobId) prodUpdateProcessingJob(draft, jobId, { status: 'failed', error_message: error.message, finished_at: new Date().toISOString() });
        });
    } finally {
        processingSubmissions.delete(submissionId);
    }
};

// AUTO_ADVANCED closes the capture→enrichment loop: when on (default), every
// finalized capture flows finalize → Phase 1 → Phase 2 automatically. Turn it
// off (AUTO_ADVANCED=false) to make Phase 2 manual-only — each auto-run fires a
// paid Demucs/Groq pass, so it's a per-capture cost knob, not free.
const AUTO_ADVANCED = String(process.env.AUTO_ADVANCED ?? 'true').toLowerCase() !== 'false';

const inlineQueueQuickIdentify = (submissionId) => {
    setTimeout(() => {
        quickIdentifySubmission(submissionId)
            .then(async () => {
                // Chain Phase 2 only after quick-ID has fully resolved — its
                // `finally` has already released the shared processingSubmissions
                // guard, so runAdvancedProcessing's re-entrancy check passes
                // cleanly. Flow on only from a clean quick-ID result; a 'failed'
                // (e.g. hash mismatch) must not be re-run. Inline mode keeps the
                // old minimal durability: a restart drops this chain (the queue
                // mode's reconciler is the fix; inline recovery stays the batch
                // admin endpoint).
                if (!AUTO_ADVANCED) return;
                const data = await readPlatformData();
                const sub = prodFindSubmission(data, submissionId);
                if (sub && (sub.status === 'identified' || sub.status === 'needs_advanced')) {
                    queueAdvancedProcessing(submissionId);
                }
            })
            .catch((error) => {
                console.error('Queued quick-ID failed:', error);
            });
    }, 0);
};

// Dispatcher — see queueAdvancedProcessing below for the mode semantics.
const queueQuickIdentify = (submissionId) => {
    if (pipelineMode() === 'queue') {
        enqueueQuickId(submissionId).catch((error) => {
            noteEnqueueFailure();
            console.error(`[pipeline] enqueue quick-id failed for ${submissionId}, running inline: ${error.message}`);
            inlineQueueQuickIdentify(submissionId);
        });
        return;
    }
    inlineQueueQuickIdentify(submissionId);
};

// ─── Phase 2: Advanced processing (deferred / manual, heavy) ───
// The full forensic pass — Demucs (local or Replicate), multi-pass
// fingerprinting, source/visual/application analysis, and declared-context
// reconciliation. Triggered later/on-demand, NOT during capture. ENRICHES the
// Phase 1 quick-ID report in place (processing_stage 'quick_id' → 'full') rather
// than inserting a second report.
// options.rethrowOnError: the queue worker sets this so pg-boss sees the
// failure and applies retry/dead-letter policy. The inline path keeps the
// swallow-and-record behavior (fire-and-forget has nowhere to rethrow to).
// Failure is always recorded on the submission + job row first, either way.
const runAdvancedProcessing = async (submissionId, { rethrowOnError = false } = {}) => {
    if (processingSubmissions.has(submissionId)) {
        return;
    }
    processingSubmissions.add(submissionId);

    let jobId = null;

    try {
        // Mark in-progress and create a processing_jobs row.
        await mutatePlatformData((draft) => {
            const sub = prodFindSubmission(draft, submissionId);
            if (sub) {
                sub.status = 'processing';
                sub.updated_at = new Date().toISOString();
            }
            const job = prodInsertProcessingJob(draft, {
                submission_id: submissionId,
                job_type: 'full_pipeline',
                provider: 'internal',
                status: 'running',
                started_at: new Date().toISOString(),
            });
            jobId = job.id;
        });

        const data = await readPlatformData();
        const submission = prodFindSubmission(data, submissionId);
        if (!submission) {
            throw new Error('V2 submission not found');
        }

        // Resolve raw asset path from the production assets table.
        const rawAssetRow = data.production?.assets?.find(
            (a) => a.id === submission.raw_video_asset_id,
        ) || null;
        if (!rawAssetRow?.object_key) {
            throw new Error('Raw video asset missing from production store');
        }
        const rawAssetPath = path.join(MEDIA_DIR, rawAssetRow.object_key);

        // Hash integrity check.
        if (submission.media_sha256) {
            const rawFileBuffer = await fs.readFile(rawAssetPath);
            const computedHash = crypto.createHash('sha256').update(rawFileBuffer).digest('hex');
            if (computedHash !== submission.media_sha256) {
                await mutatePlatformData((draft) => {
                    prodUpdateSubmissionFields(draft, submissionId, { integrity_flag: 'hash_mismatch' });
                    if (jobId) prodUpdateProcessingJob(draft, jobId, { status: 'failed', error_message: 'hash_mismatch', finished_at: new Date().toISOString() });
                });
                throw new Error(`Media integrity check failed: hash mismatch (expected ${submission.media_sha256.slice(0, 12)}…)`);
            }
        }

        // Resolve the production venue row (upserted at capture-create time).
        const venueId = submission.selected_venue_context?.venue_id || null;
        const prodVenueRow = venueId
            ? (data.production?.venues?.find((v) => v.id === venueId) || null)
            : null;
        // Adapt to the shape Gemini helpers expect (camelCase subset).
        const venue = prodVenueRow ? {
            id: prodVenueRow.id,
            name: prodVenueRow.name,
            address: prodVenueRow.address,
            city: prodVenueRow.city,
            placeProviderId: prodVenueRow.place_provider_id,
        } : null;

        // Resolve capture session for offsets.
        const captureSession = data.production?.capture_sessions?.find(
            (cs) => cs.id === submission.capture_session_id,
        ) || null;

        const pipeline = await runEvidencePipeline({
            rawAssetPath,
            reference: submission.reference,
            submissionId,
            data,
            durationSeconds: submission.duration_seconds || 0,
            measuredStartOffsetMs: captureSession?.measured_start_offset_ms || 0,
            measuredEndOffsetMs: captureSession?.measured_end_offset_ms || 0,
            sourceClassifierMode: submission.capture_context?.source_classifier_mode || DEFAULT_SOURCE_CLASSIFIER_MODE,
            bestSongIdentity: null,
            venue,
        });

        const {
            song,
            audioDeconstruction,
            audioAsset,
            frameAssets,
            extractedFrames,
            sourceAnalysis,
            peakWindows,
            forensicSummary,
            visualAnalysis,
            signageOcr,
        } = pipeline;

        // Recommend-only venue corroboration (ported from the legacy case
        // pipeline). Re-fetches the same nearby-venues list the picker uses —
        // not just the snitcher's single selection — so an adjacent venue that
        // the picker under-surfaced is still scored against Wi-Fi/visual/BSSID
        // signals. Never overwrites venue_id/place_provider_id below; best
        // effort only, so a lookup failure must not fail the whole pipeline.
        let venueResolutionReview = null;
        try {
            const corroborationPoint = submission.geolocation_start || submission.geolocation_end;
            const availableProviders = getAvailableVenueProviders();
            if (corroborationPoint?.lat != null && corroborationPoint?.lng != null && availableProviders.length) {
                const provider = availableProviders[0];
                const ll = `${corroborationPoint.lat},${corroborationPoint.lng}`;
                const hacc = submission.geolocation_start_raw?.accuracy ?? submission.geolocation_end_raw?.accuracy ?? null;
                const nearbyCandidates = provider === PROVIDER_KEYS.googleMaps
                    ? await findGoogleNearbyVenues({ ll, hacc })
                    : await findFoursquareNearbyVenues({ ll, hacc });
                venueResolutionReview = buildVenueResolutionReviewV2({
                    submission,
                    venue: venue ? { ...venue, location: prodVenueRow?.location || null } : null,
                    nearbyCandidates,
                    visualSignageText: signageOcr?.detectedSignageText || '',
                    fingerprintRegistry: data.venueFingerprints || [],
                });
            }
        } catch (corroborationError) {
            console.warn('Venue resolution review skipped:', corroborationError.message);
        }

        // Build applicationAssessment with reduced context — no merchant/case/contributor
        // (those are Slice 3). buildApplicationAssessmentContext handles null gracefully
        // for those fields.
        const appAssessmentContext = buildApplicationAssessmentContext({
            data,
            report: {
                matchedTrackConfidence: Number(pipeline.bestSongIdentityRecord?.matchScore ?? (song ? 1 : 0)),
                deviceTrustBand: 'unscored',
                licenseAssessment: { status: 'unknown' },
            },
            submission: {
                durationSeconds: submission.duration_seconds || 0,
                measuredStartOffsetMs: captureSession?.measured_start_offset_ms || 0,
                measuredEndOffsetMs: captureSession?.measured_end_offset_ms || 0,
                geolocationStart: submission.geolocation_start,
                geolocationEnd: submission.geolocation_end,
                selectedVenue: submission.selected_venue_context,
                gpsTrack: submission.gps_track || null,
                gpsTrackAnalysis: submission.gps_track_analysis || null,
            },
            venue,
            merchant: null,
            caseRecord: null,
            contributor: null,
            sourceAnalysis,
            visualAnalysis: { ...visualAnalysis, peakWindows },
            forensicSummary,
            radioEvidence: submission.radio_context || null,
        });
        const applicationAssessment = config.groq_key
            ? await generateApplicationAssessment({ context: appAssessmentContext, frames: extractedFrames })
                .catch(() => buildFallbackApplicationAssessment(appAssessmentContext))
            : buildFallbackApplicationAssessment(appAssessmentContext);

        // Fuse the snitcher's DECLARED context (a claim) with the DETECTED
        // evidence. The LLM above reasoned on evidence only; reconcileContext
        // is the bounded, auditable overlay through which the declaration is
        // allowed to influence routing — never reward/legal. This is what makes
        // a private-looking-but-declared society event route to review instead
        // of being discarded, and what makes a contradicting claim light up.
        const reconciliation = reconcileContext({
            declared: submission.capture_context?.declared,
            detected: {
                sourceClass: sourceAnalysis?.sourceClass,
                visualPlaybackContext: visualAnalysis?.playbackContext,
                locationContext: applicationAssessment?.locationContext,
                privateSpaceRisk: applicationAssessment?.privateSpaceRisk,
            },
        });

        // Deterministic disposition overlay on top of the LLM's evidence-based
        // recommendation, recorded explicitly so the influence is auditable.
        let finalApplicationAssessment = applicationAssessment;
        if (reconciliation.dispositionOverride && applicationAssessment) {
            finalApplicationAssessment = {
                ...applicationAssessment,
                recommendedDisposition: reconciliation.dispositionOverride,
                contextOverlayApplied: true,
                priorityEscalated: reconciliation.priorityEscalated,
                reasons: reconciliation.reviewReason
                    ? [reconciliation.reviewReason, ...(applicationAssessment.reasons || [])]
                    : (applicationAssessment.reasons || []),
            };
        }

        // AI review brief — runs over the structured signals just assembled
        // (no raw media). It explains and flags coherence/conflicts for the
        // human analyst; it never decides. unresolvedFields mirrors the
        // contract's D3 ownership so the brief surfaces the right human actions.
        const unresolvedFields = [
            { field: 'matched_track_id', owner: 'pipeline' },
            ...(prodVenueRow ? [] : [{ field: 'venue_id', owner: 'pipeline' }]),
            { field: 'rights_owner_org_id', owner: 'analyst' },
            { field: 'merchant_master_id', owner: 'analyst' },
        ];
        const aiReviewBrief = config.groq_key
            ? await generateAiReviewBrief({
                context: buildReviewBriefContext({
                    song,
                    declared: submission.capture_context?.declared,
                    sourceAnalysis,
                    visualAnalysis,
                    signageOcr,
                    venueResolutionReview,
                    reconciliation,
                    selectedVenue: submission.selected_venue_context,
                    unresolvedFields,
                }),
            }).catch((error) => {
                console.error('AI review brief failed:', error);
                return buildFallbackReviewBrief();
            })
            : buildFallbackReviewBrief();

        // ISRC resolution for Phase 2 — same logic as Phase 1 but we may now have a
        // stronger song candidate from Demucs-separated audio. If Phase 1 already
        // resolved the ISRC it will be on the existing report; we only re-lookup if
        // the song identity changed (different title/artist from the heavier pass).
        let p2IsrcResult = null;
        if (song) {
            const acrIsrc = song.external_ids?.isrc || null;
            if (acrIsrc) {
                p2IsrcResult = { isrc: acrIsrc, mbid: null, source: 'acrcloud' };
            } else {
                const mb = await lookupMusicBrainzIsrc(song.title, song.artist);
                if (mb) p2IsrcResult = { isrc: mb.isrc, mbid: mb.mbid, source: 'musicbrainz' };
            }
        }

        await mutatePlatformData((draft) => {
            const reportCreatedAt = new Date().toISOString();
            // Enrich the Phase 1 quick-ID report in place; insert only if none
            // exists (e.g. a submission that skipped Phase 1).
            const existingReport = (prodFindSubmission(draft, submissionId)?.report_ids || [])
                .map((rid) => draft.production?.reports?.find((r) => r.id === rid))
                .find(Boolean) || null;

            // Use ISRC from Phase 2 if found, fall back to what Phase 1 stored.
            const resolvedIsrc = p2IsrcResult?.isrc || existingReport?.isrc || null;
            const resolvedMbid = p2IsrcResult?.mbid || existingReport?.musicbrainz_id || null;
            const resolvedIsrcSource = p2IsrcResult ? `isrc_resolved_via_${p2IsrcResult.source}` : (existingReport?.isrc ? 'isrc_from_phase1' : null);

            // Song: prefer the heavy multi-pass result; otherwise keep whatever
            // Phase 1's quick pass already found on the report.
            const songFields = song ? {
                matched_track_confidence: Number(pipeline.bestSongIdentityRecord?.matchScore ?? 1),
                title: song.title || 'Unknown Track',
                artist: song.artist || 'Unknown Artist',
                label: song.label || 'Unknown Label',
                rights_org: song.rights_org || null,
                isrc: resolvedIsrc,
                upc: song.external_ids?.upc || existingReport?.upc || null,
                musicbrainz_id: resolvedMbid,
                matched_track_id: resolvedMbid || null,
            } : (existingReport && existingReport.title !== 'Unknown Track' ? {} : {
                matched_track_confidence: 0,
                title: 'Unknown Track',
                artist: 'Unknown Artist',
                label: 'Unknown Label',
            });

            // CRM evidence contract (see reportContract.js). D3 ownership:
            // venue_id is pipeline-owned; matched_track_id is resolved if ISRC
            // lookup succeeded (MusicBrainz / ACRCloud); rights_owner + merchant
            // remain analyst-owned for the pilot.
            const venueResolution = prodVenueRow
                ? makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.RESOLVED,
                    reason: 'selected_venue_matched_registry',
                    value: prodVenueRow.id,
                    resolvedAt: new Date().toISOString(),
                })
                : makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.UNRESOLVED,
                    reason: 'no_registry_match_for_selected_venue',
                });
            const matchedTrackResolution = resolvedIsrc
                ? makeResolution({
                    owner: RESOLUTION_OWNER.PIPELINE,
                    status: RESOLUTION_STATUS.RESOLVED,
                    reason: resolvedIsrcSource,
                    value: resolvedMbid || resolvedIsrc,
                    resolvedAt: new Date().toISOString(),
                })
                : defaultMatchedTrackResolution();
            const rightsOwnerResolution = defaultRightsOwnerResolution();
            const merchantResolution = defaultMerchantResolution();
            const crmReadiness = buildCrmReadiness({
                submissionId,
                matchedTrackResolution,
                venueResolution,
                rightsOwnerResolution,
                merchantResolution,
            });

            const fullFields = {
                venue_id: prodVenueRow?.id || null,
                place_provider_id: prodVenueRow?.place_provider_id || null,
                processing_stage: 'full',
                forensic_summary: forensicSummary,
                source_analysis: sourceAnalysis,
                visual_analysis: { ...visualAnalysis, peakWindows, signageOcr },
                application_assessment: finalApplicationAssessment,
                // Deprecated: kept for legacy readers. license_verdict is the
                // honest contract field — never "infringement", only assessed/
                // not_assessed/unknown with a reason.
                license_assessment: { status: 'unknown', source: 'pending' },
                license_verdict: { status: 'not_assessed', reason: 'license_registry_not_connected' },
                space_class: reconciliation.spaceClass,
                context_reconciliation: reconciliation,
                venue_resolution_review: venueResolutionReview,
                matched_track_resolution: matchedTrackResolution,
                venue_resolution: venueResolution,
                rights_owner_resolution: rightsOwnerResolution,
                merchant_resolution: merchantResolution,
                case_grouping_key: submissionId,
                crm_readiness: crmReadiness,
                ai_review_brief: aiReviewBrief,
                // Persist the Demucs result + peak-frame asset ids onto the
                // report (not just the job log) so the CRM can resolve stems and
                // frames to /media URLs. audioDeconstruction.stems carries the
                // {stem, assetId} linkage built in buildAudioDeconstructionRecord.
                audio_deconstruction: audioDeconstruction,
                frame_asset_ids: frameAssets.map((a) => a.productionId),
                ...songFields,
            };

            let reportRow;
            if (existingReport) {
                reportRow = prodUpdateReportFields(draft, existingReport.id, fullFields);
            } else {
                reportRow = prodInsertReport(draft, {
                    reference: createReference('REP'),
                    submission_id: submissionId,
                    matched_track_id: null,
                    rights_owner_org_id: null,
                    rights_type: null,
                    device_trust_band: 'unscored',
                    analyst_status: 'unreviewed',
                    export_status: 'not_exported',
                    merchant_master_id: null,
                    created_at: reportCreatedAt,
                    updated_at: reportCreatedAt,
                    title: 'Unknown Track',
                    artist: 'Unknown Artist',
                    label: 'Unknown Label',
                    ...fullFields,
                });
            }

            prodUpdateSubmissionFields(draft, submissionId, {
                status: 'ready',
                derived_audio_asset_id: audioAsset.productionId,
                report_ids: [reportRow.id],
            });

            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    report_id: reportRow.id,
                    output_asset_ids: [audioAsset.productionId, ...frameAssets.map((a) => a.productionId)],
                    response_payload: {
                        song_identified: Boolean(song),
                        song_title: song?.title || null,
                        source_class: sourceAnalysis?.sourceClass || null,
                        space_class: reconciliation.spaceClass,
                        declaration_agreement: reconciliation.agreement,
                        frame_count: frameAssets.length,
                        audio_deconstruction: audioDeconstruction,
                    },
                    status: 'done',
                    finished_at: new Date().toISOString(),
                });
            }
        });
    } catch (error) {
        console.error('V2 submission processing failed:', error);
        await mutatePlatformData((draft) => {
            prodUpdateSubmissionFields(draft, submissionId, { status: 'failed' });
            if (jobId) {
                prodUpdateProcessingJob(draft, jobId, {
                    status: 'failed',
                    error_message: error.message,
                    finished_at: new Date().toISOString(),
                });
            }
        });
        if (rethrowOnError) {
            throw error;
        }
    } finally {
        processingSubmissions.delete(submissionId);
    }
};

const inlineQueueAdvancedProcessing = (submissionId) => {
    setTimeout(() => {
        runAdvancedProcessing(submissionId).catch((error) => {
            console.error('Queued advanced processing failed:', error);
        });
    }, 0);
};

// Dispatcher: durable pg-boss queue when PIPELINE_MODE=queue (default with
// DATABASE_URL), legacy in-process behavior otherwise. On an enqueue failure
// the capture must still process — fall back inline rather than strand it
// (the reconciler would eventually catch it, but why wait).
const queueAdvancedProcessing = (submissionId) => {
    if (pipelineMode() === 'queue') {
        enqueueAdvanced(submissionId).catch((error) => {
            noteEnqueueFailure();
            console.error(`[pipeline] enqueue advanced failed for ${submissionId}, running inline: ${error.message}`);
            inlineQueueAdvancedProcessing(submissionId);
        });
        return;
    }
    inlineQueueAdvancedProcessing(submissionId);
};

// ─── Queue-worker job entrypoints (exported; consumed by jobQueue worker) ───
// runQuickIdJob: quick-ID never throws for "song not found" (that legitimately
// becomes needs_advanced — Phase 2 is the retry for identification). The
// durable Phase 1 → Phase 2 chain lives HERE, replacing the old in-memory
// .then() chain that a restart dropped.
export const runQuickIdJob = async (submissionId) => {
    await quickIdentifySubmission(submissionId);
    if (!AUTO_ADVANCED) return;
    const data = await readPlatformData();
    const sub = prodFindSubmission(data, submissionId);
    if (sub && (sub.status === 'identified' || sub.status === 'needs_advanced')) {
        await enqueueAdvanced(submissionId);
    }
};

// runAdvancedJob: rethrows so pg-boss applies retry/backoff and, after
// retryLimit, dead-letters the job (visible on /api/admin/v2/pipeline).
export const runAdvancedJob = async (submissionId) => {
    await runAdvancedProcessing(submissionId, { rethrowOnError: true });
};

const buildApplicationAssessmentContext = ({
    data,
    report,
    submission,
    venue,
    merchant,
    caseRecord,
    contributor,
    sourceAnalysis,
    visualAnalysis,
    forensicSummary,
    radioEvidence,
}) => {
    const start = submission?.geolocationStart || null;
    const end = submission?.geolocationEnd || null;
    const locationDelta = buildLocationDelta({ submission, venue });
    const averageAccuracyMeters = locationDelta.averageAccuracyMeters;
    const geoDistanceMeters = locationDelta.minVenueDistanceMeters;
    const geoBucket = locationDelta.geoBucket;
    const selectedVenueName = submission?.selectedVenue?.name || null;
    const matchedVenueName = venue?.name || submission?.matchedVenue || null;
    const selectedMatchedAligned = locationDelta.selectedMatchedAligned;
    const gpsTrackAnalysis = submission?.gpsTrackAnalysis || analyzeGpsTrack(submission?.gpsTrack) || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const narrativeText = [
        forensicSummary,
        visualAnalysis?.summary,
        ...(visualAnalysis?.visibleEquipment || []),
        ...(visualAnalysis?.venueIdentitySignals || []),
        ...(visualAnalysis?.obstructionFlags || []),
        ...(visualAnalysis?.frameObservations || []).map((entry) => entry.observation),
    ].filter(Boolean).join(' ');
    const venueCueCount = (visualAnalysis?.visibleEquipment || []).length + (visualAnalysis?.venueIdentitySignals || []).length;
    const installHistory = buildInstallHistorySignals({ data, submission, currentReport: report });

    return {
        capture: {
            durationSeconds: Number(submission?.durationSeconds || 0),
            averageAccuracyMeters,
            geoDistanceMeters,
            geoBucket,
            start,
            end,
            deviceTrustBand: report?.deviceTrustBand || null,
            gpsTrack: gpsTrackAnalysis ? {
                pointCount: gpsTrackAnalysis.pointCount,
                totalPathMeters: gpsTrackAnalysis.totalPathMeters,
                maxDeviationMeters: gpsTrackAnalysis.maxDeviationMeters,
                velocityCategory: gpsTrackAnalysis.velocityCategory,
                isStationary: gpsTrackAnalysis.isStationary,
            } : null,
        },
        locationDelta,
        venue: {
            selectedVenueName,
            matchedVenueName,
            selectedMatchedAligned,
            matchedVenueAddress: venue?.address || submission?.selectedVenue?.address || null,
            city: venue?.city || submission?.selectedVenue?.city || null,
            placeProviderId: venue?.placeProviderId || submission?.selectedVenue?.placeProviderId || null,
        },
        merchant: {
            venueType: merchant?.venueType || null,
            outletCount: merchant?.outletCount || null,
            gstinPresent: Boolean(merchant?.gstin),
        },
        caseContext: {
            estimatedRecoverableValueInr: Number(report?.estimatedRecoverableValueInr || caseRecord?.estimatedRecoverableValueInr || 0),
            licenseStatus: report?.licenseAssessment?.status || caseRecord?.licenseStatus || 'unknown',
            planningBand: caseRecord?.planningBand || null,
        },
        audio: {
            matchedTrackConfidence: Number(report?.matchedTrackConfidence || 0),
            forensicSummary: forensicSummary || '',
            sourceClass: sourceAnalysis?.sourceClass || 'inconclusive',
            sourceConfidence: Number(sourceAnalysis?.confidence || 0),
            nearFieldBloomSuspicion: Number(sourceAnalysis?.signals?.nearFieldBloomSuspicion || 0),
        },
        visual: {
            playbackContext: visualAnalysis?.playbackContext || 'inconclusive',
            confidence: Number(visualAnalysis?.confidence || 0),
            visibleEquipment: visualAnalysis?.visibleEquipment || [],
            venueIdentitySignals: visualAnalysis?.venueIdentitySignals || [],
            obstructionFlags: visualAnalysis?.obstructionFlags || [],
            summary: visualAnalysis?.summary || '',
            frameObservations: visualAnalysis?.frameObservations || [],
            venueCueCount,
            narrativeText,
        },
        radio: {
            wifi: {
                connected: wifiEvidence?.isConnected === true || wifiEvidence?.status === 'connected',
                status: wifiEvidence?.status || null,
                transport: wifiEvidence?.transport || null,
                ssid: wifiEvidence?.ssid || null,
                bssid: wifiEvidence?.bssid || null,
                summary: summarizeRadioEntry(wifiEvidence),
                ssidPresent: Boolean(wifiEvidence?.ssid),
                bssidPresent: Boolean(wifiEvidence?.bssid),
            },
            bluetooth: {
                status: bluetoothEvidence?.status || null,
                deviceCount: Number(bluetoothEvidence?.deviceCount || 0),
                audioAccessoryCount: (bluetoothEvidence?.devices || [])
                    .filter((device) => device?.inferredType && BLUETOOTH_AUDIO_ACCESSORY_TYPES.has(device.inferredType))
                    .length,
                knownBrands: Array.from(new Set(
                    (bluetoothEvidence?.devices || [])
                        .map((device) => device?.manufacturerName)
                        .filter(Boolean),
                )),
            },
            limitations: radioEvidence?.limitations || [],
        },
        contributor: contributor ? {
            trustTier: contributor.trustTier || null,
            status: contributor.status || null,
        } : null,
        installHistory,
    };
};

const buildFallbackApplicationAssessment = (context) => {
    const text = context.visual.narrativeText || '';
    const selectedMatchedAligned = Boolean(context.venue.selectedMatchedAligned);
    const sourceClass = context.audio.sourceClass;
    // The structured classifier is authoritative for what kind of playback (if
    // any) is present. A small venue speaker is a venue source, not a personal
    // device; no-music/speech/TV classes mean there is no enforceable venue
    // playback regardless of what the narrative text says.
    const sourceVenuePlayback = sourceClassSupportsVenuePlayback(sourceClass);
    const sourceNonMusic = isNonMusicSourceClass(sourceClass);
    const sourcePersonal = ['likely_personal_device', 'personal_device'].includes(sourceClass);
    const sourcePa = sourceVenuePlayback;
    const nearField = context.audio.nearFieldBloomSuspicion >= 1;
    const crowdCue = includesAnyPattern(text, crowdPatterns);
    const publicVenueCue = includesAnyPattern(text, publicVenuePatterns);
    const directFeedCue = hasDirectFeedReplayCue(text);
    const venueNameTokens = [
        context.venue.selectedVenueName,
        context.venue.matchedVenueName,
    ]
        .flatMap((name) => cleanString(name).split(/[^a-z0-9]+/i))
        .filter((token) => token.length >= 4);
    const radioText = cleanString([
        context.radio.wifi.ssid,
        context.radio.wifi.bssid,
        context.radio.wifi.summary,
    ].filter(Boolean).join(' '));
    const radioVenueCue = Boolean(
        context.radio.wifi.connected
        && radioText
        && venueNameTokens.some((token) => radioText.includes(token))
    );
    const strongVenueContext = selectedMatchedAligned
        && context.capture.geoBucket === 'inside'
        && (crowdCue || publicVenueCue || radioVenueCue || context.visual.venueCueCount >= 3);
    const homeCue = includesAnyPattern(text, privateHomePatterns) && !strongVenueContext;
    const screenCue = sourceClass === 'tv_screen' || directFeedCue || (includesAnyPattern(text, screenReplayPatterns) && !strongVenueContext);
    const vehicleCue = includesAnyPattern(text, vehiclePatterns);
    const hotelCue = includesAnyPattern(text, hotelRoomPatterns)
        || (cleanString(context.merchant.venueType).includes('hotel') && homeCue);
    const outdoorCue = includesAnyPattern(text, outdoorPerimeterPatterns);
    const propertyAmbiguityCue = includesAnyPattern(text, propertyAmbiguityPatterns)
        || cleanString(context.merchant.venueType).includes('banquet')
        || cleanString(context.merchant.venueType).includes('hotel');
    const gpsTrack = context.capture.gpsTrack || null;
    const trackConfirmedStationary = gpsTrack?.isStationary === true;
    const trackConfirmedVehicle = gpsTrack?.velocityCategory === 'vehicle';
    const trackHasData = gpsTrack?.pointCount >= 3;
    const largeCaptureMovement = trackHasData
        ? (gpsTrack.totalPathMeters >= 80 || gpsTrack.maxDeviationMeters >= 60)
        : Number(context.locationDelta.capturePathDeltaMeters || 0) >= 80;
    const anchorMismatch = Number(context.locationDelta.venueAnchorDeltaMeters || 0) >= 120;
    const obstructionPenalty = Math.min(0.3, (context.visual.obstructionFlags.length || 0) * 0.08);
    const venueCueSupport = Math.min(0.28, context.visual.venueCueCount * 0.08);
    const venueContextMitigation = strongVenueContext ? 0.26 : 0;
    const radioVenueMitigation = radioVenueCue ? 0.08 : 0;
    const installedPlaybackMitigation = strongVenueContext && sourcePa && !nearField ? 0.12 : 0;

    let attributionConfidence = 0.16;
    if (context.capture.geoBucket === 'inside') {
        attributionConfidence += 0.34;
    } else if (context.capture.geoBucket === 'perimeter') {
        attributionConfidence += 0.16;
    }
    if (selectedMatchedAligned) {
        attributionConfidence += 0.12;
    }
    attributionConfidence += venueCueSupport;
    if (crowdCue) {
        attributionConfidence += 0.08;
    }
    if (context.radio.wifi.connected && (context.radio.wifi.ssidPresent || context.radio.wifi.bssidPresent)) {
        attributionConfidence += radioVenueCue ? 0.1 : 0.05;
    }
    if (sourcePa && !nearField) {
        attributionConfidence += 0.08;
    }
    if (strongVenueContext) {
        attributionConfidence += 0.08;
    }
    // GPS track bonus: a confirmed-stationary track is strong venue-dwell evidence.
    if (trackConfirmedStationary && trackHasData) {
        attributionConfidence += 0.10;
    }
    if (context.capture.geoBucket === 'outside') {
        attributionConfidence -= 0.16;
    }
    if (sourcePersonal) {
        attributionConfidence -= 0.12;
    }
    if (sourceNonMusic) {
        attributionConfidence -= 0.2;
    }
    if (screenCue || homeCue || vehicleCue || trackConfirmedVehicle) {
        attributionConfidence -= 0.18;
    }
    if (context.locationDelta.withinAccuracyEnvelope === false) {
        attributionConfidence -= 0.1;
    }
    if (anchorMismatch) {
        attributionConfidence -= 0.08;
    }
    attributionConfidence -= obstructionPenalty;
    attributionConfidence = scoreZeroToOne(attributionConfidence, 0.15);

    const venueAttributionRisk = scoreZeroToOne(
        (1 - attributionConfidence)
        + (context.capture.geoBucket === 'outside' ? 0.12 : 0)
        + (context.locationDelta.withinAccuracyEnvelope === false ? 0.08 : 0)
        + (!selectedMatchedAligned && context.venue.selectedVenueName && context.venue.matchedVenueName ? 0.08 : 0),
        0.5
    );
    const privateSpaceRisk = scoreZeroToOne(
        (homeCue ? 0.42 : 0)
        + (hotelCue ? 0.38 : 0)
        + ((vehicleCue || largeCaptureMovement) ? 0.3 : 0)
        + (screenCue ? 0.18 : 0)
        + (sourcePersonal ? 0.18 : 0)
        + (nearField ? 0.15 : 0)
        + (!crowdCue && context.visual.venueCueCount === 0 ? 0.1 : 0)
        - venueContextMitigation
        - radioVenueMitigation
        - installedPlaybackMitigation,
        0.3
    );
    const replayRisk = scoreZeroToOne(
        (screenCue ? 0.48 : 0)
        + (directFeedCue ? 0.24 : 0)
        + (sourcePersonal ? 0.16 : 0)
        + (nearField ? 0.12 : 0)
        + (context.visual.venueCueCount === 0 ? 0.08 : 0)
        + (!crowdCue ? 0.06 : 0)
        - venueContextMitigation
        - radioVenueMitigation
        - installedPlaybackMitigation,
        0.25
    );
    const outletAmbiguityRisk = scoreZeroToOne(
        (propertyAmbiguityCue ? 0.32 : 0)
        + (anchorMismatch ? 0.22 : 0)
        + (!selectedMatchedAligned && context.venue.selectedVenueName && context.venue.matchedVenueName ? 0.22 : 0)
        + (context.visual.venueCueCount === 0 ? 0.08 : 0)
        + (context.capture.geoBucket === 'inside' ? 0.04 : 0),
        0.24
    );
    const farmingRisk = scoreZeroToOne(
        (context.installHistory.recentReportCount30d >= 4 ? 0.22 : 0)
        + (context.installHistory.weakReportCount30d >= 3 ? 0.34 : 0)
        + (context.installHistory.distinctVenueCount30d >= 3 ? 0.22 : 0)
        + (context.capture.deviceTrustBand === 'low' ? 0.14 : 0),
        0.18
    );

    let locationContext = 'inconclusive';
    if (screenCue && replayRisk >= 0.6) {
        locationContext = 'screen_replay';
    } else if ((vehicleCue || largeCaptureMovement) && privateSpaceRisk >= 0.5) {
        locationContext = 'vehicle';
    } else if (hotelCue && privateSpaceRisk >= 0.52) {
        locationContext = 'private_hotel_room';
    } else if (homeCue && privateSpaceRisk >= 0.52) {
        locationContext = 'private_home';
    } else if (outletAmbiguityRisk >= 0.58 && context.capture.geoBucket !== 'outside') {
        locationContext = 'outlet_ambiguity';
    } else if (context.capture.geoBucket === 'inside' && attributionConfidence >= 0.6) {
        locationContext = 'inside_venue';
    } else if (context.capture.geoBucket === 'perimeter' && attributionConfidence >= 0.42) {
        locationContext = 'venue_perimeter';
    } else if (context.capture.geoBucket === 'outside' && (crowdCue || outdoorCue)) {
        locationContext = 'adjacent_bleed';
    }

    const sceneDominantRisk = Math.max(
        venueAttributionRisk,
        privateSpaceRisk,
        replayRisk,
        outletAmbiguityRisk
    );
    const dominantRisk = Math.max(
        sceneDominantRisk,
        farmingRisk
    );
    const attackReadiness = scoreZeroToOne(
        (attributionConfidence * 0.68)
        + (sourcePa ? 0.1 : 0)
        + (crowdCue ? 0.08 : 0)
        + (context.visual.venueCueCount >= 2 ? 0.08 : 0)
        - (dominantRisk * 0.55),
        0.25
    );
    const confidence = scoreZeroToOne(
        0.32
        + Math.min(0.26, context.visual.venueCueCount * 0.06)
        + (context.capture.geoBucket !== 'unknown' ? 0.12 : 0)
        + ((screenCue || homeCue || vehicleCue || crowdCue) ? 0.12 : 0)
        - obstructionPenalty,
        0.3
    );

    let recommendedDisposition = 'manual_review';
    if (locationContext === 'inside_venue' && attackReadiness >= 0.7 && sceneDominantRisk < 0.4 && farmingRisk < 0.4) {
        recommendedDisposition = 'attack_now';
    } else if (
        ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
        && sceneDominantRisk < 0.58
        && farmingRisk >= 0.78
    ) {
        recommendedDisposition = 'manual_review';
    } else if (
        ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
        && attackReadiness >= 0.42
        && sceneDominantRisk < 0.72
        && farmingRisk < 0.72
    ) {
        recommendedDisposition = 'build_corroboration';
    } else if (
        ['private_home', 'private_hotel_room', 'screen_replay'].includes(locationContext)
        || sceneDominantRisk >= 0.78
    ) {
        recommendedDisposition = 'do_not_pursue';
    }

    const reasons = [];
    const evidenceGaps = [];
    const edgeCaseTags = [];

    if (context.locationDelta.matchedVenueDistanceStartMeters != null || context.locationDelta.matchedVenueDistanceEndMeters != null) {
        reasons.push(`Matched venue delta: start ${context.locationDelta.matchedVenueDistanceStartMeters != null ? `${Math.round(context.locationDelta.matchedVenueDistanceStartMeters)} m` : 'n/a'} / end ${context.locationDelta.matchedVenueDistanceEndMeters != null ? `${Math.round(context.locationDelta.matchedVenueDistanceEndMeters)} m` : 'n/a'}.`);
    } else if (context.locationDelta.selectedVenueDistanceStartMeters != null || context.locationDelta.selectedVenueDistanceEndMeters != null) {
        reasons.push(`Selected venue delta: start ${context.locationDelta.selectedVenueDistanceStartMeters != null ? `${Math.round(context.locationDelta.selectedVenueDistanceStartMeters)} m` : 'n/a'} / end ${context.locationDelta.selectedVenueDistanceEndMeters != null ? `${Math.round(context.locationDelta.selectedVenueDistanceEndMeters)} m` : 'n/a'}.`);
    } else if (context.capture.geoDistanceMeters != null) {
        reasons.push(`Capture point sits ${Math.round(context.capture.geoDistanceMeters)} m from the primary venue anchor.`);
    } else {
        evidenceGaps.push('Reliable venue-distance measurement is unavailable.');
    }
    if (context.venue.selectedVenueName && context.locationDelta.selectedVenueDistanceStartMeters == null && context.locationDelta.selectedVenueDistanceEndMeters == null) {
        evidenceGaps.push('Selected venue coordinates are missing, so chosen-venue delta could not be measured.');
    }
    if (context.venue.matchedVenueName && context.locationDelta.matchedVenueDistanceStartMeters == null && context.locationDelta.matchedVenueDistanceEndMeters == null) {
        evidenceGaps.push('Matched venue coordinates are missing, so matched-venue delta could not be measured.');
    }
    if (context.locationDelta.capturePathDeltaMeters != null) {
        reasons.push(`Capture path moved ${Math.round(context.locationDelta.capturePathDeltaMeters)} m between start and end.`);
    }
    if (context.locationDelta.venueAnchorDeltaMeters != null) {
        reasons.push(`Selected vs matched venue anchors are ${Math.round(context.locationDelta.venueAnchorDeltaMeters)} m apart.`);
    }
    if (context.locationDelta.withinAccuracyEnvelope === false) {
        evidenceGaps.push('Capture sits outside the current GPS accuracy envelope for the primary venue anchor.');
    }
    if (selectedMatchedAligned) {
        reasons.push('Selected venue and matched venue names align.');
    } else if (context.venue.selectedVenueName && context.venue.matchedVenueName) {
        reasons.push('Selected venue and matched venue names do not align cleanly.');
        edgeCaseTags.push('chain_outlet_mismatch');
    }
    if (crowdCue) {
        reasons.push('Narrative cues suggest crowd or public-space ambience.');
    } else {
        evidenceGaps.push('Crowd or public-performance ambience is weak.');
    }
    if (context.visual.venueCueCount) {
        reasons.push(`Visual layer surfaced ${context.visual.venueCueCount} venue/equipment cue(s).`);
    } else {
        evidenceGaps.push('Visual venue identity cues are missing.');
    }
    if (context.radio.wifi.connected) {
        reasons.push('Device was connected to Wi-Fi during capture, but that remains corroborating only.');
        edgeCaseTags.push('radio_overclaim_risk');
    }
    if (radioVenueCue) {
        reasons.push('Connected Wi-Fi context includes venue-name cues.');
    }
    if (sourcePersonal || nearField) {
        reasons.push('Audio source signals lean toward near-field or personal-device playback.');
    }
    if (sourceNonMusic) {
        reasons.push(`Source classifier reports no enforceable venue music playback (${toOperationalSourceLabel(sourceClass)}).`);
        evidenceGaps.push('No venue music playback was detected in the capture audio.');
    }
    if (screenCue) {
        edgeCaseTags.push('screen_replay');
        if (directFeedCue || /\blivestream\b|\breel\b|\binstagram\b/i.test(text)) {
            edgeCaseTags.push('livestream_replay');
        }
    }
    if (directFeedCue) {
        reasons.push('Forensic audio narrative suggests direct feed or digital overlay risk.');
        evidenceGaps.push('Confirm the audio is ambient room capture rather than injected or overlaid media.');
    }
    if (homeCue) {
        edgeCaseTags.push('home_recording');
    }
    if (hotelCue) {
        edgeCaseTags.push('private_room');
    }
    if (vehicleCue || largeCaptureMovement || trackConfirmedVehicle) {
        edgeCaseTags.push('vehicle_capture');
    }
    if (trackConfirmedVehicle) {
        reasons.push('GPS track velocity pattern is consistent with vehicle movement during capture.');
    }
    if (trackConfirmedStationary && trackHasData) {
        reasons.push(`GPS track (${gpsTrack.pointCount} pts, path ${Math.round(gpsTrack.totalPathMeters)} m) confirms device was stationary throughout capture.`);
    } else if (trackHasData && largeCaptureMovement) {
        reasons.push(`GPS track shows significant movement: path ${Math.round(gpsTrack.totalPathMeters)} m, max deviation ${Math.round(gpsTrack.maxDeviationMeters)} m.`);
    }
    if (context.capture.geoBucket === 'perimeter') {
        edgeCaseTags.push('venue_perimeter');
    }
    if (context.capture.geoBucket === 'outside' && (crowdCue || outdoorCue)) {
        edgeCaseTags.push('adjacent_bleed');
    }
    if (outletAmbiguityRisk >= 0.55) {
        edgeCaseTags.push(propertyAmbiguityCue ? 'property_ambiguity' : 'wrong_unit');
    }
    if (farmingRisk >= 0.5) {
        edgeCaseTags.push('farming_risk');
        if (
            ['inside_venue', 'venue_perimeter', 'adjacent_bleed', 'outlet_ambiguity'].includes(locationContext)
            && sceneDominantRisk < 0.58
        ) {
            reasons.push('Install-level abuse/farming risk is elevated, but scene-level signals still support a venue capture.');
            evidenceGaps.push('Escalate to analyst or abuse review before acting on this packet.');
        }
    }
    if (context.caseContext.estimatedRecoverableValueInr >= 75000 && dominantRisk >= 0.5) {
        edgeCaseTags.push('high_value_low_clarity');
    }
    if (context.capture.averageAccuracyMeters != null && context.capture.averageAccuracyMeters > 50) {
        edgeCaseTags.push('gps_ambiguity');
        evidenceGaps.push(`GPS accuracy is coarse at roughly ${Math.round(context.capture.averageAccuracyMeters)} m.`);
    }

    return sanitizeApplicationAssessment({
        locationContext,
        confidence,
        venueAttributionRisk,
        privateSpaceRisk,
        replayRisk,
        outletAmbiguityRisk,
        farmingRisk,
        attackReadiness,
        recommendedDisposition,
        reasons,
        evidenceGaps,
        edgeCaseTags,
        modelVersion: 'application-v1-fallback',
    }, context, 'application-v1-fallback');
};

// Assemble the structured, media-free context the brief reasons over. Keys are
// stable and human-meaningful so the model's citations are auditable.
// recommendedDisposition is deliberately EXCLUDED so the brief can't echo a
// disposition back as if it were its own.
const buildReviewBriefContext = ({
    song, declared, sourceAnalysis, visualAnalysis, signageOcr,
    venueResolutionReview, reconciliation, selectedVenue, unresolvedFields,
}) => ({
    declared_context: declared || null,
    song_match: song ? {
        title: song.title || null,
        artist: song.artist || null,
        label: song.label || null,
        confidence: Number(song.matchScore ?? 0),
    } : null,
    source_analysis: sourceAnalysis ? {
        sourceClass: sourceAnalysis.sourceClass,
        operationalLabel: sourceAnalysis.operationalLabel,
        supportsVenuePlayback: sourceAnalysis.supportsVenuePlayback,
        confidence: sourceAnalysis.confidence,
    } : null,
    visual_playback: visualAnalysis ? {
        playbackContext: visualAnalysis.playbackContext,
        confidence: visualAnalysis.confidence,
        visibleEquipment: visualAnalysis.visibleEquipment || [],
    } : null,
    signage_ocr: signageOcr ? { detectedSignageText: signageOcr.detectedSignageText || '' } : null,
    venue_resolution: venueResolutionReview ? {
        recommendation: venueResolutionReview.recommendation,
        agreement: venueResolutionReview.agreement,
        signalsAvailable: venueResolutionReview.signalsAvailable,
    } : null,
    // The actual venue delta — both names + reason — so the model can name the
    // disagreement instead of only seeing the abstract "disagrees_with_user".
    // Null unless the engine flagged a selected-vs-identified discrepancy.
    venue_discrepancy: venueResolutionReview?.discrepancy?.flagged ? {
        userSelectedVenue: venueResolutionReview.discrepancy.userSelectedVenue
            || venueResolutionReview.userSelectedVenue || null,
        systemRecommendedVenue: venueResolutionReview.discrepancy.systemRecommendedVenue
            || venueResolutionReview.systemRecommendedVenue || null,
        severity: venueResolutionReview.discrepancy.severity || null,
        note: venueResolutionReview.discrepancy.note || null,
    } : null,
    declared_venue: selectedVenue?.name || null,
    context_reconciliation: reconciliation ? {
        spaceClass: reconciliation.spaceClass,
        agreement: reconciliation.agreement,
        mismatchFlags: reconciliation.mismatchFlags || [],
    } : null,
    unresolved_fields: unresolvedFields || [],
});

// Live v2 equivalent of buildVenueResolutionReview: instead of reading a
// pre-computed nearbyVenueCandidates list off an imported case, it takes a
// freshly fetched nearby-venues list (same provider call the picker uses) and
// the submission's own GPS/radio evidence. Adds adjacent-venue-ambiguity
// detection (is there another venue within the GPS accuracy envelope of the
// selected one?) on top of the shared Wi-Fi/visual/BSSID scoring. POLICY:
// recommend only — never writes back to submission.selected_venue_context or
// report.venue_id/place_provider_id.
const buildVenueResolutionReviewV2 = ({
    submission,
    venue,
    nearbyCandidates = [],
    visualSignageText = '',
    fingerprintRegistry = [],
}) => {
    const selectedName = venue?.name || submission?.selected_venue_context?.name || '';
    const selectedPlaceProviderId = venue?.placeProviderId
        || submission?.selected_venue_context?.place_provider_id
        || null;

    // v2 geo points are stored as {lat, lng} (see geoPoint() at submission
    // ingest), while toLatLonPoint/haversineDistanceMeters expect {lat, lon} —
    // normalize here rather than touching the shared legacy helper.
    const toCapturePoint = (point) => {
        const lat = Number(point?.lat);
        const lon = Number(point?.lng ?? point?.lon ?? point?.longitude);
        return Number.isFinite(lat) && Number.isFinite(lon) ? { lat, lon } : null;
    };
    const capturePoint = toCapturePoint(submission?.geolocation_start)
        || toCapturePoint(submission?.geolocation_end);
    const accuracyMeters = averageFiniteNumbers([
        submission?.geolocation_start_raw?.accuracy,
        submission?.geolocation_end_raw?.accuracy,
    ]);
    const accuracyEnvelopeMeters = Number.isFinite(accuracyMeters)
        ? Math.max(25, Math.round(accuracyMeters * 1.25))
        : null;

    const rawCandidates = (nearbyCandidates || []).map((cand) => ({
        name: cand.name,
        placeProviderId: cand.place_provider_id || null,
        distanceMeters: Number.isFinite(cand.distance) ? cand.distance : null,
        isSelectedVenue: Boolean(selectedPlaceProviderId) && cand.place_provider_id === selectedPlaceProviderId,
    }));
    if (selectedName && !rawCandidates.some((c) => c.isSelectedVenue || c.name === selectedName)) {
        rawCandidates.push({
            name: selectedName,
            placeProviderId: selectedPlaceProviderId,
            distanceMeters: haversineDistanceMeters(capturePoint, toCapturePoint(venue?.location)),
            isSelectedVenue: true,
        });
    }

    const radioEntry = getLatestRadioEntry(submission?.radio_context, 'wifi');
    const wifiText = radioEntry?.ssid || '';
    const usableWifi = isUsableWifiCue(wifiText) ? wifiText : '';
    const wifiBssid = radioEntry?.bssid || null;
    const visualText = cleanString(visualSignageText || '');

    const scored = scoreVenueResolutionCandidates({
        selectedName,
        rawCandidates,
        usableWifi,
        wifiBssid,
        visualText,
        fingerprintRegistry,
        caseId: submission?.id || null,
        installId: submission?.install_id || null,
    });

    const selectedCandidate = scored.candidates.find((c) => c.isUserSelected) || null;
    const closestAlternateVenueCandidate = scored.candidates
        .filter((c) => !c.isUserSelected && Number.isFinite(c.distanceMeters))
        .sort((a, b) => a.distanceMeters - b.distanceMeters)[0] || null;
    const closestAlternateDeltaMeters = closestAlternateVenueCandidate && Number.isFinite(selectedCandidate?.distanceMeters)
        ? Math.abs(closestAlternateVenueCandidate.distanceMeters - selectedCandidate.distanceMeters)
        : null;
    // Ambiguous only when an alternate venue sits inside the same GPS accuracy
    // envelope as the selected one — distinguishes a genuinely adjacent venue
    // from "just another place somewhere in the search radius."
    const adjacentVenueAmbiguity = Boolean(
        closestAlternateVenueCandidate
        && Number.isFinite(accuracyEnvelopeMeters)
        && closestAlternateVenueCandidate.distanceMeters <= accuracyEnvelopeMeters,
    );

    return {
        evaluatedAt: new Date().toISOString(),
        policy: 'recommend_only_never_autocorrect',
        userSelectedVenue: selectedName || null,
        systemRecommendedVenue: scored.systemRecommendedVenue,
        recommendation: scored.recommendation,
        agreement: scored.agreement,
        confidence: scored.confidence,
        locationDelta: {
            selectedVenueDistanceMeters: selectedCandidate?.distanceMeters ?? null,
            accuracyMeters: Number.isFinite(accuracyMeters) ? Math.round(accuracyMeters) : null,
            accuracyEnvelopeMeters,
            closestAlternateVenueCandidate: closestAlternateVenueCandidate
                ? {
                    name: closestAlternateVenueCandidate.name,
                    placeProviderId: closestAlternateVenueCandidate.placeProviderId,
                    distanceMeters: closestAlternateVenueCandidate.distanceMeters,
                }
                : null,
            closestAlternateDeltaMeters,
            adjacentVenueAmbiguity,
            gpsTrackSummary: submission?.gps_track_analysis ? {
                pointCount: submission.gps_track_analysis.pointCount,
                totalPathMeters: submission.gps_track_analysis.totalPathMeters,
                isStationary: submission.gps_track_analysis.isStationary,
                velocityCategory: submission.gps_track_analysis.velocityCategory,
            } : null,
        },
        signalsAvailable: {
            wifiSsid: usableWifi || null,
            wifiBssid,
            visualSignage: Boolean(visualText),
            bssidFingerprint: Boolean(wifiBssid) && Array.isArray(fingerprintRegistry) && fingerprintRegistry.length > 0,
        },
        limitations: [
            'Venue identity is scored from the connected Wi-Fi SSID, the BSSID hardware fingerprint history, and blind signage OCR.',
            'AI visual narrative (playbackContext/venueIdentitySignals) is excluded as circular — it is told the claimed venue name. Signage OCR is a separate model call that never sees the claimed venue and only transcribes literal visible text.',
            'BSSID corroboration requires at least two independently-verified prior cases linking that BSSID to the venue; an unverified or single-case link contributes no fingerprint signal.',
        ],
        nearbyVenueCandidates: scored.candidates,
        discrepancy: scored.discrepancy,
    };
};

// buildSignedSessionPayload and buildMobileSignedFinalizePayload now live in
// signedPayloadContract.js (shared contract with the mobile client — see the
// contract test before touching them).

const cleanString = (value) => (value || '').trim().toLowerCase();

const getLatestRadioEntry = (radioEvidence, key) => radioEvidence?.end?.[key] || radioEvidence?.start?.[key] || null;

// Mirrors AUDIO_ACCESSORY_TYPES in SnitchV1/frontend/src/services/radioEvidence.ts
// (client computes inferredType from BLE service UUIDs — the server only
// aggregates it). Keep these two lists in sync if either changes.
const BLUETOOTH_AUDIO_ACCESSORY_TYPES = new Set([
    'Fast Pair Audio Accessory',
    'Headset',
    'BT Audio Source',
    'BT Speaker',
    'Headset Gateway',
    'Hands-Free',
    'AV Remote',
]);

const summarizeRadioEntry = (entry) => {
    if (!entry) {
        return 'Not captured';
    }

    if (entry.captureMode === 'nearby_ble_scan' && entry.deviceCount != null) {
        if (entry.deviceCount > 0) {
            return `${entry.deviceCount} BLE device${entry.deviceCount === 1 ? '' : 's'} nearby`;
        }

        if (entry.status === 'captured') {
            return 'No BLE devices discovered';
        }
    }

    if (entry.status === 'captured' && entry.ssid) {
        return `${entry.ssid}${entry.frequency ? ` • ${entry.frequency} MHz` : ''}`;
    }

    if (entry.status === 'captured') {
        return 'Connected context captured';
    }

    if (entry.status === 'not_connected') {
        return 'Not connected during capture';
    }

    return entry.note || entry.status || 'Unavailable';
};

const privateHomePatterns = [
    /\bcouch\b/i,
    /\bsofa\b/i,
    /\bbed\b/i,
    /\bbedroom\b/i,
    /\bliving room\b/i,
    /\bapartment\b/i,
    /\bhome\b/i,
    /\bhouse\b/i,
];

const screenReplayPatterns = [
    /\bscreen\b/i,
    /\bmonitor\b/i,
    /\btv\b/i,
    /\btelevision\b/i,
    /\btablet\b/i,
    /\binstagram\b/i,
    /\breel\b/i,
    /\blivestream\b/i,
    /\byoutube\b/i,
    /\blaptop screen\b/i,
    /\bphone screen\b/i,
    /\bplaying on (a )?phone\b/i,
    /\bplaying on (a )?laptop\b/i,
];

const publicVenuePatterns = [
    /\bcafe\b/i,
    /\bcoffee shop\b/i,
    /\brestaurant\b/i,
    /\bbarista\b/i,
    /\bpatron\b/i,
    /\btables\b/i,
    /\bchairs\b/i,
    /\bservice counter\b/i,
    /\bcounter\b/i,
    /\bmenu\b/i,
    /\bsignage\b/i,
    /\bbranded wall\b/i,
];

const vehiclePatterns = [
    /\bcar\b/i,
    /\btaxi\b/i,
    /\bvehicle\b/i,
    /\bdashboard\b/i,
    /\bwindshield\b/i,
    /\bsteering\b/i,
];

const hotelRoomPatterns = [
    /\bhotel room\b/i,
    /\bsuite\b/i,
    /\bbedside\b/i,
    /\bminibar\b/i,
    /\broom service\b/i,
];

const outdoorPerimeterPatterns = [
    /\bparking\b/i,
    /\bvalet\b/i,
    /\bstreet\b/i,
    /\broad\b/i,
    /\bsidewalk\b/i,
    /\boutdoor\b/i,
    /\bsmoking area\b/i,
];

const propertyAmbiguityPatterns = [
    /\bhotel\b/i,
    /\bmall\b/i,
    /\bfood court\b/i,
    /\bbanquet\b/i,
    /\bplaza\b/i,
    /\blobby\b/i,
    /\bproperty\b/i,
];

const crowdPatterns = [
    /\bcrowd\b/i,
    /\bchatter\b/i,
    /\bcheer/i,
    /\bsinging along\b/i,
    /\bbar\b/i,
    /\btables\b/i,
    /\bdj\b/i,
    /\bstage\b/i,
    /\bvenue\b/i,
    /\bservice area\b/i,
];

const includesAnyPattern = (text, patterns = []) => patterns.some((pattern) => pattern.test(text));

const hasDirectFeedReplayCue = (text) => {
    const value = String(text || '');
    const hasOverlayCue = directFeedReplayPatterns
        .slice(0, 4)
        .some((pattern) => pattern.test(value));
    if (hasOverlayCue) {
        return true;
    }

    return /\b(direct|line) feed\b/i.test(value)
        && !includesAnyPattern(value, negatedDirectFeedPatterns);
};

const buildInstallHistorySignals = ({ data, submission, currentReport = null }) => {
    if (!submission?.installId) {
        return {
            recentSubmissionCount30d: 0,
            recentReportCount30d: 0,
            weakReportCount30d: 0,
            distinctVenueCount30d: 0,
        };
    }

    const now = Date.now();
    const sameInstallSubmissions = data.submissions.filter((entry) => (
        entry.installId === submission.installId
        && (now - new Date(entry.createdAt || 0).getTime()) <= 30 * 24 * 60 * 60 * 1000
    ));
    const reportIds = new Set(sameInstallSubmissions.flatMap((entry) => entry.reportIds || []));
    const sameInstallReports = data.reports.filter((entry) => reportIds.has(entry.id));
    if (currentReport) {
        sameInstallReports.push(currentReport);
    }

    const weakReportCount30d = sameInstallReports.filter((entry) => {
        const sourceClass = entry.sourceAnalysis?.sourceClass || null;
        return Number(entry.matchedTrackConfidence || 0) < 0.5
            || ['likely_small_speaker', 'likely_personal_device', 'inconclusive'].includes(sourceClass);
    }).length;

    const distinctVenueCount30d = new Set(
        sameInstallSubmissions.map((entry) => cleanString(entry.selectedVenue?.name || entry.matchedVenue || entry.businessName || entry.venueId || ''))
            .filter(Boolean)
    ).size;

    return {
        recentSubmissionCount30d: sameInstallSubmissions.length,
        recentReportCount30d: sameInstallReports.length,
        weakReportCount30d,
        distinctVenueCount30d,
    };
};

// Ignore Wi-Fi placeholders that carry no venue identity ("Connected context
// captured", "Not connected during capture", etc.) so they cannot masquerade as
// a usable SSID cue.
const isUsableWifiCue = (text) => Boolean(text) && !/^connected context|^not connected|context captured/i.test(text);

// Shared scoring core behind the "venue resolution review" feature. Scores
// every nearby candidate against all available identity signals (Wi-Fi SSID,
// visual signage, BSSID hardware fingerprint) and reports what the system
// *thinks* vs. what the user *chose*, plus a discrepancy flag for review when
// they disagree. Used by both the legacy prototype-case import path
// (buildVenueResolutionReview) and the live v2 pipeline
// (buildVenueResolutionReviewV2) so the logic only exists once.
const scoreVenueResolutionCandidates = ({
    selectedName,
    rawCandidates = [],
    usableWifi = '',
    wifiBssid = null,
    visualText = '',
    fingerprintRegistry = [],
    caseId = null,
    installId = null,
}) => {
    // Candidate universe = nearby candidates plus the selected venue itself.
    const byName = new Map();
    for (const cand of rawCandidates) {
        if (cand?.name) byName.set(cand.name, cand);
    }
    if (selectedName && !byName.has(selectedName)) {
        byName.set(selectedName, { name: selectedName, isSelectedVenue: true });
    }

    const candidates = [...byName.values()].map((cand) => {
        const wifi = scoreVenueCueMatch(cand.name, usableWifi);
        const visual = scoreVenueCueMatch(cand.name, visualText);
        // Hardware fingerprint: does this BSSID's *independent* trusted history
        // point at this candidate? Self-excluded so a case can't confirm itself.
        const bssid = wifiBssid
            ? scoreBssidVenueMatch(fingerprintRegistry, wifiBssid, {
                placeProviderId: cand?.placeProviderId,
                name: cand.name,
            }, { excludeCaseId: caseId, excludeInstallId: installId })
            : { score: 0, corroboratingCount: 0, matchedVenue: null };
        const distanceMeters = Number.isFinite(cand?.distanceMeters) ? Number(cand.distanceMeters) : null;
        const signals = [];
        if (wifi.score > 0) signals.push({ signal: 'wifi_ssid', score: wifi.score, matched: wifi.matchedTokens });
        if (visual.score > 0) signals.push({ signal: 'visual_signage', score: visual.score, matched: visual.matchedTokens });
        if (bssid.score > 0) signals.push({ signal: 'wifi_bssid', score: bssid.score, corroboratingCases: bssid.corroboratingCount });
        return {
            name: cand.name,
            placeProviderId: cand?.placeProviderId || null,
            isUserSelected: cand.name === selectedName,
            distanceMeters,
            support: Number((wifi.score + visual.score + bssid.score).toFixed(2)),
            signalCount: signals.length,
            signals,
        };
    }).sort((a, b) => b.support - a.support || (a.distanceMeters ?? 1e9) - (b.distanceMeters ?? 1e9));

    const selected = candidates.find((c) => c.isUserSelected) || null;
    const selectedSupport = selected?.support || 0;
    const best = candidates[0] || null;
    const anySupport = candidates.some((c) => c.support > 0);

    let recommendation = 'insufficient_evidence';
    let systemRecommendedVenue = null;
    let agreement = 'unsupported';
    let discrepancy = null;

    if (anySupport && best) {
        if (best.isUserSelected) {
            recommendation = 'confirms_selected';
            agreement = 'agrees_with_user';
            systemRecommendedVenue = best.name;
        } else if (best.support > selectedSupport && best.signalCount >= 1) {
            recommendation = 'suggests_alternate';
            agreement = 'disagrees_with_user';
            systemRecommendedVenue = best.name;
            const margin = Number((best.support - selectedSupport).toFixed(2));
            // Fraud-review severity: strongest when the user's pick has zero
            // identity support but a nearby venue has multi-signal support.
            const severity = (selectedSupport === 0 && best.signalCount >= 2) ? 'high'
                : (best.signalCount >= 2 || margin >= 2) ? 'medium'
                    : 'low';
            discrepancy = {
                flagged: true,
                severity,
                userSelectedVenue: selectedName || null,
                systemRecommendedVenue: best.name,
                supportMargin: margin,
                userSelectedSupport: selectedSupport,
                recommendedSupport: best.support,
                note: `User selected ${selectedName || 'an unnamed venue'} but identity signals support ${best.name} (${best.signals.map((s) => s.signal).join(', ')}). Review for possible mis-selection or staged capture.`,
            };
        } else if (selectedSupport > 0) {
            // An alternate leads on a tiebreak but is not clearly stronger than
            // the user's pick, which itself has support: treat as confirming.
            recommendation = 'confirms_selected';
            agreement = 'agrees_with_user';
            systemRecommendedVenue = selectedName;
        }
    }

    const lead = systemRecommendedVenue
        ? candidates.find((c) => c.name === systemRecommendedVenue)
        : null;
    // Confidence in the recommendation (not in the venue itself): grows with
    // total support and the number of agreeing signals on the leading candidate.
    const confidence = lead
        ? Number(Math.max(0.3, Math.min(0.95, 0.3 + lead.support * 0.18 + (lead.signalCount - 1) * 0.12)).toFixed(2))
        : 0;

    return { candidates, recommendation, systemRecommendedVenue, agreement, confidence, discrepancy };
};

const directFeedReplayPatterns = [
    /\bdigital audio overlay\b/i,
    /\baudio overlay\b/i,
    /\boverdub\b/i,
    /\bnot an ambient microphone recording\b/i,
    /\bdirect feed\b/i,
    /\bline feed\b/i,
];

const negatedDirectFeedPatterns = [
    /\brather than (a )?(direct|line) feed\b/i,
    /\bnot (a )?(direct|line) feed\b/i,
    /\bno (direct|line) feed\b/i,
    /\bwithout (a )?(direct|line) feed\b/i,
];

// ─────────────────────────────────────────────────────────────────────────────
// Re-exports for index.js (routes + rescore path). index → pipeline only.
// runQuickIdJob / runAdvancedJob carry their own `export const` above.
// ─────────────────────────────────────────────────────────────────────────────
export {
    AUTO_ADVANCED,
    queueQuickIdentify,
    queueAdvancedProcessing,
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
};
