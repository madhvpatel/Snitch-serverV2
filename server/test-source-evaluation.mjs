import assert from 'node:assert/strict';

import {
    coarseSourceClass,
    durationBand,
    evaluateSourcePredictions,
} from './audio/sourceEvaluation.js';

assert.equal(coarseSourceClass('pa_system'), 'venue_playback');
assert.equal(coarseSourceClass('small_speaker'), 'venue_playback');
assert.equal(coarseSourceClass('live_performer'), 'live_performance');
assert.equal(coarseSourceClass('inconclusive'), 'abstain');
assert.equal(durationBand(9.99), 'under_10s');
assert.equal(durationBand(10), '10_to_19s');
assert.equal(durationBand(40), '40s_and_over');

const result = evaluateSourcePredictions([
    {
        durationSeconds: 6,
        labelConfidence: 'high',
        truth: { acousticEmitter: 'pa_system', contentOrigin: 'recorded_music' },
        prediction: { acousticEmitter: 'small_speaker', contentOrigin: 'inconclusive' },
    },
    {
        durationSeconds: 45,
        labelConfidence: 'high',
        truth: { acousticEmitter: 'live_performer', contentOrigin: 'live_performance' },
        prediction: { acousticEmitter: 'live_performer', contentOrigin: 'live_performance' },
    },
]);

assert.equal(result.metrics.strictAcousticEmitter.accuracyPercent, 50);
assert.equal(result.metrics.coarseSource.accuracyPercent, 100);
assert.equal(result.metrics.contentOrigin.accuracyPercent, 50);
assert.equal(result.metrics.contentOrigin.coveragePercent, 50);
assert.equal(result.metrics.contentOrigin.predictionAbstentionCount, 1);
assert.deepEqual(result.classBalance.predictedAcousticEmitter, {
    live_performer: 1,
    small_speaker: 1,
});
assert.deepEqual(result.classBalance.predictedContentOrigin, { abstain: 1, live_performance: 1 });
assert.equal(result.slices.byDuration.under_10s.strictAcousticEmitter.accuracyPercent, 0);
assert.equal(result.slices.byDuration['40s_and_over'].strictAcousticEmitter.accuracyPercent, 100);
assert.equal(result.slices.byLabelConfidence.high.coarseSource.confusion.venue_playback.venue_playback, 1);

console.log('PASS source evaluation metrics');
