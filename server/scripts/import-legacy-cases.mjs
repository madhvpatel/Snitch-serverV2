// One-off replay of old snitch-data captures through the CURRENT v2 capture
// pipeline (signup -> install -> session -> submission -> upload -> finalize
// -> Phase 1 quick ID -> Phase 2 advanced processing), so they show up as
// real cases in the local CRM.
//
// Source: /Users/madhavpatel/snitch-data/snitch (old platform-db.json +
// assets/case-packets/*.json exports + assets/raw-video/*).
//
// Run against a local server already listening on :3001:
//   node scripts/import-legacy-cases.mjs

import fs from 'fs/promises';
import path from 'path';

const BASE = process.env.BASE || 'http://localhost:3001';
const OLD_ROOT = '/Users/madhavpatel/snitch-data/snitch';

const canonicalize = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalize).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${canonicalize(value[k])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};
const b64 = (buf) => Buffer.from(buf).toString('base64');
const j = async (res) => {
    const text = await res.text();
    try { return JSON.parse(text); } catch { throw new Error(`Non-JSON (${res.status}): ${text.slice(0, 300)}`); }
};
const authHeaders = (token) => ({ 'Content-Type': 'application/json', Authorization: `Bearer ${token}` });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const readJson = async (p) => JSON.parse(await fs.readFile(p, 'utf8'));

// ─── Load old sources and build the 7 resubmission candidates ───

// Already replayed in a prior (accidentally-triggered) partial run — skip
// resubmitting these, but still track them through Phase 2 + the summary.
const ALREADY_SUBMITTED = {
    '198b24fe-4207-4773-adab-2c2696a1e5e4.json': { submissionId: '32cfee38-b427-4d33-b905-b79d5c0bfd4f', reportId: 'f4c755a0-e7a2-4b0d-a2e9-28b4c5bb296d', label: 'Unknown Track (webm capture)' },
    '36b09ae9-680b-46ab-8a97-6caf573ae7e1.json': { submissionId: 'e75d42c0-8268-4f88-9a24-3e28b4950c03', reportId: 'ce5f12a6-6487-4dfd-81ee-f4cb380c98d0', label: "I Can't Help Myself (Sugar Pie Honey Bunch) @ Bean Theory Coffee" },
    '4457ada2-2f9a-42b1-8dca-bb5b8a811dcb.json': { submissionId: 'aaf5fded-addb-411a-944e-65c05f5bd0b6', reportId: '6ea01feb-81c6-465f-b05f-e91594276a70', label: 'Arjan Vailly (From "ANIMAL") @ Taphaus Sports Bar' },
    'b6b766ec-6c3b-4d37-8111-8307c89e36b8.json': { submissionId: '9bbfcec8-b509-43ef-b794-4a45e283f9ae', reportId: null, label: 'sun saawariya @ Lounge 18' },
};

async function buildCandidates() {
    const mainDb = await readJson(path.join(OLD_ROOT, 'platform-db.json'));
    const prod = mainDb.production;
    const packetFiles = [
        '198b24fe-4207-4773-adab-2c2696a1e5e4.json', // Unknown Track (webm)
        '36b09ae9-680b-46ab-8a97-6caf573ae7e1.json', // I Can't Help Myself
        '4457ada2-2f9a-42b1-8dca-bb5b8a811dcb.json', // Arjan Vailly
        'b6b766ec-6c3b-4d37-8111-8307c89e36b8.json', // sun saawariya
    ];

    const candidates = [];

    for (const file of packetFiles) {
        if (ALREADY_SUBMITTED[file]) continue;
        const data = await readJson(path.join(OLD_ROOT, 'assets/case-packets', file));
        const report = Array.isArray(data) ? data[0] : data.reports[0];
        const sub = report.submission;
        const ext = sub.mimeType?.includes('webm') ? '.webm' : '.mov';
        const videoPath = path.join(OLD_ROOT, 'assets/raw-video', `${sub.rawVideoAssetId}${ext}`);
        const venue = sub.selectedVenue || null;
        candidates.push({
            key: file,
            label: `${report.title} @ ${venue?.name || 'unknown venue'}`,
            videoPath,
            fileName: sub.fileName || `${sub.rawVideoAssetId}${ext}`,
            mimeType: sub.mimeType || 'video/quicktime',
            durationSeconds: sub.durationSeconds || 20,
            start: {
                lat: sub.geolocationStart?.lat, lng: sub.geolocationStart?.lon,
                accuracy: sub.geolocationStart?.accuracy ?? null, altitude: null, speed: null, heading: null,
                localTime: sub.localStartTime,
            },
            end: {
                lat: sub.geolocationEnd?.lat, lng: sub.geolocationEnd?.lon,
                accuracy: sub.geolocationEnd?.accuracy ?? null, altitude: null, speed: null, heading: null,
                localTime: sub.localEndTime,
            },
            radioEvidence: sub.radioEvidence || null,
            venue: venue ? {
                name: venue.name, address: venue.address, city: venue.city,
                placeProviderId: venue.placeProviderId, provider: venue.provider,
                latitude: venue.latitude, longitude: venue.longitude,
            } : null,
            businessName: sub.businessName || null,
            gstin: sub.gstin || null,
            note: sub.note || null,
            sourceClassifierMode: sub.sourceClassifierMode || 'source-v1',
            declaredContext: null,
            deviceModel: sub.deviceModel || 'ios',
            osVersion: sub.osVersion || 'unknown',
            appVersion: sub.appVersion || '1.0.0',
        });
    }

    // The 3 already-current-schema production submissions from the main db.
    // object_key (not the asset row's own id) is the actual on-disk filename.
    const mainDbPicks = [
        'dfaebdbc-df4f-44aa-a5d0-1ca40f6b72f6',
        'f7bde39c-e766-40f6-918c-4582f592472c',
        '3431b2cf-f52c-473e-9278-ba9a41defe1b',
    ];
    for (const submissionId of mainDbPicks) {
        const sub = prod.submissions.find((s) => s.id === submissionId);
        const session = prod.capture_sessions.find((s) => s.id === sub.capture_session_id);
        const asset = prod.assets.find((a) => a.id === sub.raw_video_asset_id);
        const sr = sub.geolocation_start_raw || {};
        const er = sub.geolocation_end_raw || {};
        candidates.push({
            key: submissionId,
            label: `${sub.file_name} (main-db ${sub.status})`,
            videoPath: path.join(OLD_ROOT, 'assets', asset.object_key),
            fileName: sub.file_name,
            mimeType: sub.mime_type,
            durationSeconds: sub.duration_seconds || 20,
            start: { lat: sr.lat, lng: sr.lng, accuracy: sr.accuracy, altitude: sr.altitude, speed: sr.speed, heading: sr.heading, localTime: sr.captured_at },
            end: { lat: er.lat, lng: er.lng, accuracy: er.accuracy, altitude: er.altitude, speed: er.speed, heading: er.heading, localTime: er.captured_at },
            radioEvidence: sub.radio_context || null,
            venue: sub.selected_venue_context ? {
                name: sub.selected_venue_context.name, address: sub.selected_venue_context.address,
                city: sub.selected_venue_context.city, placeProviderId: sub.selected_venue_context.place_provider_id,
                provider: sub.selected_venue_context.place_provider,
                latitude: sub.selected_venue_context.latitude, longitude: sub.selected_venue_context.longitude,
            } : null,
            businessName: sub.capture_context?.business_name || null,
            gstin: sub.capture_context?.gstin || null,
            note: sub.capture_context?.note || null,
            sourceClassifierMode: sub.capture_context?.source_classifier_mode || 'source-v1',
            declaredContext: sub.capture_context?.declared || null,
            deviceModel: 'ios',
            osVersion: 'unknown',
            appVersion: '1.0.0',
            device_snapshot: session?.device_snapshot || null,
        });
    }

    return candidates;
}

// ─── Replay one candidate through the live v2 capture flow ───

async function replayCandidate(candidate, index) {
    const videoBuffer = await fs.readFile(candidate.videoPath);
    const mediaHash = await import('crypto').then((c) => c.createHash('sha256').update(videoBuffer).digest('hex'));

    const subtle = globalThis.crypto.subtle;
    const keys = await subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const publicKeyB64 = b64(await subtle.exportKey('spki', keys.publicKey));

    const email = `legacy_import_${index}_${Date.now()}@example.com`;
    const signup = await j(await fetch(`${BASE}/api/mobile/auth/signup`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password: 'legacy-import-pass-123' }),
    }));
    const token = signup.token;
    if (!token) throw new Error(`signup failed: ${JSON.stringify(signup)}`);

    const install = await j(await fetch(`${BASE}/api/mobile/capture/install`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({
            device_model: candidate.deviceModel, os_version: candidate.osVersion,
            app_version: candidate.appVersion, public_key: publicKeyB64,
        }),
    }));
    const installId = install.install_id, deviceKeyId = install.device_key_id;

    const session = await j(await fetch(`${BASE}/api/mobile/capture/session`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ install_id: installId, location_lat: candidate.start.lat, location_lng: candidate.start.lng }),
    }));
    const sessionId = session.session_id, sessionNonce = session.session_nonce;
    if (!sessionNonce) throw new Error(`no session_nonce: ${JSON.stringify(session)}`);
    await fetch(`${BASE}/api/mobile/capture/session/${sessionId}/start`, {
        method: 'POST', headers: authHeaders(token), body: '{}',
    });

    const subBody = {
        session_id: sessionId, install_id: installId, device_key_id: deviceKeyId,
        local_start_time: candidate.start.localTime, local_end_time: candidate.end.localTime,
        start_lat: candidate.start.lat, start_lng: candidate.start.lng, start_accuracy: candidate.start.accuracy,
        start_altitude: candidate.start.altitude, start_speed: candidate.start.speed, start_heading: candidate.start.heading,
        end_lat: candidate.end.lat, end_lng: candidate.end.lng, end_accuracy: candidate.end.accuracy,
        end_altitude: candidate.end.altitude, end_speed: candidate.end.speed, end_heading: candidate.end.heading,
        media_hash: mediaHash, file_size: videoBuffer.length, mime_type: candidate.mimeType, file_name: candidate.fileName,
        duration_seconds: candidate.durationSeconds,
        note: candidate.note, business_name: candidate.businessName, gstin: candidate.gstin,
        selected_venue_name: candidate.venue?.name || null,
        selected_venue_address: candidate.venue?.address || null,
        selected_venue_place_provider_id: candidate.venue?.placeProviderId || null,
        selected_venue_provider: candidate.venue?.provider || null,
        selected_venue_city: candidate.venue?.city || null,
        selected_venue_latitude: candidate.venue?.latitude || null,
        selected_venue_longitude: candidate.venue?.longitude || null,
        device_context: candidate.device_snapshot || { capturedAt: candidate.start.localTime, deviceName: candidate.deviceModel, osName: candidate.deviceModel, osVersion: candidate.osVersion },
        radio_evidence: candidate.radioEvidence,
        declared_context: candidate.declaredContext,
        source_classifier_mode: candidate.sourceClassifierMode,
    };
    const sub = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions`, {
        method: 'POST', headers: authHeaders(token), body: JSON.stringify(subBody),
    }));
    const submissionId = sub.submission_id;
    if (!submissionId) throw new Error(`no submission_id: ${JSON.stringify(sub)}`);

    const fd = new FormData();
    fd.append('video', new Blob([videoBuffer], { type: candidate.mimeType }), candidate.fileName);
    const up = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/upload`, {
        method: 'POST', headers: { Authorization: `Bearer ${token}` }, body: fd,
    }));
    if (up.status !== 'uploaded') throw new Error(`upload failed: ${JSON.stringify(up)}`);

    const signed = {
        installId, deviceKeyId, sessionId, sessionNonce,
        mediaSha256: mediaHash, localStartTime: candidate.start.localTime, localEndTime: candidate.end.localTime,
        durationSeconds: String(candidate.durationSeconds), startLat: String(candidate.start.lat), startLng: String(candidate.start.lng),
        endLat: String(candidate.end.lat), endLng: String(candidate.end.lng),
    };
    const sig = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, keys.privateKey, new TextEncoder().encode(canonicalize(signed)));
    const fin = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/finalize`, {
        method: 'POST', headers: authHeaders(token),
        body: JSON.stringify({ media_hash: mediaHash, signature: b64(sig), signed_payload: signed }),
    }));
    if (!fin.has_valid_signature) throw new Error(`finalize did not validate signature: ${JSON.stringify(fin)}`);

    return { submissionId, token, label: candidate.label };
}

async function pollStatus(token, submissionId, { timeoutMs = 60000, intervalMs = 2000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const status = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${submissionId}/status`, { headers: authHeaders(token) }));
        if (status.status && status.status !== 'received' && status.status !== 'uploaded' && status.status !== 'stored') {
            return status;
        }
        await sleep(intervalMs);
    }
    return null;
}

async function adminLogin() {
    const accounts = await j(await fetch(`${BASE}/api/auth/demo-accounts`));
    const admin = accounts.accounts.find((a) => a.email === 'admin@snitch.local');
    const login = await j(await fetch(`${BASE}/api/auth/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: admin.email, password: process.env.SNITCH_DEMO_PASSWORD || 'snitch-demo-2026', totpCode: admin.currentTotpCode }),
    }));
    if (!login.token) throw new Error(`admin login failed: ${JSON.stringify(login)}`);
    return login.token;
}

const LOCAL_DATA_FILE = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'data', 'platform-db.json');

async function findReportIdForSubmission(submissionId) {
    const data = await readJson(LOCAL_DATA_FILE);
    const sub = data.production?.submissions?.find((s) => s.id === submissionId);
    return sub?.report_ids?.[0] || null;
}

async function pollReportViaAdmin(adminToken, reportId, { timeoutMs = 5 * 60 * 1000, intervalMs = 4000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const res = await fetch(`${BASE}/api/portal/reports/${reportId}`, { headers: authHeaders(adminToken) });
        if (res.ok) {
            const body = await j(res);
            last = body.report;
            if (last?.processingStage === 'full' || last?.processing_stage === 'full') return last;
        }
        await sleep(intervalMs);
    }
    return last;
}

async function main() {
    const candidates = await buildCandidates();
    const alreadyDone = Object.values(ALREADY_SUBMITTED);
    console.log(`${alreadyDone.length} legacy capture(s) already submitted in a prior partial run (Phase 1 in flight).`);
    console.log(`Replaying the remaining ${candidates.length} legacy captures through ${BASE} ...\n`);

    const results = [];
    for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        process.stdout.write(`[${i + 1}/${candidates.length}] ${candidate.label} ... `);
        try {
            const r = await replayCandidate(candidate, i);
            console.log(`submitted (submission ${r.submissionId})`);
            results.push(r);
        } catch (error) {
            console.log(`FAILED: ${error.message}`);
        }
    }

    console.log('\nWaiting for Phase 1 (quick ACRCloud ID) to complete on each newly-submitted capture...');
    for (const r of results) {
        const status = await pollStatus(r.token, r.submissionId);
        r.phase1Status = status?.status || 'timeout';
        r.song = status?.song || null;
        console.log(`  ${r.label} -> ${r.phase1Status}${r.song ? ` (${r.song.title} — ${r.song.artist})` : ''}`);
    }

    console.log('\nLogging in as admin to trigger Phase 2 (Demucs/forensics/AI) for everything pending...');
    const adminToken = await adminLogin();
    const batch = await j(await fetch(`${BASE}/api/admin/v2/process-advanced/batch`, {
        method: 'POST', headers: authHeaders(adminToken),
    }));
    console.log(`Queued ${batch.queued} submission(s) for advanced processing (demucs_backend=${batch.demucs_backend}).`);

    console.log('\nWaiting for Phase 2 to finish on the already-submitted captures (this calls Demucs + Groq)...');
    for (const done of alreadyDone) {
        if (!done.reportId) done.reportId = await findReportIdForSubmission(done.submissionId);
        if (!done.reportId) { console.log(`  ${done.label} -> no report yet (Phase 1 may still be running), skipping Phase 2 wait`); continue; }
        const report = await pollReportViaAdmin(adminToken, done.reportId);
        done.phase2 = report?.processingStage === 'full' || report?.processing_stage === 'full';
        done.title = report?.title;
        done.artist = report?.artist;
        console.log(`  ${done.label} -> ${done.phase2 ? `Phase 2 complete (${done.title} — ${done.artist})` : 'still processing (check CRM later)'}`);
    }

    console.log('\nWaiting for Phase 2 to finish on the newly-submitted captures...');
    for (const r of results) {
        const deadline = Date.now() + 5 * 60 * 1000;
        let finalStage = null;
        while (Date.now() < deadline) {
            const status = await j(await fetch(`${BASE}/api/mobile/v2/capture/submissions/${r.submissionId}/status`, { headers: authHeaders(r.token) }));
            if (status.processing_stage === 'full') { finalStage = status; break; }
            await sleep(4000);
        }
        r.phase2 = finalStage;
        console.log(`  ${r.label} -> ${finalStage ? 'Phase 2 complete' : 'still processing (check CRM later)'}`);
    }

    console.log('\n=== Summary ===');
    for (const done of alreadyDone) {
        console.log(`${done.label}\n  submission_id: ${done.submissionId}\n  phase2: ${done.phase2 ? `done — ${done.title} / ${done.artist}` : 'pending'}\n`);
    }
    for (const r of results) {
        console.log(`${r.label}\n  submission_id: ${r.submissionId}\n  phase1: ${r.phase1Status}${r.song ? ` — ${r.song.title} / ${r.song.artist}` : ''}\n  phase2: ${r.phase2 ? 'done' : 'pending'}\n`);
    }
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
