// ============================================================================
// Signed-payload contract — SERVER side.
//
// This is one half of the device-signing contract. The other half is
// SnitchV1/frontend/src/services/signedPayloadContract.js (client). The two
// files MUST stay byte-identical in behavior: the client signs
// canonicalize(buildSignedFinalizePayload(inputs)) and the server verifies
// canonicalizePayload(buildMobileSignedFinalizePayload(parsedBody.signed_payload)).
// If they drift, every device signature fails verification with no loud error.
//
// server/test-signed-payload-contract.mjs byte-compares both halves over
// fixtures (new-client, null-valued, and old-client key shapes) and runs in CI.
// Do not change anything here without updating the client half and the test.
// ============================================================================

export const SIGNED_PAYLOAD_CONTRACT_VERSION = 2;

// Stable stringify used for signing: object keys sorted recursively,
// JSON.stringify for primitives. Values are signed as strings client-side to
// avoid float→string drift between JS engines.
export const canonicalizePayload = (value) => {
    if (Array.isArray(value)) {
        return `[${value.map((item) => canonicalizePayload(item)).join(',')}]`;
    }

    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalizePayload(value[key])}`).join(',')}}`;
    }

    return JSON.stringify(value);
};

export const buildSignedSessionPayload = (payload) => ({
    captureSessionId: payload.captureSessionId,
    installId: payload.installId,
    localTime: payload.localTime,
    measuredOffsetMs: payload.measuredOffsetMs,
    geolocation: payload.geolocation,
    deviceSnapshot: payload.deviceSnapshot
});

export const buildMobileSignedFinalizePayload = (payload) => {
    const canonical = {
        installId: payload.installId ?? null,
        deviceKeyId: payload.deviceKeyId ?? null,
        sessionId: payload.sessionId ?? null,
        sessionNonce: payload.sessionNonce ?? null,
        mediaSha256: payload.mediaSha256 ?? null,
        localStartTime: payload.localStartTime ?? null,
        localEndTime: payload.localEndTime ?? null,
        durationSeconds: payload.durationSeconds ?? null,
        startLat: payload.startLat ?? null,
        startLng: payload.startLng ?? null,
        endLat: payload.endLat ?? null,
        endLng: payload.endLng ?? null,
    };
    // Newer signed fields: include ONLY when the client actually sent the key,
    // so signatures from older clients (which never had these keys) still verify
    // under the sorted-key canonicalization. New clients always send all three
    // keys (possibly null), so signature verification and the downstream track,
    // venue, and presentation checks remain enforced. This keeps the server
    // backward-compatible across a staggered mobile rollout.
    if ('gpsTrackSha256' in payload) canonical.gpsTrackSha256 = payload.gpsTrackSha256 ?? null;
    if ('selectedVenuePlaceProviderId' in payload) canonical.selectedVenuePlaceProviderId = payload.selectedVenuePlaceProviderId ?? null;
    if ('captureMode' in payload) canonical.captureMode = payload.captureMode ?? null;
    if ('venuePhotoSha256' in payload) canonical.venuePhotoSha256 = payload.venuePhotoSha256 ?? null;
    // Guided multi-slot venue photos (storefront/signage/menu/interior).
    // Supersedes venuePhotoSha256 (kept above as a deprecated single-photo
    // alias for old clients); array is handled natively by canonicalizePayload's
    // recursive case, so each {role, sha256} entry is tamper-evident the same
    // way the top-level object's keys are.
    if ('venuePhotoManifest' in payload) canonical.venuePhotoManifest = payload.venuePhotoManifest ?? null;
    if ('evidenceContractVersion' in payload) canonical.evidenceContractVersion = payload.evidenceContractVersion ?? null;
    if ('signedPayloadContractVersion' in payload) canonical.signedPayloadContractVersion = payload.signedPayloadContractVersion ?? null;
    if ('canonicalizationVersion' in payload) canonical.canonicalizationVersion = payload.canonicalizationVersion ?? null;
    if ('submissionId' in payload) canonical.submissionId = payload.submissionId ?? null;
    return canonical;
};
