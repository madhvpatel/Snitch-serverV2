// Contract test for the device-signing payload.
//
// The signed-payload builder exists in two halves that must stay behaviorally
// byte-identical:
//   - client: snitch_app_android/src/services/signedPayloadContract.js
//   - server: server/signedPayloadContract.js
//
// A device signs canonicalize(buildSignedFinalizePayload(inputs)); the server
// verifies over canonicalizePayload(buildMobileSignedFinalizePayload(body)),
// where `body` is the client's signed object after a JSON round-trip. This
// test fails if any of that composition drifts — including the old-client
// backward-compat rule (conditional gpsTrackSha256 / selectedVenuePlaceProviderId / captureMode
// keys) and the actual ECDSA P-256 verify the server performs.
//
// Run: node server/test-signed-payload-contract.mjs

import assert from 'assert/strict';
import crypto from 'crypto';

import {
    canonicalizePayload,
    buildMobileSignedFinalizePayload,
    SIGNED_PAYLOAD_CONTRACT_VERSION as SERVER_VERSION,
} from './signedPayloadContract.js';
import {
    canonicalize,
    buildSignedFinalizePayload,
    SIGNED_PAYLOAD_CONTRACT_VERSION as CLIENT_VERSION,
} from '../snitch_app_android/src/services/signedPayloadContract.js';

const jsonRoundTrip = (value) => JSON.parse(JSON.stringify(value));

const failures = [];
const check = (name, fn) => {
    try {
        fn();
        console.log(`  ok  ${name}`);
    } catch (error) {
        failures.push({ name, error });
        console.error(`FAIL  ${name}\n      ${error.message}`);
    }
};

// ─── Fixtures ───

const fullInputs = {
    installId: '0b6f8a7e-1111-4222-8333-944445555666',
    deviceKeyId: 'dk_7f8e9d0c-aaaa-bbbb-cccc-ddddeeeeffff',
    sessionId: 'sess_12345',
    sessionNonce: 'a1b2c3d4e5f60718',
    mediaSha256: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
    localStartTime: '2026-07-06T10:15:30.000Z',
    localEndTime: '2026-07-06T10:15:50.000Z',
    durationSeconds: '20',
    startLat: '19.0759837',
    startLng: '72.8776559',
    endLat: '19.0759911',
    endLng: '72.8776601',
    gpsTrackSha256: 'c0ffee254729296a45a3885639ac7e10f9d54979c48bcf360a4b65a4a2e0f9e5',
    selectedVenuePlaceProviderId: 'fsq_4bf58dd8d48988d1e0931735',
    captureMode: 'discreet',
    venuePhotoSha256: 'ba5eba11c5a4a4b8a7f2e0c1d3b6f9a8e7d6c5b4a3928170615243546576889',
    venuePhotoManifest: [
        { role: 'storefront', sha256: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa' },
        { role: 'signage', sha256: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
    ],
    evidenceContractVersion: 'evidence-contract-v2',
    signedPayloadContractVersion: 2,
    canonicalizationVersion: 'sorted-json-v1',
    submissionId: 'submission_12345',
};

const sparseInputs = {
    installId: fullInputs.installId,
    deviceKeyId: fullInputs.deviceKeyId,
    sessionId: fullInputs.sessionId,
    sessionNonce: fullInputs.sessionNonce,
    mediaSha256: fullInputs.mediaSha256,
    localStartTime: fullInputs.localStartTime,
    localEndTime: fullInputs.localEndTime,
    durationSeconds: fullInputs.durationSeconds,
    // GPS missing (empty-string route params), no track hash, no committed venue
    startLat: '',
    startLng: '',
    endLat: '',
    endLng: '',
    gpsTrackSha256: null,
    selectedVenuePlaceProviderId: '',
    captureMode: 'standard',
};

// What a pre-gpsTrack client signs: same fields, WITHOUT the newer additive keys.
const oldClientSigned = (() => {
    const { gpsTrackSha256, selectedVenuePlaceProviderId, captureMode, venuePhotoSha256, venuePhotoManifest, ...rest } = buildSignedFinalizePayload(fullInputs);
    return rest;
})();

// ─── 1. Canonicalization algorithms are byte-identical ───

const nastyValues = [
    fullInputs,
    { b: 1, a: [{ z: null, y: 'ü✓' }, 'x"quote"', 3.14], 'k"ey': { nested: { deep: true } } },
    ['a', null, { '': 'empty-key' }],
    null,
    'plain',
    42,
];
check('canonicalize (client) === canonicalizePayload (server) on nested fixtures', () => {
    for (const value of nastyValues) {
        assert.equal(canonicalize(value), canonicalizePayload(value));
    }
});

// ─── 2. New-client payload survives the full sign→transport→verify composition ───

check('new client, all fields: signed bytes === server-rebuilt bytes', () => {
    const signed = buildSignedFinalizePayload(fullInputs);
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
    assert.equal(canonicalize(signed), canonicalizePayload(rebuilt));
});

check('new client, sparse/null fields: signed bytes === server-rebuilt bytes', () => {
    const signed = buildSignedFinalizePayload(sparseInputs);
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
    assert.equal(canonicalize(signed), canonicalizePayload(rebuilt));
    // Empty-string coordinates must sign as null (route-param semantics).
    assert.equal(signed.startLat, null);
    assert.equal(signed.selectedVenuePlaceProviderId, null);
});

// ─── 3. Old-client backward compatibility (conditional keys) ───

check('old client (no additive signed fields) still verifies', () => {
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(oldClientSigned));
    assert.equal(canonicalizePayload(oldClientSigned), canonicalizePayload(rebuilt));
    assert.ok(!('gpsTrackSha256' in rebuilt), 'server must not inject gpsTrackSha256 for old clients');
    assert.ok(!('selectedVenuePlaceProviderId' in rebuilt), 'server must not inject venue commitment for old clients');
    assert.ok(!('captureMode' in rebuilt), 'server must not inject capture mode for old clients');
    assert.ok(!('venuePhotoSha256' in rebuilt), 'server must not inject venuePhotoSha256 for old clients');
    assert.ok(!('venuePhotoManifest' in rebuilt), 'server must not inject venuePhotoManifest for old clients');
});

check('new client always includes all newer keys (server-side checks stay enforced)', () => {
    const signed = buildSignedFinalizePayload(sparseInputs);
    assert.ok('gpsTrackSha256' in signed);
    assert.ok('selectedVenuePlaceProviderId' in signed);
    assert.ok('captureMode' in signed);
    assert.ok('venuePhotoSha256' in signed);
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
    assert.ok('gpsTrackSha256' in rebuilt);
    assert.ok('selectedVenuePlaceProviderId' in rebuilt);
    assert.ok('captureMode' in rebuilt);
    assert.ok('venuePhotoSha256' in rebuilt);
});

check('guided multi-slot manifest: array survives sign->transport->verify, matches byte-for-byte', () => {
    const signed = buildSignedFinalizePayload(fullInputs);
    assert.ok(Array.isArray(signed.venuePhotoManifest) && signed.venuePhotoManifest.length === 2);
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
    assert.deepEqual(rebuilt.venuePhotoManifest, fullInputs.venuePhotoManifest);
    assert.equal(canonicalize(signed), canonicalizePayload(rebuilt));
});

check('venuePhotoManifest omitted entirely (sparseInputs never sets it) does not appear for either side', () => {
    const signed = buildSignedFinalizePayload(sparseInputs);
    assert.ok(!('venuePhotoManifest' in signed), 'manifest must stay genuinely optional, unlike gpsTrackSha256/captureMode/venuePhotoSha256');
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
    assert.ok(!('venuePhotoManifest' in rebuilt));
});

// ─── 4. Injected extras must NOT enter the canonical form ───

check('server builder drops keys outside the contract', () => {
    const tampered = { ...buildSignedFinalizePayload(fullInputs), abuseScore: 0, admin: true };
    const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(tampered));
    assert.ok(!('abuseScore' in rebuilt) && !('admin' in rebuilt));
    assert.equal(
        canonicalizePayload(rebuilt),
        canonicalize(buildSignedFinalizePayload(fullInputs)),
    );
});

// ─── 5. Real ECDSA P-256 round trip, exactly as device + server do it ───

const verifyLikeServer = async ({ publicKey, payload, signature }) => {
    const importedKey = await crypto.webcrypto.subtle.importKey(
        'spki', Buffer.from(publicKey, 'base64'),
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'],
    );
    return crypto.webcrypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        importedKey,
        Buffer.from(signature, 'base64'),
        new TextEncoder().encode(canonicalizePayload(payload)),
    );
};

const run = async () => {
    const keys = await crypto.webcrypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'],
    );
    const publicKey = Buffer.from(await crypto.webcrypto.subtle.exportKey('spki', keys.publicKey)).toString('base64');
    const signOverClientBytes = async (signed) => Buffer.from(await crypto.webcrypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        keys.privateKey,
        new TextEncoder().encode(canonicalize(signed)),
    )).toString('base64');

    for (const [name, signed] of [
        ['full', buildSignedFinalizePayload(fullInputs)],
        ['sparse', buildSignedFinalizePayload(sparseInputs)],
        ['old-client', oldClientSigned],
    ]) {
        const signature = await signOverClientBytes(signed);
        const rebuilt = buildMobileSignedFinalizePayload(jsonRoundTrip(signed));
        const valid = await verifyLikeServer({ publicKey, payload: rebuilt, signature });
        check(`ECDSA end-to-end (${name} payload): signature over client bytes verifies over server rebuild`, () => {
            assert.equal(valid, true);
        });
    }

    check('contract versions match', () => {
        assert.equal(CLIENT_VERSION, SERVER_VERSION);
    });

    if (failures.length) {
        console.error(`\n${failures.length} contract check(s) FAILED — client/server signing halves have drifted.`);
        process.exit(1);
    }
    console.log('\nSigned-payload contract intact.');
};

await run();
