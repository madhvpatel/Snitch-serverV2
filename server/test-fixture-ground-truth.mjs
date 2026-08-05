import assert from 'node:assert/strict';

import {
    buildGroundTruthSnapshot,
    groundTruthManifestSha256,
    parseTruthDimensions,
    requireScorableTruth,
    shouldWithholdVenueInputs,
    truthForCase,
    validateGroundTruthManifest,
} from './fixtures/groundTruth.js';

const provenance = (overrides = {}) => ({
    labeler_id: 'reviewer-001',
    labeler_role: 'independent-human-reviewer',
    method: 'human_review_with_external_reference',
    confidence: 'high',
    labelled_at: '2026-08-02T00:00:00.000Z',
    evidence_refs: ['review-ledger://example/1'],
    system_outputs_used: [],
    independent_from_system_under_test: true,
    ...overrides,
});

const manifest = {
    schema_version: 'fixture-ground-truth-v1',
    manifest_id: 'synthetic-contract-test',
    revision: 1,
    created_at: '2026-08-02T00:00:00.000Z',
    providers_under_test: ['snitch', 'acrcloud'],
    labels: [
        {
            fixture_id: 'source-only',
            dimensions: {
                acoustic_emitter: {
                    status: 'verified',
                    value: { acoustic_emitter: 'pa_system' },
                    provenance: provenance(),
                },
                content_origin: {
                    status: 'verified',
                    value: { content_origin: 'recorded_music' },
                    provenance: provenance(),
                },
            },
        },
        {
            fixture_id: 'venue-only',
            dimensions: {
                venue: {
                    status: 'verified',
                    evaluation_mode: 'blind',
                    withheld_inputs: ['venue_name', 'venue_address', 'place_provider_id'],
                    value: { venue_id: 'venue-001', venue_name: 'Example Venue' },
                    provenance: provenance({ evidence_refs: ['receipt://example/venue-001'] }),
                },
            },
        },
    ],
};

const validated = validateGroundTruthManifest(manifest);
assert.deepEqual(parseTruthDimensions('identity,venue,venue'), ['identity', 'venue']);

// Source evaluation is deliberately independent of track identity.
assert.deepEqual(
    requireScorableTruth({
        validatedManifest: validated,
        fixtureIds: ['source-only'],
        dimensions: ['acoustic_emitter', 'content_origin'],
    }),
    ['acoustic_emitter', 'content_origin'],
);

// Blind venue evaluation is deliberately independent of track/source truth.
assert.deepEqual(
    requireScorableTruth({ validatedManifest: validated, fixtureIds: ['venue-only'], dimensions: ['venue'] }),
    ['venue'],
);

const bytes = Buffer.from(JSON.stringify(manifest));
const snapshot = buildGroundTruthSnapshot({
    validatedManifest: validated,
    manifestSha256: groundTruthManifestSha256(bytes),
    fixtureIds: ['source-only', 'venue-only'],
    dimensions: ['acoustic_emitter', 'content_origin', 'venue'],
    capturedAt: '2026-08-02T01:00:00.000Z',
});
assert.equal(truthForCase(snapshot, 'source-only', 'identity'), null);
assert.equal(truthForCase(snapshot, 'source-only', 'acoustic_emitter').value.acoustic_emitter, 'pa_system');
assert.equal(shouldWithholdVenueInputs(snapshot, 'venue-only'), true);
assert.equal(snapshot.manifest_sha256, groundTruthManifestSha256(bytes));

const circularIdentity = structuredClone(manifest);
circularIdentity.labels.push({
    fixture_id: 'circular-identity',
    dimensions: {
        identity: {
            status: 'verified',
            value: {
                music_status: 'identified',
                track: { title: 'Example', artist: 'Example', isrc: 'XXAAA0000001' },
            },
            provenance: provenance({ system_outputs_used: ['acrcloud'] }),
        },
    },
});
assert.throws(
    () => validateGroundTruthManifest(circularIdentity),
    /not independent of the system\/provider under test/,
);

assert.throws(
    () => requireScorableTruth({
        validatedManifest: validated,
        fixtureIds: ['source-only'],
        dimensions: ['identity'],
    }),
    /source-only:identity/,
);

const leakedVenue = structuredClone(manifest);
leakedVenue.labels[1].dimensions.venue.withheld_inputs = ['venue_name'];
assert.throws(() => validateGroundTruthManifest(leakedVenue), /venue_address, place_provider_id/);

console.log('fixture ground-truth contract: PASS');

