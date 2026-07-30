// End-to-end verification of the chunked/resumable upload protocol (Phase 5).
//
// Proves, against a running server (same setup as verify-v2-capture.mjs):
//   1. Chunks upload out of order, re-upload of a part is idempotent.
//   2. GET chunks reports received indexes (the client's resume point).
//   3. complete with a missing part is rejected with the missing list.
//   4. complete assembles in order, verifies SHA-256 against the hash
//      committed at createSubmission, attaches the asset, flips status.
//   5. A tampered upload (bytes ≠ committed hash) is rejected at complete.
//   6. Finalize + device signature work identically to the single-POST path.
//
//   PORT=3017 SNITCH_DATA_DIR=/tmp/x node index.js &
//   BASE=http://localhost:3017 SNITCH_DATA_DIR=/tmp/x node scripts/verify-chunked-upload.mjs

import crypto from 'crypto';
import fs from 'fs/promises';
import path from 'path';

const BASE = process.env.BASE || 'http://localhost:3017';
const DATA_DIR = process.env.SNITCH_DATA_DIR;

const b64 = (buf) => Buffer.from(buf).toString('base64');
const j = async (res) => {
    const text = await res.text();
    try { return { status: res.status, body: JSON.parse(text) }; } catch {
        throw new Error(`Non-JSON (${res.status}): ${text.slice(0, 200)}`);
    }
};
const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const canonicalize = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

const putChunk = (token, submissionId, index, bytes) => fetch(
    `${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload/chunks/${index}`,
    {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: bytes,
    },
).then(j);

async function createSubmissionFlow(token, publicKeyB64, mediaHash) {
    const install = await j(await fetch(`${BASE}/api/mobile/capture/install`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ device_model: 'ios', os_version: 'ios 17', app_version: '1.0.0', public_key: publicKeyB64 }),
    }));
    const session = await j(await fetch(`${BASE}/api/mobile/capture/session`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ install_id: install.body.install_id }),
    }));
    await fetch(`${BASE}/api/mobile/capture/session/${session.body.session_id}/start`, {
        method: 'POST', headers: authHeaders(token), body: '{}',
    });
    const sub = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({
            session_id: session.body.session_id, install_id: install.body.install_id,
            device_key_id: install.body.device_key_id, media_hash: mediaHash,
            mime_type: 'video/mp4', file_name: 'chunked.mp4', duration_seconds: 18,
            local_start_time: '2026-07-07T10:00:00.000Z', local_end_time: '2026-07-07T10:00:18.000Z',
        }),
    }));
    return { install: install.body, session: session.body, submissionId: sub.body.submission_id };
}

async function main() {
    const checks = [];
    const assert = (name, cond) => checks.push({ name, ok: !!cond });

    const subtle = globalThis.crypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKeyB64 = b64(await subtle.exportKey('spki', keys.publicKey));

    const signup = await j(await fetch(`${BASE}/api/mobile/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_e164: `+91${String(Date.now()).slice(-10)}`, password: 'test-pass-123' }),
    }));
    const token = signup.body.token;

    // ── Happy path: 3 chunks, uploaded out of order, one re-uploaded ──
    const media = crypto.randomBytes(2 * 1024 * 1024 + 12345); // spans 3 unequal chunks
    const mediaHash = crypto.createHash('sha256').update(media).digest('hex');
    const CHUNK = 1024 * 1024;
    const parts = [media.subarray(0, CHUNK), media.subarray(CHUNK, 2 * CHUNK), media.subarray(2 * CHUNK)];

    const { install, session, submissionId } = await createSubmissionFlow(token, publicKeyB64, mediaHash);

    const p2 = await putChunk(token, submissionId, 2, parts[2]);
    const p0 = await putChunk(token, submissionId, 0, parts[0]);
    assert('chunks accept out-of-order upload', p2.status === 200 && p0.status === 200);

    const statusPartial = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload/chunks`, { headers: authHeaders(token) }));
    assert('status lists received indexes for resume', JSON.stringify(statusPartial.body.received) === '[0,2]' && statusPartial.body.uploaded === false);

    const early = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload/complete`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ total_chunks: 3, file_name: 'chunked.mp4', mime_type: 'video/mp4' }),
    }));
    assert('complete with missing part rejected + names it', early.status === 400 && JSON.stringify(early.body.missing) === '[1]');

    await putChunk(token, submissionId, 1, parts[1]);
    const redo = await putChunk(token, submissionId, 1, parts[1]);
    assert('re-uploading a part is idempotent', redo.status === 200);

    const complete = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload/complete`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ total_chunks: 3, file_name: 'chunked.mp4', mime_type: 'video/mp4' }),
    }));
    assert('complete assembles + attaches asset', complete.status === 200 && complete.body.status === 'uploaded');
    assert('assembled sha256 matches committed media hash', complete.body.sha256 === mediaHash);

    const again = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload/complete`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ total_chunks: 3 }),
    }));
    assert('repeat complete after success is a no-op success (crash-retry safe)', again.status === 200 && again.body.already === true);

    // Stored asset bytes must be exactly the original media.
    if (DATA_DIR) {
        const db = JSON.parse(await fs.readFile(path.join(DATA_DIR, 'platform-db.json'), 'utf8'));
        const row = db.production.submissions.find((s) => s.id === submissionId);
        const assetRow = db.production.assets.find((a) => a.id === row.raw_video_asset_id);
        const stored = await fs.readFile(path.join(DATA_DIR, 'assets', assetRow.object_key));
        assert('stored bytes byte-identical to original capture', crypto.createHash('sha256').update(stored).digest('hex') === mediaHash);
        assert('submission status uploaded', row.status === 'uploaded');
    }

    // Finalize with the device signature — custody unchanged by chunking.
    const signed = {
        installId: install.install_id, deviceKeyId: install.device_key_id,
        sessionId: session.session_id, sessionNonce: session.session_nonce,
        mediaSha256: mediaHash, localStartTime: '2026-07-07T10:00:00.000Z', localEndTime: '2026-07-07T10:00:18.000Z',
        durationSeconds: '18', startLat: null, startLng: null, endLat: null, endLng: null,
        gpsTrackSha256: null, selectedVenuePlaceProviderId: null,
    };
    const sig = b64(await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(canonicalize(signed))));
    const fin = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ media_hash: mediaHash, signature: sig, signed_payload: signed, client_timings: { hash_ms: 900, create_ms: 150, upload_ms: 4200, file_size: media.length } }),
    }));
    assert('finalize verifies signature over chunk-uploaded media', fin.status === 200 && fin.body.has_valid_signature === true);

    // ── Tamper path: uploaded bytes don't match the committed hash ──
    const { submissionId: tamperId } = await createSubmissionFlow(token, publicKeyB64, mediaHash);
    await putChunk(token, tamperId, 0, Buffer.from('not-the-committed-bytes'));
    const tampered = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${tamperId}/upload/complete`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ total_chunks: 1, file_name: 'chunked.mp4', mime_type: 'video/mp4' }),
    }));
    assert('tampered upload rejected at complete (hash_mismatch)', tampered.status === 400 && tampered.body.error === 'hash_mismatch');

    // ── Bounds ──
    const badIdx = await putChunk(token, submissionId, 999, Buffer.from('x'));
    assert('out-of-range chunk index rejected', badIdx.status === 400);

    let allOk = true;
    for (const c of checks) { console.log(`${c.ok ? '✓' : '✗ FAIL'} ${c.name}`); if (!c.ok) allOk = false; }
    console.log(allOk ? '\n✅ CHUNKED UPLOAD — ALL CHECKS PASSED' : '\n❌ SOME CHECKS FAILED');
    process.exit(allOk ? 0 : 1);
}

main().catch((e) => { console.error('ERROR', e); process.exit(2); });
