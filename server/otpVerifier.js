// OTP verifier — pluggable, FAIL CLOSED (Device Identity & Key Lifecycle v1 §8).
//
// INVARIANT `OTP-FAIL-CLOSED` (mirrors the prod boot-refusal of
// DEMO_FORCE_SIGNATURE_VERIFIED, which gates on NODE_ENV==='production' — see
// index.js):
//   1. The mock verifier (accepts a fixed SNITCH_OTP_TEST_CODE) HARD-REFUSES to
//      load under NODE_ENV=production. Boot fails loudly rather than silently
//      accepting a backdoor code in production. NOTE: the pg store driver is NOT
//      the prod signal — the local UAT box runs driver=pg and MUST be able to
//      use the mock for the reinstall E2E, exactly as it can use demo accounts.
//   2. Selection defaults to "none configured ⇒ reject all enrollment", never
//      to mock. Mock is opt-in via SNITCH_OTP_VERIFIER=mock in dev only.
//   3. Real Twilio Verify slots into the same interface later; no contract,
//      route, or app change — only env/config.

// interface OtpVerifier {
//   name: string
//   send(challengeId, phoneE164): Promise<void>
//   check(challengeId, phoneE164, code): Promise<boolean>
// }
// (phoneE164 is passed to check too because real providers — e.g. Twilio Verify
// — key the verification on the phone number, not our challenge id.)

// Rejects everything. The default when nothing is configured, so a
// mis/unconfigured server can never authorize a re-enrollment.
const nullVerifier = {
    name: 'null',
    async send() {
        throw new Error('OTP verifier is not configured (SNITCH_OTP_VERIFIER unset) — enrollment is rejected.');
    },
    async check() {
        return false;
    },
};

// Dev-only. Accepts a single fixed code for every challenge so the reinstall
// E2E is deterministic. Never valid in production/pg (guarded below).
const makeMockVerifier = () => {
    const testCode = process.env.SNITCH_OTP_TEST_CODE || '000000';
    return {
        name: 'mock',
        async send(challengeId, phoneE164) {
            // No SMS is sent; log so the tester knows the code to enter.
            console.warn(`[otp:mock] challenge ${challengeId} → ${phoneE164}: use test code ${testCode}`);
        },
        async check(_challengeId, _phoneE164, code) {
            return String(code || '') === testCode;
        },
    };
};

// Prod signal is NODE_ENV only — NOT the pg driver (local UAT is pg). Mirrors
// the DEMO_FORCE_SIGNATURE_VERIFIED / demo-accounts gate.
const isProdLike = () => process.env.NODE_ENV === 'production';

let cached = null;

// Resolve the configured verifier, enforcing the fail-closed invariant. Throws
// at construction (boot) on a prod-unsafe config so the server refuses to start
// with a backdoor code path, exactly like the demo-signature boot guard.
export const getOtpVerifier = () => {
    if (cached) return cached;
    const choice = (process.env.SNITCH_OTP_VERIFIER || 'none').toLowerCase();

    if (choice === 'mock') {
        if (isProdLike()) {
            throw new Error(
                'SNITCH_OTP_VERIFIER=mock is refused under NODE_ENV=production. '
                + 'The mock accepts a fixed code and must never run in production. Configure a real verifier.',
            );
        }
        cached = makeMockVerifier();
        return cached;
    }

    if (choice === 'twilio') {
        // Interface is frozen; provider deferred (spec §11). Fail closed until built.
        throw new Error('SNITCH_OTP_VERIFIER=twilio is not implemented yet (deferred). Enrollment cannot proceed.');
    }

    // 'none' / anything else → reject all enrollment. Never silently mock.
    cached = nullVerifier;
    return cached;
};

// Call once at boot so a prod-unsafe OTP config fails the process immediately
// rather than at the first re-enrollment request.
export const assertOtpVerifierSafe = () => {
    getOtpVerifier();
};
