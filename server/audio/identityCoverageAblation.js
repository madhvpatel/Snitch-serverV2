import crypto from 'node:crypto';
import { buildFingerprintCandidates } from '../lib/fingerprint.js';
import { decodeMonoWav, encodeMonoWav, selectPeakWindows } from '../peakFrameAnalysis.js';

export const COVERAGE_WINDOW_SECONDS = Object.freeze([6, 8, 12]);

export const COVERAGE_ARM_ORDER = Object.freeze([
    'raw_full',
    'raw_peak_6s',
    'raw_peak_8s',
    'raw_peak_12s',
    'raw_nonoverlap_8s',
    'normalized_raw_full',
    'demucs_other_full',
    'demucs_vocals_full',
    'demucs_drums_full',
    'demucs_bass_full',
    'reconstructed_instrumental_full',
    'reconstructed_all_stems_full',
]);

const INDEPENDENT_TRUTH_KINDS = new Set([
    'human_confirmed',
    'catalogue_verified',
    'rights_holder_confirmed',
    'manual_multi_source',
]);

const sha256 = (buffer) => crypto.createHash('sha256').update(buffer).digest('hex');
const clamp = (value) => Math.max(-1, Math.min(1, value));
const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;

const wavSlice = (decoded, startSeconds, endSeconds) => {
    const startSample = Math.max(0, Math.floor(startSeconds * decoded.sampleRate));
    const endSample = Math.min(decoded.samples.length, Math.ceil(endSeconds * decoded.sampleRate));
    return encodeMonoWav({
        sampleRate: decoded.sampleRate,
        samples: decoded.samples.slice(startSample, endSample),
    });
};

const normalizeWav = (audioBuffer, targetPeak = 0.92) => {
    const decoded = decodeMonoWav(audioBuffer);
    let peak = 0;
    for (const sample of decoded.samples) peak = Math.max(peak, Math.abs(sample));
    if (peak <= 0) return audioBuffer;
    const gain = targetPeak / peak;
    const samples = new Float32Array(decoded.samples.length);
    for (let index = 0; index < samples.length; index += 1) {
        samples[index] = clamp(decoded.samples[index] * gain);
    }
    return encodeMonoWav({ sampleRate: decoded.sampleRate, samples });
};

const mixWavs = (buffers) => {
    const decoded = buffers.map((buffer) => decodeMonoWav(buffer));
    if (!decoded.length) return null;
    const sampleRate = decoded[0].sampleRate;
    if (decoded.some((entry) => entry.sampleRate !== sampleRate)) {
        throw new Error('Cannot reconstruct Demucs stems with different sample rates');
    }
    const length = Math.min(...decoded.map((entry) => entry.samples.length));
    const samples = new Float32Array(length);
    let peak = 0;
    for (let index = 0; index < length; index += 1) {
        let value = 0;
        for (const entry of decoded) value += entry.samples[index];
        samples[index] = value;
        peak = Math.max(peak, Math.abs(value));
    }
    const scale = peak > 0.98 ? 0.98 / peak : 1;
    if (scale !== 1) {
        for (let index = 0; index < length; index += 1) samples[index] *= scale;
    }
    return encodeMonoWav({ sampleRate, samples });
};

const addCandidate = (target, {
    arm,
    buffer,
    type,
    stem = 'raw',
    startSeconds,
    endSeconds,
    rankingScore = null,
    currentPipelineRank = null,
}) => {
    if (!Buffer.isBuffer(buffer) || !buffer.length) return;
    const digest = sha256(buffer);
    target.push({
        candidateId: `${arm}:${digest.slice(0, 16)}`,
        arm,
        type,
        stem,
        startSeconds: Number(startSeconds.toFixed(3)),
        endSeconds: Number(endSeconds.toFixed(3)),
        durationSeconds: Number((endSeconds - startSeconds).toFixed(3)),
        contentSha256: digest,
        inputBytes: buffer.length,
        rankingScore,
        currentPipelineRank,
        buffer,
    });
};

const buildNonOverlappingWindows = (decoded, windowSeconds) => {
    const windows = [];
    for (let startSeconds = 0; startSeconds + windowSeconds <= decoded.durationSeconds + 0.001; startSeconds += windowSeconds) {
        windows.push({ startSeconds, endSeconds: Math.min(decoded.durationSeconds, startSeconds + windowSeconds) });
    }
    return windows;
};

const normalizeStemBuffers = (stemBuffers = {}) => Object.fromEntries(
    Object.entries(stemBuffers)
        .filter(([, buffer]) => Buffer.isBuffer(buffer) && buffer.length)
        .map(([stem, buffer]) => [String(stem).toLowerCase(), buffer]),
);

export const buildIdentityCoveragePlan = ({
    audioBuffer,
    reference,
    stemBuffers = {},
    peakWindowsPerDuration = 2,
    nonOverlappingWindowLimit = 4,
} = {}) => {
    if (!Buffer.isBuffer(audioBuffer) || !audioBuffer.length) {
        throw new Error('Identity coverage planning requires a decoded WAV buffer');
    }
    const decoded = decodeMonoWav(audioBuffer);
    const normalizedStems = normalizeStemBuffers(stemBuffers);
    const candidates = [];

    addCandidate(candidates, {
        arm: 'raw_full',
        buffer: audioBuffer,
        type: 'full',
        startSeconds: 0,
        endSeconds: decoded.durationSeconds,
    });

    for (const windowSeconds of COVERAGE_WINDOW_SECONDS) {
        if (decoded.durationSeconds + 0.001 < windowSeconds) continue;
        const arm = `raw_peak_${windowSeconds}s`;
        const windows = selectPeakWindows(audioBuffer, {
            maxWindows: peakWindowsPerDuration,
            windowSeconds,
            hopSeconds: 0.5,
            minSpacingSeconds: windowSeconds,
        });
        for (const window of windows) {
            addCandidate(candidates, {
                arm,
                buffer: wavSlice(decoded, window.startSeconds, window.endSeconds),
                type: 'peak_window',
                startSeconds: window.startSeconds,
                endSeconds: Math.min(window.endSeconds, decoded.durationSeconds),
                rankingScore: window.relativeIntensity,
            });
        }
    }

    for (const window of buildNonOverlappingWindows(decoded, 8).slice(0, nonOverlappingWindowLimit)) {
        addCandidate(candidates, {
            arm: 'raw_nonoverlap_8s',
            buffer: wavSlice(decoded, window.startSeconds, window.endSeconds),
            type: 'nonoverlap_window',
            startSeconds: window.startSeconds,
            endSeconds: window.endSeconds,
        });
    }

    const normalized = normalizeWav(audioBuffer);
    addCandidate(candidates, {
        arm: 'normalized_raw_full',
        buffer: normalized,
        type: 'full_normalized',
        startSeconds: 0,
        endSeconds: decoded.durationSeconds,
    });

    for (const stem of ['other', 'vocals', 'drums', 'bass']) {
        const buffer = normalizedStems[stem];
        if (!buffer) continue;
        const stemDecoded = decodeMonoWav(buffer);
        addCandidate(candidates, {
            arm: `demucs_${stem}_full`,
            buffer,
            type: 'stem_full',
            stem,
            startSeconds: 0,
            endSeconds: stemDecoded.durationSeconds,
        });
    }

    const instrumentalParts = ['other', 'drums', 'bass']
        .map((stem) => normalizedStems[stem])
        .filter(Boolean);
    if (instrumentalParts.length === 3) {
        const buffer = mixWavs(instrumentalParts);
        const mixture = decodeMonoWav(buffer);
        addCandidate(candidates, {
            arm: 'reconstructed_instrumental_full',
            buffer,
            type: 'reconstructed_full',
            stem: 'other+drums+bass',
            startSeconds: 0,
            endSeconds: mixture.durationSeconds,
        });
    }

    const allStemParts = ['other', 'drums', 'bass', 'vocals']
        .map((stem) => normalizedStems[stem])
        .filter(Boolean);
    if (allStemParts.length === 4) {
        const buffer = mixWavs(allStemParts);
        const mixture = decodeMonoWav(buffer);
        addCandidate(candidates, {
            arm: 'reconstructed_all_stems_full',
            buffer,
            type: 'reconstructed_full',
            stem: 'other+drums+bass+vocals',
            startSeconds: 0,
            endSeconds: mixture.durationSeconds,
        });
    }

    const currentDeconstruction = Object.keys(normalizedStems).length
        ? { stems: Object.fromEntries(Object.entries(normalizedStems).map(([stem, buffer]) => [stem, { buffer }])) }
        : null;
    const currentPipelineCandidates = buildFingerprintCandidates({
        audioBuffer,
        reference: reference || 'coverage-ablation',
        deconstructionResult: currentDeconstruction,
        includeRawSource: true,
    });
    currentPipelineCandidates.forEach((candidate, index) => {
        addCandidate(candidates, {
            arm: 'current_pipeline',
            buffer: candidate.buffer,
            type: candidate.type,
            stem: candidate.stem,
            startSeconds: candidate.startSeconds,
            endSeconds: candidate.endSeconds,
            rankingScore: candidate.score,
            currentPipelineRank: index + 1,
        });
    });

    const firstCandidateByHash = new Map();
    for (const candidate of candidates) {
        candidate.duplicateOfCandidateId = firstCandidateByHash.get(candidate.contentSha256) || null;
        if (!firstCandidateByHash.has(candidate.contentSha256)) {
            firstCandidateByHash.set(candidate.contentSha256, candidate.candidateId);
        }
    }

    const armSummary = Object.fromEntries([...new Set(candidates.map((candidate) => candidate.arm))]
        .map((arm) => {
            const armCandidates = candidates.filter((candidate) => candidate.arm === arm);
            return [arm, {
                candidates: armCandidates.length,
                uniqueNewProviderInputs: armCandidates.filter((candidate) => !candidate.duplicateOfCandidateId).length,
                duplicateInputs: armCandidates.filter((candidate) => candidate.duplicateOfCandidateId).length,
            }];
        }));

    return {
        schemaVersion: 'identity-coverage-plan-v1',
        reference: reference || null,
        durationSeconds: Number(decoded.durationSeconds.toFixed(3)),
        providerCallsMade: 0,
        candidateCount: candidates.length,
        uniqueProviderInputCount: firstCandidateByHash.size,
        armSummary,
        candidates,
    };
};

export const inspectIdentityTruth = (truth = {}, { testedProvider = 'acrcloud' } = {}) => {
    const provider = String(truth.provider || truth.sourceProvider || '').toLowerCase();
    const kind = String(truth.kind || truth.provenanceKind || '').toLowerCase();
    const note = String(truth.note || truth.notes || '').toLowerCase();
    const hasIdentity = Boolean(truth.identityId || truth.isrc || (truth.title && truth.artist));
    const isConfirmedNoMusic = truth.noMusic === true || truth.identityStatus === 'no_music';
    if (!hasIdentity && !isConfirmedNoMusic) return { eligible: false, reason: 'identity_truth_missing' };
    if (provider === String(testedProvider).toLowerCase() || note.includes(String(testedProvider).toLowerCase())) {
        return { eligible: false, reason: 'tested_provider_derived_truth' };
    }
    if (!INDEPENDENT_TRUTH_KINDS.has(kind)) {
        return { eligible: false, reason: 'independent_provenance_required' };
    }
    return {
        eligible: true,
        reason: isConfirmedNoMusic ? 'independent_no_music_truth' : 'independent_identity_truth',
    };
};

const resultIsPrediction = (result) => result?.outcome === 'match' && Boolean(result.identityId);

export const evaluateIdentityCoverageResults = ({ samples = [], testedProvider = 'acrcloud' } = {}) => {
    const independentlyLabelled = samples.filter((sample) => inspectIdentityTruth(sample.truth, { testedProvider }).eligible);
    const independentlyPositive = independentlyLabelled.filter((sample) => Boolean(
        sample.truth?.identityId || sample.truth?.isrc || (sample.truth?.title && sample.truth?.artist),
    ));
    const evaluatedArms = [...new Set([
        ...COVERAGE_ARM_ORDER,
        ...samples.flatMap((sample) => (sample.results || []).map((result) => result.arm)),
    ])];
    const arms = {};
    for (const arm of evaluatedArms) {
        let correct = 0;
        let wrong = 0;
        let abstained = 0;
        let providerCalls = 0;
        let unscoredPredictions = 0;
        for (const sample of samples) {
            const truthStatus = inspectIdentityTruth(sample.truth, { testedProvider });
            const results = (sample.results || []).filter((result) => result.arm === arm);
            providerCalls += results.filter((result) => !['budget_blocked', 'circuit_open'].includes(result.outcome)).length;
            const prediction = results.find(resultIsPrediction);
            if (!prediction) {
                if (truthStatus.eligible) abstained += 1;
                continue;
            }
            if (!truthStatus.eligible) {
                unscoredPredictions += 1;
            } else if (
                (sample.truth.identityId || sample.truth.isrc)
                && prediction.identityId === (sample.truth.identityId || sample.truth.isrc)
            ) {
                correct += 1;
            } else {
                wrong += 1;
            }
        }
        arms[arm] = {
            providerCalls,
            independentlyLabelledSamples: independentlyLabelled.length,
            independentlyPositiveSamples: independentlyPositive.length,
            correct,
            wrong,
            abstained,
            unscoredPredictions,
            precision: ratio(correct, correct + wrong),
            recall: ratio(correct, independentlyPositive.length),
        };
    }

    const incrementalVerifiedRescues = {};
    const alreadyResolved = new Set();
    for (const arm of COVERAGE_ARM_ORDER) {
        const rescued = [];
        for (const sample of independentlyLabelled) {
            if (alreadyResolved.has(sample.id)) continue;
            const expected = sample.truth.identityId || sample.truth.isrc;
            if (!expected) continue;
            if ((sample.results || []).some((result) => (
                result.arm === arm && resultIsPrediction(result) && result.identityId === expected
            ))) {
                alreadyResolved.add(sample.id);
                rescued.push(sample.id);
            }
        }
        incrementalVerifiedRescues[arm] = { count: rescued.length, sampleIds: rescued };
    }

    return {
        schemaVersion: 'identity-coverage-result-v1',
        testedProvider,
        sampleCount: samples.length,
        independentlyLabelledSampleCount: independentlyLabelled.length,
        independentlyPositiveSampleCount: independentlyPositive.length,
        excludedTruthCount: samples.length - independentlyLabelled.length,
        arms,
        incrementalVerifiedRescues,
        precisionGuard: 'Only independently-labelled exact identity matches count as correct; all other matches require analyst verification.',
    };
};

const telemetryArm = (attempt) => {
    if (attempt.operation === 'demucs_stem_separation') return 'demucs_separation';
    if (attempt.pass_label === 'raw_full_clip') return 'raw_full';
    if (attempt.pass_label === 'raw_peak_window') return 'raw_peak_8s';
    if (attempt.stage_name === 'advanced_audio_analysis') return 'advanced_unattributed';
    return 'unattributed';
};

export const summarizeHistoricalIdentityTelemetry = (attempts = []) => {
    const relevant = attempts.filter((attempt) => ['identify', 'demucs_stem_separation'].includes(attempt.operation));
    const arms = {};
    for (const attempt of relevant) {
        const arm = telemetryArm(attempt);
        arms[arm] ||= { attempts: 0, providerCalls: 0, matches: 0, noMatches: 0, blocked: 0, failures: 0 };
        arms[arm].attempts += 1;
        if (['budget_blocked', 'circuit_open'].includes(attempt.outcome)) {
            arms[arm].blocked += 1;
        } else {
            arms[arm].providerCalls += 1;
        }
        if (attempt.operation === 'identify' && attempt.outcome === 'succeeded') arms[arm].matches += 1;
        if (attempt.operation === 'identify' && attempt.outcome === 'no_match') arms[arm].noMatches += 1;
        if (attempt.outcome === 'failed') arms[arm].failures += 1;
    }
    return {
        schemaVersion: 'identity-historical-telemetry-summary-v1',
        attemptCount: relevant.length,
        arms,
        providerReportedMatches: Object.values(arms).reduce((sum, arm) => sum + arm.matches, 0),
        incrementalVerifiedRescues: null,
        incrementalRescueStatus: 'not_measurable_without_independent_truth_and_candidate-attributed-advanced-telemetry',
    };
};

export const serializeIdentityCoveragePlan = (plan) => ({
    ...plan,
    candidates: plan.candidates.map((candidate) => {
        const serialized = { ...candidate };
        delete serialized.buffer;
        return serialized;
    }),
});
