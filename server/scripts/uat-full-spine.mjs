// UAT full-spine: proves one real submission traverses the WHOLE chain on the
// live pg store — capture → upload → finalize → Phase 1 (quick-id) → report →
// authenticated analyst read-back through the canonical CRM API. Advanced
// processing is conditional and off by default, so it is not a valid default
// UAT requirement. Set UAT_REQUIRE_STAGE=full only in a separately authorized
// advanced-processing test.
//
//   BASE=http://localhost:3001 MEDIA_FILE=clip.mp4 node scripts/uat-full-spine.mjs
//
// Media is synthetic (10 fake bytes), so ACRCloud legitimately returns "not
// found" — that is a valid quick-id result. This proves the chain TRAVERSES
// and emits a stable report; a real-clip run (Tier B) proves the MATCH.
// ponytail: reuses verify-v2-capture's signed-capture block verbatim — the
// ECDSA payload must stay byte-identical with the client, so don't refactor it.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const BASE = process.env.BASE || 'http://localhost:3001';
// Real quick-id recomputes sha256 of the uploaded bytes and rejects a declared
// hash that doesn't match (media integrity check), and FFmpeg must be able to
// DECODE the bytes (a fake blob → "FFmpeg exited with code 183" → no report).
// So we upload a real, decodable clip. Default fixture is a synthesized tone —
// proves the chain reaches 'full'; ACRCloud won't match it (recognized=false).
// Point MEDIA_FILE at a real recognizable clip to test a positive match too.
const MEDIA_FILE = process.env.MEDIA_FILE;
if (!MEDIA_FILE) throw new Error('set MEDIA_FILE to a decodable audio/video clip');
const MEDIA_BYTES = readFileSync(MEDIA_FILE);
const POLL_TIMEOUT_MS = Number(process.env.POLL_TIMEOUT_MS || 240000);
const REQUIRED_STAGE = process.env.UAT_REQUIRE_STAGE || 'quick_id';
if (!['quick_id', 'full'].includes(REQUIRED_STAGE)) {
    throw new Error('UAT_REQUIRE_STAGE must be quick_id or full');
}

const b64 = (buf) => Buffer.from(buf).toString('base64');
const canonicalize = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};
const j = async (res) => {
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error(`Non-JSON (${res.status}): ${text.slice(0, 200)}`); }
};
const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    const subtle = globalThis.crypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKeyB64 = b64(await subtle.exportKey('spki', keys.publicKey));

    const phone_e164 = `+91${String(Date.now()).slice(-10)}`;
    const signup = await j(await fetch(`${BASE}/api/mobile/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phone_e164, password: 'test-pass-123' }),
    }));
    const token = signup.token;
    if (!token) throw new Error('no token: ' + JSON.stringify(signup));

    const install = await j(await fetch(`${BASE}/api/mobile/capture/install`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ device_model: 'ios', os_version: 'ios 17', app_version: '1.0.0', public_key: publicKeyB64 }),
    }));
    const installId = install.install_id, deviceKeyId = install.device_key_id;

    const session = await j(await fetch(`${BASE}/api/mobile/capture/session`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ install_id: installId, location_lat: 19.076, location_lng: 72.8777 }),
    }));
    const sessionId = session.session_id, sessionNonce = session.session_nonce;
    if (!sessionNonce) throw new Error('no session_nonce');
    await fetch(`${BASE}/api/mobile/capture/session/${sessionId}/start`, {
        method: 'POST', headers: authHeaders(token), body: '{}',
    });

    const mediaHash = createHash('sha256').update(MEDIA_BYTES).digest('hex');
    const startTime = '2026-06-12T10:00:00.000Z', endTime = '2026-06-12T10:00:18.500Z';
    const subBody = {
        session_id: sessionId, install_id: installId, device_key_id: deviceKeyId,
        local_start_time: startTime, local_end_time: endTime,
        start_lat: 19.0760, start_lng: 72.8777, start_accuracy: 8, start_altitude: 14.2, start_speed: 0.3, start_heading: 271,
        end_lat: 19.0761, end_lng: 72.8778, end_accuracy: 9, end_altitude: 14.0, end_speed: 0.1, end_heading: 268,
        media_hash: mediaHash, file_size: MEDIA_BYTES.length, mime_type: 'video/mp4', file_name: 'cap.mp4',
        duration_seconds: 18.5, note: 'UAT spine', business_name: 'Cafe X', gstin: '27AAACN0785F1ZP',
        selected_venue_name: 'Cafe X', selected_venue_address: '1 St', selected_venue_place_provider_id: 'place_123',
        selected_venue_provider: 'google_maps', selected_venue_city: 'Mumbai', selected_venue_latitude: 19.0760, selected_venue_longitude: 72.8777,
        device_context: { capturedAt: startTime, compassHeading: 271, compassAccuracy: 15, cellular: { carrier: 'Jio', generation: '5g', isConnected: true }, deviceName: 'Test iPhone', osName: 'ios', osVersion: '17', timezone: 'Asia/Kolkata', locale: 'en-IN' },
        radio_evidence: {
            collectionVersion: 'radio-evidence-v1',
            start: {
                phase: 'start', capturedAt: startTime,
                wifi: { status: 'captured', captureMode: 'nearby_wifi_scan', ssid: 'CafeX-WiFi', bssid: 'aa:bb:cc:dd:ee:ff', strength: -48, frequency: 2412, networks: [{ ssid: 'CafeX-WiFi', bssid: 'aa:bb:cc:dd:ee:ff', rssi: -48, frequency: 2412, capabilities: 'WPA2' }, { ssid: 'Neighbor', bssid: '11:22:33:44:55:66', rssi: -71, frequency: 5180, capabilities: 'WPA2' }] },
                bluetooth: { status: 'captured', captureMode: 'nearby_ble_scan', deviceCount: 1, devices: [{ id: 'dev1', name: null, localName: 'JBL Flip', displayName: 'JBL Flip', inferredType: 'BT Speaker', manufacturerId: 25, manufacturerName: 'Harman (JBL)', rssi: -55, serviceUUIDs: ['110b'], manufacturerDataPresent: true, txPowerLevel: -12 }] },
            },
            end: null,
            limitations: ['iOS Wi-Fi limited'],
        },
        audio_level_envelope: [12, 40, 55, 60, 48, 33, 70, 65],
        source_classifier_mode: 'source-v1',
    };
    const sub = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions`, {
        method: 'POST', headers: authHeaders(token), body: JSON.stringify(subBody),
    }));
    const submissionId = sub.submission_id;
    if (!submissionId) throw new Error('no submission_id: ' + JSON.stringify(sub));

    const fd = new FormData();
    fd.append('video', new Blob([MEDIA_BYTES], { type: 'video/mp4' }), 'cap.mp4');
    const up = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
    }));
    if (up.status !== 'uploaded') throw new Error('upload failed: ' + JSON.stringify(up));

    const signed = {
        installId, deviceKeyId, sessionId, sessionNonce,
        mediaSha256: mediaHash, localStartTime: startTime, localEndTime: endTime,
        durationSeconds: '18.5', startLat: '19.076', startLng: '72.8777', endLat: '19.0761', endLng: '72.8778',
    };
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(canonicalize(signed)));
    const fin = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ media_hash: mediaHash, signature: b64(sig), signed_payload: signed }),
    }));

    // --- The spine: poll until the policy-required processing stage lands. ---
    const started = Date.now();
    let status = null;
    while (Date.now() - started < POLL_TIMEOUT_MS) {
        status = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/status`, {
            headers: { Authorization: `Bearer ${token}` },
        }));
        if (
            status.processing_stage === REQUIRED_STAGE
            || (REQUIRED_STAGE === 'quick_id' && status.processing_stage === 'full')
        ) break;
        await sleep(4000);
    }
    const waited = Math.round((Date.now() - started) / 1000);

    // --- Analyst read-back through the CRM's real read path (authority cases).
    // This is the endpoint Snitch-CRM-1 hits — the production report mapped into
    // the analyst Case shape. Authenticate exactly as the CRM does; a missing
    // or rejected JWT must never fall back to mock cases. ---
    let acase = null, reportErr = null;
    try {
        const demo = await j(await fetch(`${BASE}/api/auth/demo-accounts`));
        const admin = demo.accounts?.find((account) => account.email === 'admin@snitch.local')
            || demo.accounts?.find((account) => account.role === 'admin');
        if (!admin) throw new Error('local UAT admin account is unavailable');
        const portalSession = await j(await fetch(`${BASE}/api/auth/login`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                email: admin.email,
                password: process.env.SNITCH_DEMO_PASSWORD || 'snitch-demo-2026',
                totpCode: admin.currentTotpCode,
            }),
        }));
        if (!portalSession.token) throw new Error('CRM login did not return a token');
        const list = await j(await fetch(`${BASE}/api/authority-prototype/cases`, {
            headers: { Authorization: `Bearer ${portalSession.token}` },
        }));
        const cases = Array.isArray(list) ? list : (list.cases || list.data || []);
        // The case maps report→analyst view; it does NOT expose submission_id at
        // top level (the linkage lives in contract.crm_readiness.case_grouping_key).
        // Deep-match is the shape-stable way to find our case.
        acase = cases.find((c) => JSON.stringify(c).includes(submissionId)) || null;
    } catch (e) {
        reportErr = e.message;
    }

    const checks = [];
    const assert = (name, cond) => checks.push({ name, ok: !!cond });
    assert('finalize → has_valid_signature true', fin.has_valid_signature === true);
    assert('finalize → status stored', fin.status === 'stored');
    assert(
        `pipeline reached processing_stage=${REQUIRED_STAGE}`,
        status?.processing_stage === REQUIRED_STAGE
            || (REQUIRED_STAGE === 'quick_id' && status?.processing_stage === 'full'),
    );
    assert('authenticated analyst can read case through CRM path', !!acase);
    if (acase) {
        // The mapped analyst view carries the derived evidence blocks — proves
        // Phase 2 output survived the report→case mapping the CRM renders.
        assert('case has songAssessment', 'songAssessment' in acase);
        assert('case has audioDeconstruction', 'audioDeconstruction' in acase);
        assert('case has chainOfCustody', 'chainOfCustody' in acase);
        assert(
            `case contract at processing_stage=${REQUIRED_STAGE}`,
            acase.contract?.processing_stage === REQUIRED_STAGE
                || (REQUIRED_STAGE === 'quick_id' && acase.contract?.processing_stage === 'full'),
        );
    }

    console.log(`\nsubmission=${submissionId}  waited=${waited}s  stage=${status?.processing_stage}  recognized=${status?.recognized}`);
    if (reportErr) console.log(`case read-back note: ${reportErr}`);
    let failed = false;
    for (const c of checks) {
        console.log(`${c.ok ? 'OK  ' : 'FAIL'} ${c.name}`);
        if (!c.ok) failed = true;
    }
    console.log(failed ? '\nUAT SPINE: FAIL' : '\nUAT SPINE: PASS');
    process.exit(failed ? 1 : 0);
}

main().catch((e) => { console.error('UAT SPINE ERROR:', e.message); process.exit(1); });
