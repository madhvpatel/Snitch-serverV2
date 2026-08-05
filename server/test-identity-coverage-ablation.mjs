import assert from 'node:assert/strict';
import { encodeMonoWav } from './peakFrameAnalysis.js';
import {
    buildIdentityCoveragePlan,
    evaluateIdentityCoverageResults,
    inspectIdentityTruth,
    serializeIdentityCoveragePlan,
    summarizeHistoricalIdentityTelemetry,
} from './audio/identityCoverageAblation.js';

const sampleRate = 1000;
const makeSignal = ({ seconds = 16, amplitude = 0.12, frequency = 13 } = {}) => {
    const samples = new Float32Array(sampleRate * seconds);
    for (let index = 0; index < samples.length; index += 1) {
        const envelope = index > samples.length / 2 ? 1 : 0.55;
        samples[index] = Math.sin((2 * Math.PI * frequency * index) / sampleRate) * amplitude * envelope;
    }
    return encodeMonoWav({ sampleRate, samples });
};

const raw = makeSignal();
const stems = {
    other: makeSignal({ amplitude: 0.05, frequency: 11 }),
    drums: makeSignal({ amplitude: 0.03, frequency: 7 }),
    bass: makeSignal({ amplitude: 0.04, frequency: 3 }),
    vocals: makeSignal({ amplitude: 0.02, frequency: 17 }),
};
const first = buildIdentityCoveragePlan({ audioBuffer: raw, reference: 'synthetic', stemBuffers: stems });
const second = buildIdentityCoveragePlan({ audioBuffer: raw, reference: 'synthetic', stemBuffers: stems });

assert.equal(first.providerCallsMade, 0);
assert.equal(first.durationSeconds, 16);
assert.ok(first.armSummary.raw_full);
assert.ok(first.armSummary.raw_peak_6s);
assert.ok(first.armSummary.raw_peak_8s);
assert.ok(first.armSummary.raw_peak_12s);
assert.equal(first.armSummary.raw_nonoverlap_8s.candidates, 2);
assert.ok(first.armSummary.normalized_raw_full);
assert.ok(first.armSummary.demucs_other_full);
assert.ok(first.armSummary.demucs_vocals_full);
assert.ok(first.armSummary.reconstructed_instrumental_full);
assert.ok(first.armSummary.reconstructed_all_stems_full);
assert.ok(first.armSummary.current_pipeline);
assert.deepEqual(
    serializeIdentityCoveragePlan(first).candidates,
    serializeIdentityCoveragePlan(second).candidates,
    'candidate planning must be deterministic',
);
assert.ok(first.uniqueProviderInputCount < first.candidateCount, 'duplicate inputs should be exposed');
assert.ok(serializeIdentityCoveragePlan(first).candidates.every((candidate) => !('buffer' in candidate)));

assert.deepEqual(
    inspectIdentityTruth({ identityId: 'ISRC-1', kind: 'provider_derived', provider: 'acrcloud' }),
    { eligible: false, reason: 'tested_provider_derived_truth' },
);
assert.deepEqual(
    inspectIdentityTruth({ identityId: 'ISRC-1', kind: 'human_confirmed' }),
    { eligible: true, reason: 'independent_identity_truth' },
);
assert.deepEqual(
    inspectIdentityTruth({ noMusic: true, kind: 'human_confirmed' }),
    { eligible: true, reason: 'independent_no_music_truth' },
);

const evaluation = evaluateIdentityCoverageResults({
    samples: [
        {
            id: 'independent-rescue',
            truth: { identityId: 'ISRC-1', kind: 'human_confirmed' },
            results: [
                { arm: 'raw_full', outcome: 'no_match' },
                { arm: 'raw_peak_8s', outcome: 'match', identityId: 'ISRC-1' },
            ],
        },
        {
            id: 'provider-derived-excluded',
            truth: { identityId: 'ISRC-2', kind: 'provider_derived', provider: 'acrcloud' },
            results: [{ arm: 'raw_full', outcome: 'match', identityId: 'ISRC-2' }],
        },
        {
            id: 'independent-no-music',
            truth: { noMusic: true, kind: 'human_confirmed' },
            results: [{ arm: 'raw_peak_8s', outcome: 'match', identityId: 'FALSE-POSITIVE' }],
        },
    ],
});
assert.equal(evaluation.independentlyLabelledSampleCount, 2);
assert.equal(evaluation.independentlyPositiveSampleCount, 1);
assert.equal(evaluation.excludedTruthCount, 1);
assert.equal(evaluation.arms.raw_full.correct, 0);
assert.equal(evaluation.arms.raw_full.unscoredPredictions, 1);
assert.equal(evaluation.arms.raw_peak_8s.correct, 1);
assert.equal(evaluation.arms.raw_peak_8s.wrong, 1);
assert.equal(evaluation.arms.raw_peak_8s.precision, 0.5);
assert.deepEqual(evaluation.incrementalVerifiedRescues.raw_peak_8s.sampleIds, ['independent-rescue']);

const telemetry = summarizeHistoricalIdentityTelemetry([
    { operation: 'identify', stage_name: 'quick_identity', pass_label: 'raw_full_clip', outcome: 'no_match' },
    { operation: 'identify', stage_name: 'lightweight_audio_analysis', pass_label: 'raw_peak_window', outcome: 'budget_blocked' },
    { operation: 'demucs_stem_separation', stage_name: 'advanced_audio_analysis', pass_label: 'original', outcome: 'succeeded' },
    { operation: 'identify', stage_name: 'advanced_audio_analysis', pass_label: 'original', outcome: 'succeeded' },
]);
assert.equal(telemetry.arms.raw_full.providerCalls, 1);
assert.equal(telemetry.arms.raw_peak_8s.blocked, 1);
assert.equal(telemetry.arms.advanced_unattributed.matches, 1);
assert.equal(telemetry.incrementalVerifiedRescues, null);

process.stdout.write('identity coverage ablation tests: PASS\n');
