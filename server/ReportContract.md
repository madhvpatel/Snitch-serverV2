# Report Contract (production)

> Music-rights update: the legacy four-FK contract remains for compatibility,
> but it is not authority for recording identity, ownership, repertoire control,
> venue licensing, or legal readiness. Migration 010 adds
> `rights_actionability` and related explicit state fields. The full model and
> policy boundaries are in
> [`../docs/music-rights-ppl-framework.md`](../docs/music-rights-ppl-framework.md).

The contract a CRM builds against is the **raw `data.production.reports` row** (snake_case, every field always present). This document defines that shape, the resolution semantics, and the pilot decisions baked in.

Source of truth in code: [`reportContract.js`](reportContract.js) (resolution + readiness logic) and [`productionSchema.js`](productionSchema.js) `makeReport` (the row factory).

---

## The one rule

> **Nullable is allowed. Silent null is not.**

Every nullable foreign key is paired with a **resolution object** that states:
- **why** it is null (`reason`)
- **who** resolves it (`owner`: `pipeline` | `analyst`)
- **status** (`resolved` | `unresolved` | `pending_analyst_review`)
- and once known, **`resolved_value`** + **`resolved_at`**

A CRM never has to guess whether a null means "unknown", "not applicable", or "pending" — the resolution object says which, and whether a human is expected to act.

---

## Pilot decisions baked into the contract

**D2 — Case model = `single_report`.** No corroboration clustering yet.
`case_grouping_key = submission_id`. The seam evolves later to
`hash(venue_id + matched_track_id + time_window)` without changing the contract surface.

**D3 — Resolution ownership.**

| Field | Owner | Pipeline behaviour today |
|---|---|---|
| `matched_track_id` | pipeline | ambiguous legacy/provider ID; candidate-only and never an internal catalogue FK |
| `venue_id` | pipeline | attempts registry match in Phase 2 → `resolved` if matched, else `unresolved` |
| `rights_owner_org_id` | analyst | legacy field and current pilot organization scope; cannot establish ownership |
| `merchant_master_id` | analyst | not faked — `pending_analyst_review / merchant_master_not_connected` |

**Licence** is never called "infringement." Until an active, human-confirmed
authoritative source is wired, `rights_actionability.operations_actionable` is
false with `authoritative_licence_source_unavailable` or
`licence_not_assessed`.
CRM copy for this state: *"potential public performance event requiring rights review."*

---

## Emitted shape (grouped logically; physically flat on the row)

### evidence  *(integrity & provenance — lives on the submission + report)*
| Logical field | Physical source | Notes |
|---|---|---|
| `media_sha256` | `submission.media_sha256` | verified at finalize |
| `device_signature_valid` | `submission.has_valid_signature` | ECDSA P-256, mandatory |
| `session_nonce_valid` | implied by `signature_status = signed_and_verified` | nonce checked at finalize |
| `gps` | `submission.geolocation_start/_end` + `gps_track` + `gps_track_analysis` | track hash now signed |
| `timestamp` | `submission.created_at`, `signature_verified_at` | |
| `snitcher_trust_band` | `report.device_trust_band` | `unscored` for pilot (abuse scoring deferred) |
| `machine_confidence` | `report.matched_track_confidence` | ACR match score |

### music_match
| Field | Notes |
|---|---|
| `title`, `artist`, `label`, `rights_org` | populated by ACR when identified |
| `matched_track_id` | **nullable** → see `matched_track_resolution` |

### venue_context
| Field | Notes |
|---|---|
| `submission.selected_venue_context` | declared venue (snitcher's claim, quarantined) |
| `venue_id` | **nullable** → see `venue_resolution` |
| `source_analysis.sourceClass` | PA / small speaker / personal device |
| `venue_resolution_review` | recommend-only corroboration (GPS/WiFi/BSSID/signage) |

### rights_context
| Field | Notes |
|---|---|
| `rights_owner_org_id` | **nullable** → see `rights_owner_resolution` (analyst-owned) |
| `license_verdict` | `{ status, reason }` — `not_assessed` for pilot |

### monetization_context
| Field | Notes |
|---|---|
| `merchant_master_id` | **nullable** → see `merchant_resolution` (analyst-owned) |
| `estimated_value_band` | not emitted yet (future) |

### crm_readiness
```jsonc
{
  "is_case_ready": false,           // deprecated; never use as an actionability gate
  "case_model": "single_report",
  "case_grouping_key": "<submission_id>",
  "missing_resolution_fields": ["matched_track_id", "rights_owner_org_id", "merchant_master_id"],
  "analyst_required_actions": ["resolve_merchant"],
  "readiness_contract": "music-rights-v1",
  "evidence_reviewable": true,
  "resolution_complete": false,
  "operations_actionable": false,
  "legal_review_eligible": false,
  "blocking_reason_codes": [
    "authoritative_rights_source_unavailable",
    "licence_not_assessed",
    "human_review_required"
  ],
  "readiness_dimensions": {
    "recording_identity": "not_evaluated",
    "sound_recording_rights": "not_evaluated",
    "venue_identity": "not_evaluated",
    "venue_licence": "not_evaluated",
    "human_review": "not_evaluated"
  }
}
```
- `missing_resolution_fields` = every FK whose resolution status ≠ `resolved` (pipeline- AND analyst-owned).
- `is_case_ready` is deprecated and remains false.
- `rights_actionability` on the report is the complete deterministic evaluation
  payload. `operations_actionable` is true only after authoritative,
  effective, territory/use-scoped source records and all human decisions pass.
- No LLM or provider metadata contributes an authoritative state.

---

## Resolution object shape

```jsonc
{
  "status": "unresolved | resolved | pending_analyst_review",
  "owner": "pipeline | analyst",
  "reason": "machine_readable_reason_code",
  "resolved_value": null,     // the FK value once known
  "resolved_at": null         // ISO timestamp once resolved
}
```

Emitted on every report as: `matched_track_resolution`, `venue_resolution`, `rights_owner_resolution`, `merchant_resolution`.

---

## Stability guarantee for the CRM

- **Contract version: `contract-v1`.** Every report created or reprocessed under contract-v1 carries the full contract (defaults applied at creation in `makeReport`). Reports predating contract-v1 were backfilled by deriving resolutions from their stored FK values (`scripts/backfill-report-contract.mjs`) — **all reports in the store currently carry the contract.**
- **Build the CRM against the flat `production.reports` row.** The nested groupings above (`evidence`, `music_match`, …) are documentation structure only; physically every field is a top-level snake_case column on the report.
- Phase 2 only ever **tightens** resolutions (e.g. `venue_resolution` unresolved → resolved); it never removes contract fields.
- `processing_stage` (`quick_id` | `full`) tells the CRM whether enrichment (source/visual/forensic/venue review) is present yet.

### Keeping `crm_readiness` honest (for the disposition write-path)

Legacy `crm_readiness` fields are derived for compatibility. Music-rights
decisions must use `recordRightsAnalystDecisionPg`, which appends the decision,
re-evaluates explicit readiness dimensions, writes `rights_actionability`,
records an immutable report version, and appends a custody event. The legacy
`resolve-field` path cannot resolve a rights owner.

> The backend emits reports that are **incomplete in known places, but never ambiguous.** A CRM can safely build review queues, filters, and analyst workflows on this contract.
