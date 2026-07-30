# Music Rights Implementation Handoff

## What changed

The pilot previously had an ambiguous `matched_track_id`, provider metadata,
analyst-entered `rights_owner_org_id`, a coarse licence verdict, and
`crm_readiness.is_case_ready` that did not express rights or licence
actionability. That allowed a CRM label or an AI-produced summary to look more
authoritative than its provenance.

Migration 010 and `server/rights` add a narrow, source-neutral layer:

- stable internal IDs separated from ISRC, source catalogue IDs, ACRCloud,
  MusicBrainz, and future authority IDs;
- recording/work/party/mandate/territory and
  licensee/venue/licence boundaries;
- immutable raw input, mapping version, batch/file/row hashes, catalogue
  publication history, candidates, decisions, and evaluations;
- CSV/JSON/XLSX mapping adapters with dry-run validation, accepted/rejected/
  quarantined rows, conflict checks, idempotent import, diff, human activation,
  and human rollback;
- deterministic ISRC-first candidate generation, with external provider IDs
  retained as candidate-only;
- append-only confirm/reject/override/unresolved analyst decisions;
- explicit evidence, recording, rights, venue, licence, and human-review gates;
- report version and evidence-custody linkage on each evaluation;
- CRM visibility and human controls in the canonical nested
  `Snitch-CRM-1` repository;
- server and CRM guards that prevent a non-actionable report entering
  `Ready For Legal` or `Recovery In Progress`.

No PPL record or policy was added. Fictional fixtures live only under
`server/rights/fixtures`; the CLI rejects those fixtures in production.

## Operator flow

The catalogue CLI is `npm run rights:catalogue -- <command>` from `server`.
Mutation commands require an actor ID that resolves to an active platform
administrator in PostgreSQL. Source authority, mapping approval, publication,
and rollback are separate human actions.

Suggested first-sample sequence:

1. `validate --file ... --profile ...`
2. `create-source --actor-id ... --definition ... --human-approved`
3. `create-profile --actor-id ... --source-id ... --definition ...`
4. `approve-profile --actor-id ... --profile-id ... --human-approved`
5. `import --actor-id ... --source-id ... --profile-id ... --file ...`
6. inspect validation/raw-row report and `diff`
7. `publish --actor-id ... --version-id ... --reason ... --human-approved`
8. have a PPL-authorized analyst resolve sample reports in CRM
9. compare results with the PPL-labelled reference set
10. `rollback --actor-id ... --target-version-id ... --reason ... --human-approved`
    if the published mapping/version is rejected.

Publication/rollback is reversible by active catalogue pointer and events. Raw
imports, analyst decisions, evaluations, report versions, and custody events
are never deleted.

## Operational prerequisites

- Apply migrations 001–010 through the migration runner to each non-production
  environment before enabling routes.
- Apply the least-privilege grants in `server/sql/runtime-roles.sql`.
- Create named platform-admin operators and named analyst users with existing
  MFA/RBAC; do not use shared actor IDs.
- Configure direct PostgreSQL only; this implementation is unavailable on the
  legacy file-store path.
- Obtain PPL-approved source definitions, schemas, code lists, policy
  confirmations, secure delivery, and a non-production labelled sample.
- Have a PPL-authorized human approve every mapping profile and published
  version.
- Confirm tenant ownership. The current pilot scopes a case using the existing
  `reports.rights_owner_org_id`; PPL must confirm this interim interpretation or
  approve an additive first-class case `org_id`.
- Define monitoring for rejected/quarantined imports, source staleness,
  re-evaluation failures, conflicting candidates, and non-actionable blocker
  distribution.
- Back up the database before a real migration and rehearse catalogue rollback
  and application rollback in staging.

## Rollback

Application rollback:

- disable access to the new CRM controls/routes while leaving migration 010 in
  place;
- revert application files to the prior reviewed checkpoints;
- do not drop migration-010 tables or new report columns;
- existing reports default to a conservative non-actionable payload.

Catalogue rollback:

- use the CLI `rollback` command with a named human, request ID, and reason;
- it marks the current version `rolled_back`, reactivates a previously published
  version, appends publication events, and re-evaluates unresolved cases;
- never delete import batches/raw rows or rewrite prior decisions.

There is intentionally no production migration rollback that destroys rights
history.

## Prioritized backlog

### P0 — before any PPL data

- Obtain and approve the exact PPL data/access package in
  `ppl-data-intake-specification.md`.
- Run a PPL security/privacy/legal architecture review and confirm every
  `[PPL CONFIRMATION REQUIRED]` assumption.
- Decide whether global (`owner_org_id IS NULL`) authoritative sources may be
  visible to all pilot organizations; current reads allow global plus
  same-organization sources.
- Replace the interim report tenant key with a first-class additive `org_id` if
  PPL rejects the existing `rights_owner_org_id` scope.
- Define multi-party/share completeness. The evaluator currently treats
  multiple active mandate candidates as conflicting and therefore
  non-actionable; it never guesses aggregation semantics.
- Confirm licence absence semantics. The implementation never infers
  `unlicensed` from no row.
- Complete threat modelling and penetration tests for import/upload,
  publication, decision, export, and cross-org surfaces.

### P1 — before pilot business sign-off

- Build an operations-only import review screen for validation rows, diffs,
  approval and rollback; retain four-eyes approval if PPL requires it.
- Add source freshness/watermark/reconciliation monitoring.
- Add normalized child-file adapters for multiple performers, identifiers,
  mandates, territories, venues/zones and licences after PPL publishes the
  cardinality rules.
- Add explicit source correction/tombstone semantics from PPL's change feed.
- Add policy-version identifiers to evaluations so historic decisions can be
  reproduced when policy changes.
- Create the PPL-labelled reference set and measure candidate precision/recall,
  conflict, unresolved, false-actionable, time-to-review, and reversal KPIs.
- Test export contents and wording with PPL legal/operations; keep legal hold
  and Evidence Contract v2 protections intact.

### P2 — after a successful controlled pilot

- Consider non-authoritative AI mapping/candidate suggestions stored in a
  separate suggestion table with prompt/model/input provenance. Human approval
  remains mandatory and AI output must never change a source fact.
- Add structured work/composition review only if the pilot genuinely needs it;
  do not infer it from recording rights.
- Add carefully bounded fuzzy matching after exact-identifier performance is
  measured. Fuzzy output remains candidate-only.
- Add workload, SLA, and quality dashboards using the approved KPI definitions.

## Audio/ML handoff

The Audio/ML task remains paused. When resumed, it should emit only observation
and candidate fields:

- provider name and provider result ID;
- raw/normalized ISRC if supplied;
- MusicBrainz ID if supplied;
- title, version/remix/live/edit text, artists, label credit, duration, score;
- audio asset/report version and provider request/response provenance;
- explicit provider error/no-match state.

Audio/ML must not write `resolved_recording_id`, a rights mandate, a rights
party, a licence, `rights_actionability`, or analyst decisions. It must not call
an external candidate an internal catalogue match. The deterministic resolver
owns candidate generation; a human owns selection; the source-neutral policy
gate owns technical actionability.

Handoff tests should cover normalization, same-title remix separation, duplicate
ISRC conflict, provider disagreement, no match, retry/idempotency, report-version
linkage, and the rule that no provider or LLM field can advance a case to legal
stages.

## Verification status

Automated results must be recorded at handoff time. PPL mapping and business
validation remain **NOT RUN** until a real, approved sample and a PPL analyst are
available. No test result can convert a fictional fixture into a legal fact.
