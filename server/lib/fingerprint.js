// Audio-fingerprint candidate building + multi-pass ACRCloud identity
// resolution. Picks the highest-energy, lowest-vocal windows across raw/stem
// sources, tries each against ACRCloud (resolveSongIdentity), and scores runs
// to keep the best match across passes. Pure scoring + orchestration; the actual
// identify call is the audioIdentity service.

import { decodeMonoWav, encodeMonoWav, selectPeakWindows } from '../peakFrameAnalysis.js';
import {
    FINGERPRINT_WINDOW_SECONDS,
    FINGERPRINT_MAX_WINDOWS_PER_SOURCE,
    FINGERPRINT_MAX_ATTEMPTS,
    FINGERPRINT_MIN_SPACING_SECONDS,
    FINGERPRINT_VOCAL_PENALTY_WEIGHT,
    FINGERPRINT_WINDOW_RETRY_ATTEMPTS,
} from '../config.js';
import { resolveSongIdentity } from '../services/audioIdentity.js';
import { PROVIDER_ERROR_CLASS } from '../audio/providerRuntime.js';

const getDecodedWindowRms = (decoded, startSeconds, endSeconds) => {
    if (!decoded?.samples?.length || !decoded.sampleRate) {
        return 0;
    }

    const startSample = Math.max(0, Math.floor(startSeconds * decoded.sampleRate));
    const endSample = Math.min(decoded.samples.length, Math.ceil(endSeconds * decoded.sampleRate));
    if (endSample <= startSample) {
        return 0;
    }

    let sum = 0;
    for (let index = startSample; index < endSample; index += 1) {
        const value = decoded.samples[index];
        sum += value * value;
    }

    return Math.sqrt(sum / Math.max(1, endSample - startSample));
};

const buildWavSnippet = (decoded, startSeconds, endSeconds) => {
    const startSample = Math.max(0, Math.floor(startSeconds * decoded.sampleRate));
    const endSample = Math.min(decoded.samples.length, Math.ceil(endSeconds * decoded.sampleRate));
    return encodeMonoWav({
        sampleRate: decoded.sampleRate,
        samples: decoded.samples.slice(startSample, endSample),
    });
};

export const buildFingerprintCandidates = ({
    audioBuffer,
    reference,
    deconstructionResult = null,
    includeRawSource = true,
}) => {
    const candidates = [];
    const vocalsDecoded = deconstructionResult?.stems?.vocals
        ? decodeMonoWav(deconstructionResult.stems.vocals.buffer)
        : null;
    const sources = [];

    if (deconstructionResult?.stems?.music) {
        sources.push({
            stem: 'music',
            bias: 1.35,
            buffer: deconstructionResult.stems.music.buffer,
        });
    }
    if (deconstructionResult?.stems?.other) {
        sources.push({
            stem: 'other',
            bias: 0.95,
            buffer: deconstructionResult.stems.other.buffer,
        });
    }
    if (includeRawSource && audioBuffer) {
        sources.push({
            stem: 'raw',
            bias: 0.45,
            buffer: audioBuffer,
        });
    }

    for (const source of sources) {
        const decoded = decodeMonoWav(source.buffer);
        const peakWindows = selectPeakWindows(source.buffer, {
            maxWindows: FINGERPRINT_MAX_WINDOWS_PER_SOURCE,
            windowSeconds: FINGERPRINT_WINDOW_SECONDS,
            hopSeconds: 0.5,
            minSpacingSeconds: FINGERPRINT_MIN_SPACING_SECONDS,
        });
        const fullVocalsRms = vocalsDecoded
            ? getDecodedWindowRms(vocalsDecoded, 0, decoded.durationSeconds)
            : 0;

        for (const window of peakWindows) {
            const sourceRms = getDecodedWindowRms(decoded, window.startSeconds, window.endSeconds);
            const vocalsRms = vocalsDecoded
                ? getDecodedWindowRms(vocalsDecoded, window.startSeconds, window.endSeconds)
                : 0;
            const score = (sourceRms * Math.max(window.relativeIntensity || 1, 1) * source.bias)
                / (1 + (vocalsRms * FINGERPRINT_VOCAL_PENALTY_WEIGHT));

            candidates.push({
                type: 'window',
                stem: source.stem,
                startSeconds: window.startSeconds,
                endSeconds: window.endSeconds,
                timestampSeconds: window.timestampSeconds,
                relativeIntensity: window.relativeIntensity,
                sourceRms: Number(sourceRms.toFixed(4)),
                vocalsRms: Number(vocalsRms.toFixed(4)),
                score: Number(score.toFixed(4)),
                buffer: buildWavSnippet(decoded, window.startSeconds, window.endSeconds),
                filename: `${reference}-${source.stem}-${window.rank}.wav`,
            });
        }

        const fullSourceRms = getDecodedWindowRms(decoded, 0, decoded.durationSeconds);
        candidates.push({
            type: 'full',
            stem: source.stem,
            startSeconds: 0,
            endSeconds: Number(decoded.durationSeconds.toFixed(2)),
            timestampSeconds: Number((decoded.durationSeconds / 2).toFixed(2)),
            relativeIntensity: 1,
            sourceRms: Number(fullSourceRms.toFixed(4)),
            vocalsRms: Number(fullVocalsRms.toFixed(4)),
            score: Number(((fullSourceRms * source.bias) / (1 + (fullVocalsRms * FINGERPRINT_VOCAL_PENALTY_WEIGHT))).toFixed(4)),
            buffer: source.buffer,
            filename: `${reference}-${source.stem}-full.wav`,
        });
    }

    const deduped = [];
    for (const candidate of candidates.sort((left, right) => right.score - left.score)) {
        const overlapsExisting = deduped.some((entry) => (
            entry.stem === candidate.stem
            && entry.type === candidate.type
            && Math.abs(entry.timestampSeconds - candidate.timestampSeconds) < 1.2
        ));
        if (overlapsExisting) {
            continue;
        }
        deduped.push(candidate);
        if (deduped.length >= FINGERPRINT_MAX_ATTEMPTS) {
            break;
        }
    }

    return deduped;
};

export const summarizeSongIdentityAttempts = (attempts = []) => attempts.map((attempt) => ({
    stem: attempt.stem,
    type: attempt.type,
    startSeconds: attempt.startSeconds,
    endSeconds: attempt.endSeconds,
    score: attempt.score,
    vocalsRms: attempt.vocalsRms,
    sourceRms: attempt.sourceRms,
    passLabel: attempt.passLabel || null,
    sourceType: attempt.sourceType || null,
    jobId: attempt.jobId || null,
    ok: attempt.ok,
    error: attempt.error || null,
    details: attempt.details || null,
    code: attempt.code ?? null,
    errorClass: attempt.errorClass || null,
    policyRejected: attempt.policyRejected === true,
}));

const isProviderPolicyRejection = (error) => [
    PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
    PROVIDER_ERROR_CLASS.CIRCUIT_OPEN,
].includes(error?.errorClass);

const resolveSongIdentityAcrossCandidates = async ({
    audioBuffer,
    reference,
    deconstructionResult = null,
    includeRawSource = true,
    maxProviderCalls = FINGERPRINT_MAX_ATTEMPTS,
    providerContext = {},
    candidateTypes = null,
    resolveIdentity = resolveSongIdentity,
}) => {
    const candidates = buildFingerprintCandidates({
        audioBuffer,
        reference,
        deconstructionResult,
        includeRawSource,
    }).filter((candidate) => !candidateTypes || candidateTypes.includes(candidate.type));
    const attempts = [];

    let providerCalls = 0;
    for (const candidate of candidates) {
        const maxCandidateAttempts = candidate.stem === 'music' && candidate.type === 'window'
            ? FINGERPRINT_WINDOW_RETRY_ATTEMPTS
            : 1;
        for (let attemptIndex = 0; attemptIndex < maxCandidateAttempts; attemptIndex += 1) {
            if (providerCalls >= maxProviderCalls) break;
            providerCalls += 1;
            let result;
            try {
                result = await resolveIdentity(candidate.buffer, {
                    filename: candidate.filename,
                    contentType: 'audio/wav',
                    providerContext: {
                        ...providerContext,
                        windowStartMs: Math.round(candidate.startSeconds * 1000),
                        windowEndMs: Math.round(candidate.endSeconds * 1000),
                        passLabel: providerContext.passLabel || candidate.passLabel || null,
                        dspRankingScore: candidate.score,
                    },
                });
            } catch (error) {
                if (!isProviderPolicyRejection(error)) throw error;

                // A policy stop is a normal end to this candidate sequence, not
                // a reason to erase the useful attempts already completed.
                // Keep the rejected candidate visible as the stopping boundary.
                attempts.push({
                    ...candidate,
                    attemptIndex: attemptIndex + 1,
                    ok: false,
                    error: error.message,
                    errorClass: error.errorClass,
                    policyRejected: true,
                    details: null,
                    code: null,
                    providerAttemptIds: error.providerAttemptIds || [],
                });
                return {
                    result: {
                        ok: false,
                        error: error.message,
                        errorClass: error.errorClass,
                        providerAttemptIds: error.providerAttemptIds || [],
                    },
                    matchedCandidate: null,
                    attempts,
                    candidates,
                    stoppedByPolicy: {
                        errorClass: error.errorClass,
                        message: error.message,
                    },
                };
            }
            attempts.push({
                ...candidate,
                attemptIndex: attemptIndex + 1,
                ok: Boolean(result.ok),
                error: result.error || null,
                details: result.details || null,
                code: result.code ?? null,
                providerAttemptIds: result.providerAttemptIds || [],
            });
            if (result.ok) {
                return {
                    result,
                    matchedCandidate: candidate,
                    attempts,
                    candidates,
                };
            }
        }
    }

    return {
        result: { ok: false },
        matchedCandidate: null,
        attempts,
        candidates,
    };
};

const normalizeIsolationWav = (audioBuffer, options = {}) => {
    try {
        const decoded = decodeMonoWav(audioBuffer);
        if (!decoded?.samples?.length) {
            return null;
        }

        const targetPeak = Number(options.targetPeak || 0.92);
        const minGain = Number(options.minGain || 1.05);
        const maxGain = Number(options.maxGain || 3.2);
        let peak = 0;
        for (let index = 0; index < decoded.samples.length; index += 1) {
            peak = Math.max(peak, Math.abs(decoded.samples[index]));
        }
        if (peak <= 0) {
            return null;
        }

        const gain = Math.min(Math.max(targetPeak / peak, minGain), maxGain);
        if (!Number.isFinite(gain) || Math.abs(gain - 1) < 0.03) {
            return null;
        }

        const normalized = new Float32Array(decoded.samples.length);
        for (let index = 0; index < decoded.samples.length; index += 1) {
            normalized[index] = Math.max(-1, Math.min(1, decoded.samples[index] * gain));
        }

        return encodeMonoWav({
            sampleRate: decoded.sampleRate,
            samples: normalized,
        });
    } catch {
        return null;
    }
};

export const buildIsolationPasses = ({
    audioBuffer,
    reference,
    includeExperimentalNormalization = String(process.env.AUDIO_EXPERIMENTAL_NORMALIZATION_PASSES || 'false').toLowerCase() === 'true',
}) => {
    const passes = [{
        label: 'original',
        audioBuffer,
        fileName: `${reference}.wav`,
    }];
    if (!includeExperimentalNormalization) {
        return passes;
    }
    const leveled = normalizeIsolationWav(audioBuffer, {
        targetPeak: 0.92,
        minGain: 1.08,
        maxGain: 2.4,
    });
    if (leveled && Buffer.compare(leveled, audioBuffer) !== 0) {
        passes.push({
            label: 'leveled',
            audioBuffer: leveled,
            fileName: `${reference}-leveled.wav`,
        });
    }
    const boosted = normalizeIsolationWav(audioBuffer, {
        targetPeak: 0.98,
        minGain: 1.25,
        maxGain: 3.4,
    });
    if (
        boosted
        && Buffer.compare(boosted, audioBuffer) !== 0
        && (!leveled || Buffer.compare(boosted, leveled) !== 0)
    ) {
        passes.push({
            label: 'boosted',
            audioBuffer: boosted,
            fileName: `${reference}-boosted.wav`,
        });
    }
    return passes;
};

const scoreSongMatch = (song) => Number(song?.matchScore || 0);

const compareFingerprintRuns = (left, right) => {
    if (!left && !right) {
        return 0;
    }
    if (!left) {
        return -1;
    }
    if (!right) {
        return 1;
    }

    const leftSuccess = left.result?.ok ? 1 : 0;
    const rightSuccess = right.result?.ok ? 1 : 0;
    if (leftSuccess !== rightSuccess) {
        return leftSuccess > rightSuccess ? 1 : -1;
    }

    const leftSongScore = scoreSongMatch(left.result?.data);
    const rightSongScore = scoreSongMatch(right.result?.data);
    if (leftSongScore !== rightSongScore) {
        return leftSongScore > rightSongScore ? 1 : -1;
    }

    const leftCandidateScore = Number(left.matchedCandidate?.score || left.candidates?.[0]?.score || 0);
    const rightCandidateScore = Number(right.matchedCandidate?.score || right.candidates?.[0]?.score || 0);
    if (leftCandidateScore !== rightCandidateScore) {
        return leftCandidateScore > rightCandidateScore ? 1 : -1;
    }

    return 0;
};

export const pickBetterFingerprintRun = (currentBest, nextRun) => (
    compareFingerprintRuns(nextRun, currentBest) > 0
        ? nextRun
        : currentBest
);

export const buildBestSongIdentityRecord = ({ song, matchedCandidate = null, sourceType = 'current', jobId = null, passLabel = null }) => {
    if (!song?.title) {
        return null;
    }

    return {
        song,
        sourceType,
        jobId,
        passLabel,
        matchScore: scoreSongMatch(song),
        matchedAt: new Date().toISOString(),
        matchedCandidate: matchedCandidate
            ? {
                stem: matchedCandidate.stem,
                type: matchedCandidate.type,
                startSeconds: matchedCandidate.startSeconds,
                endSeconds: matchedCandidate.endSeconds,
                score: matchedCandidate.score,
            }
            : null,
    };
};

export const pickBetterBestSongIdentityRecord = (currentBest, nextRecord) => {
    if (!nextRecord?.song?.title) {
        return currentBest || null;
    }
    if (!currentBest?.song?.title) {
        return nextRecord;
    }

    const nextScore = Number(nextRecord.matchScore || scoreSongMatch(nextRecord.song));
    const currentScore = Number(currentBest.matchScore || scoreSongMatch(currentBest.song));
    if (nextScore !== currentScore) {
        return nextScore > currentScore ? nextRecord : currentBest;
    }

    return nextRecord;
};

export const evaluateFingerprintRun = async ({
    audioBuffer,
    reference,
    deconstructionResult,
    includeRawSource = true,
    sourceType = 'current',
    passLabel = null,
    maxProviderCalls = FINGERPRINT_MAX_ATTEMPTS,
    providerContext = {},
    candidateTypes = null,
    resolveIdentity = resolveSongIdentity,
}) => {
    const fingerprinting = await resolveSongIdentityAcrossCandidates({
        audioBuffer,
        reference,
        deconstructionResult,
        includeRawSource,
        maxProviderCalls,
        providerContext: {
            ...providerContext,
            passLabel: providerContext.passLabel || passLabel,
        },
        candidateTypes,
        resolveIdentity,
    });

    return {
        ...fingerprinting,
        sourceType,
        passLabel,
        jobId: deconstructionResult?.jobId || null,
        fingerprintStem: fingerprinting.matchedCandidate?.stem === 'raw'
            ? null
            : (fingerprinting.matchedCandidate?.stem || null),
        attempts: fingerprinting.attempts.map((attempt) => ({
            ...attempt,
            sourceType,
            passLabel,
            jobId: deconstructionResult?.jobId || null,
        })),
        candidates: fingerprinting.candidates.map((candidate) => ({
            ...candidate,
            sourceType,
            passLabel,
            jobId: deconstructionResult?.jobId || null,
        })),
    };
};

// Deterministic peak selection over the raw signal only. This is the
// lightweight unresolved-identity arm: no stem separation and no ML model.
export const evaluateLightweightFingerprintRun = ({
    audioBuffer,
    reference,
    maxProviderCalls = 2,
    providerContext = {},
}) => evaluateFingerprintRun({
    audioBuffer,
    reference,
    deconstructionResult: null,
    includeRawSource: true,
    sourceType: 'lightweight_raw_window',
    passLabel: 'raw_peak_window',
    maxProviderCalls,
    providerContext,
    candidateTypes: ['window'],
});
