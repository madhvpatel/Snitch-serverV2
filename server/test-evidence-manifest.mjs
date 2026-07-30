import assert from 'node:assert/strict';

import { buildCustodyEventRecord } from './evidence/custody.js';
import {
    buildEvidenceManifest,
    createEphemeralEvidenceExportSigner,
    protectEvidenceManifest,
    verifyProtectedEvidenceManifest,
} from './evidence/manifest.js';

const custodyEvent = buildCustodyEventRecord({
    event: {
        submissionId: 'submission-1', eventType: 'ingestion.submission_sealed', actorType: 'system',
        objectType: 'submission', objectId: 'submission-1', objectSha256: 'a'.repeat(64),
        occurredAt: '2026-07-30T10:00:00.000Z', serviceIdentity: 'test:release', idempotencyKey: 'sealed',
    },
});
const bundle = {
    submission: {
        id: 'submission-1', reference: 'SC-1', evidence_contract_version: 'evidence-contract-v2',
        evidence_strength_version: 'evidence-strength-v1', evidence_strength_grade: 'software_key_signed',
        media_sha256: 'a'.repeat(64), server_media_sha256: 'a'.repeat(64),
        capture_session_id: 'session-1', install_id: 'install-1', raw_video_asset_id: 'asset-raw',
        duration_seconds: 18, signed_payload_contract_version: 2, canonicalization_version: 'sorted-json-v1',
    },
    captureSession: { id: 'session-1', status: 'finalized' },
    deviceInstall: { install_id: 'install-1', device_key_id: 'key-1' },
    keyHistory: [],
    assets: [{ id: 'asset-raw', kind: 'raw-video', sha256: 'a'.repeat(64), size_bytes: 7, object_key: 'raw/1', state: 'ready' }],
    derivations: [], reports: [], reportVersions: [], analystActions: [], custodyEvents: [custodyEvent],
    accessGrants: [], accessEvents: [], legalHoldEvents: [], timestampReceipts: [],
};
const options = {
    exportId: 'export-1', generatedAt: '2026-07-30T11:00:00.000Z', generatedBy: 'actor-1', orgId: 'org-1', releaseSha: 'release-1',
};
const first = buildEvidenceManifest(bundle, options);
const second = buildEvidenceManifest(structuredClone(bundle), options);
assert.deepEqual(first, second);

const signer = createEphemeralEvidenceExportSigner();
const envelope = protectEvidenceManifest(first, signer);
assert.equal(verifyProtectedEvidenceManifest(envelope), true);
assert.equal(verifyProtectedEvidenceManifest(envelope, {
    trustedSigningKeyId: envelope.signingKeyId,
    trustedSigningPublicKey: envelope.signingPublicKey,
}), true);
assert.equal(verifyProtectedEvidenceManifest(envelope, { trustedSigningKeyId: 'untrusted-key' }), false);
assert.equal(verifyProtectedEvidenceManifest({
    ...envelope,
    manifest: { ...envelope.manifest, submission: { ...envelope.manifest.submission, durationSeconds: 19 } },
}), false);
assert.equal(envelope.manifest.custody.chainVerifiedAtExport, true);
assert.equal(envelope.manifest.export.legalAdmissibilityClaimed, false);

console.log('deterministic protected evidence manifest and offline verifier: PASS');
