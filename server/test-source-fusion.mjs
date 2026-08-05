import assert from 'node:assert/strict';

import { fuseMachineSourceAssessment } from './audio/sourceFusion.js';

const audioOnly = fuseMachineSourceAssessment({ sourceClass: 'likely_pa_system' });
assert.equal(audioOnly.acousticEmitter, 'pa_system');
assert.equal(audioOnly.contentOrigin, 'inconclusive');
assert.equal(audioOnly.abstained, true);

const recordedMaster = fuseMachineSourceAssessment({
    sourceClass: 'likely_small_speaker',
    recordedMasterEvidence: {
        matchEstablished: true,
        provider: 'test-provider',
        isrc: 'TEST00000001',
    },
});
assert.equal(recordedMaster.acousticEmitter, 'small_speaker');
assert.equal(recordedMaster.contentOrigin, 'recorded_music');
assert.equal(recordedMaster.recordedMasterEvidenceUsedForEmitter, false);
assert.equal(recordedMaster.abstained, false);

const incompleteIdentity = fuseMachineSourceAssessment({
    sourceClass: 'likely_pa_system',
    recordedMasterEvidence: { matchEstablished: true, provider: 'test-provider' },
});
assert.equal(incompleteIdentity.contentOrigin, 'inconclusive');

const liveVisual = fuseMachineSourceAssessment({
    sourceClass: 'likely_pa_system',
    visualEvidence: { livePerformer: true },
});
assert.equal(liveVisual.acousticEmitter, 'live_performer');
assert.equal(liveVisual.contentOrigin, 'live_performance');

const tvVisual = fuseMachineSourceAssessment({
    sourceClass: 'likely_pa_system',
    visualEvidence: { television: true },
});
assert.equal(tvVisual.acousticEmitter, 'television');
assert.equal(tvVisual.contentOrigin, 'television_broadcast');

console.log('PASS source evidence fusion');
