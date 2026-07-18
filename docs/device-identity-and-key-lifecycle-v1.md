# Device Identity & Key Lifecycle — v1 (FROZEN)

> Status: **frozen contract** as of 2026-07-14. This document is the single
> reference for how a snitcher device enrolls a signing key, how that key is
> rotated on reinstall, and how historical evidence stays verifiable forever.
> It resolves the "reinstall auth/device-key failure" release blocker (Daily
> Brief, 2026-07-14) and freezes the device-key lifecycle contract alongside the
> signed-payload contract ([[capture-signing-contract]]).
>
> Changing anything in §3 (states), §4 (events), §6 (historical verification),
> or §7 (enrollment challenge) is a contract change: bump to v2, migrate, and
> re-run `test-signed-payload-contract.mjs` + `scripts/pg-parity.mjs`.

Related code: [productionSchema.js](../server/productionSchema.js),
[productionStore.js](../server/productionStore.js) (`recordDeviceKeyEnrollment`,
`approveDeviceKeyRotation`), the install/finalize routes in
[index.js](../server/index.js), migration `001_core_and_identity.sql`
(`device_keys`, `device_keys_one_active`, `user_sims`, `identity_events`).

---

## 1. Problem this fixes

A native Android uninstall wipes **both** app-data stores: the private signing
key in SecureStore (Keychain/Keystore) **and** the `install_id` in AsyncStorage.
So there is **no reliable device-surviving identifier** — re-enrollment must be
anchored to the authenticated **account**, never to hardware.

Two distinct failure modes, not to be conflated:

| | Canonicalization bug (fixed) | Reinstall bug (this spec) |
|---|---|---|
| Cause | Client and server signed/verified different bytes | Server verifies against a public key whose private counterpart no longer exists on the reinstalled app |
| Layer | Capture-time signing ([[capture-signing-contract]]) | Enrollment-time key lifecycle |
| Fix | Byte-identical paired contract modules | OTP-gated re-enrollment + historical-key pinning (this doc) |

**The signed-payload byte contract is NOT touched by this work.** Enrollment
signing and capture signing are separate surfaces.

---

## 2. Decisions (resolved 2026-07-14)

| # | Decision | Resolution |
|---|---|---|
| D1 | Authorization for re-enrollment | **OTP / phone verification**, built against a **mockable verifier** now (fixed dev test code); real Twilio Verify drops in later with no contract change. Admin approval retained only as a break-glass override. |
| D2 | Device identity across reinstall | **Rotate the key on one logical enrollment; one active device per user at a time.** A new install supersedes and retires the prior key. No concurrent multi-device in v1. |
| D3 | Trust / rewards on rotation | **No change.** Rotation does not lower trust or hold rewards in v1. |
| D4 | Identifier that survives reinstall | **None.** Re-enrollment is anchored to the authenticated account. |
| D5 | Unfinished capture under a missing key | **Invalidate + require recapture.** A capture whose signing key vanished mid-flow cannot be finalized and is discarded client-side. |
| D6 | Historical verification | Each finalized submission pins the **exact `device_keys` ledger row** that verified it; verification uses the key active **at the capture session's issued time**, never "whatever is active now." |

### What OTP proves here — ADDENDUM 2026-07-15 (D1 strengthened)

~~Originally: phone captured at re-enrollment time only (control-of-number).~~
**User decision 2026-07-15: the phone is now bound at signup.** New accounts
verify a phone immediately after account creation
(`POST /api/mobile/identity/phone/request|verify`, recorded in `user_sims` +
`phone_verified` event with `context: 'signup'`). Consequences:

1. **Re-enrollment OTP is locked to the on-file number.** When a verified sim
   exists, `/identity/otp/request|verify` send/check against **that** number —
   a supplied different number is rejected (`403 phone_mismatch`). A
   reinstalling attacker with stolen credentials cannot redirect the code to
   their own phone. This is the continuity-of-person upgrade.
2. **Legacy accounts** (pre-addendum, no phone on file) fall back to
   capture-at-re-enroll, and are prompted to verify a phone at next login.
3. **Changing a verified number is out of scope for v1**
   (`403 phone_change_not_allowed`) — it would need possession proof of the old
   number; route through support.
4. The install 409 now carries `phone_on_file` + `phone_e164_masked` so the app
   skips phone entry and shows "send code to +91••••78".

**Second addendum, same day — phone-primary identity.** The phone is now the
account's **primary identifier**, not just a verified attribute:

- Signup = `phone_e164` + password (`mobile_users.phone_e164`, unique, migration
  006). Email is OPTIONAL contact info added later via
  `POST /api/mobile/auth/complete-setup` (the "finish account setup" flow:
  verify-phone → finish-setup → app). Login accepts `identifier` = phone
  (primary) or email (legacy accounts, which keep `phone_e164 = NULL`).
- The signup phone is the OTP anchor even before it's verified: verify-phone
  must target it (`403 phone_mismatch` otherwise), and re-enrollment resolves
  its OTP target as **verified sim → signup phone → supplied number** (last
  only for phoneless legacy accounts).

---

## 3. Key states & the one-active invariant

`device_keys` rows (per install) move through:

```
        enroll (first key)                 OTP verify
  ∅ ─────────────────────► active ◄──────────────────── pending
                             │  ▲                          ▲
                    rotate   │  │ retire (superseded)      │ new key on
                   (new key) │  └──────────────────────────┘ reinstall
                             ▼
                          retired ── (never deleted; historical signatures
                                       stay verifiable against it)
                             │
                    revoke   ▼
                          revoked  (compromise / admin action; not usable)
```

- **INVARIANT (`device_keys_one_active`)**: at most one `active` row per
  `install_id` (enforced by the partial unique index). Activation MUST retire
  the outgoing active row **before** activating the incoming one, in the same
  transaction — the per-statement index check fails otherwise. `pgMirror.js`
  already orders device_keys writes non-active-first for this reason; do not
  regress it.
- **Rows are never deleted.** Retirement/revocation are status transitions with
  timestamps. Historical verification (§6) depends on this.
- **`activated_at` / `retired_at` define the key's active window** — the
  half-open interval `[activated_at, retired_at)` (open end = still active). §6
  uses this to pick the verifying key.

---

## 4. Audit events (`identity_events`, append-only)

Every lifecycle transition emits one row. Existing types stay; v1 adds the
rotation/re-enrollment and phone types. Each payload MUST carry the fields below.

| event_type | when | required payload |
|---|---|---|
| `key_enrolled` | first key on a fresh install | `device_key_row_id`, `public_key_fp` |
| `enrollment_challenge_issued` | re-enroll requested | `challenge_id`, `new_public_key_fp`, `expires_at` |
| `phone_verification_requested` | OTP sent | `challenge_id`, `phone_e164_masked`, `verifier` |
| `phone_verified` | OTP accepted | `challenge_id`, `user_sim_id` |
| `device_key_rotated` | pending key activated after OTP | `old_key_row_id`, `old_public_key_fp`, `new_key_row_id`, `new_public_key_fp`, `reason`, `authorization_method`, `challenge_id` |
| `device_reenrolled` | rotation triggered by a reinstall specifically | same as `device_key_rotated` + `reason: 'reinstall'` |
| `key_rotation_approved` | admin break-glass activation | `device_key_row_id`, `approved_by` |
| `key_revoked` | compromise / admin | `device_key_row_id`, `reason`, `actor_id` |
| `sim_context_mismatch` | phone/carrier drift (future) | `expected`, `observed` |

`authorization_method` ∈ `{ otp, admin_approval }`. `reason` ∈
`{ reinstall, keystore_corruption, user_initiated, admin }`.

**Key fingerprint** = `sha256(SPKI public key bytes)`, first 16 hex chars,
prefixed `fp:`. Fingerprints (never raw private material) appear in events and
API responses.

---

## 5. Re-enrollment flow (happy path)

```
App (reinstalled)                     Server
  │  launch/login: no usable key
  │  generate ECDSA P-256 keypair
  │  POST /capture/install {new public_key}
  │ ─────────────────────────────────────►  differing key vs active →
  │                                          record pending key (write-once),
  │                                          issue enrollment challenge,
  │  409 device_key_rotation_required        emit enrollment_challenge_issued
  │  { challenge_id, requires: 'otp' }  ◄───
  │
  │  collect phone (if none on file)
  │  POST /identity/otp/request {challenge_id, phone_e164}
  │ ─────────────────────────────────────►  verifier.send(); emit
  │  { sent: true }                     ◄───  phone_verification_requested
  │
  │  user enters code
  │  POST /identity/otp/verify {challenge_id, code}
  │ ─────────────────────────────────────►  verifier.check() → on success:
  │                                          upsert user_sims (phone_verified),
  │                                          activate pending key via the
  │                                          retire-then-activate path,
  │  { enrolled: true, device_key_id }  ◄───  emit device_reenrolled
  │
  │  captures may now begin
```

**Capture gating (requirement #6):** the app MUST NOT start a new capture while
an install has a `pending` key and no `active` key it holds the private half of.
The server independently rejects `session`/`finalize` from such an install with
`409 enrollment_incomplete`.

---

## 6. Historical verification — the load-bearing fix

> ⚠️ **This is broken by construction today and MUST be fixed as specified.**
> `device_installs.device_key_id` is **install-stable** — the install endpoint
> reuses `existing.device_key_id` and `approveDeviceKeyRotation` never changes
> it, so it cannot identify *which key* signed a capture. Finalize currently
> verifies against `install.public_key` (the *current active* key). After any
> rotation, every previously-signed submission would re-verify against the wrong
> key. The "submission signed by a retired historical key" regression fails
> until this is implemented.

**Contract:**

1. Add column `submissions.signing_device_key_id` (FK → `device_keys.id`),
   nullable (older rows stay null), plus `signing_public_key_fp` for display.
2. At **finalize**, select the verifying key as the `device_keys` row for this
   install whose active window `[activated_at, retired_at)` **contains the
   capture session's `issued_server_time`**. Verify the signature against **that
   row's `public_key`**, not `install.public_key`.
3. On success, pin `signing_device_key_id` = that row's id onto the submission.
4. **Active-window bound (security):** a key is only an acceptable verifier for
   captures whose session was issued during its active window. A retired or
   revoked key MUST NOT verify a capture whose session was issued after it was
   retired — otherwise a retired/compromised key becomes a permanent signing
   oracle. If no key's window covers the session time → reject
   (`invalid_signature_no_window_key`).
5. Re-verification (CRM, §63 pack, audits) reads `signing_device_key_id` and
   verifies against that exact retired-but-preserved row. Never against current.

---

## 7. Enrollment challenge — replay protection

OTP alone is **not** replay protection for key binding. The re-enrollment
request gets its own server-side challenge:

- Single-use, expiry-bound (default 10 min), stored server-side keyed by
  `challenge_id`, binding `{ install_id, new_public_key_fp, mobile_user_id }`.
- The pending `device_keys` row is keyed to the **new public key**, so a
  replayed `/install` with the same key resolves to the **same** pending row and
  the same challenge (idempotent — no stacking).
- `/otp/verify` consumes the challenge atomically; a second verify for a
  consumed challenge is a **no-op success if the key is already active**
  (requirement: "backend retry after enrollment succeeds but client misses the
  response"), else rejected. This is what keeps `device_keys_one_active` from
  throwing on retry.
- A verify whose `{install, new key}` doesn't match the challenge binding →
  reject (`challenge_binding_mismatch`). Blocks an unauthorized replacement key
  riding someone else's challenge.

---

## 8. The mockable OTP verifier — FAIL CLOSED (named invariant)

The verifier is a pluggable interface:

```
interface OtpVerifier {
  send(challengeId, phoneE164): Promise<void>
  check(challengeId, phoneE164, code): Promise<boolean>
}
// phoneE164 is passed to check() too: real providers (Twilio Verify) key the
// verification on the phone number, not our challenge id.

```

**INVARIANT `OTP-FAIL-CLOSED`** (mirrors the existing prod boot-refusal of
`DEMO_FORCE_SIGNATURE_VERIFIED`):

1. The **mock** verifier (accepts a fixed `SNITCH_OTP_TEST_CODE`) **hard-refuses
   to load** when `NODE_ENV=production`. Boot fails loudly rather than silently
   accepting a backdoor code in prod. (The prod signal is `NODE_ENV` **only** —
   NOT the pg driver — because the local UAT box runs `SNITCH_STORE_DRIVER=pg`
   and must be able to use the mock for the reinstall E2E, exactly as it uses
   demo accounts. This mirrors the `DEMO_FORCE_SIGNATURE_VERIFIED` guard, which
   also gates on `NODE_ENV` only.)
2. Verifier selection defaults to **"none configured ⇒ reject all enrollment"**,
   never to mock. Mock is opt-in via explicit dev env only.
3. Real `TwilioVerifier` slots into the same interface later; no contract, route,
   or app change — only env/config.

A mock verifier that survives into prod is the same class of hole as a forced
signature-verified flag; this invariant is why it can't.

---

## 9. Data model touch-list

| Table | Change |
|---|---|
| `device_keys` | none (states/columns already exist) |
| `submissions` | **+ `signing_device_key_id`** (FK device_keys.id, null ok), **+ `signing_public_key_fp`** |
| `user_sims` | reuse as-is for verified phone (phone_e164, carrier, status, verified_at) |
| `enrollment_challenges` | **new**: `id`, `install_id`, `mobile_user_id`, `new_public_key`, `new_public_key_fp`, `status`(pending\|consumed\|expired), `expires_at`, `created_at`, `consumed_at` |
| `identity_events` | reuse; new `event_type` values (§4) — no schema change |

Migration `005_device_reenrollment.sql`. Add new tables/columns to
`productionSchema.js` + `pgProductionSpec.js` (TABLES, TABLE_ORDER, defaults) so
mirror/read/parity/restore stay in lockstep. Run `pg-parity.mjs` after.

---

## 10. Regression suite (all must pass; priority-#5 fixture)

1. Fresh install → first enrollment (`key_enrolled`, key active).
2. Reinstall → login → OTP re-enroll (`device_reenrolled`, old retired / new active).
3. Logout/login **without** reinstall — key intact, **no** rotation.
4. App update **without** data deletion — key intact, no rotation.
5. SecureStore/key corruption — treated as missing key → re-enroll path.
6. Multiple devices on one account — v1: newest active, prior retired (D2).
7. Rotation during an unfinished capture — capture invalidated (D5).
8. Submission signed by a **retired** historical key — verifies via §6 pin.
9. Replay of an old enrollment request — challenge single-use rejects it.
10. Unauthorized replacement-key attempt — `challenge_binding_mismatch`.
11. Backend retry after enrollment OK but client missed response — idempotent no-op success (§7).

Freeze together with the signed-payload contract; keep
`test-signed-payload-contract.mjs` + `pg-parity.mjs` green.

---

## 11. Explicitly out of scope for v1

- Real Twilio Verify integration (interface frozen; provider deferred).
- Concurrent multiple active devices per user (D2 — one active).
- Trust/reward changes on rotation (D3 — none).
- Binding phone at signup (v2 — would strengthen OTP from control-of-number to
  continuity-of-person).
- SIM-change detection / `sim_context_mismatch` enforcement (event reserved).
