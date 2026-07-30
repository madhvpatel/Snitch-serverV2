# Evidence & Legal Readiness implementation handoff

This is technical evidence engineering, not legal advice. Every legal or
regulatory assumption below requires validation by qualified Indian counsel
and, where applicable, PPL compliance.

## End-to-end custody map

| Boundary | Protected technical fact | Custody record | Remaining trust boundary |
| --- | --- | --- | --- |
| Session issuance/start | Random nonce, server issue/start/expiry times, install binding, single-use state | `capture.session_issued`, `capture.session_started` | Server clock and database administrator |
| Submission declaration | Contract versions, media commitment, capture fields, app/install/session identity | `capture.submission_created` | Client sensor truth and human possession are not established |
| Single/chunked upload | SHA-256 recomputed from received bytes before ready asset registration | `ingestion.upload_hash_verified` | Transport endpoint and private object-store administration |
| Finalization | Exact canonical payload string/object, signature, algorithm, exact key row/fingerprint, reconciled stored fields, verification time/result | `ingestion.signature_verified`, `ingestion.submission_sealed` | Software key custody; no hardware attestation/trusted timestamp by default |
| Derivation | Parent asset IDs/hashes, child hash, stage/tool/provider/model versions, parameters, service/release, start/end | `derivation.artifact_created` plus `asset_derivations` | Tool correctness and reproducibility of external providers |
| Report/analyst changes | Canonical report snapshot/hash/version and per-assertion provenance | `report.version_created` plus append-only analyst actions | Analyst competence/authority and underlying rights/licence sources |
| Evidence access | Authorized grant ID (never bearer secret), actor/org/target/purpose/request/expiry, access result/time | `access.grant_issued`, `access.completed` | CRM must use the auditable grant endpoint for complete issuance coverage |
| Retention/hold | Asset retention deadline/state, hold event/reason/actor, explicit deletion approval; database blocks held, unapproved, or unexpired deletion | `retention.hold_placed`, `retention.hold_released` | Counsel-approved schedules, backup/object-store enforcement, dual control |
| Export | Deterministic manifest, original/derived hashes, signatures/key history, lineage, custody/access/hold/report/analyst facts and versions; signed envelope | `export.manifest_created` plus `evidence_exports` | Production signing-key custody and independent public-key trust distribution |

Custody sequences are transactionally monotonic and hash chained. Evidence fact
tables are append-only for runtime roles and guarded by PostgreSQL triggers, but
are not described as globally immutable because the database owner remains an
administrative trust boundary.

## Minimum export manifest

Every export contains: manifest/canonicalization versions; export ID/time/actor,
organization and release; submission contract/strength/limitations; client and
server media digests; exact signature material and verification record; capture
session; device/app/attestation state; full signing-key history; original and
derived asset hashes/lengths/storage coordinates/retention state; derivation
edges, stage/tool/provider/model versions and parameters; report snapshots,
hashes and assertion provenance; analyst actions; ordered custody chain; access
and hold events; any actual trusted-timestamp receipts; verification
instructions; and counsel-validation warnings. Missing facts remain null or
explicitly limited rather than inferred.

## Technical acceptance tests

The gate is code-complete only when all of these pass:

1. Each single and chunked upload rejects bytes that do not match the committed
   SHA-256, and finalization rejects an asset/server/client digest mismatch.
2. Every signed field is reconciled with stored values; altered duration,
   timestamp, location, nonce, install/key, venue/photo/context or submission ID
   fails closed.
3. Unstarted/expired/consumed sessions and replayed finalization fail with stable
   4xx responses; v2 with an old signed-payload contract returns HTTP 426.
4. Fresh PostgreSQL migrations apply through 009; triggers reject fact updates,
   key/material changes, sealed-evidence changes, ready-asset identity/hash
   changes, held/unapproved/unexpired deletion, and duplicate v2 session use.
5. Derived audio/stems/frames and report versions have content hashes, exact
   parents, transformation versions, parameters and service/release identity.
6. Custody events remain monotonic under serialization, verify their previous
   hash chain, and are distinct from outbox/job/structured operational events.
7. Evidence grants require authority and purpose, never log bearer grants, and
   record allowed/denied/completed access metadata.
8. Legal holds block destructive state changes; releases add a superseding event
   rather than editing history.
9. Identical input produces an identical manifest; an ephemeral test key signs
   it; the offline verifier detects manifest/signature/custody-chain tampering
   and can require an independently supplied signing key ID/public key.
10. Backend/security/source/signed-payload/CRM and Android type regressions pass;
    no production service or sensitive evidence record is accessed.

## Prioritized remaining work

### P0 — deployment/operational prerequisites (not code blockers)

- Apply migration 009 on a backed-up staging branch first; provision pg-boss
  before runtime-role SQL, because that SQL also grants queue schema access.
- Provision and govern the production export signing key, publish/escrow its
  public-key fingerprint through an independently trusted channel, and set a
  real `RELEASE_SHA`.
- Exercise private S3/R2 object access, database triggers, restore, manifest
  export, and offline verification in staging. Retain originals; do no cleanup.
- Move the canonical CRM download flow to `POST /api/evidence/assets/:id/access-grants`
  so unused as well as used grant issuance is durably recorded.
- Obtain counsel/PPL decisions on collection authority, retention, holds,
  disclosure, certificate procedure and rights/licence assertions before pilot
  evidence is used externally.

### P1 — evidence-strength upgrades

- Add platform hardware-backed key attestation verification and a documented
  revocation/compromise workflow; preserve unverified raw statements separately.
- Integrate an approved trusted timestamp provider and independently retain
  receipts. The existing schema must not be read as proof that this exists.
- Add object-lock/WORM and independently retained database audit/backup logs if
  the threat model must include database-owner compromise.
- Add controlled signing-key rotation/revocation history for export keys and a
  verifier trust store rather than trusting an embedded public key alone.
- Add dual-control hold release/deletion approvals after counsel defines roles
  and retention schedules.

### P2 — assurance and examiner tooling

- Reproducibility runners for pinned external model/provider artifacts, with
  golden media and documented nondeterminism/error rates.
- Examiner-facing verification reports, periodic chain/access reconciliation,
  clock-health evidence, and independent archive/timestamp witnesses.
- Data-subject, preservation, disclosure and certificate workflow automation
  after counsel approves the governing procedures.

## Exact Mobile-task handoff

The narrow compatibility update already emits `evidence-contract-v2`, signed
payload contract `2`, canonicalization `sorted-json-v1`, and `submissionId` for
new outbox entries while leaving legacy entries on their original contract.
The Mobile task must now:

1. Preserve the exact canonical field set and byte serialization; add a golden
   test against the server fixture on the production JS engine.
2. Persist the real build/release identifier and show recoverable UX for 409
   replay/used session, 410 expiry, and 426 contract upgrade/recapture.
3. Prove interrupted chunk upload resume still hashes the final local bytes and
   never mutates an already signed commitment.
4. Do not relabel queued v1 records as v2. Recapture is required where the
   server minimum has advanced.
5. Send hardware-attestation statements only under a separately versioned field;
   never show them as verified until server verification and policy exist.
6. Complete device-key rotation/revocation UX and test that historical key IDs
   remain available for old signatures.

## Implementation inventory and verification result

Files changed for this gate (excluding pre-existing local settings, platform
data/media, diagnostics, and unrelated nested repositories):

- Contract/handoff: `docs/backend-pg-pilot-runbook.md`,
  `docs/evidence-contract-v2.md`, `docs/evidence-counsel-decisions.md`, this
  file, `docs/india-evidence-plan.md`, and `public-pilot.md`.
- Migration/runtime schema: `server/.env.example`, `server/boot.js`,
  `server/lib/health.js`, `server/migrations/009_evidence_legal_readiness.sql`,
  `server/productionSchema.js`, `server/pgProductionSpec.js`,
  `server/schema.js`, `server/production-db-design.md`, and
  `server/sql/runtime-roles.sql`.
- Evidence core: `server/evidence/contract.js`, `custody.js`, `manifest.js`,
  `provenance.js`, and `retention.js`.
- Capture/access/export: `server/mediaGrant.js`,
  `server/repositories/pilotPgRepository.js`,
  `server/routes/authorityPrototype.js`, `server/routes/media.js`,
  `server/routes/mobileCapture.js`, and
  `server/services/authorityPrototypeView.js`.
- Derivation/version compatibility: `server/pipeline/evidence.js`,
  `server/pipeline/index.js`, `server/replicateDemucs.js`,
  `python-backend/app.py`, `server/signedPayloadContract.js`,
  `snitch_app_android/src/services/outbox.ts`, and
  `snitch_app_android/src/services/signedPayloadContract.js`.
- Verification/compatibility scripts: `server/scripts/import-legacy-cases.mjs`,
  `inspect-schema.mjs`, `uat-full-spine.mjs`, `verify-chunked-upload.mjs`,
  `verify-pg-read-path.mjs`, `verify-v2-capture.mjs`,
  `verify-evidence-manifest.mjs`, and `verify-evidence-migration.mjs`.
- Test registration/fixtures: `server/package.json`,
  `server/test-evidence-access-retention.mjs`,
  `server/test-evidence-capture-integration.mjs`,
  `server/test-evidence-contract.mjs`,
  `server/test-evidence-custody-lineage.mjs`,
  `server/test-evidence-manifest.mjs`,
  `server/test-production-security-config.mjs`,
  `server/test-signed-payload-contract.mjs`, and
  `server/test-worker-runtime-boundary.mjs`.

Technical result: **PASS**. Evidence, backend/security, source, signed-payload,
single/chunked capture, Android TypeScript, canonical CRM lint/build, syntax and
diff checks pass. Migrations 001–009 apply to a blank disposable PostGIS
database; migration 009 tests confirm deferred same-transaction lineage/report
foreign keys, append-only/write-once triggers, replay uniqueness, and
retention/hold deletion guards. The disposable services and synthetic fixtures
were removed. No production database/service, external signer/timestamp service,
or individual sensitive evidence was accessed.

## Rollback

Stop new finalization and evidence/analyst writes, retain private objects and
all fact rows, deploy the prior SQL-compatible application, and leave migration
009/triggers in place. Do not restore PostgreSQL from a stale JSON snapshot,
drop new tables, disable evidence guards, regrade historical rows, or delete
objects. Reconcile submission/asset/report/outbox/job/custody/lineage/access/
hold/export counts before resuming.
