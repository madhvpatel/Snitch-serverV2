import assert from 'node:assert/strict';
import {
    evaluateBlindVenueCohort,
    rankBlindVenueCandidates,
} from './venue/blindRanking.js';
import { validateGroundTruthManifest } from './fixtures/groundTruth.js';
import { upsertVenueFingerprint } from './venueFingerprints.js';

const capture = { lat: 19.0707, lng: 72.8397, accuracyMeters: 20 };
const candidate = (id, name, lat, lng, extra = {}) => ({ id, placeProviderId: id, name, lat, lng, ...extra });

const supported = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('place-twister', 'Twister Lounge', 19.07072, 72.83972),
        candidate('place-far', 'Far Away Club', 19.073, 72.842),
    ],
    blindSignageText: '',
});
assert.equal(supported.recommendation, 'recommend_candidate');
assert.equal(supported.recommendedCandidate.id, 'place-twister');
assert.equal(supported.policy, 'recommend_only_never_autocorrect');

const adjacent = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('place-a', 'Alpha Club', 19.07071, 72.83971),
        candidate('place-b', 'Beta Club', 19.07078, 72.83976),
    ],
});
assert.equal(adjacent.recommendation, 'abstain');
assert.equal(adjacent.abstentionReason, 'adjacent_venue_ambiguity');
assert.equal(adjacent.adjacentAmbiguity, true);

const sameNameWrongNeighborhood = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('twister-khar', 'Twister', 19.07071, 72.83971, { neighborhood: 'Khar' }),
        candidate('twister-juhu', 'Twister', 19.0983, 72.8274, { neighborhood: 'Juhu' }),
    ],
    blindSignageText: 'TWISTER',
});
assert.equal(sameNameWrongNeighborhood.recommendedCandidate.id, 'twister-khar');
assert.ok(sameNameWrongNeighborhood.rankedCandidates
    .find((entry) => entry.id === 'twister-juhu').conflicts.includes('same_name_wrong_neighborhood'));

const signage = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('blue-frog', 'Blue Frog', 19.07072, 72.83972),
        candidate('red-room', 'Red Room', 19.07074, 72.83974),
    ],
    blindSignageText: 'Tonight at BLUE FROG',
});
assert.equal(signage.recommendation, 'recommend_candidate');
assert.equal(signage.recommendedCandidate.id, 'blue-frog');
assert.equal(signage.adjacentAmbiguity, true);
assert.ok(signage.rankedCandidates[0].signals.some((signal) => signal.signal === 'blind_signage'));

const bssid = 'aa:bb:cc:dd:ee:ff';
const registry = [];
upsertVenueFingerprint(registry, {
    placeProviderId: 'place-a', venueName: 'Alpha Club', bssid,
    caseId: 'history-1', installId: 'independent-install-1',
});
const singleHistory = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('place-a', 'Alpha Club', 19.07071, 72.83971),
        candidate('place-b', 'Beta Club', 19.07078, 72.83976),
    ],
    wifi: { bssid },
    fingerprintRegistry: registry,
    caseId: 'current-case',
    installId: 'current-install',
});
assert.equal(singleHistory.recommendation, 'abstain', 'one historical install must not identify a venue');

upsertVenueFingerprint(registry, {
    placeProviderId: 'place-a', venueName: 'Alpha Club', bssid,
    caseId: 'history-2', installId: 'independent-install-2',
});
const independentHistory = rankBlindVenueCandidates({
    capture,
    candidates: [
        candidate('place-a', 'Alpha Club', 19.07071, 72.83971),
        candidate('place-b', 'Beta Club', 19.07078, 72.83976),
    ],
    wifi: { bssid },
    fingerprintRegistry: registry,
    caseId: 'current-case',
    installId: 'current-install',
});
assert.equal(independentHistory.recommendation, 'recommend_candidate');
assert.equal(independentHistory.recommendedCandidate.id, 'place-a');
assert.ok(independentHistory.rankedCandidates[0].signals
    .some((signal) => signal.signal === 'trusted_bssid_history' && signal.corroboratingIndependentInstalls === 2));

assert.throws(() => rankBlindVenueCandidates({
    capture,
    expectedVenue: 'Twister',
    candidates: [candidate('place-a', 'Twister', 19.07071, 72.83971)],
}), /rejects circular input field/);
assert.throws(() => rankBlindVenueCandidates({
    capture,
    candidates: [{ ...candidate('place-a', 'Twister', 19.07071, 72.83971), isSelectedVenue: true }],
}), /rejects circular input field/);

const validatedTruth = validateGroundTruthManifest({
    schema_version: 'fixture-ground-truth-v1',
    manifest_id: 'synthetic-blind-venue-test',
    revision: 1,
    created_at: '2026-08-02T00:00:00.000Z',
    providers_under_test: ['snitch'],
    labels: [{
        fixture_id: 'blue-frog-fixture',
        dimensions: {
            venue: {
                status: 'verified',
                evaluation_mode: 'blind',
                withheld_inputs: ['venue_name', 'venue_address', 'place_provider_id'],
                value: { venue_id: 'blue-frog', venue_name: 'Blue Frog' },
                provenance: {
                    labeler_id: 'independent-reviewer-1',
                    labeler_role: 'independent-human-reviewer',
                    method: 'human_review_with_external_reference',
                    confidence: 'high',
                    labelled_at: '2026-08-02T00:00:00.000Z',
                    evidence_refs: ['review-ledger://blue-frog'],
                    system_outputs_used: [],
                    independent_from_system_under_test: true,
                },
            },
        },
    }],
});
const truth = validatedTruth.byFixture.get('blue-frog-fixture').dimensions.venue;
const evaluation = evaluateBlindVenueCohort([
    {
        id: 'measured-correct',
        truth,
        candidateSourceIndependent: true,
        cueCollectionBlind: true,
        resolverInput: {
            capture,
            candidates: [
                candidate('blue-frog', 'Blue Frog', 19.07072, 72.83972),
                candidate('red-room', 'Red Room', 19.07074, 72.83974),
            ],
            blindSignageText: 'BLUE FROG',
        },
    },
    {
        id: 'unmeasured-missing-cues',
        truth,
        candidateSourceIndependent: false,
        cueCollectionBlind: false,
        resolverInput: null,
    },
    {
        id: 'unmeasured-weak-truth',
        truth: { ...truth, status: 'provisional', eligible_for_scoring: false },
        candidateSourceIndependent: true,
        cueCollectionBlind: true,
        resolverInput: { capture, candidates: [candidate('blue-frog', 'Blue Frog', 19.07072, 72.83972)] },
    },
]);
assert.equal(evaluation.caseCount, 3);
assert.equal(evaluation.measuredCount, 1);
assert.equal(evaluation.unmeasuredCount, 2);
assert.equal(evaluation.correct, 1);
assert.equal(evaluation.wrong, 0);
assert.equal(evaluation.recommendationPrecision, 1);

const legacySidecarEvaluation = evaluateBlindVenueCohort([{
    id: 'legacy-sidecar-must-not-score',
    truth: {
        name: 'Blue Frog',
        quality: 'exact',
        confidence: 'high',
        provenanceKind: 'manual_multi_source',
        evidence: ['gps_exif', 'visible_sign'],
    },
    candidateSourceIndependent: true,
    cueCollectionBlind: true,
    resolverInput: {
        capture,
        candidates: [candidate('blue-frog', 'Blue Frog', 19.07072, 72.83972)],
    },
}]);
assert.equal(legacySidecarEvaluation.measuredCount, 0);
assert.equal(legacySidecarEvaluation.unmeasuredCount, 1);
assert.equal(legacySidecarEvaluation.results[0].reason, 'canonical_venue_truth_missing');

process.stdout.write('blind venue ranking tests: PASS\n');
