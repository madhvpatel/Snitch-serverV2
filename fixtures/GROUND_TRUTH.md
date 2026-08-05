# Independent evaluation ground truth

`ground-truth-v1.json` is the only source of accuracy denominators for new
fixture-pilot runs. It intentionally starts empty. Existing `fixture-v1`
sidecars remain useful capture metadata and legacy references, but they are not
independent truth: several music labels were produced from ACRCloud, which is
also a provider under test.

Do not copy a pipeline result into this manifest. A label becomes scorable only
when it is `verified`, has `high` confidence, has complete provenance, and its
provenance is independent of every provider under test.

## Per-dimension contract

Each fixture can carry any subset of these dimensions:

- `identity`: exact title, artist, and ISRC
- `acoustic_emitter`: PA system, small speaker, television, live performer, etc.
- `content_origin`: recorded music, live performance, television/radio, etc.
- `venue`: canonical venue ID/name under a blind-input protocol

This separation is deliberate. A PA/source test does not need a known song. A
blind venue test does not need identity or source labels. Missing dimensions
stay out of their respective denominators.

Every dimension record has this shape:

```json
{
  "status": "verified",
  "value": { "acoustic_emitter": "pa_system" },
  "provenance": {
    "labeler_id": "stable-pseudonymous-reviewer-id",
    "labeler_role": "independent-human-reviewer",
    "method": "human_review_with_external_reference",
    "confidence": "high",
    "labelled_at": "2026-08-02T00:00:00.000Z",
    "evidence_refs": ["review-ledger://batch/item"],
    "system_outputs_used": [],
    "independent_from_system_under_test": true
  }
}
```

Allowed statuses are `verified`, `provisional`, `unknown`, `disputed`, and
`unlabelled`. Only independently sourced, high-confidence `verified` labels are
scored. Provisional values may be retained for review but never enter an
accuracy denominator.

An identity record must include `music_status=identified` plus title, artist,
and ISRC. An ACRCloud result may be retained in a legacy sidecar as assistance,
but it cannot verify identity while ACRCloud is under test.

A venue record additionally requires:

```json
{
  "evaluation_mode": "blind",
  "withheld_inputs": ["venue_name", "venue_address", "place_provider_id"],
  "value": { "venue_id": "canonical-id", "venue_name": "Canonical name" }
}
```

The runner removes those fields from the submitted case. GPS may remain as an
input because the product is expected to use location to rank nearby venues.

## Running a dimension-specific cohort

After independently labelling the selected fixtures:

```bash
npm --prefix server run fixture:pilot -- \
  --dry-run \
  --truth-manifest fixtures/ground-truth-v1.json \
  --truth-dimensions acoustic_emitter,content_origin \
  --require-independent-ground-truth \
  --selection fixture-a,fixture-b
```

Use `--truth-dimensions venue` for a blind venue cohort or
`--truth-dimensions identity` for identity evaluation. New run manifests embed
the exact truth records, manifest revision, SHA-256, and providers-under-test.
Rescoring therefore uses the run-time snapshot rather than silently adopting
later label edits. Existing run artifacts are not rewritten; if they lack a
truth snapshot their independent accuracy status is `not_measured`. Rescoring
an existing run writes a timestamped scorecard instead of overwriting its
original scorecard.
