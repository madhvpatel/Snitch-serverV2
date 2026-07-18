// Regression: Device Identity & Key Lifecycle v1 (docs/device-identity-and-key-lifecycle-v1.md).
// Drives the store helpers + OTP verifier in-memory (no DB) so the reinstall
// re-enrollment + historical-key-pinning logic is deterministically covered.
// Seeds the priority-#5 regression suite. Run: node scripts/verify-reenrollment.mjs

import crypto from 'crypto';
import {
    productionTableDefaults,
} from '../productionSchema.js';
import {
    recordDeviceKeyEnrollment,
    createEnrollmentChallenge,
    getLiveEnrollmentChallenge,
    activateReenrolledKey,
    findSigningKeyForSession,
    keyFingerprint,
    findDeviceKeys,
    upsertUserSim,
    findActiveUserSim,
} from '../productionStore.js';
import { getOtpVerifier } from '../otpVerifier.js';

let failures = 0;
const ok = (name, cond) => {
    console.log(`  ${cond ? 'ok  ' : 'FAIL'} ${name}`);
    if (!cond) failures += 1;
};

// A realistic SPKI-base64 public key, like the app enrolls.
const newPubKey = () => crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' })
    .publicKey.export({ type: 'spki', format: 'der' }).toString('base64');

const freshData = () => {
    const data = { production: productionTableDefaults() };
    data.production.mobile_users.push({ id: 'u1' });
    data.production.device_installs.push({ install_id: 'inst1', mobile_user_id: 'u1', public_key: null, device_key_id: 'dk-stable' });
    return data;
};
const install = (data) => data.production.device_installs[0];
const events = (data) => data.production.identity_events.map((e) => e.event_type);

// ── 1. Fresh install → first enrollment ──────────────────────────────────────
console.log('device key lifecycle v1');
{
    const data = freshData();
    const k1 = newPubKey();
    const r = recordDeviceKeyEnrollment(data, { install: install(data), publicKey: k1, actorId: 'u1' });
    ok('fresh install first key → enrolled + active', r.outcome === 'enrolled' && r.activeKey.status === 'active');
    ok('  key_enrolled event emitted', events(data).includes('key_enrolled'));
    ok('  same key again → unchanged (no rotation)',
        recordDeviceKeyEnrollment(data, { install: install(data), publicKey: k1, actorId: 'u1' }).outcome === 'unchanged');
}

// ── 2. Reinstall → OTP re-enrollment (old retired, new active) ───────────────
{
    const data = freshData();
    const oldKey = newPubKey();
    recordDeviceKeyEnrollment(data, { install: install(data), publicKey: oldKey, actorId: 'u1' });
    const oldRow = findDeviceKeys(data, 'inst1').find((k) => k.status === 'active');

    // reinstall presents a different key → pending rotation
    const reKey = newPubKey();
    const pend = recordDeviceKeyEnrollment(data, { install: install(data), publicKey: reKey, actorId: 'u1' });
    ok('reinstall differing key → rotation_pending', pend.outcome === 'rotation_pending');
    ok('  old key still active until OTP', findDeviceKeys(data, 'inst1').find((k) => k.status === 'active')?.public_key === oldKey);

    const challenge = createEnrollmentChallenge(data, { install: install(data), newPublicKey: reKey, mobileUserId: 'u1' });
    ok('  enrollment_challenge_issued event', events(data).includes('enrollment_challenge_issued'));

    // 10. Unauthorized replacement-key attempt — wrong install binding
    ok('binding mismatch rejected (wrong install)',
        getLiveEnrollmentChallenge(data, { challengeId: challenge.id, installId: 'other', mobileUserId: 'u1' }).reason === 'binding_mismatch');

    const live = getLiveEnrollmentChallenge(data, { challengeId: challenge.id, installId: 'inst1', mobileUserId: 'u1' });
    ok('  live challenge resolves ok', live.reason === 'ok');

    const act = activateReenrolledKey(data, { installId: 'inst1', challenge: live.challenge });
    ok('activate → reenrolled', act.outcome === 'reenrolled');
    ok('  old key retired', findDeviceKeys(data, 'inst1').find((k) => k.id === oldRow.id).status === 'retired');
    ok('  new key active', act.activeKey.status === 'active' && act.activeKey.public_key === reKey);
    ok('  exactly one active key (one-active invariant)',
        findDeviceKeys(data, 'inst1').filter((k) => k.status === 'active').length === 1);
    ok('  device_reenrolled event with old+new fingerprints', (() => {
        const ev = data.production.identity_events.find((e) => e.event_type === 'device_reenrolled');
        return ev && ev.payload.old_public_key_fp === keyFingerprint(oldKey)
            && ev.payload.new_public_key_fp === keyFingerprint(reKey)
            && ev.payload.authorization_method === 'otp' && ev.payload.reason === 'reinstall';
    })());
    ok('  challenge consumed', data.production.enrollment_challenges[0].status === 'consumed');

    // 11. Backend retry after enrollment OK but client missed response → idempotent
    const retry = activateReenrolledKey(data, { installId: 'inst1', challenge: data.production.enrollment_challenges[0] });
    ok('idempotent retry → already_active no-op', retry.outcome === 'already_active'
        && findDeviceKeys(data, 'inst1').filter((k) => k.status === 'active').length === 1);

    // 9. Replay of an old (consumed) enrollment request rejected
    ok('replay of consumed challenge rejected',
        getLiveEnrollmentChallenge(data, { challengeId: challenge.id, installId: 'inst1', mobileUserId: 'u1' }).reason === 'already_consumed');
}

// ── 8 + §6. Historical verification: capture signed by a retired key ─────────
{
    const data = freshData();
    const oldKey = newPubKey();
    recordDeviceKeyEnrollment(data, { install: install(data), publicKey: oldKey, actorId: 'u1' });
    const oldRow = findDeviceKeys(data, 'inst1').find((k) => k.status === 'active');
    // Force a known activated_at for the old key.
    oldRow.activated_at = '2026-01-01T00:00:00.000Z';

    const reKey = newPubKey();
    recordDeviceKeyEnrollment(data, { install: install(data), publicKey: reKey, actorId: 'u1' });
    const challenge = createEnrollmentChallenge(data, { install: install(data), newPublicKey: reKey, mobileUserId: 'u1' });
    const act = activateReenrolledKey(data, { installId: 'inst1', challenge });
    const rotatedAt = act.activeKey.activated_at; // new key activated_at == old retired_at

    // A capture whose session was issued BEFORE the rotation must resolve to the OLD key.
    const beforeKey = findSigningKeyForSession(data, 'inst1', '2026-03-01T00:00:00.000Z');
    ok('capture before rotation → verified by retired historical key',
        beforeKey && beforeKey.id === oldRow.id && beforeKey.status === 'retired');

    // A capture issued AFTER the rotation resolves to the NEW key.
    const afterTime = new Date(new Date(rotatedAt).getTime() + 60000).toISOString();
    const afterKey = findSigningKeyForSession(data, 'inst1', afterTime);
    ok('capture after rotation → verified by new active key',
        afterKey && afterKey.public_key === reKey && afterKey.status === 'active');

    // Active-window bound: a capture issued before the old key even existed → no key (reject).
    ok('capture predating all keys → no window key (rejected)',
        findSigningKeyForSession(data, 'inst1', '2025-01-01T00:00:00.000Z') === null);
}

// ── OTP verifier fail-closed ─────────────────────────────────────────────────
{
    const prev = { v: process.env.SNITCH_OTP_VERIFIER, c: process.env.SNITCH_OTP_TEST_CODE, e: process.env.NODE_ENV };
    // reset module cache by re-importing with a cache-busting query
    const load = async () => (await import(`../otpVerifier.js?bust=${Math.random()}`));

    process.env.NODE_ENV = 'development';
    process.env.SNITCH_OTP_VERIFIER = 'mock';
    process.env.SNITCH_OTP_TEST_CODE = '424242';
    const { getOtpVerifier: getDev } = await load();
    const mock = getDev();
    ok('mock accepts the test code', (await mock.check('c', '+15551234567', '424242')) === true);
    ok('mock rejects a wrong code', (await mock.check('c', '+15551234567', '000000')) === false);

    process.env.SNITCH_OTP_VERIFIER = 'none';
    const { getOtpVerifier: getNone } = await load();
    ok('unconfigured verifier rejects (fail-closed)', (await getNone().check('c', '+1', 'x')) === false);

    process.env.NODE_ENV = 'production';
    process.env.SNITCH_OTP_VERIFIER = 'mock';
    const { getOtpVerifier: getProd } = await load();
    let threw = false;
    try { getProd(); } catch { threw = true; }
    ok('mock REFUSED under NODE_ENV=production (fail-closed boot)', threw);

    process.env.SNITCH_OTP_VERIFIER = prev.v; process.env.SNITCH_OTP_TEST_CODE = prev.c; process.env.NODE_ENV = prev.e;
}

// ── Signup phone binding (spec addendum 2026-07-15) ─────────────────────────
{
    const data = freshData();
    ok('no phone on file initially', findActiveUserSim(data, 'u1') === null);
    upsertUserSim(data, { mobileUserId: 'u1', phoneE164: '+919812345678' });
    ok('verified phone becomes the active sim', findActiveUserSim(data, 'u1')?.phone_e164 === '+919812345678');
    upsertUserSim(data, { mobileUserId: 'u1', phoneE164: '+919899999999' });
    const sims = data.production.user_sims.filter((s) => s.mobile_user_id === 'u1');
    ok('one active sim per user; prior number → replaced',
        findActiveUserSim(data, 'u1')?.phone_e164 === '+919899999999'
        && sims.filter((s) => s.status === 'active').length === 1
        && sims.find((s) => s.phone_e164 === '+919812345678')?.status === 'replaced');
    // Re-verifying the current number is idempotent (stays the single active row).
    upsertUserSim(data, { mobileUserId: 'u1', phoneE164: '+919899999999' });
    ok('re-verifying same number is idempotent',
        data.production.user_sims.filter((s) => s.mobile_user_id === 'u1' && s.status === 'active').length === 1);
}

// ── keyFingerprint ───────────────────────────────────────────────────────────
{
    const k = newPubKey();
    ok('fingerprint deterministic + fp: prefix',
        keyFingerprint(k) === keyFingerprint(k) && /^fp:[0-9a-f]{16}$/.test(keyFingerprint(k)));
}

console.log(failures ? `\n${failures} FAILURE(S)` : '\nAll device key lifecycle checks passed.');
process.exit(failures ? 1 : 0);
