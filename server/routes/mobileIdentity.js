// Mobile identity router — OTP-gated re-enrollment (Device Identity & Key
// Lifecycle v1) and signup phone verification (spec addendum 2026-07-15).
// Extracted from index.js (routes phase). Absolute paths, mounted via
// app.use(router) with no prefix.
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import { requireMobileAuth } from '../mobileAuth.js';
import { readPilotData, mutatePilotData } from '../repositories/pilotPgRepository.js';
import { getOtpVerifier } from '../otpVerifier.js';
import { maskPhone } from '../lib/phoneMask.js';
import { pickFirstDefined } from '../lib/pickFirstDefined.js';
import {
    mirrorMobileUser,
    findActiveUserSim as prodFindActiveUserSim,
    findDeviceKeys as prodFindDeviceKeys,
    keyFingerprint as prodKeyFingerprint,
    insertIdentityEvent as prodInsertIdentityEvent,
    upsertUserSim as prodUpsertUserSim,
    getLiveEnrollmentChallenge as prodGetLiveEnrollmentChallenge,
    activateReenrolledKey as prodActivateReenrolledKey,
} from '../productionStore.js';

const router = express.Router();

// ─── OTP-gated re-enrollment (Device Identity & Key Lifecycle v1) ────────────

const E164_RE = /^\+[1-9]\d{6,14}$/;

// Resolve which phone a re-enrollment OTP may go to. Once a verified phone is
// on file, the OTP MUST go to that number — a reinstalling attacker with stolen
// account credentials cannot redirect the code to their own phone (this is the
// continuity-of-person upgrade, spec addendum 2026-07-15). Accounts with no
// phone on file (pre-addendum signups) fall back to the supplied number.
const resolveReenrollPhone = (data, mobileUser, suppliedPhone) => {
    const sim = prodFindActiveUserSim(data, mobileUser.id);
    // Strongest anchor first: the verified sim, then the phone the account was
    // created with (phone-primary identity), then — legacy email accounts with
    // neither — the supplied number.
    const anchor = sim?.phone_e164 || mobileUser.phoneE164 || null;
    if (anchor) {
        if (suppliedPhone && suppliedPhone !== anchor) {
            return { error: 'phone_mismatch', masked: maskPhone(anchor) };
        }
        return { phone: anchor, onFile: true, masked: maskPhone(anchor) };
    }
    if (!E164_RE.test(String(suppliedPhone || ''))) {
        return { error: 'phone_required' };
    }
    return { phone: suppliedPhone, onFile: false, masked: maskPhone(suppliedPhone) };
};

// Send an OTP to the phone for a live re-enrollment challenge. The verifier is
// fail-closed (mock only in dev; none = reject). Emits phone_verification_requested.
router.post('/api/mobile/identity/otp/request', requireMobileAuth, asyncRoute(async (req, res) => {
    const p = (a, b) => pickFirstDefined(req.body?.[a], req.body?.[b]);
    const challengeId = p('challenge_id', 'challengeId');
    const installId = p('install_id', 'installId');
    const suppliedPhone = p('phone_e164', 'phoneE164');
    if (!challengeId || !installId) {
        return res.status(400).json({ error: 'challenge_id and install_id are required' });
    }

    const data = await readPilotData({ userId: req.mobileUser.id, installId });
    const { challenge, reason } = prodGetLiveEnrollmentChallenge(data, {
        challengeId, installId, mobileUserId: req.mobileUser.id,
    });
    if (!challenge) {
        return res.status(reason === 'binding_mismatch' ? 403 : 409)
            .json({ code: `challenge_${reason}`, error: `Enrollment challenge is ${reason.replace('_', ' ')}.` });
    }

    const resolved = resolveReenrollPhone(data, req.mobileUser, suppliedPhone || null);
    if (resolved.error === 'phone_mismatch') {
        return res.status(403).json({
            code: 'phone_mismatch',
            error: `Re-enrollment codes go to your verified number ${resolved.masked}. Use that number.`,
            phone_e164_masked: resolved.masked,
        });
    }
    if (resolved.error) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required.' });
    }
    const phone = resolved.phone;

    await getOtpVerifier().send(challengeId, phone);
    await mutatePilotData({ userId: req.mobileUser.id, installId }, (draft) => prodInsertIdentityEvent(draft, {
        mobile_user_id: req.mobileUser.id,
        install_id: installId,
        event_type: 'phone_verification_requested',
        actor_type: 'snitcher',
        actor_id: req.mobileUser.id,
        payload: { challenge_id: challengeId, phone_e164_masked: resolved.masked, verifier: getOtpVerifier().name, phone_on_file: resolved.onFile },
    }));
    res.json({ sent: true, challenge_id: challengeId, phone_e164_masked: resolved.masked, phone_on_file: resolved.onFile });
}));

// Verify the OTP and, on success, activate the re-enrolled key (retire the old
// one) and record the verified phone. Idempotent for the missed-response retry.
router.post('/api/mobile/identity/otp/verify', requireMobileAuth, asyncRoute(async (req, res) => {
    const p = (a, b) => pickFirstDefined(req.body?.[a], req.body?.[b]);
    const challengeId = p('challenge_id', 'challengeId');
    const installId = p('install_id', 'installId');
    const suppliedPhone = p('phone_e164', 'phoneE164');
    const code = p('code', 'otp');
    if (!challengeId || !installId || !code) {
        return res.status(400).json({ error: 'challenge_id, install_id and code are required' });
    }

    const data = await readPilotData({ userId: req.mobileUser.id, installId });
    // Same on-file rule as /otp/request: the code is only ever checked against
    // the verified number when one exists.
    const resolved = resolveReenrollPhone(data, req.mobileUser, suppliedPhone || null);
    if (resolved.error === 'phone_mismatch') {
        return res.status(403).json({ code: 'phone_mismatch', error: 'Codes are sent to your verified number only.', phone_e164_masked: resolved.masked });
    }
    if (resolved.error) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required.' });
    }
    const phone = resolved.phone;
    const live = prodGetLiveEnrollmentChallenge(data, { challengeId, installId, mobileUserId: req.mobileUser.id });
    // Missed-response retry: challenge already consumed but the new key is
    // active → idempotent success (spec §7).
    if (!live.challenge && live.reason === 'binding_mismatch') {
        return res.status(403).json({ code: 'challenge_binding_mismatch', error: 'This challenge does not belong to this device/account.' });
    }
    if (live.reason === 'already_consumed') {
        const active = prodFindDeviceKeys(data, installId).find((k) => k.status === 'active');
        if (active && prodKeyFingerprint(active.public_key) === live.challenge.new_public_key_fp) {
            return res.json({ enrolled: true, device_key_id: active.id, idempotent: true });
        }
        return res.status(409).json({ code: 'challenge_already_consumed', error: 'Enrollment challenge was already used.' });
    }
    if (!live.challenge) {
        return res.status(409).json({ code: `challenge_${live.reason}`, error: `Enrollment challenge is ${live.reason.replace('_', ' ')}.` });
    }

    const ok = await getOtpVerifier().check(challengeId, phone, code);
    if (!ok) {
        return res.status(401).json({ code: 'otp_invalid', error: 'That code is incorrect or expired.' });
    }

    const result = await mutatePilotData({ userId: req.mobileUser.id, installId }, (draft) => {
        // Re-validate inside the transaction (TOCTOU): another verify may have
        // consumed it. activateReenrolledKey is idempotent on an already-active key.
        const fresh = prodGetLiveEnrollmentChallenge(draft, { challengeId, installId, mobileUserId: req.mobileUser.id });
        const challenge = fresh.challenge || draft.production.enrollment_challenges.find((c) => c.id === challengeId);
        if (!challenge) return { error: 'challenge_vanished' };
        prodUpsertUserSim(draft, { mobileUserId: req.mobileUser.id, phoneE164: phone, verifiedAt: new Date().toISOString() });
        prodInsertIdentityEvent(draft, {
            mobile_user_id: req.mobileUser.id,
            install_id: installId,
            event_type: 'phone_verified',
            actor_type: 'snitcher',
            actor_id: req.mobileUser.id,
            payload: { challenge_id: challengeId },
        });
        return prodActivateReenrolledKey(draft, { installId, challenge, reason: 'reinstall', authorizationMethod: 'otp' });
    });

    if (result.error || result.outcome === 'no_pending_key') {
        return res.status(409).json({ code: 'reenrollment_failed', error: 'No pending key to activate for this challenge.' });
    }
    res.json({ enrolled: true, device_key_id: result.activeKey.id });
}));

// ─── Signup phone verification (spec addendum 2026-07-15) ───────────────────
// Binds a verified phone to the account at signup so later re-enrollments are
// continuity-of-person (the reinstall OTP goes to THIS number). Same verifier,
// same user_sims/identity_events plumbing as re-enrollment; no challenge row is
// needed — the account is already authenticated and no key is being swapped.
// Verification is keyed `phone:<user_id>` (Twilio Verify keys on the number).

router.post('/api/mobile/identity/phone/request', requireMobileAuth, asyncRoute(async (req, res) => {
    const phone = pickFirstDefined(req.body?.phone_e164, req.body?.phoneE164);
    if (!E164_RE.test(String(phone || ''))) {
        return res.status(400).json({ code: 'phone_required', error: 'A valid E.164 phone_e164 is required, e.g. +919812345678.' });
    }

    const data = await readPilotData({ userId: req.mobileUser.id });
    const sim = prodFindActiveUserSim(data, req.mobileUser.id);
    // v1: changing an already-verified number is out of scope (would need
    // possession proof of the OLD number). Re-verifying the same number is fine.
    if (sim && sim.phone_e164 !== phone) {
        return res.status(403).json({
            code: 'phone_change_not_allowed',
            error: `This account is verified with ${maskPhone(sim.phone_e164)}. Changing numbers requires support.`,
            phone_e164_masked: maskPhone(sim.phone_e164),
        });
    }
    // Phone-primary identity: the verification target must be the number the
    // account was created with — it IS the account identifier.
    if (!sim && req.mobileUser.phoneE164 && req.mobileUser.phoneE164 !== phone) {
        return res.status(403).json({
            code: 'phone_mismatch',
            error: `Verify the number this account was created with (${maskPhone(req.mobileUser.phoneE164)}).`,
            phone_e164_masked: maskPhone(req.mobileUser.phoneE164),
        });
    }

    await getOtpVerifier().send(`phone:${req.mobileUser.id}`, phone);
    await mutatePilotData({ userId: req.mobileUser.id }, (draft) => prodInsertIdentityEvent(draft, {
        mobile_user_id: req.mobileUser.id,
        install_id: null,
        event_type: 'phone_verification_requested',
        actor_type: 'snitcher',
        actor_id: req.mobileUser.id,
        payload: { context: 'signup', phone_e164_masked: maskPhone(phone), verifier: getOtpVerifier().name },
    }));
    res.json({ sent: true, phone_e164_masked: maskPhone(phone) });
}));

router.post('/api/mobile/identity/phone/verify', requireMobileAuth, asyncRoute(async (req, res) => {
    const phone = pickFirstDefined(req.body?.phone_e164, req.body?.phoneE164);
    const code = pickFirstDefined(req.body?.code, req.body?.otp);
    if (!E164_RE.test(String(phone || '')) || !code) {
        return res.status(400).json({ error: 'phone_e164 and code are required' });
    }

    const data = await readPilotData({ userId: req.mobileUser.id });
    const sim = prodFindActiveUserSim(data, req.mobileUser.id);
    if (sim && sim.phone_e164 === phone) {
        // Already verified with this number — idempotent success (client retry).
        return res.json({ phone_verified: true, phone_e164_masked: maskPhone(phone), idempotent: true });
    }
    if (sim && sim.phone_e164 !== phone) {
        return res.status(403).json({ code: 'phone_change_not_allowed', error: 'This account already has a verified number.', phone_e164_masked: maskPhone(sim.phone_e164) });
    }
    if (!sim && req.mobileUser.phoneE164 && req.mobileUser.phoneE164 !== phone) {
        return res.status(403).json({ code: 'phone_mismatch', error: 'Verify the number this account was created with.', phone_e164_masked: maskPhone(req.mobileUser.phoneE164) });
    }

    const ok = await getOtpVerifier().check(`phone:${req.mobileUser.id}`, phone, code);
    if (!ok) {
        return res.status(401).json({ code: 'otp_invalid', error: 'That code is incorrect or expired.' });
    }

    await mutatePilotData({ userId: req.mobileUser.id }, (draft) => {
        // FK rule: production.mobile_users must exist before user_sims references it.
        const legacyUser = draft.mobileUsers.find((u) => u.id === req.mobileUser.id) || req.mobileUser;
        mirrorMobileUser(draft, legacyUser);
        const simRow = prodUpsertUserSim(draft, { mobileUserId: req.mobileUser.id, phoneE164: phone, verifiedAt: new Date().toISOString() });
        prodInsertIdentityEvent(draft, {
            mobile_user_id: req.mobileUser.id,
            install_id: null,
            event_type: 'phone_verified',
            actor_type: 'snitcher',
            actor_id: req.mobileUser.id,
            payload: { context: 'signup', user_sim_id: simRow.id },
        });
    });
    res.json({ phone_verified: true, phone_e164_masked: maskPhone(phone) });
}));

export default router;
