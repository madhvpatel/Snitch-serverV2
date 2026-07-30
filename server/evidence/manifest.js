import crypto from 'node:crypto';
import { canonicalizeEvidenceJson, sha256Hex, verifyCustodyChain } from './custody.js';

export const EVIDENCE_MANIFEST_VERSION = 'evidence-manifest-v1';
export const MANIFEST_SIGNATURE_ALGORITHM = 'ECDSA-P256-SHA256';

const by = (selector) => (left, right) => String(selector(left) || '').localeCompare(String(selector(right) || ''));
const publicKeyId = (publicKey) => `evidence-export:${sha256Hex(publicKey).slice(0, 32)}`;

export const buildEvidenceManifest = (bundle, {
    exportId,
    generatedAt,
    generatedBy,
    orgId = null,
    releaseSha = process.env.RELEASE_SHA || 'unversioned',
} = {}) => {
    bundle = JSON.parse(JSON.stringify(bundle));
    const submission = bundle.submission;
    if (!submission?.id) throw new Error('Evidence manifest requires a submission');
    const assets = [...(bundle.assets || [])].sort(by((entry) => entry.id));
    const lineage = [...(bundle.derivations || [])].sort(by((entry) => `${entry.child_asset_id}:${entry.id}`));
    const custodyEvents = [...(bundle.custodyEvents || [])].sort((a, b) => Number(a.sequence_no) - Number(b.sequence_no));
    const reportVersions = [...(bundle.reportVersions || [])].sort((a, b) => Number(a.version_no) - Number(b.version_no));
    const analystActions = [...(bundle.analystActions || [])].sort(by((entry) => `${entry.created_at}:${entry.id}`));
    const keyHistory = [...(bundle.keyHistory || [])].sort(by((entry) => `${entry.activated_at || entry.created_at}:${entry.id}`));
    const accessGrants = [...(bundle.accessGrants || [])].sort(by((entry) => `${entry.issued_at}:${entry.id}`));
    const accessEvents = [...(bundle.accessEvents || [])].sort(by((entry) => `${entry.occurred_at}:${entry.id}`));
    const legalHoldEvents = [...(bundle.legalHoldEvents || [])].sort(by((entry) => `${entry.occurred_at}:${entry.id}`));

    return {
        manifestVersion: EVIDENCE_MANIFEST_VERSION,
        export: {
            exportId,
            generatedAt,
            generatedBy,
            orgId,
            releaseSha,
            legalAdmissibilityClaimed: false,
        },
        submission: {
            id: submission.id,
            reference: submission.reference,
            evidenceContractVersion: submission.evidence_contract_version || null,
            evidenceStrengthVersion: submission.evidence_strength_version || null,
            evidenceStrengthGrade: submission.evidence_strength_grade || 'legacy_unassessed',
            evidenceStrength: submission.evidence_strength || null,
            clientMediaSha256: submission.media_sha256 || null,
            serverMediaSha256: submission.server_media_sha256 || null,
            ingestionVerifiedAt: submission.ingestion_verified_at || null,
            finalizedAt: submission.finalized_at || null,
            captureSessionId: submission.capture_session_id,
            installId: submission.install_id,
            rawVideoAssetId: submission.raw_video_asset_id,
            localStartTime: submission.local_start_time || null,
            localEndTime: submission.local_end_time || null,
            durationSeconds: submission.duration_seconds,
        },
        signatureEvidence: {
            signedPayloadContractVersion: submission.signed_payload_contract_version || null,
            canonicalizationVersion: submission.canonicalization_version || null,
            signedPayload: submission.signed_payload || null,
            canonicalSignedPayload: submission.signed_payload_canonical || null,
            signatureBase64: submission.signature_base64 || null,
            signatureAlgorithm: submission.signature_algorithm || null,
            verification: submission.signature_verification || null,
            signingDeviceKeyId: submission.signing_device_key_id || null,
            signingPublicKeyFingerprint: submission.signing_public_key_fp || null,
        },
        captureSession: bundle.captureSession || null,
        deviceInstall: bundle.deviceInstall ? {
            installId: bundle.deviceInstall.install_id,
            deviceModel: bundle.deviceInstall.device_model,
            osVersion: bundle.deviceInstall.os_version,
            appVersion: bundle.deviceInstall.app_version,
            deviceKeyId: bundle.deviceInstall.device_key_id,
            attestation: bundle.deviceInstall.attestation || null,
            bindingStatus: bundle.deviceInstall.binding_status || null,
        } : null,
        keyHistory,
        assets: assets.map((asset) => ({
            id: asset.id,
            kind: asset.kind,
            storageProvider: asset.storage_provider,
            bucket: asset.bucket || null,
            objectKey: asset.object_key,
            fileName: asset.file_name,
            mimeType: asset.mime_type,
            sizeBytes: asset.size_bytes,
            sha256: asset.sha256,
            state: asset.state,
            retentionState: asset.retention_state || null,
            retentionUntil: asset.retention_until || null,
            legalHoldStatus: asset.legal_hold_status || null,
            metadata: asset.metadata || {},
            createdAt: asset.created_at,
        })),
        derivationLineage: lineage,
        reports: (bundle.reports || []).map((report) => ({
            id: report.id,
            reference: report.reference,
            currentHash: report.report_evidence_hash || null,
            currentVersion: report.report_evidence_version || null,
            assertionProvenance: report.assertion_provenance || {},
        })).sort(by((entry) => entry.id)),
        reportVersions,
        analystActions,
        custody: {
            chainVerifiedAtExport: verifyCustodyChain(custodyEvents),
            events: custodyEvents,
        },
        accessGrants,
        accessEvents,
        legalHoldEvents,
        trustedTimestampReceipts: bundle.timestampReceipts || [],
        verificationInstructions: {
            canonicalization: 'Recursively sort object keys; preserve array order; JSON-encode primitives.',
            digest: 'Compute SHA-256 over canonicalManifest UTF-8 bytes and compare manifestSha256.',
            signature: 'Verify ECDSA P-256/SHA-256 signatureBase64 over canonicalManifest UTF-8 bytes using signingPublicKey.',
            signingKeyTrust: 'Compare signingKeyId/signingPublicKey with an independently distributed trust anchor; the embedded key alone establishes only self-consistency.',
            assets: 'Obtain authorized asset bytes and compare each SHA-256 and byte length to assets[].',
            custody: 'Recompute each ordered event hash and previous-event link. A valid chain does not itself prove external immutability.',
        },
        counselValidationRequired: [
            'Bharatiya Sakshya Adhiniyam section 63 certificate scope and signatory',
            'capture and processing authority, notice, privacy, retention, and disclosure',
            'PPL repertoire, licence scope, exceptions, and incident-date rights',
        ],
    };
};

export const createEvidenceExportSigner = ({ privateKeyPem, publicKeyPem = null, keyId = null } = {}) => {
    if (!privateKeyPem) throw new Error('Evidence export signing key is not configured');
    const privateKey = crypto.createPrivateKey(privateKeyPem);
    const publicKey = publicKeyPem
        ? crypto.createPublicKey(publicKeyPem)
        : crypto.createPublicKey(privateKey);
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    return {
        algorithm: MANIFEST_SIGNATURE_ALGORITHM,
        keyId: keyId || publicKeyId(publicPem),
        publicKey: publicPem,
        sign: (canonicalManifest) => crypto.sign('sha256', Buffer.from(canonicalManifest, 'utf8'), privateKey).toString('base64'),
    };
};

export const createEphemeralEvidenceExportSigner = () => {
    const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return createEvidenceExportSigner({
        privateKeyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
        publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    });
};

export const protectEvidenceManifest = (manifest, signer) => {
    const canonicalManifest = canonicalizeEvidenceJson(manifest);
    return {
        envelopeVersion: 'evidence-export-envelope-v1',
        manifest,
        canonicalizationVersion: 'sorted-json-v1',
        canonicalManifest,
        manifestSha256: sha256Hex(canonicalManifest),
        signatureAlgorithm: signer.algorithm,
        signatureBase64: signer.sign(canonicalManifest),
        signingKeyId: signer.keyId,
        signingPublicKey: signer.publicKey,
    };
};

export const verifyProtectedEvidenceManifest = (envelope, {
    trustedSigningKeyId = null,
    trustedSigningPublicKey = null,
} = {}) => {
    if (!envelope?.manifest || !envelope?.signingPublicKey) return false;
    if (envelope.signatureAlgorithm !== MANIFEST_SIGNATURE_ALGORITHM
        || envelope.canonicalizationVersion !== 'sorted-json-v1') return false;
    if (trustedSigningKeyId && envelope.signingKeyId !== trustedSigningKeyId) return false;
    if (trustedSigningPublicKey && envelope.signingPublicKey.trim() !== trustedSigningPublicKey.trim()) return false;
    const canonical = canonicalizeEvidenceJson(envelope.manifest);
    if (canonical !== envelope.canonicalManifest || sha256Hex(canonical) !== envelope.manifestSha256) return false;
    const custodyEvents = envelope.manifest.custody?.events;
    if (!Array.isArray(custodyEvents) || !verifyCustodyChain(custodyEvents)) return false;
    try {
        return crypto.verify(
            'sha256',
            Buffer.from(canonical, 'utf8'),
            crypto.createPublicKey(envelope.signingPublicKey),
            Buffer.from(envelope.signatureBase64, 'base64'),
        );
    } catch {
        return false;
    }
};
