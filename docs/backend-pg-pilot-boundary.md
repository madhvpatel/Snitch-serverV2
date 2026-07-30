# Backend/PostgreSQL pilot boundary

This document records the B0 implementation boundary for the controlled PPL
pilot. It is deliberately narrower than a platform rewrite.

## Runtime selection and rollback

- `SNITCH_STORE_DRIVER=pg` selects the direct, scoped PostgreSQL repositories
  for the pilot spine. A production process must use this mode.
- `SNITCH_STORE_DRIVER=json|dual` keeps the existing JSON/hydration path for
  local development, compatibility tests, and non-pilot legacy surfaces.
- Once the pg path accepts SQL-only writes, rollback means deploying the prior
  SQL-compatible application release. It must not make the JSON projection the
  authority again.
- Schema changes are additive. No migration in this slice deletes or rewrites
  application rows. Object cutover is copy-and-verify; local files are not
  deleted by this work.

## Pilot-critical SQL authority

- organizations and authority users used by PPL authentication/RBAC;
- mobile users, installs, keys, SIM records, enrollment challenges and identity
  events;
- capture sessions, venues, submissions, Wi-Fi/Bluetooth observations;
- assets and resumable upload state;
- reports, analyst actions and submission events;
- processing stage runs, durable queue intents and service/job heartbeats.

Rewards, catalog, merchant, tariff, licensing, historical case-ledger and demo
collections remain on the compatibility path. They are not migrated or exposed
as new pilot authority by this slice.

## Deployment topology

The controlled pilot is one API instance and one intentional worker consumer
topology, backed by one PostgreSQL database and one private object bucket. The
API must run with `PIPELINE_WORKER=off`; the worker is started with
`npm run worker`. Process-local rate limits are therefore acceptable for this
single-API-instance pilot. Enabling multiple API instances requires a durable
rate-limit backend and is explicitly outside this gate.

## Invariants and compatibility

Migration 008 adds new constraints as `NOT VALID` where historical rows may not
yet comply. PostgreSQL still enforces those constraints for new writes. Before
validating historical rows in production, run the read-only preflight queries
in `server/sql/pilot-preflight.sql`. Partial unique indexes apply only to new
non-null idempotency keys, so existing processing and asset records are not
rewritten.

## Explicit non-goals

No microservices, ORM, Kafka, Redis, Temporal, generalized workflow engine,
event sourcing, or full legal chain-of-custody claim is introduced here.
