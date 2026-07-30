import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import {
    CANONICALIZATION_VERSION,
    EVIDENCE_CONTRACT,
    assertCaptureSessionUsable,
    assertMinimumEvidenceContract,
    assertReceivedMediaHash,
    evaluateEvidenceStrength,
    reconcileSignedPayload,
    validateNewSubmissionContract,
} from './evidence/contract.js';
import { ASSERTION_PROVENANCE, buildReportAssertionProvenance } from './evidence/provenance.js';

const mediaSha256 = crypto.createHash('sha256').update('capture').digest('hex');
const now = new Date('2026-07-30T10:00:00.000Z');
const session = {
    id: 'session-1', install_id: 'install-1', session_nonce: 'nonce-1', status: 'submission_created',
    expires_at: '2026-07-30T10:10:00.000Z', consumed_at: null, finalized_submission_id: null,
};
const install = { install_id: 'install-1', device_key_id: 'device-key-1', attestation: null };
const submission = {
    id: 'submission-1', capture_session_id: session.id, install_id: install.install_id,
    evidence_contract_version: EVIDENCE_CONTRACT.V2,
    signed_payload_contract_version: 2,
    media_sha256: mediaSha256, server_media_sha256: mediaSha256,
    local_start_time: '2026-07-30T10:00:01.000Z', local_end_time: '2026-07-30T10:00:19.000Z',
    duration_seconds: 18, capture_mode: 'standard', venue_photo_sha256: null,
    geolocation_start_raw: { lat: 19.076, lng: 72.8777 },
    geolocation_end_raw: { lat: 19.0761, lng: 72.8778 },
    selected_venue_context: { place_provider_id: 'venue-1' },
    ingestion_verified_at: '2026-07-30T10:00:30.000Z', has_valid_signature: true,
    trusted_timestamp_status: 'not_present',
};
const asset = { id: 'asset-1', sha256: mediaSha256 };
const signed = {
    evidenceContractVersion: EVIDENCE_CONTRACT.V2,
    signedPayloadContractVersion: 2,
    canonicalizationVersion: CANONICALIZATION_VERSION,
    submissionId: submission.id,
    installId: install.install_id,
    deviceKeyId: install.device_key_id,
    sessionId: session.id,
    sessionNonce: session.session_nonce,
    mediaSha256,
    localStartTime: submission.local_start_time,
    localEndTime: submission.local_end_time,
    durationSeconds: '18',
    startLat: '19.076', startLng: '72.8777', endLat: '19.0761', endLng: '72.8778',
    gpsTrackSha256: 'b'.repeat(64),
    selectedVenuePlaceProviderId: 'venue-1',
    captureMode: 'standard',
    venuePhotoSha256: null,
};

assert.deepEqual(validateNewSubmissionContract({
    evidence_contract_version: EVIDENCE_CONTRACT.V2,
    signed_payload_contract_version: 2,
    media_hash: mediaSha256,
}), {
    evidenceContractVersion: EVIDENCE_CONTRACT.V2,
    signedPayloadContractVersion: 2,
    mediaSha256,
    canonicalizationVersion: CANONICALIZATION_VERSION,
});
assert.throws(() => validateNewSubmissionContract({ media_hash: 'bad' }), { code: 'invalid_media_hash' });
assert.throws(() => validateNewSubmissionContract({
    evidence_contract_version: EVIDENCE_CONTRACT.V2, signed_payload_contract_version: 1, media_hash: mediaSha256,
}), { code: 'evidence_contract_upgrade_required' });
assert.equal(assertMinimumEvidenceContract(EVIDENCE_CONTRACT.V2, EVIDENCE_CONTRACT.V2), true);
assert.throws(
    () => assertMinimumEvidenceContract(EVIDENCE_CONTRACT.LEGACY_V1, EVIDENCE_CONTRACT.V2),
    { code: 'evidence_contract_upgrade_required' },
);
assert.throws(
    () => assertMinimumEvidenceContract(EVIDENCE_CONTRACT.V2, 'evidence-contract-v99'),
    { code: 'invalid_minimum_evidence_contract' },
);

assert.equal(reconcileSignedPayload({ signedPayload: signed, submission, session, install, asset }), true);
for (const [field, value, code] of [
    ['submissionId', 'other', 'signed_submission_mismatch'],
    ['sessionNonce', 'replay', 'session_nonce_mismatch'],
    ['deviceKeyId', 'other', 'signed_device_key_mismatch'],
    ['mediaSha256', '0'.repeat(64), 'signed_media_hash_mismatch'],
    ['localEndTime', '2026-07-30T10:00:20.000Z', 'signed_end_time_mismatch'],
    ['durationSeconds', '17', 'signed_duration_mismatch'],
    ['startLat', '20', 'signed_start_lat_mismatch'],
    ['captureMode', 'discreet', 'signed_capture_mode_mismatch'],
    ['selectedVenuePlaceProviderId', 'venue-2', 'signed_venue_mismatch'],
]) {
    assert.throws(
        () => reconcileSignedPayload({ signedPayload: { ...signed, [field]: value }, submission, session, install, asset }),
        { code },
        field,
    );
}

assert.equal(assertCaptureSessionUsable(session, { now, expectedStatus: 'submission_created', installId: 'install-1' }), true);
assert.throws(() => assertCaptureSessionUsable({ ...session, consumed_at: now.toISOString() }, { now }), { code: 'session_replay' });
assert.throws(() => assertCaptureSessionUsable({ ...session, expires_at: now.toISOString() }, { now }), { code: 'session_expired' });
assert.throws(() => assertCaptureSessionUsable(session, { now, installId: 'other' }), { code: 'session_install_mismatch' });
assert.equal(assertReceivedMediaHash(mediaSha256, mediaSha256), true);
assert.throws(() => assertReceivedMediaHash(mediaSha256, 'f'.repeat(64)), { code: 'hash_mismatch' });

const strength = evaluateEvidenceStrength({ submission, signedPayload: signed, install });
assert.equal(strength.grade, 'software_key_signed_with_context');
assert.ok(strength.limitations.includes('hardware_attestation_not_verified'));
assert.ok(strength.limitations.includes('trusted_timestamp_not_present'));
assert.equal(strength.legalAdmissibilityClaimed, false);
const unverifiedStrength = evaluateEvidenceStrength({ submission: {}, signedPayload: {}, install: {} });
assert.equal(unverifiedStrength.grade, 'legacy_unassessed');
assert.ok(unverifiedStrength.limitations.includes('server_received_bytes_not_verified'));
const legacyStrength = evaluateEvidenceStrength({
    submission: { ...submission, evidence_contract_version: EVIDENCE_CONTRACT.LEGACY_V1, signed_payload_contract_version: 1 },
    signedPayload: signed,
    install,
});
assert.equal(legacyStrength.grade, 'software_key_signed');
assert.ok(legacyStrength.limitations.includes('legacy_evidence_contract_not_submission_bound'));

const unresolvedProvenance = buildReportAssertionProvenance({});
assert.equal(unresolvedProvenance.capture_integrity, ASSERTION_PROVENANCE.UNRESOLVED);
assert.equal(unresolvedProvenance.capture_signature, ASSERTION_PROVENANCE.UNRESOLVED);
const verifiedProvenance = buildReportAssertionProvenance({}, {}, { submission: {
    server_media_sha256: mediaSha256,
    ingestion_verified_at: submission.ingestion_verified_at,
    has_valid_signature: true,
    gps_track_signed: true,
} });
assert.equal(verifiedProvenance.capture_integrity, ASSERTION_PROVENANCE.SERVER_DERIVED);
assert.equal(verifiedProvenance.capture_signature, ASSERTION_PROVENANCE.DEVICE_SIGNED);
assert.equal(verifiedProvenance.geolocation, ASSERTION_PROVENANCE.DEVICE_SIGNED);

console.log('evidence contract, replay, expiry and signed-field boundaries: PASS');
