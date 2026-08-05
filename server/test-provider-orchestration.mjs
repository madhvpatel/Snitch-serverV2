import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
    executeProviderCall,
    ProviderCallError,
    PROVIDER_ERROR_CLASS,
    providerRuntimeInternals,
} from './audio/providerRuntime.js';
import { evaluateFingerprintRun } from './lib/fingerprint.js';
import { encodeMonoWav } from './peakFrameAnalysis.js';

const budget = {
    maxCallsPerSubmission: 1,
    maxCallsPerDay: 2,
    maxCostMicrousdPerSubmission: 1_000_000,
    maxCostMicrousdPerDay: 10_000_000,
};

const providerCall = (stage, overrides = {}) => executeProviderCall({
    provider: 'stage-budget-fixture',
    operation: 'identify',
    stage,
    stageVersion: 1,
    submissionId: 'submission-stage-budget',
    timeoutMs: 50,
    retryLimit: 0,
    budget,
    call: async () => ({ ok: true }),
    ...overrides,
});

providerRuntimeInternals.reset();
await providerCall('quick_identity');
await providerCall('lightweight_audio_analysis');
await assert.rejects(
    providerCall('quick_identity'),
    (error) => error.errorClass === PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
    'the quick stage must enforce its own per-submission allowance',
);
await assert.rejects(
    providerCall('advanced_audio_analysis'),
    (error) => error.errorClass === PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
    'the provider daily allowance must remain shared across stages',
);

providerRuntimeInternals.reset();
const usageStages = [];
const readUsage = async ({ stage }) => {
    usageStages.push(stage);
    return {
        submission: {
            calls: stage === 'quick_identity' ? 1 : 0,
            costMicrousd: 0,
        },
        daily: { calls: 1, costMicrousd: 0 },
    };
};
await assert.rejects(
    providerCall('quick_identity', { readUsage }),
    (error) => error.errorClass === PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
);
await providerCall('lightweight_audio_analysis', { readUsage });
assert.deepEqual(usageStages, ['quick_identity', 'lightweight_audio_analysis']);

const telemetrySource = await fs.readFile(
    new URL('./audio/providerTelemetry.js', import.meta.url),
    'utf8',
);
assert.match(
    telemetrySource,
    /submission_id = \$2 AND stage_name = \$4/,
    'PostgreSQL submission usage must be filtered by stage',
);
assert.match(
    telemetrySource,
    /count\(\*\)::int AS daily_calls/,
    'PostgreSQL daily usage must remain provider-global',
);
assert.match(
    telemetrySource,
    /source_analysis->'taxonomy'->>'contentOrigin'[\s\S]+visual_analysis->>'playbackContext'/,
    'Operational scorecards must prefer fused source taxonomy and use visual playback only as a legacy fallback',
);

const sampleRate = 44_100;
const samples = new Float32Array(sampleRate * 12);
for (let index = 0; index < samples.length; index += 1) {
    const second = index / sampleRate;
    const amplitude = second < 4 ? 0.08 : second < 8 ? 0.3 : 0.16;
    samples[index] = Math.sin(index / 21) * amplitude;
}
const wav = encodeMonoWav({ samples, sampleRate });
let resolverCalls = 0;
const partialRun = await evaluateFingerprintRun({
    audioBuffer: wav,
    reference: 'policy-preservation-fixture',
    deconstructionResult: null,
    maxProviderCalls: 4,
    resolveIdentity: async () => {
        resolverCalls += 1;
        if (resolverCalls === 1) {
            return {
                ok: false,
                error: 'Song not recognized',
                code: 1001,
                providerAttemptIds: ['completed-attempt'],
            };
        }
        throw new ProviderCallError('Advanced stage allowance exhausted', {
            errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
            transient: false,
        });
    },
});

assert.equal(resolverCalls, 2);
assert.ok(partialRun.candidates.length >= 2);
assert.equal(partialRun.attempts.length, 2);
assert.equal(partialRun.attempts[0].error, 'Song not recognized');
assert.deepEqual(partialRun.attempts[0].providerAttemptIds, ['completed-attempt']);
assert.equal(partialRun.attempts[1].policyRejected, true);
assert.equal(partialRun.stoppedByPolicy.errorClass, PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED);
assert.equal(partialRun.result.ok, false);

console.log('Provider orchestration regression tests: PASS');
