# Evidence contract v2 and implementation boundary

This is a technical evidence-engineering contract, not a statement of legal
admissibility or a substitute for qualified Indian counsel.

## Version boundary

- Existing rows remain at their recorded contract/strength, or
  `legacy_unassessed` when no reliable version was recorded. There is no
  evidence-grade backfill.
- A client that explicitly requests `evidence-contract-v2` must sign payload
  contract version 2. Version 2 binds the canonicalization version and
  submission id in addition to the existing session, nonce, media digest,
  capture values, GPS/venue/presentation commitments, and optional photo hash.
- A missing contract declaration is accepted as `evidence-contract-v1` during
  the controlled compatibility window. It still receives server-side upload
  hashing, signed-field reconciliation, session expiry and single-use checks,
  but cannot receive version-2 strength credit.
- `MIN_EVIDENCE_CONTRACT_VERSION` makes the compatibility boundary explicit.
  Raise it from `evidence-contract-v1` to `evidence-contract-v2` only after the
  deployed mobile/outbox cohort is confirmed to emit the v2 byte contract;
  older clients then receive HTTP 426 rather than a silent downgrade.
- The minimum accepted media commitment for every new submission is lowercase
  SHA-256 hex. Unknown contract versions fail closed.

## Write-once facts

Once a submission is sealed, these are evidence facts rather than mutable
workflow fields: client and server media digests; raw asset id/byte length;
canonical signed payload; signature and algorithm; verifying device-key row and
public-key fingerprint; signature result/time; contract/canonicalization
versions; finalization time; derived artifact digests and parent edges; report
version snapshots/hashes; custody events; access events; hold events; and export
manifests/signatures.

Corrections are represented by new events or report versions. Operational job
state remains mutable and is not represented as legal custody history.

## Custody vocabulary

The initial versioned vocabulary is defined in `server/evidence/custody.js` and
groups events under `capture.*`, `ingestion.*`, `derivation.*`, `report.*`,
`access.*`, `retention.*`, and `export.*`. Every submission has a monotonic
sequence and previous-event hash. PostgreSQL triggers and runtime grants enforce
append-only application behavior. The system deliberately does not call this
globally immutable: a database owner remains an administrative trust boundary.

## What the controls can and cannot establish

- **Integrity**: matching client/server/asset digests and chained event hashes
  can show that the examined bytes or recorded events differ from the protected
  values, but do not identify who created the real-world event.
- **Technical authenticity**: a valid signature shows that the enrolled key
  signed the canonical payload. Without independently established device/user
  identity and uncompromised key custody, it does not prove which human held
  the device or that the depicted event occurred as described.
- **Corroboration**: venue, GPS, radio, provider, witness, licence, and analyst
  records may support or conflict with a claim. Each source retains its own
  provenance, limitations, time, and version; agreement is not collapsed into
  a stronger cryptographic claim.
- **Unprovable from this system alone**: legal admissibility, human identity,
  absence of staging or coercion, incident-date PPL repertoire/licence status,
  completeness of all copies, and compromise-free database/key administration.
  These require external evidence and/or qualified counsel validation.

## Evidence-strength semantics

Strength labels describe implemented technical controls only:

- `legacy_unassessed`: historical control set cannot be reconstructed.
- `integrity_verified`: server-received raw bytes matched the client digest.
- `software_key_signed`: integrity verified and an enrolled software-key
  signature verified.
- `software_key_signed_with_context`: the preceding controls plus signed GPS
  track and pre-capture venue commitments.

Missing hardware attestation, trusted timestamping, access records, GPS/venue
commitments, or operator attribution is explicitly listed as a limitation. No
grade means “tamper-proof”, “court-proof”, authentic human identity, or legal
admissibility.

## Rollback boundary

Migration 009 is additive and must remain applied on rollback. Roll back the
application to the prior SQL-compatible release; do not drop evidence tables,
clear new columns, rehydrate PostgreSQL from JSON, delete private objects, or
rewrite historical rows. Newer rows remain readable by the prior release even
though it ignores the added facts. Resume the upgraded release only after
reconciling submission, asset, custody-event, lineage, report-version, access,
hold, and export counts.
