// Verifies an ECDSA P-256 signature over the canonical install/enrollment
// payload. Uses the shared canonicalizePayload so the signed bytes match the
// client's exactly — the byte contract must not drift.

import crypto from 'crypto';
import { canonicalizePayload } from '../signedPayloadContract.js';

export const verifyInstallSignature = async ({ publicKey, payload, signature }) => {
    if (!publicKey || !signature) {
        return false;
    }

    const importedKey = await crypto.webcrypto.subtle.importKey(
        'spki',
        Buffer.from(publicKey, 'base64'),
        { name: 'ECDSA', namedCurve: 'P-256' },
        false,
        ['verify']
    );

    return crypto.webcrypto.subtle.verify(
        { name: 'ECDSA', hash: 'SHA-256' },
        importedKey,
        Buffer.from(signature, 'base64'),
        new TextEncoder().encode(canonicalizePayload(payload))
    );
};
