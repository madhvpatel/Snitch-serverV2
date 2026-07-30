# Snitch Android field-reliability gate

Date: 2026-07-30

Scope: controlled PPL investigator pilot

Status: implementation and automated verification gate; physical-device, release-signing, and Play Console checks remain prerequisites

## Decision

A native rewrite is not necessary. The React Native/Expo capture and review UI remains intact. The smallest justified native layer is:

- one manually registered Kotlin bridge;
- one private SQLite queue plus crash-recovery sidecars;
- Android Keystore-encrypted auth/signing material for headless work;
- one unique WorkManager request per logical capture; and
- a native streaming uploader and signer.

This layer owns the operations that JavaScript cannot reliably guarantee after process death. Rights and ML work remain paused.

## Baseline and boundaries

- Security/backend checkpoint: `4250b3a`
- Evidence-custody checkpoint and root baseline: `aaee3ea`
- Canonical CRM checkpoint: clean `Snitch-CRM-1@8bfa3a2`
- Canonical Android package, Gradle namespace, and application ID: `com.madhvpatel.snitch`
- Native database: `snitch_evidence_queue.db`, schema version 3
- Evidence files: the app's `noBackupFilesDir/evidence/<capture-id>/`
- Evidence Contract v2 remains `evidence-contract-v2`, signed-payload contract 2, canonicalization `sorted-json-v1`.

Excluded local evidence, database snapshots, generated assets, settings, and unrelated/nested repositories were not edited or cleaned by this gate.

## Capture-to-finalization failure map

| Boundary | Failure | Durable behavior and operator outcome |
|---|---|---|
| Time/version gate | Backend unreachable | Recording does not start; retry when the configured origin is reachable. |
| Time/version gate | App below minimum | Recording does not start; update the app. An already queued compatible capture stays pinned to its release and contract. |
| Time/version gate | Unsupported evidence/signed contract | Recording does not start. Existing v1/v2 records retain their original version; no relabeling. |
| Session issue/start | Expired, invalid, or used session | No new recording on start failure. During transfer, HTTP 410 requires recapture; ambiguous 409 is reconciled rather than blindly duplicated. |
| Camera recording | OS kills the process before `recordAsync` returns | No completed file has entered custody; recapture is required. This is the unavoidable pre-completion boundary. |
| Native custody | Kill during camera-cache rename/copy/hash | `.pending` media plus a size-bound sidecar is retained. Startup reconciliation hashes/promotes it or surfaces it without silent deletion. |
| Native custody | Hash or size disagreement | Capture is not reported as saved. A moved source is restored when possible; mismatched bytes are not queued. |
| Native custody | Kill after file/sidecar but before SQLite insert | Sidecar recovery recreates `RECOVERED_REVIEW` with the same bytes, hash, identity, origin, contract, session, creation time, and release. |
| Review | Navigation/JS reload | Review route can be restored from the native manifest. Metadata enrichment cannot change custody/hash fields. |
| Review | Explicit discard | Allowed only for an unsubmitted review draft. Server-bound or queued evidence cannot be discarded through this operation. |
| Queue activation | Optional-photo copy interruption | Pending/durable photo is retained. Video is never silently discarded. |
| Queue activation | Kill after outbox sidecar but before SQLite transition | Reconciliation converts the existing draft or missing row to an outbox. Identity/hash/chunk/photo disagreement becomes a visible blocked recovery state. |
| Queue activation | Kill before WorkManager enqueue returns | The UI success promise has not resolved. The durable outbox is recovered and scheduled on the next app start. |
| Server create | Response lost after server created submission | Retry reuses the capture session. A 409 is adopted only when returned submission ID, media hash, and evidence contract match the local immutable record. |
| Server create | 401/403 | Work pauses; it does not retry under another user/install. Sign in as the original owner or investigate install rejection. |
| Venue photo | Local bytes differ from local commitment | Terminal photo-integrity state; video and recovery data remain. |
| Venue photo | Server hash differs from local commitment | Terminal mismatch; the server-confirmed hash never enters the signed payload. |
| Venue photo | Non-session optional rejection | Video can continue with `venuePhotoSha256=null`; a local-only hash is never represented as server confirmed. |
| Chunk status | Network/408/429/5xx | Exponential retry under WorkManager. Server-reported received chunks are skipped. |
| Chunk upload | Process/OS stop | Raw 2 MiB chunks are streamed from the durable file. The next worker asks the server which chunks exist and resumes. |
| Chunk complete | Assembled server hash differs | Terminal hash mismatch. Finalization is not attempted. |
| Final signing | Historical key unavailable | Paused `SIGNING_KEY_UNAVAILABLE`; the capture is retained. It is not signed under a replacement key. |
| Finalization | 409 replay/state-invalid after an ambiguous response | Client reads submission status. It marks done only if the same submission is sealed with a verified signature; otherwise `AMBIGUOUS_COMPLETION`. |
| Finalization | 410 | `SESSION_EXPIRED_RECAPTURE`; retain record and require a new capture. |
| Finalization | 426 app minimum | `APP_UPGRADE_REQUIRED`; update and resume the same capture when its contract remains accepted. |
| Finalization | 426 evidence minimum | `CONTRACT_UPGRADE_RECAPTURE`; keep the old record as its original version and recapture. |
| Cleanup | Process dies during cleanup | Server-sealed `DONE` is durable first. Startup retries local content deletion; hash, submission/reference, timing, and audit state remain. |

## What survives

| Event | File/record | Scheduled transfer | Auth/key | Expected result |
|---|---|---|---|---|
| React navigation or JS reload | Yes | Yes | Yes | Native queue hydrates the UI. |
| Android process death after save | Yes | Yes if queue success was reported | Yes | WorkManager continues or restarts work. |
| Swipe away from recents | Yes | Yes on standard Android behavior | Yes | Work remains OS scheduled; OEM delay must be measured. |
| Network loss/restoration | Yes | Constrained and retried | Yes | Resume from server chunk status. |
| Battery saver/Doze/restricted bucket | Yes | May be deferred | Yes | No loss; no exact completion-time guarantee. |
| Reboot | Yes | WorkManager persists/reschedules | Yes, after user unlock | Resume after credential-encrypted app storage is available. |
| Logout | Yes | Paused | Auth removed; signing history retained | Original owner must authenticate again. |
| Login as another user | Yes but filtered from that user | Paused | New auth cannot satisfy old owner binding | No cross-account view/upload. |
| App upgrade with same package/signature | Yes | Yes | Yes | SQLite migration and queue reconciliation run; physical validation required. |
| Android force-stop | Yes | Deferred by Android | Yes | No background guarantee until the user relaunches the app. |
| Clear app data or uninstall | No | No | No | Evidence and keys are intentionally destroyed; prohibit during pending custody. |
| Device-to-device/cloud migration | Explicitly excluded | No | No | Evidence remains bound to the original install/device. |
| Storage corruption/device loss | Not guaranteed | Not guaranteed | Not guaranteed | Operational device custody and incident procedure are required. |

Android documents WorkManager as persistent across app restarts and device reboots, backed by its own SQLite scheduling state. It also documents power/standby deferral and a normal Worker execution deadline of ten minutes. The implementation therefore uses resumable small chunks rather than assuming one uninterrupted upload. See [Android persistent work](https://developer.android.com/develop/background-work/background-tasks/persistent), [managing and stopping work](https://developer.android.com/develop/background-work/background-tasks/persistent/how-to/manage-work), and [JobScheduler pending reasons](https://developer.android.com/reference/android/app/job/JobScheduler.html).

## Native transfer and server idempotency

The implemented bounded plan is:

1. Native custody moves or copies the completed recording into no-backup app-private storage and computes SHA-256 while streaming.
2. A synced sidecar is promoted, then a private SQLite row is committed.
3. Queue activation writes a synced outbox sidecar before changing the row to `QUEUED`.
4. The bridge enqueues unique work named `snitch-evidence-upload-<capture-id>` with `KEEP`.
5. Work requires a connected network and non-low storage and uses exponential backoff starting at 15 seconds.
6. The worker validates owner, origin, token, signing-key ID, file size, and server session binding before create, photo, each chunk, completion, and finalization.
7. The worker streams 2 MiB raw octet chunks from `RandomAccessFile`; it does not create Base64 video copies.
8. Create ambiguity is resolved through the session idempotency boundary and immutable values returned with the server's 409.
9. Chunk ambiguity is resolved by the server chunk-status endpoint.
10. Finalization ambiguity is resolved by reading the same submission's signature status.

Server implications:

- The capture session remains the create idempotency key.
- A replay 409 must continue returning only the matching submission ID, media SHA-256, and evidence-contract version needed for safe adoption.
- Chunk PUT remains idempotent by `(submission_id, chunk_index)`.
- Upload completion remains hash checked.
- Finalization must continue enforcing Evidence Contract v2 canonical serialization and replay/expiry behavior.
- HTTP 409/410/426 meanings are part of the mobile contract and require regression tests for any change.
- Do not expire a resumable server upload earlier than the controlled-pilot offline window without a deliberate client UX and retention decision.

## Capture profile

Pilot default:

- 1080p;
- requested 8,000,000 bits/s;
- minimum 15 seconds;
- maximum 20 seconds;
- 720p is a build-time override only for a separately validated low-end cohort;
- allowed bitrate range is clamped to 4–12 Mbps.

At 8 Mbps, 20 seconds is approximately 20,000,000 video bytes before audio/container overhead, leaving substantial room below the server's 50 MiB limit. This is a sizing target, not proof that every camera encoder will emit the exact requested size. Expo documents that `recordAsync` initially saves to app cache, `videoBitrate` is expressed in bits/s, and an unavailable selected quality may fall back to the highest available quality. See [Expo Camera SDK 54](https://docs.expo.dev/versions/v54.0.0/sdk/camera/).

Do not lower evidence quality from 1080p merely to improve transfer time. First measure:

- actual width/height, codec, frame rate, audio presence, duration, and bytes on every pilot device;
- legibility of venue signage/screens under normal and low light;
- music-identification quality;
- thermal/camera failures;
- durable-save latency; and
- upload success on the pilot network profiles.

Accept 720p for a device cohort only if those checks are non-inferior and the reduction is recorded in the build's capture-profile ID.

## Security and evidence handling

Implemented:

- Bearer sessions are in Expo SecureStore and a native AES-GCM Android Keystore envelope; the historical AsyncStorage token is removed only after protected persistence succeeds.
- Native signing scalars are encrypted under Android Keystore and retained by immutable server key ID so rotation does not relabel pending evidence.
- Auth is bound to owner and origin. Every queue row is bound to owner, install, key ID, origin, contract versions, app release, session, creation time, file hash, and file size.
- Production runtime backend selection is disabled. The build-time origin is normalized before auth/capture; production requires a bare HTTPS origin without credentials, path, query, or fragment.
- HTTP redirects are rejected and cleartext traffic is disabled.
- App backup is disabled. Android 12+ cloud and device-transfer rules explicitly exclude files, databases, preferences, roots, and external app data. Android notes that `allowBackup=false` alone can vary for device-to-device migration, which is why explicit rules are present. See [Android backup behavior](https://developer.android.com/identity/data/autobackup).
- Evidence and the queue are in app-private, no-backup storage. Android app-private directories are package isolated.
- Server-sealed evidence content is deleted locally; audit hashes and final state remain.
- Hardware attestation is truthfully `not_collected_or_verified`. No UI or payload claims verified attestation.

Pilot requirements/recommendations:

- Require a device PIN/password, current security patches, no root/unlocked bootloader, no shared Android user, and remote incident reporting.
- App-private storage benefits from Android credential/file-based encryption, but this gate does **not** add separate per-evidence content encryption. If the threat model includes an unlocked seized/rooted device, add Keystore-wrapped per-file AEAD in a later contract-neutral sprint and performance-test streaming/decryption.
- Do not add certificate pinning without a documented rotation and emergency-recovery plan. The current exact build-origin restriction plus platform TLS avoids fragile certificate rollover; consider public-key pinning only if pilot threat analysis justifies it.
- Never log bearer tokens, private keys, exact location, media bytes, grant URLs, or full signed payloads.
- Never reuse a replacement key for a capture bound to a missing historical key.
- Never rewrite queued v1 metadata to v2. A server minimum that rejects v1 produces recapture.
- A pre-upgrade legacy row with no trustworthy stored owner/origin binding is frozen as `LEGACY_IDENTITY_BINDING_REQUIRED`; it is retained but cannot be uploaded by inference under the currently logged-in account.
- Do not uninstall, clear storage, transfer devices, or change package identity while evidence is pending.

Android recommends Android Keystore for higher key security and AES-GCM among recommended algorithms. Credential-encrypted storage is unavailable until first unlock after reboot, which is the correct boundary for this private evidence. See [Android cryptography](https://developer.android.com/privacy-and-security/cryptography) and [Direct Boot/storage encryption](https://developer.android.com/privacy-and-security/direct-boot).

## Privacy-safe telemetry

Allowed fields:

- capture duration and file size;
- requested capture-profile ID/quality/bitrate;
- hash and durable-save latency;
- queue age;
- upload and resume attempt counts;
- bytes sent and total bytes;
- coarse network type: Wi-Fi, cellular, Ethernet, other, none;
- sanitized HTTP status/outcome code;
- OS-termination recovery boolean; and
- finalization latency.

Forbidden:

- media/audio/photo content or derived content samples;
- bearer/session tokens, private keys, signatures, or full signed payloads;
- exact GPS/location, Wi-Fi/Bluetooth identifiers, venue grant URLs, or query strings;
- investigator email/phone/name; and
- raw server response bodies.

The finalize route sanitizes client timings to an allowlist of bounded numeric/enum/boolean values. Telemetry remains unsigned and cannot alter custody or signature validity.

## Real-device pilot matrix

Minimum device set:

| Cohort | Example class | OS/API | Why |
|---|---|---|---|
| Low-range | Android Go/4 GB class, modest UFS/eMMC | Android 7/API 24 if supported by available hardware, plus Android 10/API 29 | Minimum SDK, slow storage/hash/save, memory pressure. |
| Mid-range AOSP-like | Pixel A-series or similar | Android 13/API 33 and Android 15/API 35 | Modern lifecycle, reboot, permissions, storage. |
| Samsung | Current A-series | Android 14/15 | OEM battery/background behavior. |
| Xiaomi/Redmi or equivalent restrictive OEM | Current low/mid model | Android 13/14 | Aggressive task/background management. |
| Motorola/other pilot issue device | Current mid-range | Android 14/15 | Additional OEM variance. |
| Target-SDK smoke | Available Android 16/API 36 device/emulator plus one physical modern device | API 36 | Manifest, permissions, JobScheduler, package/release behavior. |

Run these exact scenarios on each physical cohort with synthetic/non-sensitive fixtures and a non-production test server:

1. Install a release-like build signed with a pilot test key; confirm package `com.madhvpatel.snitch` and no debug certificate.
2. Confirm build origin is the approved HTTPS test origin and cannot be edited in release.
3. Capture 15 s and 20 s clips in normal light, low light, screen/signage view, loud music, and quiet speech/music. Record actual dimensions, codec, bitrate, audio, duration, bytes, save latency, and device temperature.
4. Immediately after recording completes, kill the process at each instrumented boundary: pending media, promoted media, sidecar, SQLite insert, outbox sidecar, queue row, server create response, photo, every chunk, complete response, and finalize response.
5. Relaunch and verify the same SHA-256, owner, install, key ID, session, origin, evidence version, and submission relationship. Confirm no second server submission.
6. Swipe away during upload. Observe native progress and finalization without reopening; note OEM delay.
7. Reboot during upload. Leave locked for five minutes, then unlock. Confirm the same unique work resumes.
8. Enable battery saver and restricted background mode. Confirm evidence remains and eventual resume; measure delay.
9. Test Wi-Fi loss, cellular-only, airplane mode for 30 minutes, 64–256 Kbps shaping, 5–20% packet loss, DNS failure, TLS failure, server 408/429/500/503, and network changes between chunks.
10. Force-stop from Settings during upload. Confirm no false “continues now” claim, then relaunch and verify rescheduling/reconciliation.
11. Fill storage until Android reports storage low before capture, after capture, and mid-upload. Confirm recording/save failures do not claim success and existing evidence is not deleted.
12. Logout during create, photo, chunk, complete, and finalize. Confirm upload pauses. Log in as another account and confirm no view/upload. Restore the original account and resume.
13. Change the debug-only test origin after logout. Confirm old-origin evidence stays pinned and cannot cross hosts.
14. Rotate the signing key after queueing; verify the historical key completes the original record. Remove the historical key in an instrumented build and confirm a paused/manual state, never replacement signing.
15. Return 409 after a deliberately dropped create response and after a dropped finalize response. Confirm immutable adoption/status reconciliation and exactly one logical submission.
16. Return 410 and both forms of 426. Confirm expired/contract records require recapture and app-minimum records ask for upgrade.
17. Upgrade the app in place with pending v1 and v2 queues. Confirm versions/hashes are unchanged and schema migration is lossless.
18. Verify server-sealed completion deletes local media/photo but retains audit fields. Interrupt cleanup and confirm it retries.
19. Inspect logcat, analytics, crash reports, proxy traces, and server logs for forbidden telemetry.
20. Attempt Android cloud backup and device-to-device migration in the lab; confirm evidence, database, tokens, and keys are excluded.

## Acceptance criteria

Automated gate:

- All TypeScript, lint, native unit, mobile reliability, signed-payload, evidence, backend, and security tests pass.
- Release guard rejects missing release credentials and any debug release signing.
- Expo config and Gradle agree on `com.madhvpatel.snitch`.
- Native tests prove file/record recovery, queued-sidecar recovery, optional-photo hash separation, immutable identity blocking, hash preservation, unique WorkManager names/backoff, HTTP classification, and canonical signing.
- Server tests prove minimum app/contract handling, 409 immutable replay fields, session expiry/replay, hash, and signed fields.

Physical pilot gate:

- 100% of completed recordings either produce both a durable file and record or display a failure; no false saved message.
- Zero silent losses across at least 20 injected interruptions per boundary/device cohort.
- Zero duplicate logical server submissions across at least 50 ambiguous create/finalize runs.
- 100% hash equality from durable local bytes through server assembly and final signed payload.
- Zero cross-account, cross-install, cross-key, or cross-origin uploads/views.
- 100% of v1/v2 upgrade cases preserve original version and signed meanings.
- At least 95% of eligible queued captures finalize within 15 minutes after network restoration; 100% eventually finalize within the two-hour test window, excluding force-stop, expired session, rejected contract, missing key, or intentional server outage.
- 20 s baseline captures remain below 50 MiB on every approved device/profile.
- Durable-save p95 is at most 2 seconds on the approved device set, or the UI copy/test procedure is adjusted before pilot.
- No forbidden telemetry appears in sampled client/server/log/proxy data.
- Battery/OEM delays and all deviations are recorded by exact model, OS build, app release, and capture-profile ID.

Only automated criteria actually executed may be marked PASS in this gate. Physical and console/signing criteria remain NOT RUN until completed on controlled hardware/accounts.

## Micro-sprint record

| Sprint | Delivered | Gate |
|---|---|---|
| M0 boundary/release | Canonical package, native/Expo identity, fail-closed signing, backup/cleartext controls, no rewrite | Automated verification required |
| M1 custody | Immediate native save/hash, sidecars, SQLite, immutable binding, orphan/outbox recovery, explicit draft discard, sealed cleanup | Native tests |
| M2 background | Unique WorkManager job, streamed chunks, retry/pause/terminal policy, progress, JS reconciliation, server ambiguity handling | Native + server tests |
| M3 security | SecureStore/Keystore auth, signing history, origin/account binding, production selector removal, app/contract gates, truthful attestation, transfer exclusions | TS/source/native/release guards |
| M4 field behavior | Recovery UX, pilot profile, telemetry allowlist, version/expiry/ambiguity states | TS/lint/server tests + devices |
| M5 handoff | Full automated rerun, device matrix, prerequisites, rollback, exact downstream handoff | Gate report |

## Deployment and signing prerequisites

- Provision the production/pilot upload keystore outside the repository and inject `SNITCH_ANDROID_KEYSTORE_PATH`, `SNITCH_ANDROID_KEYSTORE_PASSWORD`, `SNITCH_ANDROID_KEY_ALIAS`, and `SNITCH_ANDROID_KEY_PASSWORD` through protected CI/EAS secrets.
- Run the signing report and inspect the final AAB/APK certificate. A release task without all credentials intentionally fails.
- Confirm the approved `EXPO_PUBLIC_BACKEND_URL` is a bare HTTPS origin and that its certificate/redirect behavior is correct.
- Configure and test server minimum app/evidence versions in staging before production.
- Confirm the Play Console listing and EAS project are authorized for `com.madhvpatel.snitch`.
- The former `com.anonymous.frontend` package cannot receive this package as an in-place Android update. Before replacing a pilot install, verify through a non-sensitive operator procedure that its old-package outbox is empty. Never uninstall an old package containing pending evidence.
- Complete the physical matrix, backup/D2D test, package-upgrade test, OEM background test, privacy review, and controlled rollback rehearsal.
- No production credentials, signing keys, Neon changes, deployment, or real evidence were used by this gate.

## Rollback

The changes are additive and source-reversible, but binary rollback is custody-sensitive:

1. Stop issuing new pilot sessions for the affected release through the normal release-control process.
2. Do not downgrade devices while the native v3 queue contains pending evidence; an older binary does not own this queue/bridge contract.
3. Let compatible queued submissions drain or retain devices for support reconciliation.
4. Roll back the server only after confirming no active client depends on the added immutable 409 fields, minimum-version responses, or telemetry allowlist.
5. Roll back the app to the previously signed binary only on devices with an empty queue and the same package/signing lineage.
6. Preserve server custody/audit records and hashes; rollback must never delete or rewrite evidence.

## Exact Music-Rights handoff

Use this only after the root task reviews and commits this gate:

> Start from Security/Backend `4250b3a`, Evidence custody `aaee3ea`, Canonical CRM `Snitch-CRM-1@8bfa3a2`, and `FIELD_RELIABILITY_COMMIT=<root-created commit after review>`. Resume **Music-Rights only**; keep ML tasks paused. Preserve Evidence Contract v2 canonical serialization, signed field meanings, hashes, legacy-v1 behavior, session expiry/replay rules, and HTTP 409/410/426 semantics. Do not alter the native custody/WorkManager/security boundaries without matching Android and server contract tests. Do not deploy, process sensitive evidence, change Neon production, or provision production credentials/signing keys unless separately authorized.
