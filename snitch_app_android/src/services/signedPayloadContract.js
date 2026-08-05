// ============================================================================
// Signed-payload contract — CLIENT side.
//
// The other half is server/signedPayloadContract.js. The two files MUST stay
// behaviorally byte-identical: this module builds the exact object the device
// signs; the server rebuilds the same object from the request body and
// verifies the signature over its canonicalization. Any drift silently breaks
// every device signature (v2 finalize hard-rejects).
//
// Plain JS (no TS, no RN imports) so the Node contract test
// (server/test-signed-payload-contract.mjs) can import this file directly and
// byte-compare it against the server half in CI. Do not add dependencies.
// ============================================================================

export const SIGNED_PAYLOAD_CONTRACT_VERSION = 2;

/**
 * Stable stringify used for signing. MUST byte-for-byte match the server's
 * canonicalizePayload: object keys sorted recursively, JSON.stringify for
 * primitives. Sign string values (not numbers) to avoid float→string drift.
 * @param {unknown} value
 * @returns {string}
 */
export const canonicalize = (value) => {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(',')}]`;
  }
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(value[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
};

/**
 * Build the canonical finalize payload this device signs. Values are passed as
 * strings (route params) and signed as strings to avoid float→string drift
 * between client and server. The server-issued sessionNonce binds the
 * signature to this capture session (replay protection).
 *
 * New clients ALWAYS include gpsTrackSha256, selectedVenuePlaceProviderId, and captureMode
 * (possibly null) — the server includes those keys in the canonical form only
 * when the client sent them, which keeps older-client signatures verifying.
 *
 * @param {{
 *   installId?: string | null,
 *   deviceKeyId?: string | null,
 *   sessionId?: string | null,
 *   sessionNonce?: string | null,
 *   mediaSha256?: string | null,
 *   localStartTime?: string | null,
 *   localEndTime?: string | null,
 *   durationSeconds?: string | number | null,
 *   startLat?: string | null,
 *   startLng?: string | null,
 *   endLat?: string | null,
 *   endLng?: string | null,
 *   gpsTrackSha256?: string | null,
 *   selectedVenuePlaceProviderId?: string | null,
 *   captureMode?: 'standard' | 'discreet' | null,
 *   venuePhotoSha256?: string | null,
 *   venuePhotoManifest?: Array<{role: string, sha256: string}> | null,
 *   evidenceContractVersion?: string | null,
 *   signedPayloadContractVersion?: number | null,
 *   canonicalizationVersion?: string | null,
 *   submissionId?: string | null,
 * }} inputs
 */
export const buildSignedFinalizePayload = (inputs) => {
  const payload = {
    installId: inputs.installId || null,
    deviceKeyId: inputs.deviceKeyId || null,
    sessionId: inputs.sessionId || null,
    sessionNonce: inputs.sessionNonce || null,
    mediaSha256: inputs.mediaSha256 || null,
    localStartTime: inputs.localStartTime || null,
    localEndTime: inputs.localEndTime || null,
    durationSeconds: inputs.durationSeconds || null,
    startLat: inputs.startLat || null,
    startLng: inputs.startLng || null,
    endLat: inputs.endLat || null,
    endLng: inputs.endLng || null,
    gpsTrackSha256: inputs.gpsTrackSha256 || null,
    selectedVenuePlaceProviderId: inputs.selectedVenuePlaceProviderId || null,
    captureMode: inputs.captureMode || null,
    // Server-confirmed hash of the uploaded bonus venue photo, set only after a
    // successful upload — never the locally computed hash, so a failed/skipped
    // upload always signs as "no photo" instead of a hash that never arrived.
    venuePhotoSha256: inputs.venuePhotoSha256 || null,
  };
  // venuePhotoManifest is genuinely optional (unlike the block above) — it is
  // NOT in evidence/contract.js's V2 required-keys list, so omitting it never
  // breaks an already-deployed V2 client that predates the guided multi-slot
  // mode. Only include it when the caller actually built one.
  for (const key of ['evidenceContractVersion', 'signedPayloadContractVersion', 'canonicalizationVersion', 'submissionId', 'venuePhotoManifest']) {
    if (key in inputs) payload[key] = inputs[key] ?? null;
  }
  return payload;
};
