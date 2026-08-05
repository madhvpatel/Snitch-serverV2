import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
    AUDIO_STAGE_CONTRACTS,
    ACOUSTIC_EMITTER,
    CONTENT_ORIGIN,
    applyAnalystIdentityCandidateSelection,
    buildIdentityCandidate,
    buildSeparatedScores,
    normalizeMachineSourceAssessment,
    preserveIdentityCandidates,
    shouldEscalateToAdvanced,
} from './audio/contracts.js';
import {
    executeProviderCall,
    PROVIDER_ERROR_CLASS,
    providerRuntimeInternals,
} from './audio/providerRuntime.js';
import { safeProviderMetadata } from './audio/providerTelemetry.js';
import { normalizeAudioSourceReview } from './audio/sourceReviews.js';
import { evaluateAblation } from './audio/ablation.js';
import { buildIsolationPasses } from './lib/fingerprint.js';
import { encodeMonoWav } from './peakFrameAnalysis.js';

const read = (relative) => fs.readFile(new URL(relative, import.meta.url), 'utf8');

for (const contract of Object.values(AUDIO_STAGE_CONTRACTS)) {
    assert.equal(contract.allowsRightsAssertions, false);
    assert.ok(contract.version > 0);
}

const scores = buildSeparatedScores({
    provider: 'acrcloud',
    providerScore: 82,
    providerScale: '0-100',
    dspRankingScore: 0.31,
});
assert.equal(scores.providerScore.value, 82);
assert.equal(scores.providerScore.semantics, 'provider_match_score_not_probability');
assert.equal(scores.dspRankingScore.semantics, 'deterministic_candidate_ranking_not_probability');
assert.equal(scores.calibratedProbability, null);
assert.equal(scores.calibrationStatus, 'not_validated');

const quickCandidate = buildIdentityCandidate({
    song: { title: 'Fixture A', artist: 'Artist A', matchScore: 82 },
    stage: 'quick_identity',
    runId: 'run-quick',
    inputSha256: 'a'.repeat(64),
    passLabel: 'raw_full_clip',
});
const sameQuickCandidate = buildIdentityCandidate({
    song: { title: 'Fixture A', artist: 'Artist A', matchScore: 82 },
    stage: 'quick_identity',
    runId: 'run-quick',
    inputSha256: 'a'.repeat(64),
    passLabel: 'raw_full_clip',
});
assert.equal(quickCandidate.id, sameQuickCandidate.id, 'candidate ids must be deterministic');

const conflictingAdvancedCandidate = buildIdentityCandidate({
    song: { title: 'Fixture B', artist: 'Artist B', matchScore: 91 },
    stage: 'advanced_audio_analysis',
    runId: 'run-advanced',
    inputSha256: 'a'.repeat(64),
    passLabel: 'original',
});
const preserved = preserveIdentityCandidates({
    existingCandidates: [{ ...quickCandidate, selected: true }],
    existingSelectedId: quickCandidate.id,
    newCandidate: conflictingAdvancedCandidate,
});
assert.equal(preserved.selectedCandidateId, quickCandidate.id);
assert.equal(preserved.conflict, true);
assert.equal(preserved.reviewRequired, true);
assert.equal(preserved.candidates.length, 2);
const analystSelection = applyAnalystIdentityCandidateSelection({
    audio_identity_candidates: preserved.candidates,
    selected_audio_candidate_id: quickCandidate.id,
    isrc: null,
    upc: null,
}, {
    candidateId: conflictingAdvancedCandidate.id,
    reason: 'Reference catalogue comparison confirmed this candidate',
    actorId: 'analyst-fixture',
});
assert.equal(analystSelection.selected_audio_candidate_id, conflictingAdvancedCandidate.id);
assert.equal(analystSelection.audio_candidate_conflict, false);
assert.equal(analystSelection.title, 'Fixture B');
assert.equal(analystSelection.matched_track_calibrated_probability, null);

assert.deepEqual(shouldEscalateToAdvanced({
    identityResolved: true,
    technicallyUsable: true,
    autoAdvanced: true,
    policyOrCaseValuePermits: true,
    providerBudgetAvailable: true,
}), { escalate: false, reason: 'quick_identity_resolved' });
assert.equal(shouldEscalateToAdvanced({
    identityResolved: false,
    technicallyUsable: true,
    authorizedAnalystRequest: true,
    providerBudgetAvailable: true,
}).escalate, true);
assert.equal(shouldEscalateToAdvanced({
    identityResolved: true,
    technicallyUsable: null,
    authorizedAnalystRequest: true,
    providerBudgetAvailable: true,
}).escalate, true);
assert.equal(shouldEscalateToAdvanced({
    identityResolved: false,
    technicallyUsable: false,
    authorizedAnalystRequest: true,
    providerBudgetAvailable: true,
}).escalate, false);

assert.deepEqual(normalizeMachineSourceAssessment({
    acousticEmitter: ACOUSTIC_EMITTER.TELEVISION,
    contentOrigin: CONTENT_ORIGIN.TELEVISION_BROADCAST,
}), {
    acousticEmitter: ACOUSTIC_EMITTER.INCONCLUSIVE,
    contentOrigin: CONTENT_ORIGIN.INCONCLUSIVE,
    supportStatus: 'unsupported_missing_visual_or_label_evidence',
    abstained: true,
});
assert.throws(() => normalizeAudioSourceReview({
    acousticEmitter: 'television',
    contentOrigin: 'television_broadcast',
    correctionReasonCode: 'wrong_emitter',
    evidenceBasis: [],
}), /require visual/i);
assert.throws(() => normalizeAudioSourceReview({
    acousticEmitter: 'live_performer',
    contentOrigin: 'live_performance',
    correctionReasonCode: 'wrong_content_origin',
    evidenceBasis: ['audio'],
}), /require visual/i);
assert.equal(normalizeAudioSourceReview({
    acousticEmitter: 'television',
    contentOrigin: 'television_broadcast',
    correctionReasonCode: 'wrong_emitter',
    evidenceBasis: ['blurred_frame'],
}).blinded, true);
const labelledClip = normalizeAudioSourceReview({
    acousticEmitter: 'pa_system',
    contentOrigin: 'recorded_music',
    correctionReasonCode: 'prediction_correct',
    evidenceBasis: ['audio'],
    sourceAssetId: 'asset-evaluation-music',
    clipWindowStartMs: 1200,
    clipWindowEndMs: 4600,
    blinded: false,
});
assert.equal(labelledClip.sourceAssetId, 'asset-evaluation-music');
assert.equal(labelledClip.clipWindowStartMs, 1200);
assert.equal(labelledClip.clipWindowEndMs, 4600);
assert.equal(labelledClip.blinded, false);
assert.throws(() => normalizeAudioSourceReview({
    acousticEmitter: 'pa_system',
    contentOrigin: 'recorded_music',
    correctionReasonCode: 'prediction_correct',
    evidenceBasis: ['audio'],
    clipWindowStartMs: 4600,
    clipWindowEndMs: 1200,
}), /end must be after/i);
assert.throws(() => normalizeAudioSourceReview({
    acousticEmitter: 'pa_system',
    contentOrigin: 'recorded_music',
    correctionReasonCode: 'prediction_correct',
    evidenceBasis: ['audio'],
    clipWindowStartMs: 1200,
}), /provided together/i);

const samples = new Float32Array(44_100 * 2);
for (let index = 0; index < samples.length; index += 1) samples[index] = Math.sin(index / 30) * 0.2;
const wav = encodeMonoWav({ samples, sampleRate: 44_100 });
assert.equal(buildIsolationPasses({ audioBuffer: wav, reference: 'fixture' }).length, 1);
assert.ok(buildIsolationPasses({
    audioBuffer: wav,
    reference: 'fixture',
    includeExperimentalNormalization: true,
}).length > 1);

providerRuntimeInternals.reset();
const telemetry = [];
const success = await executeProviderCall({
    provider: 'fixture-provider',
    operation: 'fixture-call',
    stage: 'quick_identity',
    stageVersion: 2,
    submissionId: 'submission-1',
    inputSha256: 'b'.repeat(64),
    timeoutMs: 50,
    retryLimit: 0,
    budget: { maxCallsPerSubmission: 1, maxCallsPerDay: 10 },
    recordStart: async (attempt) => telemetry.push({ phase: 'start', ...attempt }),
    recordFinish: async (attempt) => telemetry.push({ phase: 'finish', ...attempt }),
    call: async () => ({ ok: true, data: { matchScore: 75 } }),
});
assert.equal(success.attemptIds.length, 1);
assert.equal(telemetry.length, 2);
assert.equal(telemetry[1].providerScore, 75);
await assert.rejects(executeProviderCall({
    provider: 'fixture-provider',
    operation: 'fixture-call',
    stage: 'quick_identity',
    stageVersion: 2,
    submissionId: 'submission-1',
    timeoutMs: 50,
    retryLimit: 0,
    budget: { maxCallsPerSubmission: 1, maxCallsPerDay: 10 },
    call: async () => ({ ok: true }),
}), (error) => error.errorClass === PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED);

providerRuntimeInternals.reset();
let concurrentCallsStarted = 0;
const concurrentBudgetResults = await Promise.allSettled([
    'concurrent-a',
    'concurrent-b',
].map((submissionId) => executeProviderCall({
    provider: 'concurrent-budget-fixture',
    operation: 'fixture-call',
    stage: 'quick_identity',
    stageVersion: 2,
    submissionId,
    timeoutMs: 50,
    retryLimit: 0,
    budget: { maxCallsPerSubmission: 1, maxCallsPerDay: 1 },
    call: async () => {
        concurrentCallsStarted += 1;
        return { ok: true };
    },
})));
assert.equal(concurrentCallsStarted, 1, 'concurrent calls must honor the same-worker daily reservation');
assert.equal(concurrentBudgetResults.filter((result) => result.status === 'fulfilled').length, 1);
assert.equal(concurrentBudgetResults.filter((result) => (
    result.status === 'rejected'
    && result.reason.errorClass === PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED
)).length, 1);

providerRuntimeInternals.reset();
let persistedConcurrentCallsStarted = 0;
const persistedConcurrentResults = await Promise.allSettled([
    'persisted-concurrent-a',
    'persisted-concurrent-b',
].map((submissionId) => executeProviderCall({
    provider: 'persisted-concurrent-budget-fixture',
    operation: 'fixture-call',
    stage: 'quick_identity',
    stageVersion: 2,
    submissionId,
    timeoutMs: 50,
    retryLimit: 0,
    budget: { maxCallsPerSubmission: 2, maxCallsPerDay: 11 },
    readUsage: async () => ({
        submission: { calls: 0, costMicrousd: 0 },
        daily: { calls: 10, costMicrousd: 0 },
    }),
    recordStart: async () => new Promise((resolve) => setTimeout(resolve, 5)),
    call: async () => {
        persistedConcurrentCallsStarted += 1;
        return { ok: true };
    },
})));
assert.equal(
    persistedConcurrentCallsStarted,
    1,
    'pending reservations must be added to durable usage during concurrent budget checks',
);
assert.equal(persistedConcurrentResults.filter((result) => result.status === 'fulfilled').length, 1);

providerRuntimeInternals.reset();
await assert.rejects(executeProviderCall({
    provider: 'timeout-fixture',
    operation: 'hang',
    stage: 'advanced_audio_analysis',
    stageVersion: 2,
    submissionId: 'submission-timeout',
    timeoutMs: 5,
    retryLimit: 0,
    budget: { maxCallsPerSubmission: 2, maxCallsPerDay: 10 },
    call: async () => new Promise(() => {}),
}), (error) => error.errorClass === PROVIDER_ERROR_CLASS.TIMEOUT);

providerRuntimeInternals.reset();
for (let index = 0; index < 2; index += 1) {
    await assert.rejects(executeProviderCall({
        provider: 'circuit-fixture',
        operation: 'unavailable',
        stage: 'advanced_audio_analysis',
        stageVersion: 2,
        submissionId: `submission-circuit-${index}`,
        timeoutMs: 50,
        retryLimit: 0,
        circuitFailureThreshold: 2,
        budget: { maxCallsPerSubmission: 2, maxCallsPerDay: 10 },
        call: async () => {
            const error = new Error('unavailable');
            error.status = 503;
            throw error;
        },
    }));
}
await assert.rejects(executeProviderCall({
    provider: 'circuit-fixture',
    operation: 'unavailable',
    stage: 'advanced_audio_analysis',
    stageVersion: 2,
    submissionId: 'submission-circuit-open',
    timeoutMs: 50,
    retryLimit: 0,
    circuitFailureThreshold: 2,
    budget: { maxCallsPerSubmission: 2, maxCallsPerDay: 10 },
    call: async () => ({ ok: true }),
}), (error) => error.errorClass === PROVIDER_ERROR_CLASS.CIRCUIT_OPEN);

assert.deepEqual(safeProviderMetadata({
    selected_candidate_id: 'candidate-1',
    selection_reason: 'fixture',
    access_key: 'must-not-leak',
    precise_location: 'must-not-leak',
    media: Buffer.from('must-not-leak'),
}), {
    selected_candidate_id: 'candidate-1',
    selection_reason: 'fixture',
});

const ablationFixture = JSON.parse(await read('./audio/fixtures/ablation.synthetic.json'));
const ablation = evaluateAblation(ablationFixture);
assert.equal(ablation.arms.acr_only.truePositive, 1);
assert.equal(ablation.arms.lightweight.truePositive, 2);
assert.equal(ablation.arms.advanced.falsePositive, 1);
assert.equal(ablation.arms.advanced.calibration.status, 'not_validated');
assert.equal(ablation.incremental.lightweight_vs_acr_only.correctRescues, 1);
assert.equal(ablation.incremental.advanced_vs_lightweight.correctRescues, 0);

const migration = await read('./migrations/011_audio_dsp_ml_optimization.sql');
assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE)\b/i);
for (const required of [
    'audio_provider_attempts',
    'audio_source_reviews',
    'matched_track_provider_score',
    'matched_track_dsp_ranking_score',
    'matched_track_calibrated_probability',
    'deny_audio_source_reviews_mutation',
    'audio_capture_cost_summary',
]) assert.match(migration, new RegExp(required));
const evaluationClipMigration = await read('./migrations/012_audio_source_evaluation_clips.sql');
assert.doesNotMatch(evaluationClipMigration, /\b(?:DROP|TRUNCATE)\b/i);
for (const required of [
    'source_asset_id',
    'clip_window_start_ms',
    'clip_window_end_ms',
    'audio_source_reviews_clip_window_check',
]) assert.match(evaluationClipMigration, new RegExp(required));
const evaluationClipPairMigration = await read('./migrations/013_audio_source_evaluation_clip_pair.sql');
assert.doesNotMatch(evaluationClipPairMigration, /\b(?:DROP|TRUNCATE)\b/i);
assert.match(evaluationClipPairMigration, /audio_source_reviews_clip_pair_check/);
assert.match(evaluationClipPairMigration, /clip_window_start_ms IS NOT NULL/);
assert.match(evaluationClipPairMigration, /clip_window_end_ms IS NOT NULL/);

const pipelineSource = await read('./pipeline/index.js');
const queueSource = await read('./jobQueue.js');
const identitySource = await read('./services/audioIdentity.js');
const provenanceSource = await read('./evidence/provenance.js');
const rightsRepositorySource = await read('./rights/resolutionRepository.js');
assert.match(pipelineSource, /AUTO_ADVANCED \?\? 'false'/);
assert.match(queueSource, /AUTO_ADVANCED \?\? 'false'/);
assert.doesNotMatch(queueSource, /identified:\\s*10 \\* 60/);
assert.match(pipelineSource, /sub\?\.status === 'needs_advanced' && decision\.escalate/);
assert.match(identitySource, /rights_org: null/);
assert.doesNotMatch(identitySource, /enrichMetadataWithAI/);
assert.match(provenanceSource, /audio_identity_candidates/);
assert.match(provenanceSource, /audio_calibrated_probability: ASSERTION_PROVENANCE\.UNRESOLVED/);
assert.doesNotMatch(
    rightsRepositorySource,
    /const \[candidates,\s*decisions,\s*mandates,\s*licences\]\s*=\s*await Promise\.all/,
    'transaction-client rights reads must remain sequential for pg@9',
);

console.log('audio DSP & ML optimization gate: PASS');
