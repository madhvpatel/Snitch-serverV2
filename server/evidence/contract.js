import crypto from 'node:crypto';

export const EVIDENCE_CONTRACT = Object.freeze({
    LEGACY_V1: 'evidence-contract-v1',
    V2: 'evidence-contract-v2',
});
const EVIDENCE_CONTRACT_RANK = Object.freeze({
    [EVIDENCE_CONTRACT.LEGACY_V1]: 1,
    [EVIDENCE_CONTRACT.V2]: 2,
});
export const CANONICALIZATION_VERSION = 'sorted-json-v1';
export const EVIDENCE_STRENGTH_VERSION = 'evidence-strength-v1';
export const SIGNATURE_ALGORITHM = 'ECDSA-P256-SHA256';
export const SHA256_HEX = /^[0-9a-f]{64}$/;

export class EvidenceContractError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'EvidenceContractError';
        this.code = code;
    }
}

export const normalizeSha256 = (value) => {
    const normalized = String(value || '').trim().toLowerCase();
    return SHA256_HEX.test(normalized) ? normalized : null;
};

export const resolveEvidenceContract = (body = {}) => {
    const requested = body.evidence_contract_version ?? body.evidenceContractVersion ?? null;
    if (requested == null || requested === '') return EVIDENCE_CONTRACT.LEGACY_V1;
    if (!Object.values(EVIDENCE_CONTRACT).includes(requested)) {
        throw new EvidenceContractError('unsupported_evidence_contract', `Unsupported evidence contract: ${requested}`);
    }
    return requested;
};

export const assertMinimumEvidenceContract = (
    actual,
    minimum = EVIDENCE_CONTRACT.LEGACY_V1,
) => {
    if (!(minimum in EVIDENCE_CONTRACT_RANK)) {
        throw new EvidenceContractError(
            'invalid_minimum_evidence_contract',
            `Server minimum evidence contract is invalid: ${minimum}`,
        );
    }
    if (!(actual in EVIDENCE_CONTRACT_RANK) || EVIDENCE_CONTRACT_RANK[actual] < EVIDENCE_CONTRACT_RANK[minimum]) {
        throw new EvidenceContractError(
            'evidence_contract_upgrade_required',
            `Client evidence contract ${actual || 'missing'} is below the required ${minimum}`,
        );
    }
    return true;
};

export const validateNewSubmissionContract = (body = {}) => {
    const evidenceContractVersion = resolveEvidenceContract(body);
    const mediaSha256 = normalizeSha256(body.media_hash ?? body.mediaHash);
    if (!mediaSha256) {
        throw new EvidenceContractError('invalid_media_hash', 'A lowercase 64-character SHA-256 media commitment is required');
    }
    const signedPayloadContractVersion = Number(
        body.signed_payload_contract_version ?? body.signedPayloadContractVersion
        ?? (evidenceContractVersion === EVIDENCE_CONTRACT.V2 ? 2 : 1),
    );
    if (evidenceContractVersion === EVIDENCE_CONTRACT.V2 && signedPayloadContractVersion < 2) {
        throw new EvidenceContractError('evidence_contract_upgrade_required', 'evidence-contract-v2 requires signed payload contract version 2');
    }
    return {
        evidenceContractVersion,
        signedPayloadContractVersion,
        mediaSha256,
        canonicalizationVersion: CANONICALIZATION_VERSION,
    };
};

export const assertCaptureSessionUsable = (session, {
    now = new Date(),
    expectedStatus,
    installId = null,
    allowConsumed = false,
} = {}) => {
    if (!session) throw new EvidenceContractError('session_not_found', 'Capture session is unavailable');
    if (installId && session.install_id !== installId) {
        throw new EvidenceContractError('session_install_mismatch', 'Capture session is not bound to this install');
    }
    if (!allowConsumed && (session.consumed_at || session.finalized_submission_id)) {
        throw new EvidenceContractError('session_replay', 'Capture session nonce has already been consumed');
    }
    if (expectedStatus && session.status !== expectedStatus) {
        throw new EvidenceContractError('session_state_invalid', `Capture session must be ${expectedStatus}`);
    }
    if (session.expires_at && now.getTime() >= new Date(session.expires_at).getTime()) {
        throw new EvidenceContractError('session_expired', 'Capture session has expired');
    }
    return true;
};

export const assertReceivedMediaHash = (committedSha256, receivedSha256) => {
    const committed = normalizeSha256(committedSha256);
    const received = normalizeSha256(receivedSha256);
    if (!committed || !received || committed !== received) {
        throw new EvidenceContractError('hash_mismatch', 'Received media bytes do not match the committed SHA-256');
    }
    return true;
};

const sameText = (actual, expected) => (actual ?? null) === (expected ?? null);
const sameNumber = (actual, expected) => {
    if (actual == null && expected == null) return true;
    const left = Number(actual);
    const right = Number(expected);
    return Number.isFinite(left) && Number.isFinite(right) && Math.abs(left - right) <= 1e-9;
};
const requireMatch = (condition, code, message) => {
    if (!condition) throw new EvidenceContractError(code, message);
};

export const reconcileSignedPayload = ({ signedPayload, submission, session, install, asset, venuePhotos = [] }) => {
    if (!signedPayload || typeof signedPayload !== 'object' || Array.isArray(signedPayload)) {
        throw new EvidenceContractError('invalid_signed_payload', 'Signed payload must be an object');
    }
    const contract = submission.evidence_contract_version || EVIDENCE_CONTRACT.LEGACY_V1;
    if (contract === EVIDENCE_CONTRACT.V2) {
        for (const key of [
            'evidenceContractVersion', 'signedPayloadContractVersion', 'canonicalizationVersion', 'submissionId',
            'gpsTrackSha256', 'selectedVenuePlaceProviderId', 'captureMode', 'venuePhotoSha256',
        ]) {
            requireMatch(Object.prototype.hasOwnProperty.call(signedPayload, key), 'signed_payload_field_missing', `Signed payload is missing ${key}`);
        }
        requireMatch(signedPayload.evidenceContractVersion === EVIDENCE_CONTRACT.V2,
            'evidence_contract_mismatch', 'Signed evidence contract does not match submission');
        requireMatch(Number(signedPayload.signedPayloadContractVersion) === 2,
            'signed_contract_version_mismatch', 'Signed payload contract version does not match submission');
        requireMatch(signedPayload.canonicalizationVersion === CANONICALIZATION_VERSION,
            'canonicalization_version_mismatch', 'Signed canonicalization version does not match submission');
        requireMatch(signedPayload.submissionId === submission.id,
            'signed_submission_mismatch', 'Signed submission ID does not match submission');
    }

    requireMatch(signedPayload.sessionId === submission.capture_session_id,
        'signed_session_mismatch', 'Signed session ID does not match submission');
    requireMatch(signedPayload.installId === submission.install_id,
        'signed_install_mismatch', 'Signed install ID does not match submission');
    requireMatch(signedPayload.sessionNonce === session.session_nonce,
        'session_nonce_mismatch', 'Capture session nonce mismatch');
    requireMatch(signedPayload.deviceKeyId === install.device_key_id,
        'signed_device_key_mismatch', 'Signed device key ID does not match enrolled install');
    requireMatch(normalizeSha256(signedPayload.mediaSha256) === submission.media_sha256,
        'signed_media_hash_mismatch', 'Signed media hash does not match submission commitment');
    requireMatch(asset?.sha256 === submission.media_sha256 && asset?.sha256 === submission.server_media_sha256,
        'server_media_hash_mismatch', 'Stored asset hash does not match the verified media commitment');
    requireMatch(sameText(signedPayload.localStartTime, submission.local_start_time),
        'signed_start_time_mismatch', 'Signed local start time does not match submission');
    requireMatch(sameText(signedPayload.localEndTime, submission.local_end_time),
        'signed_end_time_mismatch', 'Signed local end time does not match submission');
    requireMatch(sameNumber(signedPayload.durationSeconds, submission.duration_seconds),
        'signed_duration_mismatch', 'Signed duration does not match submission');
    requireMatch(sameNumber(signedPayload.startLat, submission.geolocation_start_raw?.lat),
        'signed_start_lat_mismatch', 'Signed start latitude does not match submission');
    requireMatch(sameNumber(signedPayload.startLng, submission.geolocation_start_raw?.lng),
        'signed_start_lng_mismatch', 'Signed start longitude does not match submission');
    requireMatch(sameNumber(signedPayload.endLat, submission.geolocation_end_raw?.lat),
        'signed_end_lat_mismatch', 'Signed end latitude does not match submission');
    requireMatch(sameNumber(signedPayload.endLng, submission.geolocation_end_raw?.lng),
        'signed_end_lng_mismatch', 'Signed end longitude does not match submission');

    if ('captureMode' in signedPayload) {
        requireMatch(signedPayload.captureMode === submission.capture_mode,
            'signed_capture_mode_mismatch', 'Signed capture mode does not match submission');
    }
    if ('venuePhotoSha256' in signedPayload) {
        requireMatch((normalizeSha256(signedPayload.venuePhotoSha256) || null) === (submission.venue_photo_sha256 || null),
            'signed_venue_photo_mismatch', 'Signed venue-photo hash does not match uploaded photo');
    }
    // Guided multi-slot venue photos: every {role, sha256} the device signed
    // must match a server-verified venue_photos row for that role — same
    // "trust the server-recorded hash, not the client's claim" rule as the
    // single-photo check above, just per role. A signed role with no matching
    // row (upload never landed) fails closed rather than being silently
    // dropped from the manifest.
    if ('venuePhotoManifest' in signedPayload && signedPayload.venuePhotoManifest) {
        requireMatch(Array.isArray(signedPayload.venuePhotoManifest),
            'invalid_venue_photo_manifest', 'Signed venue-photo manifest must be an array');
        const byRole = new Map(venuePhotos.map((row) => [row.role, row]));
        for (const entry of signedPayload.venuePhotoManifest) {
            const row = entry?.role ? byRole.get(entry.role) : null;
            requireMatch(Boolean(row), 'signed_venue_photo_manifest_missing_role',
                `Signed venue-photo manifest references role "${entry?.role}" with no uploaded photo`);
            requireMatch(normalizeSha256(entry.sha256) === (row.sha256 || null),
                'signed_venue_photo_manifest_hash_mismatch',
                `Signed venue-photo hash for role "${entry.role}" does not match the uploaded photo`);
        }
    }
    if (signedPayload.selectedVenuePlaceProviderId) {
        requireMatch(signedPayload.selectedVenuePlaceProviderId === submission.selected_venue_context?.place_provider_id,
            'signed_venue_mismatch', 'Signed venue commitment does not match submission');
    }
    return true;
};

export const hashGpsTrackCommitment = (track) => {
    if (!Array.isArray(track) || track.length < 2) return null;
    const canonical = track
        .map((point) => `${point.capturedAt}|${Number(point.lat).toFixed(8)}|${Number(point.lng ?? point.lon).toFixed(8)}`)
        .join('\n');
    return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
};

export const evaluateEvidenceStrength = ({ submission, signedPayload, install }) => {
    const limitations = [];
    const hardwareAttestationVerified = install?.attestation?.verification_status === 'verified'
        && Boolean(install.attestation.verified_at)
        && Boolean(install.attestation.verifier_release);
    const submissionBoundContractV2 = submission.evidence_contract_version === EVIDENCE_CONTRACT.V2
        && Number(submission.signed_payload_contract_version) >= 2;
    const controls = {
        serverHashVerified: Boolean(submission.server_media_sha256 && submission.ingestion_verified_at),
        softwareKeySignatureVerified: Boolean(submission.has_valid_signature),
        gpsTrackCommitted: Boolean(signedPayload?.gpsTrackSha256),
        venueCommitted: Boolean(signedPayload?.selectedVenuePlaceProviderId),
        hardwareAttestation: hardwareAttestationVerified ? 'verified' : 'not_verified',
        trustedTimestamp: submission.trusted_timestamp_status === 'verified' ? 'verified' : 'not_present',
        submissionBoundContractV2,
    };
    if (controls.hardwareAttestation !== 'verified') limitations.push('hardware_attestation_not_verified');
    if (controls.trustedTimestamp !== 'verified') limitations.push('trusted_timestamp_not_present');
    if (!controls.serverHashVerified) limitations.push('server_received_bytes_not_verified');
    if (!controls.softwareKeySignatureVerified) limitations.push('software_key_signature_not_verified');
    if (!controls.gpsTrackCommitted) limitations.push('gps_track_not_committed');
    if (!controls.venueCommitted) limitations.push('venue_not_committed_before_capture');
    if (!submissionBoundContractV2) limitations.push('legacy_evidence_contract_not_submission_bound');
    limitations.push('access_history_is_separate_from_capture_strength');
    limitations.push('human_operator_identity_not_cryptographically_proven');

    let grade = controls.serverHashVerified ? 'integrity_verified' : 'legacy_unassessed';
    if (controls.serverHashVerified && controls.softwareKeySignatureVerified) grade = 'software_key_signed';
    if (submissionBoundContractV2 && controls.serverHashVerified && controls.softwareKeySignatureVerified
        && controls.gpsTrackCommitted && controls.venueCommitted) {
        grade = 'software_key_signed_with_context';
    }
    return {
        version: EVIDENCE_STRENGTH_VERSION,
        grade,
        controls,
        limitations,
        legalAdmissibilityClaimed: false,
    };
};
