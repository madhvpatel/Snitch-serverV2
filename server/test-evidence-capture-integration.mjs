import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { canonicalizePayload } from './signedPayloadContract.js';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-evidence-capture-'));
const privateObjectDir = path.join(dataDir, 'private-objects');
const port = 33000 + crypto.randomInt(1000);
const base = `http://127.0.0.1:${port}`;
const mobileSecret = 'evidence-capture-mobile-secret-at-least-32-characters';

const child = spawn(process.execPath, ['index.js'], {
    cwd: serverDir,
    env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        SNITCH_DATA_DIR: dataDir,
        SNITCH_PRIVATE_OBJECT_DIR: privateObjectDir,
        SNITCH_STORE_DRIVER: 'json',
        PIPELINE_MODE: 'inline',
        PIPELINE_WORKER: 'off',
        MOBILE_JWT_SECRET: mobileSecret,
        PORTAL_JWT_SECRET: 'evidence-capture-portal-secret-at-least-32-characters',
        MEDIA_GRANT_SECRET: 'evidence-capture-grant-secret-at-least-32-characters',
        PG_KEEPWARM_MS: '0',
        RATE_LIMIT_CAPTURE_MAX: '100',
        RATE_LIMIT_CAPTURE_FINALIZE_MAX: '100',
        RATE_LIMIT_CAPTURE_UPLOAD_MAX: '100',
        RATE_LIMIT_LOGIN_IP_MAX: '100',
        RATE_LIMIT_LOGIN_IDENTITY_MAX: '100',
        MIN_MOBILE_APP_VERSION: '1.0.0',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
});
let output = '';
child.stdout.on('data', (chunk) => { output += chunk; });
child.stderr.on('data', (chunk) => { output += chunk; });

const request = async (pathname, options = {}) => {
    const response = await fetch(`${base}${pathname}`, options);
    const payload = await response.json().catch(() => ({}));
    return { status: response.status, payload };
};
const jsonHeaders = (token = null) => ({
    'Content-Type': 'application/json',
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
});
const waitForServer = async () => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        if (child.exitCode != null) throw new Error(`Server exited early:\n${output}`);
        const ok = await fetch(`${base}/api/health`).then((response) => response.ok).catch(() => false);
        if (ok) return;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Server did not start:\n${output}`);
};

try {
    await waitForServer();
    const subtle = crypto.webcrypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKey = Buffer.from(await subtle.exportKey('spki', keys.publicKey)).toString('base64');
    const phone = `+91${String(Date.now()).slice(-10)}`;
    const signup = await request('/api/mobile/auth/signup', {
        method: 'POST', headers: jsonHeaders(), body: JSON.stringify({ phone_e164: phone, password: 'test-pass-123' }),
    });
    assert.equal(signup.status, 200);
    const token = signup.payload.token;
    const install = await request('/api/mobile/capture/install', {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ device_model: 'test-phone', os_version: 'test-os', app_version: '2.0.0', public_key: publicKey }),
    });
    assert.equal(install.status, 200);

    const unstarted = await request('/api/mobile/capture/session', {
        method: 'POST', headers: jsonHeaders(token), body: JSON.stringify({ install_id: install.payload.install_id }),
    });
    const media = Buffer.from('synthetic-evidence-capture-fixture');
    const mediaSha256 = crypto.createHash('sha256').update(media).digest('hex');
    const baseSubmissionBody = {
        evidence_contract_version: 'evidence-contract-v2', signed_payload_contract_version: 2,
        session_id: unstarted.payload.session_id, install_id: install.payload.install_id,
        device_key_id: install.payload.device_key_id, media_hash: mediaSha256,
        local_start_time: '2026-07-30T10:00:00.000Z', local_end_time: '2026-07-30T10:00:18.000Z',
        duration_seconds: 18, start_lat: 19.076, start_lng: 72.8777, end_lat: 19.0761, end_lng: 72.8778,
        file_size: media.length, mime_type: 'video/mp4', file_name: 'fixture.mp4', capture_mode: 'standard',
        app_version: '2.0.0',
    };
    const beforeStart = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token), body: JSON.stringify(baseSubmissionBody),
    });
    assert.equal(beforeStart.status, 400);
    assert.equal(beforeStart.payload.code, 'session_state_invalid');

    assert.equal((await request(`/api/mobile/capture/session/${unstarted.payload.session_id}/start`, {
        method: 'POST', headers: jsonHeaders(token), body: '{}',
    })).status, 200);

    const minimumClient = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ ...baseSubmissionBody, signed_payload_contract_version: 1 }),
    });
    assert.equal(minimumClient.status, 426);
    assert.equal(minimumClient.payload.code, 'evidence_contract_upgrade_required');

    const minimumApp = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ ...baseSubmissionBody, app_version: '0.9.0' }),
    });
    assert.equal(minimumApp.status, 426);
    assert.equal(minimumApp.payload.code, 'app_upgrade_required');

    const created = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token), body: JSON.stringify(baseSubmissionBody),
    });
    assert.equal(created.status, 200);
    const submissionId = created.payload.submission_id;

    // A mobile process can lose the 200 response after the server commits.
    // Retry remains a 409, but now supplies enough immutable identity for the
    // native outbox to adopt only the matching submission instead of creating
    // a duplicate or guessing.
    const ambiguousCreateRetry = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token), body: JSON.stringify(baseSubmissionBody),
    });
    assert.equal(ambiguousCreateRetry.status, 409);
    assert.equal(ambiguousCreateRetry.payload.code, 'session_already_used');
    assert.equal(ambiguousCreateRetry.payload.submission_id, submissionId);
    assert.equal(ambiguousCreateRetry.payload.media_sha256, mediaSha256);
    assert.equal(ambiguousCreateRetry.payload.evidence_contract_version, 'evidence-contract-v2');

    const badForm = new FormData();
    badForm.append('video', new Blob([Buffer.from('wrong-bytes')], { type: 'video/mp4' }), 'fixture.mp4');
    const badUpload = await request(`/api/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: badForm,
    });
    assert.equal(badUpload.status, 400);
    assert.equal(badUpload.payload.code, 'hash_mismatch');

    const form = new FormData();
    form.append('video', new Blob([media], { type: 'video/mp4' }), 'fixture.mp4');
    const uploaded = await request(`/api/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: form,
    });
    assert.equal(uploaded.status, 200);
    assert.equal(uploaded.payload.sha256, mediaSha256);

    const signed = {
        installId: install.payload.install_id,
        deviceKeyId: install.payload.device_key_id,
        sessionId: unstarted.payload.session_id,
        sessionNonce: unstarted.payload.session_nonce,
        mediaSha256,
        localStartTime: baseSubmissionBody.local_start_time,
        localEndTime: baseSubmissionBody.local_end_time,
        durationSeconds: '18',
        startLat: '19.076', startLng: '72.8777', endLat: '19.0761', endLng: '72.8778',
        gpsTrackSha256: null, selectedVenuePlaceProviderId: null, captureMode: 'standard', venuePhotoSha256: null,
        evidenceContractVersion: 'evidence-contract-v2', signedPayloadContractVersion: 2,
        canonicalizationVersion: 'sorted-json-v1', submissionId,
    };
    const sign = async (payload) => Buffer.from(await subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey,
        Buffer.from(canonicalizePayload(payload), 'utf8'),
    )).toString('base64');

    const tampered = { ...signed, durationSeconds: '17' };
    const mismatchFinalize = await request(`/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ media_hash: mediaSha256, signature: await sign(tampered), signed_payload: tampered }),
    });
    assert.equal(mismatchFinalize.status, 400);
    assert.match(mismatchFinalize.payload.error, /duration/i);

    const signature = await sign(signed);
    const finalized = await request(`/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({
            media_hash: mediaSha256,
            signature,
            signed_payload: signed,
            client_timings: {
                durable_save_ms: 42, queue_age_ms: 1_250, upload_attempts: 2,
                resume_attempts: 1, bytes_sent: media.length, network_type: 'wifi',
                os_termination_recovered: true,
                bearer_token: 'must-not-persist', exact_location: 'must-not-persist', grant_url: 'must-not-persist',
            },
        }),
    });
    assert.equal(finalized.status, 200);
    assert.equal(finalized.payload.has_valid_signature, true);

    const replay = await request(`/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ media_hash: mediaSha256, signature, signed_payload: signed }),
    });
    assert.equal(replay.status, 409);
    assert.equal(replay.payload.code, 'session_replay');

    const db = JSON.parse(await fs.readFile(path.join(dataDir, 'platform-db.json'), 'utf8'));
    const stored = db.production.submissions.find((entry) => entry.id === submissionId);
    const storedSession = db.production.capture_sessions.find((entry) => entry.id === unstarted.payload.session_id);
    assert.equal(stored.server_media_sha256, mediaSha256);
    assert.equal(stored.signed_payload_canonical, canonicalizePayload(signed));
    assert.equal(stored.signature_base64, signature);
    assert.equal(stored.signature_algorithm, 'ECDSA-P256-SHA256');
    assert.equal(stored.evidence_strength_grade, 'software_key_signed');
    assert.equal(stored.client_timings.durable_save_ms, 42);
    assert.equal(stored.client_timings.network_type, 'wifi');
    assert.equal(stored.client_timings.os_termination_recovered, true);
    assert.equal('bearer_token' in stored.client_timings, false);
    assert.equal('exact_location' in stored.client_timings, false);
    assert.equal('grant_url' in stored.client_timings, false);
    assert.equal(storedSession.finalized_submission_id, submissionId);
    assert.ok(storedSession.consumed_at);

    const expiring = await request('/api/mobile/capture/session', {
        method: 'POST', headers: jsonHeaders(token), body: JSON.stringify({ install_id: install.payload.install_id }),
    });
    assert.equal(expiring.status, 200);
    assert.equal((await request(`/api/mobile/capture/session/${expiring.payload.session_id}/start`, {
        method: 'POST', headers: jsonHeaders(token), body: '{}',
    })).status, 200);
    const expiringSubmission = await request('/api/mobile/v2/capture/submissions', {
        method: 'POST', headers: jsonHeaders(token),
        body: JSON.stringify({ ...baseSubmissionBody, session_id: expiring.payload.session_id }),
    });
    assert.equal(expiringSubmission.status, 200);
    const expiredDbPath = path.join(dataDir, 'platform-db.json');
    const expiredDb = JSON.parse(await fs.readFile(expiredDbPath, 'utf8'));
    expiredDb.production.capture_sessions.find((entry) => entry.id === expiring.payload.session_id).expires_at
        = '2000-01-01T00:00:00.000Z';
    await fs.writeFile(expiredDbPath, JSON.stringify(expiredDb, null, 2), 'utf8');

    const expiredForm = new FormData();
    expiredForm.append('video', new Blob([media], { type: 'video/mp4' }), 'fixture.mp4');
    const expiredUpload = await request(`/api/mobile/v2/capture/submissions/${expiringSubmission.payload.submission_id}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: expiredForm,
    });
    assert.equal(expiredUpload.status, 410);
    assert.equal(expiredUpload.payload.code, 'session_expired');
    const expiredChunk = await request(`/api/mobile/v2/capture/submissions/${expiringSubmission.payload.submission_id}/upload/chunks/0`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: media,
    });
    assert.equal(expiredChunk.status, 410);
    assert.equal(expiredChunk.payload.code, 'session_expired');

    console.log('capture ingestion hash, signed-field, minimum-client and replay integration: PASS');
} finally {
    if (child.exitCode == null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
    }
    await fs.rm(dataDir, { recursive: true, force: true });
}
