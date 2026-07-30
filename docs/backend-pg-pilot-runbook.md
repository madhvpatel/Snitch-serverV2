# Backend/PostgreSQL pilot runbook

This runbook covers the controlled pilot cutover introduced by migration 008.
It does not authorize production changes; each command is an operator step for
an approved maintenance window.

## Required release decisions

Madhav must approve these five choices before production cutover:

1. The pilot cohort and a low-traffic cutover window, including who can stop
   enrollment/finalization during rollback.
2. The private S3-compatible provider, account, region and bucket, including
   retention, encryption and access-log policy. No public ACL is permitted.
3. The initial topology of exactly one API instance and one independently
   supervised worker deployment. More API instances require a durable rate
   limiter and are outside this gate.
4. The media copy/verification plan: which existing asset rows are in the pilot
   cohort, how hashes are verified, and how long local originals remain as the
   recoverable source. This release never deletes them.
5. The rollback trigger/owner: recommended triggers are any authorization
   regression, an outbox backlog older than five minutes, a missing worker
   heartbeat for two minutes, or an unexplained duplicate report/asset.

## Deployment prerequisites and order

1. Take a database backup/branch and retain the prior SQL-compatible release.
2. Run `server/sql/pilot-preflight.sql` read-only. Investigate every returned
   row; do not auto-repair production data.
3. With a deploy principal that can `SET ROLE snitch_migration_owner` (the
   owner role is deliberately `NOLOGIN`), use that role for existing object
   ownership and run
   `npm --prefix server run migrate`. Migrations 008 and 009 are additive and
   do not rewrite existing application rows. Migration 009 adds evidence fact
   tables and database guards for sealed evidence, ready asset identity, key
   material, session nonce bindings, append-only facts, and deletion policy.
4. Run `npm --prefix server run queue:provision` with the same migration-owner
   credential. This is the only process allowed to migrate the pg-boss schema
   or create queues.
5. Review and apply `server/sql/runtime-roles.sql` as an administrative
   operator. Give the API and worker distinct role credentials; neither role
   may own tables, bypass RLS, create roles/databases, or create schemas.
6. Dry-run `npm --prefix server run backfill:pilot-authority`; after reviewing
   counts and the source snapshot, rerun with `-- --apply`. The operation is
   transactional and idempotent.
7. Copy only approved pilot objects into the private bucket using deterministic
   keys. Verify size and SHA-256 before setting the associated SQL asset row to
   `ready`. Keep local originals during the pilot rollback window.
8. Provision an approved evidence-export signing key through the deployment
   secret manager and set `EVIDENCE_EXPORT_PRIVATE_KEY_B64` and a stable
   `EVIDENCE_EXPORT_KEY_ID`. Do not generate a production key in application
   startup. Record the public-key trust/distribution procedure separately.
9. Set `RELEASE_SHA` on API and worker. Keep
   `MIN_EVIDENCE_CONTRACT_VERSION=evidence-contract-v1` during the measured
   compatibility window, then raise it to `evidence-contract-v2` only after
   mobile rollout verification.
10. Start the worker with `SNITCH_SERVICE_ROLE=worker`,
   `WORKER_DATABASE_URL`, `PIPELINE_MODE=queue`, and runtime pg-boss DDL flags
   false. Confirm its durable heartbeat.
11. Start one API instance with `SNITCH_SERVICE_ROLE=api`, `API_DATABASE_URL`,
   `PIPELINE_WORKER=off`, `SNITCH_STORE_DRIVER=pg`, and the private S3 adapter.
12. Smoke-test signup/enrollment, capture finalization, independent received-byte
    hash rejection, replay/expiry, auditable grant access, legal hold, protected
    export/offline verification, analyst decision, retry/idempotency, and
    org-isolated report access.
13. After the read-only preflight remains clean, schedule
    `server/sql/validate-pilot-constraints.sql` separately; validation can wait
    until after cutover because new writes are already constrained.

Required production settings are enforced by `server/boot.js`. Runtime must
set `PGBOSS_MIGRATE=false`, `PGBOSS_CREATE_QUEUES=false`, and
`PILOT_API_INSTANCES=1`. Cloud credentials are deployment secrets, never test
fixtures or repository content.

## Monitoring and reconciliation

The health payload exposes worker heartbeat age, pending/publishing outbox
count, stale running stages, retained failures and pg-boss queue counts. Alert
on the rollback triggers above. Reconciliation reclaims abandoned outbox rows
and recreates deterministic stage intent for stranded submissions. Jobs carry
`stage_version`, input fingerprint, idempotency key, attempt count, heartbeat,
worker instance and bounded error metadata; handlers must remain safe under
at-least-once delivery.

## Rollback

1. Stop new capture finalization and analyst writes.
2. Stop the API and worker. Record outbox/job/heartbeat counts without changing
   them.
3. Deploy the prior SQL-compatible release. Do not switch production authority
   back to a stale JSON snapshot after pg-only writes have begun.
4. If object access caused the rollback, retain both private objects and local
   originals; restore the prior media-reading release/config without deleting
   either copy.
5. Leave migrations 008/009, evidence fact tables and pg-boss tables in place.
   They are additive and the prior release ignores them. Do not disable the
   evidence triggers or rewrite sealed records. Resume only after comparing
   submission, asset, report, stage, outbox, custody, lineage, access, hold and
   export state for the pilot cohort.

## Evidence boundary

Migration 009 and `server/evidence/` implement the technical evidence layer.
Existing `submission_events`, `structured_events`, outbox entries and jobs
remain operational records; they are not silently promoted into custody facts.
Trusted timestamping, hardware attestation verification, production signing-key
custody, retention periods, and legal conclusions remain explicit operational
or counsel prerequisites.
