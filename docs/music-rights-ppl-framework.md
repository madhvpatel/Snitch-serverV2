# Music Rights and Venue-Licence Framework

Status: source-neutral pilot framework. It contains no PPL catalogue, member,
ownership, licence, venue, policy, or legal fact.

The framework is deliberately conservative: without an active source that PPL
has confirmed is authoritative for the relevant scope, plus an explicit human
decision, the result is `unresolved`, `not_evaluated`, or `not actionable`.

## Domain boundary

Three domains must never be collapsed:

1. **Recording identity** identifies a particular recorded performance. A
   recording has a stable internal UUID and versioned source metadata. ISRC,
   provider IDs, MusicBrainz IDs, source catalogue IDs, and any future PPL ID
   are identifiers attached to it; none is the internal primary key.
2. **Composition/work rights** concern the underlying musical work. A work has
   its own internal UUID, identifiers such as ISWC, versions, parties, and
   mandates. A recording-to-work link is a separately sourced claim. A recording
   match does not establish work identity or work rights.
3. **Venue licensing** concerns a licensee, venue/outlet, product/use scope,
   territory, and time interval. It is evaluated separately from repertoire.
   A repertoire match does not establish that a venue is licensed or unlicensed.

The minimum pilot entities are:

- `rights_data_sources`: source class, authority scope, jurisdiction, policy
  confirmation, status, and the human who confirmed authority.
- `rights_mapping_profiles`: versioned source-to-canonical mapping definition
  with draft/approved/retired state and approving human.
- `rights_import_batches` and `rights_import_raw_rows`: immutable file hash,
  row hash, raw payload, mapped payload, disposition, reason codes, and actor.
- `rights_catalogue_versions`: draft/active/superseded/rolled-back publication
  state, content hash, prior/rollback version, and publication actor.
- `rights_recordings` / `rights_recording_versions`: stable recording identity
  and versioned descriptive metadata.
- `rights_recording_identifiers`: typed identifiers including `ISRC`,
  `SOURCE_RECORDING_ID`, `ACRCLOUD`, `MUSICBRAINZ`, and
  `FUTURE_AUTHORITY_ID`. ACRCloud and MusicBrainz remain candidates unless an
  authoritative source explicitly maps them.
- `rights_works` / `rights_work_versions` / `rights_work_identifiers` and
  `rights_recording_work_links`: a separate composition graph.
- `rights_parties` / `rights_party_versions`: performer, label, rights owner,
  controller, mandated representative, administrator, or other party.
- `rights_recording_credits`: performer and label credits, not ownership facts.
- `rights_mandates`: party-to-recording or party-to-work rights layer, role,
  use type, share, status, effective interval, and supersession.
- `rights_mandate_territories`: included and excluded source-defined territory
  codes.
- `rights_licensees`, `rights_venue_records`, and their versions: source
  identities distinct from Snitch's observed venue.
- `rights_licences`, `rights_licence_versions`, venue links, and territory
  links: product/use/status/time/territory scoped licence records.
- `rights_resolution_candidates`: deterministic candidate facts. Candidates do
  not mutate the case into a resolved state.
- `rights_analyst_decisions`: append-only confirm/reject/override/unresolved
  facts with subject, reason, event date, territory, use, actor, org, request,
  evidence references, source references, and superseded decision.
- `rights_report_evaluations`: append-only technical readiness snapshots tied
  to report versions and custody events.

This is not a general master-data-management platform. It implements only
import, publication, candidate generation, human resolution, and report
readiness required for the pilot.

## Claim and lifecycle states

- `authoritative`: supported by an active published source that a named human
  confirmed as authoritative for this exact scope. This is still a source fact,
  not a legal conclusion.
- `analyst_sourced`: a human selected or entered the value, but the selected
  source is not authoritative for the relevant scope.
- `candidate`: proposed for review; never a resolved or actionable fact.
- `conflicting`: two or more incompatible candidates or source assertions.
- `unresolved`: evaluated but no acceptable selection was made.
- `not_evaluated`: required authority/context was unavailable or no evaluation
  occurred.
- `superseded`: retained historical claim replaced by a newer source version or
  decision.

Catalogue publication states are separate: `draft`, `active`, `superseded`, and
`rolled_back`. Rollback changes which version is active and writes publication
events; it does not delete imported rows.

## Resolution workflow

1. An operations administrator registers a source. Only an explicitly
   human-confirmed `authoritative` source may carry authority scopes:
   `recording_identity`, `sound_recording_rights`, or `venue_licence`.
2. A human approves a versioned mapping profile. AI may suggest a draft mapping
   in a future helper, but may never approve or publish it. No AI mapping helper
   is included in this implementation.
3. The importer hashes and preserves the file and every raw row, maps rows,
   validates, and marks each row accepted/rejected/quarantined. A batch with
   rejected or quarantined rows cannot be published.
4. A human reviews the dry run and diff, then explicitly publishes the draft.
   The previous active version becomes superseded. Publishing triggers
   deterministic re-evaluation of unresolved reports.
5. Resolution first generates deterministic candidates:
   exact normalized ISRC against the active catalogue, then external
   ACRCloud/MusicBrainz/legacy `matched_track_id` references as candidate-only
   clues. Text venue matching is also candidate-only.
6. An authorized analyst confirms or rejects a candidate, overrides to an
   active internal entity, or explicitly preserves `unresolved`. Each action is
   append-only and records provenance.
7. The evaluator independently gates recording identity, sound-recording
   mandate, venue identity, venue licence, effective date, territory, use type,
   source authority, human review, and evidence reviewability.
8. Only when every configured technical gate passes does
   `operations_actionable` become true. `legal_review_eligible` has the same
   conservative technical gate in the pilot; it is not legal advice or a
   finding of ownership, infringement, liability, or remedy.

AI may rank or explain candidates using already-disclosed provenance in a
future version. AI must never assert recording ownership, work ownership,
repertoire control, representation, licence coverage, infringement,
actionability, damages, or legal sufficiency. Any AI suggestion must be labelled
non-authoritative, stored separately, and require a human decision.

## Current gap analysis

| Gap | Risk | Framework treatment |
| --- | --- | --- |
| `matched_track_id` has historically held provider result IDs or MusicBrainz-style IDs | It can be mistaken for a Snitch catalogue primary key | Preserved as legacy/external candidate metadata only; internal recording UUID is separate |
| ISRC can be missing, duplicated, reused incorrectly, or refer to another version/remix | False deterministic identity | Normalize and validate; duplicate cross-recording ISRCs quarantine the import; remixes need distinct source recording IDs |
| Provider title/artist/label metadata | Credits may be mistaken for ownership | Display as metadata provenance only; never promotes rights state |
| LLM-derived `rightsOwner`, `rightsOrg`, licence, or “case ready” wording | Fabricated legal/business conclusions | Excluded from authoritative evaluation; legacy rights-owner resolution write is blocked |
| Recording and composition were previously conflated | A recording match could imply work control | Separate recording, work, link, mandate, and rights-layer entities |
| Venue identity and venue licence were previously conflated | Known venue could be presented as licensed/unlicensed | Separate analyst venue link and authoritative licence assessment |
| Time, territory, use type, share, revocation, and supersession were incomplete | A true source record may be inapplicable to the event | Mandatory evaluation context and effective/scope checks |
| `crm_readiness.is_case_ready` was always truthy | Users could infer legal or operational readiness | Deprecated/false; replaced with explicit dimensions and blocker codes |
| No authoritative PPL sources are available | Any PPL claim would be fabricated | All real cases remain unresolved/not assessed/not actionable |

## Minimum actionable report

An actionable pilot report must include:

- evidence/report identity: report ID, submission ID, immutable report version,
  evidence contract version, evidence hash references, custody event linkage,
  event timestamp, and organization scope;
- observed recording inputs: raw provider IDs with provider name, normalized
  ISRC if present, title/artist/version/duration metadata, and provenance;
- recording decision: selected internal recording UUID, active catalogue
  version, authoritative source and scope, exact match rule, analyst decision,
  actor/time/reason, and all rejected/conflicting candidates;
- sound-recording rights decision: selected mandate and party, rights layer,
  mandate role/status/share, included/excluded territories, use type, effective
  interval, source/version, and analyst decision;
- venue decision: observed venue ID, selected source venue ID, link method,
  analyst decision, and any ambiguity;
- licence decision: selected licence/version/licensee/venue link, status,
  product/use, included/excluded territories, effective interval, source and
  analyst decision;
- readiness result: every dimension, stable blocking reason codes, evaluation
  context, evaluated time, catalogue version IDs, and an explicit
  `operations_actionable` boolean;
- disclaimer: technical workflow output only; no ownership, licence,
  infringement, liability, damages, or legal conclusion.

Rules:

- no authoritative source for a required scope => not actionable;
- no human decision for a required subject => not actionable;
- conflicting active candidates => not actionable;
- source not active/published or not authoritative for that scope => not
  actionable;
- event outside an effective interval, territory excluded/unknown, use type
  absent/mismatched, revoked/unknown status, or venue link absent => not
  actionable;
- composition rights are never inferred from a sound-recording mandate;
- “unlicensed” is accepted only as a versioned source status and never inferred
  from the absence of a licence row;
- every correction is a new decision/source version; no evidence or imported
  fact is overwritten.

## Review and correction taxonomy

Decision types:

- `confirm`: accept a current deterministic candidate.
- `reject`: reject a current candidate without selecting another.
- `override`: select an entity from an active catalogue version; rationale is
  required operationally.
- `mark_unresolved`: explicitly preserve uncertainty.

Reason codes:

- `exact_identifier_verified`
- `provider_candidate_rejected`
- `metadata_conflict`
- `source_record_corrected`
- `territory_confirmed`
- `effective_date_confirmed`
- `venue_link_verified`
- `licence_scope_verified`
- `insufficient_authoritative_data`
- `other_with_detail` (minimum five-character detail)

Import dispositions are `accepted`, `rejected`, and `quarantined`. Validation
codes include missing canonical keys, invalid identifiers/dates/shares/statuses,
duplicate raw rows, duplicate-identifier conflict, metadata conflict,
mandate-share conflict, and licence-version conflict.

Every correction must retain: raw file and row hashes, raw and mapped payload,
data source and authority scope, mapping profile/version/approver, import batch,
catalogue version/publication events, candidate rule, human actor/org/request,
reason and detail, event/effective time, territory/use, evidence/source
references, prior decision ID, report version, and custody event.

## Pilot KPIs

Report separately by source, mapping version, territory, and reason code:

- import acceptance, rejection, and quarantine rates;
- duplicate re-import rate and content-hash stability;
- mapping-field completeness and manual mapping-correction rate;
- candidate precision at top 1, candidate recall, conflict rate, and unresolved
  rate, measured only against PPL-analyst-labelled samples;
- percentage of external provider matches confirmed/rejected, never called
  “accuracy” without a labelled reference set;
- median/95th-percentile time from import to publication and case to decision;
- analyst touches per report and decision reversal/supersession rate;
- mandate date/territory/use mismatch rate;
- venue-link and licence-scope mismatch rate;
- actionability rate and blocker distribution;
- deterministic re-evaluation completion and result-change rate after catalogue
  publication/rollback;
- cross-organization access test pass rate (target 100%);
- provenance completeness, append-only guard, and report/custody linkage pass
  rate (target 100%);
- false-actionable count on analyst-labelled pilot samples (target 0).

KPIs do not establish legal or business correctness. PPL must define sampling,
ground truth, acceptable thresholds, and sign-off.

## Policy and jurisdiction assumptions requiring PPL confirmation

Every item below is unresolved:

- `[PPL CONFIRMATION REQUIRED]` Which PPL dataset is authoritative for recording
  identity, repertoire control/representation, and venue licences.
- `[PPL CONFIRMATION REQUIRED]` Whether authority is national, product-specific,
  member-specific, repertoire-specific, or otherwise constrained.
- `[PPL CONFIRMATION REQUIRED]` The territory code system and treatment of
  `WORLD`, India, states, zones, and exclusions.
- `[PPL CONFIRMATION REQUIRED]` The rights/use taxonomy, including public
  performance, communication to the public, simulcast, event, background music,
  and any product-specific terminology.
- `[PPL CONFIRMATION REQUIRED]` Inclusive/exclusive date semantics, time zone,
  retroactive corrections, revocation, suspension, grace periods, and overlap.
- `[PPL CONFIRMATION REQUIRED]` Whether ownership, control, mandate,
  representation, collections, and licensing authority are separate layers and
  which may total above/below 100%.
- `[PPL CONFIRMATION REQUIRED]` The meaning and permitted display of licensed,
  unlicensed, unknown, expired, revoked, cancelled, or exempt states.
- `[PPL CONFIRMATION REQUIRED]` Venue/licensee hierarchy, outlet/zone/event
  coverage, legal-entity matching, transfers, and address changes.
- `[PPL CONFIRMATION REQUIRED]` Whether absence from a licence extract may ever
  be interpreted as unlicensed. The framework currently says no.
- `[PPL CONFIRMATION REQUIRED]` Analyst roles, four-eyes approval, correction
  authority, segregation of duties, retention, legal hold, and audit access.
- `[PPL CONFIRMATION REQUIRED]` Required report wording, legal disclaimers,
  disclosure constraints, evidence standards, escalation rules, and whether
  any technical state may feed an enforcement workflow.
