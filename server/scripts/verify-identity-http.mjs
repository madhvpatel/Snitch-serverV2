// HTTP integration test — Device Identity & Key Lifecycle v1, end to end against
// a running server. Locks the on-device flow proven 2026-07-15 into CI:
// phone-primary signup → phone verify → finish-setup → install → reinstall 409
// → OTP re-enrollment → capture unblocked.
//
// Requires the server to run with the MOCK OTP verifier:
//   SNITCH_OTP_VERIFIER=mock SNITCH_OTP_TEST_CODE=<code>
// Pass the same code as OTP_CODE (default 000000). Uses only the identity
// surface — the capture/upload/finalize pipeline has its own e2e tests.
//
// Run: BASE=http://localhost:3001 OTP_CODE=000000 node scripts/verify-identity-http.mjs

import crypto from 'crypto';

const BASE = process.env.BASE || 'http://localhost:3001';
const OTP = process.env.OTP_CODE || '000000';

let fails = 0;
const ok = (name, cond, detail) => {
    console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}${cond ? '' : `  →  ${detail ?? ''}`}`);
    if (!cond) fails += 1;
};

const req = async (method, path, body, token) => {
    const res = await fetch(`${BASE}/api${path}`, {
        method,
        headers: {
            'Content-Type': 'application/json',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { json = { raw: text }; }
    return { status: res.status, body: json };
};

const genPhone = () => `+91${String(Math.floor(1e9 + Math.random() * 8.999e9))}`;
const spkiKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const run = async () => {
    console.log(`identity HTTP e2e → ${BASE}`);
    const phone = genPhone();
    const otherPhone = genPhone();

    // ── Phone-primary signup ─────────────────────────────────────────────────
    const s = await req('POST', '/mobile/auth/signup', { phone_e164: phone, password: 'test-pass-123' });
    ok('signup by phone → 200, phone set, email null, phone_verified false',
        s.status === 200 && s.body.phone_e164 === phone && s.body.email === null && s.body.phone_verified === false && !!s.body.token,
        JSON.stringify(s.body));
    const token = s.body.token;

    ok('duplicate phone → 409',
        (await req('POST', '/mobile/auth/signup', { phone_e164: phone, password: 'x1234567' })).status === 409);
    ok('signup without phone → 400',
        (await req('POST', '/mobile/auth/signup', { email: 'a@b.com', password: 'x1234567' })).status === 400);

    // ── Login by phone identifier ────────────────────────────────────────────
    const l = await req('POST', '/mobile/auth/login', { identifier: phone, password: 'test-pass-123' });
    ok('login by phone → 200 with same user', l.status === 200 && l.body.user_id === s.body.user_id);
    ok('login wrong password → 401',
        (await req('POST', '/mobile/auth/login', { identifier: phone, password: 'nope1234' })).status === 401);

    // ── Signup phone verification (locked to the signup number) ──────────────
    ok('me → phone_verified false pre-verify',
        (await req('GET', '/mobile/auth/me', null, token)).body.phone_verified === false);
    ok('phone/request other number → 403 phone_mismatch',
        (await req('POST', '/mobile/identity/phone/request', { phone_e164: otherPhone }, token)).body.code === 'phone_mismatch');
    ok('phone/request signup number → 200 sent',
        (await req('POST', '/mobile/identity/phone/request', { phone_e164: phone }, token)).body.sent === true);
    ok('phone/verify wrong code → 401',
        (await req('POST', '/mobile/identity/phone/verify', { phone_e164: phone, code: '999999' }, token)).status === 401);
    const pv = await req('POST', '/mobile/identity/phone/verify', { phone_e164: phone, code: OTP }, token);
    ok('phone/verify correct code → phone_verified true', pv.status === 200 && pv.body.phone_verified === true, JSON.stringify(pv.body));
    ok('me → phone_verified true after verify',
        (await req('GET', '/mobile/auth/me', null, token)).body.phone_verified === true);

    // ── Finish account setup: optional email, then login by it (legacy path) ─
    const email = `setup_${Date.now()}@example.com`;
    ok('complete-setup attaches email → 200',
        (await req('POST', '/mobile/auth/complete-setup', { email, displayName: 'Test Snitcher' }, token)).status === 200);
    ok('login by attached email → 200 same user',
        (await req('POST', '/mobile/auth/login', { identifier: email, password: 'test-pass-123' })).body.user_id === s.body.user_id);

    // ── Install (first enrollment) + capture allowed ─────────────────────────
    const inst = await req('POST', '/mobile/capture/install',
        { device_model: 'PixelTest', os_version: 'android 14', app_version: '1.0.0', public_key: spkiKey() }, token);
    ok('install first key → 200 enrolled', inst.status === 200 && !!inst.body.install_id, JSON.stringify(inst.body));
    const installId = inst.body.install_id;
    ok('session before rotation → 200 (capture allowed)',
        (await req('POST', '/mobile/capture/session', { install_id: installId }, token)).status === 200);

    // ── Reinstall: same install, new key → OTP-gated rotation ────────────────
    const reinstall = await req('POST', '/mobile/capture/install',
        { device_model: 'PixelTest', os_version: 'android 14', app_version: '1.0.0', public_key: spkiKey() }, token);
    ok('reinstall differing key → 409 device_key_rotation_required + challenge + phone on file',
        reinstall.status === 409 && reinstall.body.code === 'device_key_rotation_required'
        && !!reinstall.body.challenge_id && reinstall.body.phone_on_file === true && !!reinstall.body.phone_e164_masked,
        JSON.stringify(reinstall.body));
    const challengeId = reinstall.body.challenge_id;

    ok('session while pending → 409 enrollment_incomplete (capture blocked)',
        (await req('POST', '/mobile/capture/session', { install_id: installId }, token)).body.code === 'enrollment_incomplete');

    // ── OTP re-enrollment ────────────────────────────────────────────────────
    ok('otp/request with a different number → 403 phone_mismatch',
        (await req('POST', '/mobile/identity/otp/request',
            { challenge_id: challengeId, install_id: installId, phone_e164: otherPhone }, token)).body.code === 'phone_mismatch');
    ok('otp/request with a wrong install → 403 binding mismatch',
        (await req('POST', '/mobile/identity/otp/request',
            { challenge_id: challengeId, install_id: 'bogus-install', phone_e164: phone }, token)).body.code === 'challenge_binding_mismatch');
    const otpReq = await req('POST', '/mobile/identity/otp/request',
        { challenge_id: challengeId, install_id: installId }, token);
    ok('otp/request on-file (null phone) → 200 sent to masked number',
        otpReq.body.sent === true && otpReq.body.phone_on_file === true && !!otpReq.body.phone_e164_masked, JSON.stringify(otpReq.body));
    ok('otp/verify wrong code → 401',
        (await req('POST', '/mobile/identity/otp/verify',
            { challenge_id: challengeId, install_id: installId, code: '999999' }, token)).status === 401);
    const verify = await req('POST', '/mobile/identity/otp/verify',
        { challenge_id: challengeId, install_id: installId, code: OTP }, token);
    ok('otp/verify correct code → enrolled with new device_key_id',
        verify.status === 200 && verify.body.enrolled === true && !!verify.body.device_key_id, JSON.stringify(verify.body));

    // ── Capture unblocked + idempotent replay ────────────────────────────────
    ok('session after re-enroll → 200 (capture unblocked)',
        (await req('POST', '/mobile/capture/session', { install_id: installId }, token)).status === 200);
    const replay = await req('POST', '/mobile/identity/otp/verify',
        { challenge_id: challengeId, install_id: installId, code: OTP }, token);
    ok('replayed otp/verify → idempotent success (no double activation)',
        replay.status === 200 && replay.body.enrolled === true && replay.body.idempotent === true, JSON.stringify(replay.body));

    console.log(fails ? `\n${fails} FAILURE(S)` : '\nAll identity HTTP e2e checks passed.');
    process.exit(fails ? 1 : 0);
};

run().catch((e) => { console.error('identity HTTP e2e crashed:', e); process.exit(1); });
