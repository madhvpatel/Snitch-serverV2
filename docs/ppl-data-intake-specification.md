# PPL Pilot Data-Intake Specification

This is a request template, not a statement about data PPL holds. All field
names, enumerations, policies, and access methods require PPL confirmation.
Please provide fictional or formally approved non-production samples first.

## Requested access package

Madhav should request:

1. **Named data owners and decision-makers**
   - recording catalogue/repertoire owner;
   - member/rights-mandate owner;
   - venue licensing owner;
   - legal/policy approver;
   - data protection/security approver;
   - pilot analyst(s) allowed to label and correct sample results.
2. **Data dictionary and code lists**
   - every supplied field, type, nullability, cardinality, definition, example,
     allowed value, and deprecation status;
   - identifier namespaces and formatting rules;
   - rights layers, mandate roles/statuses, licence products/statuses/use types;
   - territory hierarchy and inclusion/exclusion semantics;
   - date boundary, time-zone, revocation, replacement, and correction rules.
3. **Recording catalogue snapshot**
   - source recording ID and immutable/version ID;
   - ISRC plus issuer/assignment provenance and duplicate policy;
   - title, version/subtitle/remix/live/edit indicator, primary and credited
     performers, duration, release title/date, label credit;
   - any PPL/internal catalogue IDs in explicitly named namespaces;
   - optional recording-to-work links, separately sourced and marked as such;
   - record status, created/changed timestamps, change type, superseded ID.
4. **Party/member/mandate snapshot**
   - stable party/member ID, display/legal/trading names and party type;
   - recording or work subject ID;
   - sound-recording versus composition layer;
   - owner/controller/representative/administrator role;
   - share, if meaningful, with its aggregation rules;
   - use/product scope, territory inclusions/exclusions, effective from/through;
   - active/revoked/disputed/unknown status and superseded mandate ID;
   - explicit statement of which fields establish repertoire representation and
     which are informational only.
5. **Venue/licensee/licence snapshot**
   - stable licensee, venue/outlet, zone/event, and licence IDs;
   - legal/trading name, normalized address, locality, postal and country code;
   - venue hierarchy and licence-to-venue/zone/event links;
   - product/use scope, territory, effective interval and status;
   - supersession/revocation/cancellation fields;
   - explicit policy for no match/absence and whether an `unlicensed` status is
     ever supplied affirmatively.
6. **Change data**
   - full snapshot cadence and/or incremental feed;
   - stable sequence/watermark, change type, effective time, correction time,
     and replay/reconciliation procedure;
   - deletion policy expressed as tombstone/revocation/supersession rather than
     destructive history loss.
7. **Authority and policy declaration**
   - signed/approved description of each dataset's authority scope and limits;
   - jurisdiction and permitted purposes;
   - required human approvals before publication or enforcement use;
   - required disclaimers and prohibited inferences.
8. **Security and delivery**
   - approved non-production secure transfer mechanism;
   - encryption in transit/at rest, checksum/signature mechanism, key exchange;
   - IP allow-list/VPN/service-account requirements;
   - least-privilege read access and named support/escalation contacts;
   - retention, deletion, breach, audit, and legal-hold requirements;
   - test, staging, and production separation.
9. **Pilot reference set**
   - PPL-approved, non-production or minimized sample covering the edge cases
     below;
   - analyst-labelled expected identity/rights/licence outcomes and blockers;
   - explicit cases whose correct outcome is unresolved;
   - sign-off protocol and permitted KPI thresholds.

Do not request passwords, production database credentials, or unrestricted
member/licence access by email. Ask PPL to nominate its approved transfer and
access process.

## Preferred delivery manifest

Each delivery should include:

- `manifest_id`, source system, dataset name, schema version, snapshot/change
  type, generated-at time and time zone;
- covered effective period, territory scope, record count, file list, media
  types, byte sizes, SHA-256 per file and manifest;
- compression/encryption/signature details;
- previous manifest or watermark, correction notice, and contact;
- authority-scope declaration ID and policy version;
- test/non-production/production classification.

Accepted adapter formats are UTF-8 CSV, JSON array or `{ "rows": [...] }`, and
XLSX with a named sheet. CSV is preferred for the first pilot because it is
easy to hash, diff, validate, and review.

## Recording-rights template

The header-only template is
[`ppl-recording-rights-template.csv`](ppl-data-intake/ppl-recording-rights-template.csv).
The companion
[`ppl-recording-rights-fictional-sample.csv`](ppl-data-intake/ppl-recording-rights-fictional-sample.csv)
contains one clearly fictional, non-PPL row.
The fictional example/profile in `server/rights/fixtures` demonstrates the
adapter but is not PPL data.

Minimum proposed fields:

| Target | Proposed source field | Rule |
| --- | --- | --- |
| recording key | `source_recording_id` | required, stable within source |
| authority ID | `authority_recording_id` | optional, namespace must be declared |
| ISRC | `isrc` | optional; normalized, invalid values rejected |
| recording metadata | title/version/artist/duration/release/date/label | title required; credits are not ownership |
| performer | party ID/name/role/sequence | optional, repeatable in a normalized feed |
| work | work ID/title/ISWC | optional, separate composition claim |
| rights party | party ID/name/type | required when mandate present |
| mandate | mandate ID/layer/role/use/share/status | mandate ID/role required together |
| scope | included/excluded territories, effective from/through | territory required for mandate |
| lineage | superseded mandate ID/change timestamp | preserves corrections |

For multiple performers, owners, territories, or rights layers, PPL should
prefer normalized child files with stable parent IDs. The wide pilot template
allows repeated rows only as an initial adapter; row cardinality and share
rules require PPL confirmation.

## Venue-licence template

The header-only template is
[`ppl-venue-licence-template.csv`](ppl-data-intake/ppl-venue-licence-template.csv).
The companion
[`ppl-venue-licence-fictional-sample.csv`](ppl-data-intake/ppl-venue-licence-fictional-sample.csv)
contains one clearly fictional, non-PPL row whose licence status is `unknown`.

Minimum proposed fields:

| Target | Proposed source field | Rule |
| --- | --- | --- |
| licensee | source ID, legal name, trading name | source ID/legal name required |
| venue | source ID, name, address, city, postal/country, zone | ID/name required |
| licence | source ID, product, use type, status | ID/status required |
| scope | included/excluded territories, effective from/through | semantics require PPL confirmation |
| lineage | superseded licence ID/change timestamp | never infer deletion |

## Required edge cases in the sample

- one recording with one mandate and with multiple parties/shares;
- territory and effective-date changes;
- missing, invalid, and duplicate ISRC;
- remix/live/edit recordings with similar titles and performers;
- competing source IDs or corrected metadata;
- revoked/disputed/superseded mandates;
- composition links that differ from sound-recording rights;
- multi-outlet licensee, venue zones, event-specific licence;
- active, expired, revoked/cancelled, affirmatively unlicensed if valid, and
  unknown licence states;
- overlapping licences, gaps, transfers, renamed venues, and address ambiguity;
- rows that PPL expects to remain unresolved.

## Questions PPL must answer before business validation

Every question is `[PPL CONFIRMATION REQUIRED]`:

- Which files and fields are authoritative for each authority scope?
- What may Snitch display to PPL analysts and what may enter an operational or
  legal workflow?
- What exactly constitutes a recording, repertoire-control, venue, and licence
  match?
- Can absence ever support an unlicensed conclusion?
- Which territory, use/product, date, share, and revocation rules apply?
- Are source corrections retroactive, and how are historical event evaluations
  reproduced?
- What approvals are required for mappings, catalogue publication, decisions,
  rollback, and case escalation?
- What constitutes a false actionable case, and what pilot thresholds are
  acceptable?

Until those answers, mapping/business validation is **NOT RUN** and all real
PPL-facing actionability remains false.
