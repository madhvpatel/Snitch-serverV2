# Snitch production plan

Status: draft for approval  
Baseline reviewed: 2026-08-03  
Target: controlled India partner pilot, followed by a measured production ramp

This is the execution plan. The detailed technical designs and evidence assumptions remain in
`docs/production-migration-plan.md`, `docs/backend-pg-pilot-runbook.md`,
`docs/evidence-readiness-handoff.md`, `docs/mobile-field-reliability-handoff.md`, and
`docs/music-rights-implementation-handoff.md`.

## 1. Production outcome

The first production release is a bounded field pilot, not an unrestricted public launch:

- one partner organization and one city;
- 5–10 named, trained Android investigators;
- 2–3 named analysts using `Snitch-CRM-1`;
- one API instance and one independently supervised worker;
- a two-week live pilot after a five-business-day shadow run;
- private evidence storage and auditable, expiring media access;
- human approval for recording identity, venue, rights, licence, and legal readiness;
- automatic advanced audio processing disabled by default.

Recommended mobile decision: make `snitch_app_android` the sole Android pilot release tree. It
contains the native custody, WorkManager, origin binding, radio evidence, phone verification,
and recovery controls that are absent or incomplete in the older `SnitchV1/frontend` baseline.
Do not produce release binaries from both trees.

This release does **not** claim that source classification is validated, that a report proves
infringement, or that the evidence is legally admissible. Those conclusions remain with the
partner's authorized analysts and qualified counsel.

## 2. Current readiness baseline

| Area | Current state | Remaining production gate |
| --- | --- | --- |
| PostgreSQL | Migrations 001–013, direct PostgreSQL reads/writes, least-privilege role design, and repeatable migration tests exist | Provision staging/production roles, run preflight, migrate, backfill, validate, and rehearse restore against the actual target environments |
| Processing | Durable pg-boss jobs, separate worker, retries, reconciliation, heartbeat, idempotency, and DLQ visibility exist | Deploy one API plus one worker, provision queues out of band, alert on heartbeat/backlog/DLQ, and perform kill/restart drills |
| Object storage | Private S3-compatible adapter, signed grants, hash checks, and production boot guards exist | Provision the real private bucket, copy approved objects, verify every size/hash, enable versioning/access logs, and keep local originals through rollback |
| Evidence custody | Evidence Contract v2, canonical signatures, hashes, lineage, custody events, holds, retention guards, manifest export, and offline verification tests pass | Provision and govern the production export key, test the full flow in staging, move all CRM media access through auditable grants, and obtain counsel decisions |
| Security | Fail-closed production config, strict origins, separate roles, rate limits, JWT guards, and no-demo checks exist | Rotate/provision real secrets, configure a real OTP provider, threat-model partner paths, run a focused penetration test, and add operational alerting |
| Mobile | Native durable storage, streamed hashing/upload, WorkManager recovery, account/key/origin binding, and version handling are implemented in `snitch_app_android` | Freeze the canonical tree, close enrollment, create a release-signed build, run the physical-device matrix, and verify backup/upgrade/reboot/OEM behavior |
| CRM | `Snitch-CRM-1` is canonical and reads the direct PostgreSQL-backed API | Verify org isolation, make evidence downloads request auditable grants, complete staging UAT, and train analysts |
| Music rights | Source-neutral imports, candidates, human decisions, actionability gates, and rollback are implemented | Approve the partner data contract, tenant semantics, licence-absence semantics, mapping profiles, and a labelled sample with partner analysts |
| Audio/source models | Provider budgets, bounded adapters, telemetry, abstention, and offline evaluation tooling exist | Accuracy is not validated. Canonical source labels currently equal zero; the existing field set is PA-heavy and the current classifier predicted PA for all 19 clips. Keep results advisory |
| Operations | Runbooks and health payloads exist | Create environment inventory, dashboards/alerts, incident ownership, release calendar, on-call coverage, backup schedule, and rehearsed rollback |

The repository is currently on `refactor/index-modularization` with uncommitted changes and
modified nested repositories. A production candidate must come from one reviewed, clean,
reproducible commit with the exact backend, CRM, and mobile revisions recorded together.

## 3. Non-negotiable launch policies

1. **Invite-only enrollment.** The current signup endpoint is open. Before pilot use, require
   a valid, single-use enrollment invite and a verified phone. Enforce both on the server
   before install registration or capture-session creation; mobile UI gating alone is not a
   security boundary.
2. **No automatic legal actionability.** Identity, venue, rights, and licence results remain
   candidates until an authorized analyst confirms them. Absence of a licence row never means
   “unlicensed.”
3. **Advanced audio stays opt-in.** Keep `AUTO_ADVANCED=false` and
   `AUTO_ADVANCED_POLICY_APPROVED=false`. An authorized analyst may request a budget-capped run
   for an unresolved, usable, valuable case.
4. **No public media.** Originals and derivatives live in private object storage. CRM and
   export workflows use auditable, expiring access grants; bearer grants and object URLs are
   never logged.
5. **No destructive cleanup during pilot.** Retain original local copies after object
   migration, retain additive database migrations, and do not delete evidence without an
   approved retention/hold decision and tested dual-control procedure.
6. **One API instance for the pilot.** The current rate limiter is process-local. Scaling API
   instances requires a durable rate-limit backend and is outside this launch.

## 4. Delivery plan

The critical path is approximately six weeks. External counsel, partner data, store access,
or physical devices can extend it; calendar dates should be set only after Phase 0 approval.

### Phase 0 — freeze scope and release source (2 days)

Owner: Product/Release Owner  
Support: Backend, Mobile, Security, Partner Operations

- Approve the bounded pilot scope, cohort, city, field window, and stop authority.
- Ratify `snitch_app_android` as the canonical Android app and archive the other tree from
  release automation.
- Reconcile the current working tree and nested repositories into a reviewed release branch.
- Record a version manifest containing backend SHA, CRM SHA, mobile SHA, migration ceiling,
  evidence contract, capture profile, and minimum app version.
- Approve the invite-only/verified-phone enrollment policy.
- Approve the “human-only actionability” and “advanced audio off” policies.
- Name the release manager, incident commander, backend operator, mobile operator, analyst
  lead, privacy/security owner, and counsel/partner approvers.

Exit gate G0: scope, canonical components, owners, policies, and release source are signed off.

### Phase 1 — production-like staging (3–5 days)

Owner: Backend/SRE  
Support: Security, CRM, Mobile

- Provision a staging PostGIS database/branch, separate migration/API/worker credentials,
  one API service, one worker service, one private S3/R2 bucket, and a staging CRM deployment.
- Apply migrations 001–013, provision pg-boss queues, provision runtime roles, and verify that
  API/worker roles own no application tables and cannot run schema DDL.
- Configure exact HTTPS origins, production-equivalent JWT secrets, a real OTP sandbox,
  `RELEASE_SHA`, object-storage credentials, provider budgets, and explicit contract/app
  minimums.
- Implement server-enforced invite redemption and verified-phone capture gating.
- Route CRM media requests through `POST /api/evidence/assets/:id/access-grants`.
- Add error/crash reporting for the API, worker, CRM, and Android app, with sensitive-field
  scrubbing. Alert on worker heartbeat, outbox age, queue/DLQ depth, 5xx/auth spikes, object
  failures, and provider-budget exhaustion.
- Run the complete CI release suite from a clean checkout and build immutable artifacts from
  the recorded release commit.

Exit gate G1: staging boots with production guards, CI is green, roles are least privilege,
and no demo, tunnel, local-store, public-object, or mock-OTP configuration is accepted.

### Phase 2 — data, custody, and recovery rehearsal (3–5 days)

Owner: Backend/SRE  
Support: Evidence/Security, CRM, Partner Operations

- Take a database backup/branch and run `server/sql/pilot-preflight.sql`; investigate every
  returned row rather than auto-repairing it.
- Dry-run then apply the pilot authority backfill on staging.
- Copy only approved staging objects to the private bucket with deterministic keys. Verify
  100% of object sizes and SHA-256 values before marking them ready.
- Provision a non-production evidence-export signing key, publish its public-key fingerprint
  through an independent test channel, create a manifest, and verify it offline.
- Exercise signature rejection, replay/expiry, tampered chunks, report versioning, access
  grants, denied cross-org access, legal hold, retention blocking, analyst action, and export.
- Restore the database and object inventory into a fresh environment and re-run row/object
  parity. Rehearse the rollback without switching to the JSON store.
- Run API and worker kill/restart tests with active capture jobs and confirm reconciliation,
  idempotency, and a clean queue.

Exit gate G2: all evidence hashes match, access is auditable and org-scoped, queued work
survives restarts, export verifies independently, and restore/rollback are demonstrated.

### Phase 3 — Android release and field reliability (5–7 days)

Owner: Mobile  
Support: Backend/SRE, Security, Field Operations

- Provision the pilot release keystore outside Git and build a release-signed AAB/APK from
  `snitch_app_android`; reject debug signing and arbitrary runtime backend selection.
- Distribute through an internal EAS/Play track to named testers only. Pin the staging HTTPS
  origin and verify package/signing lineage.
- Execute the full real-device matrix in `docs/mobile-field-reliability-handoff.md`, covering
  low-range, mid-range, Samsung, restrictive-OEM, and current Android devices.
- Test process death at every custody boundary, swipe-away, reboot/locked boot, Doze/battery
  restrictions, force-stop, network loss/change/shaping, low storage, logout/account switch,
  key rotation, ambiguous 409 responses, 410/426 handling, app upgrade, cleanup interruption,
  backup, and device-to-device transfer.
- Measure actual dimensions, codecs, duration, bytes, durable-save latency, upload/finalize
  latency, thermal behavior, and evidence usability in normal and low light.
- Verify logs, analytics, crash reports, and proxies contain no media, exact location, radio
  identifiers, credentials, grants, signatures, or user contact details.

Exit gate G3: all mobile acceptance criteria in Section 5 pass on every approved device
cohort, and the signed build can be upgraded and rolled back without losing pending evidence.

### Phase 4 — partner, rights, privacy, and accuracy validation (5–10 days, parallel)

Owner: Partner Operations and Privacy/Counsel  
Support: Music Rights, Evidence, Audio/ML, Security

- Decide lawful authority, notice wording, controller/processor roles, retention periods,
  legal holds, disclosure, incident handling, certificate-support procedure, cross-border
  processing, and the partner agreement. Record every decision with an owner and date.
- Approve the exact data-intake package, tenant ownership model, mapping profiles, repertoire
  semantics, multi-party shares, territory rules, and licence-absence semantics.
- Import only a non-production partner sample through validate → approve → import → diff →
  publish. Rehearse human rollback and confirm that no external/provider ID silently becomes
  an internal rights fact.
- Create an independently labelled, held-out reference set with balanced venue-playback and
  negative examples. Report precision, recall, abstention, conflicts, venue accuracy,
  correction rate, latency, and cost with confidence intervals.
- Until that set is approved and measured, label source/emitter output “experimental/advisory”
  in analyst surfaces and exclude it from automatic readiness.
- Run a focused penetration test of enrollment, auth, cross-org access, imports, media grants,
  analyst decisions, and evidence export; close all critical/high findings.

Exit gate G4: counsel/privacy and partner approvals are recorded, the first mapping is
human-approved and reversible, critical/high security findings are closed, and automation is
limited to what the labelled evidence actually supports.

### Phase 5 — shadow pilot and go/no-go (5 business days)

Owner: Release Manager  
Support: all owners

- Use synthetic or explicitly approved non-sensitive captures; do not take enforcement action.
- Enroll two investigators on day 1, five by day 3, and the full pilot cohort only after two
  clean daily reviews.
- Complete at least 50 end-to-end submissions across offline/resume, weak-network, normal,
  low-light, quiet, loud, no-match, and provider-failure conditions.
- Review every report with a partner analyst. Measure correction reasons and abstentions; do
  not tune on the held-out set during the run.
- Rehearse one provider outage, one worker restart, one API restart, one object-storage denial,
  and one operator rollback.
- Hold a formal go/no-go review against gates G0–G5 and the metrics below.

Exit gate G5: five consecutive business days without a stop condition, all launch metrics
pass, open issues have owners and dates, and Product, Engineering, Security/Privacy, Counsel,
and Partner Operations sign go.

### Phase 6 — controlled live pilot (2 weeks)

Owner: Incident Commander during field windows  
Support: Release Manager, Backend/SRE, Mobile, Analyst Lead

- Day 1: two investigators and one analyst.
- Day 2: expand to five investigators only after the previous day's reconciliation is clean.
- Day 3 onward: expand to the approved maximum of ten; do not exceed the cohort without a new
  go/no-go review.
- Review health, queue, access, object, provider-cost, correction, and incident summaries at
  the start and end of every field window.
- Require analyst confirmation for every result used outside the product team.
- At the end of two weeks, decide: stop, extend unchanged, remediate and repeat, or graduate to
  a larger pilot. A public launch requires a separate scale/security/legal plan.

## 5. Launch metrics and stop conditions

### Custody and security

- 100% equality between durable mobile bytes, assembled server bytes, stored-object SHA-256,
  and the finalized signed commitment.
- Zero invalid signatures accepted; zero duplicate logical submissions in at least 50
  ambiguous create/finalize trials.
- Zero cross-account, cross-install, cross-key, cross-origin, or cross-organization access.
- Zero public objects or unaudited evidence downloads.
- Zero critical/high open penetration-test findings.

### Mobile and pipeline reliability

- Every completed recording either produces a durable local file plus queue record or shows an
  explicit failure; zero false “saved” states.
- Zero silent losses across at least 20 injected interruptions per custody boundary/device
  cohort.
- At least 95% of eligible queued captures finalize within 15 minutes after connectivity
  returns; 100% within two hours, excluding documented terminal conditions.
- Every 20-second capture remains below the 50 MiB server limit on approved profiles.
- Worker heartbeat age stays below two minutes; publishing/outbox backlog stays below five
  minutes; no DLQ item is unowned for more than 15 minutes.
- Pilot API availability target is at least 99.5% during scheduled field windows.

### Product and evidence quality

- 100% of reports used for partner action are reviewed by an authorized human.
- Zero cases advance because “no licence row” was interpreted as “unlicensed.”
- Source classification, content-origin, and venue automation stay advisory until the partner
  approves the dataset, error tolerance, and confidence-bound thresholds.
- Provider costs are configured, measured, and reconciled daily; “unknown cost” is not treated
  as zero.
- Analyst correction, abstention, conflict, time-to-review, and reversal rates are reported,
  not hidden inside an aggregate confidence score.

Stop new capture finalization and begin rollback on any hash/signature inconsistency, public or
cross-org evidence access, unexplained duplicate report/asset, worker heartbeat older than two
minutes, publishing backlog older than five minutes, loss of the authoritative database,
unbounded provider spend, or any incident the named Privacy/Security owner considers material.

## 6. Production cutover order

1. Freeze the release manifest and stop non-release changes.
2. Take and verify the database backup/branch; retain the prior SQL-compatible artifacts.
3. Run the read-only pilot preflight and resolve every finding.
4. Apply migrations 001–013 with the migration owner.
5. Provision pg-boss and queues with the migration owner.
6. Apply and verify separate API/worker runtime roles.
7. Dry-run then apply the approved backfill.
8. Copy approved objects, verify size/hash parity, and keep the original copies.
9. Provision export signing, OTP, JWT, storage, provider, origin, release, and version settings.
10. Start the worker and verify its heartbeat and empty/expected queues.
11. Start one API instance and run security/health smoke tests.
12. Deploy the CRM and verify login, org isolation, analyst writes, grant-based media, and export.
13. Enroll one release-signed Android canary and complete a signed end-to-end capture.
14. Reconcile submissions, assets, reports, events, jobs, grants, and object hashes.
15. Open the cohort gradually according to Phase 6.

## 7. Rollback

1. Stop issuing new sessions/finalizations and pause analyst writes.
2. Stop API and worker after recording queue, outbox, heartbeat, and object state.
3. Preserve all PostgreSQL rows, object versions, custody facts, and local originals.
4. Deploy the prior SQL-compatible release; leave additive migrations and evidence guards in
   place. Never switch authority back to a stale JSON snapshot.
5. If mobile is involved, do not downgrade, uninstall, clear storage, or change package identity
   on a device with a pending queue. Drain or retain the device for support reconciliation.
6. Compare submission, asset, report, job, custody, lineage, access, hold, export, and object
   inventories before resuming.
7. Document the incident, affected cohort, evidence state, decision owner, and corrective gate.

## 8. Ownership

| Role | Accountable for |
| --- | --- |
| Product/Release Owner | Scope, release manifest, cohort, go/no-go, and stop authority |
| Backend/SRE | PostgreSQL, queues, API/worker, object storage, backup/restore, health, alerts, and cutover |
| Mobile Owner | Canonical app, signing, distribution, device matrix, custody recovery, and upgrade safety |
| CRM/Analyst Operations | Org isolation, auditable access, analyst workflows, training, and correction tracking |
| Security/Privacy Owner | Threat model, secrets, penetration test, privacy controls, incident classification, and approval |
| Evidence/Counsel Owner | Retention, holds, disclosure, export-key trust, certificate support, and legal wording |
| Music Rights Owner | Partner data contract, imports, mapping versions, licence/rights semantics, and rollback |
| Audio/ML Owner | Provider budgets, labelled evaluation, abstention, accuracy reporting, and experiment controls |
| Partner Lead | Named users, training, source approvals, policy decisions, labelled truth, and business sign-off |

No person should approve their own rights mapping, legal-hold release, destructive deletion, or
production export-key trust decision.

## 9. Work explicitly deferred beyond this pilot

- unrestricted public signup or public distribution;
- iOS field release;
- multi-region/HA and multiple API instances;
- outcome-contingent contributor rewards;
- automatic infringement, rights, licence, or legal-readiness decisions;
- automatic advanced audio processing or custom model training;
- hardware-backed attestation verification and trusted timestamp provider integration;
- object-lock/WORM and database-owner-compromise protection beyond the approved pilot controls;
- automatic PA-versus-small-speaker enforcement logic;
- first-class multi-report case entities; the pilot retains single-report cases plus grouped views.

## 10. First actions after approval

1. Name the owners in Section 8 and set the pilot cohort/window.
2. Ratify `snitch_app_android` as canonical and remove the other mobile tree from release paths.
3. Produce one clean release candidate commit from the current working tree and record all
   nested repository revisions.
4. Create the staging environment inventory and secret checklist.
5. Implement invite-only enrollment plus server-side verified-phone capture gating.
6. Change `Snitch-CRM-1` evidence downloads to the auditable access-grant endpoint.
7. Provision staging PostGIS, queues, private object storage, API, worker, CRM, and OTP sandbox.
8. Build a release-signed Android canary and book the physical-device matrix.
9. Book the counsel/privacy and partner data-semantics decisions.
10. Run G1–G4; do not schedule live capture until every gate has an evidence link and approver.
