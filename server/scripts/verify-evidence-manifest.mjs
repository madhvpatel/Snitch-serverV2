import fs from 'node:fs/promises';
import { verifyProtectedEvidenceManifest } from '../evidence/manifest.js';

const file = process.argv[2];
if (!file) {
    console.error('Usage: node scripts/verify-evidence-manifest.mjs <evidence-export.json>');
    process.exit(2);
}

const envelope = JSON.parse(await fs.readFile(file, 'utf8'));
const trustedSigningKeyId = process.env.EVIDENCE_EXPORT_TRUSTED_KEY_ID || null;
const trustedPublicKeyFile = process.env.EVIDENCE_EXPORT_TRUSTED_PUBLIC_KEY_FILE || null;
const trustedSigningPublicKey = trustedPublicKeyFile
    ? await fs.readFile(trustedPublicKeyFile, 'utf8')
    : null;
if (!verifyProtectedEvidenceManifest(envelope, { trustedSigningKeyId, trustedSigningPublicKey })) {
    console.error('Evidence manifest verification: FAILED');
    process.exit(1);
}
console.log(`Evidence manifest verification: PASS (${envelope.manifestSha256})`);
if (!trustedSigningKeyId && !trustedSigningPublicKey) {
    console.warn('Warning: embedded signing key is cryptographically valid, but no independent signing-key trust anchor was supplied.');
}
