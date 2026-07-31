# Audio DSP & ML optimization gate

Status: **CODE PASS** for the implemented audio gate and verified repository
contracts. Identity/source accuracy, calibration and custom-model readiness
remain **NOT VALIDATED**.

## Boundary and evidence

This gate preserves the Security, direct-PostgreSQL, Evidence Contract v2,
mobile reliability and Music Rights boundaries. An audio result is an identity
candidate only. It cannot assert a rights owner, repertoire mandate, licence,
infringement, liability, legal eligibility or operational actionability. Only
the Music Rights workflow may populate `resolved_recording_id` and its
readiness dimensions.

The available historical aggregate has 33 paired quick/advanced reports:

- quick ACRCloud resolved 16 and advanced resolved 17 (one net rescue);
- quick latency p50/p95 was about 8.4s/21.4s;
- advanced latency p50/p95 was about 98.6s/249.8s, with a maximum over 1000s;
- Demucs completed for 29 paired reports and produced one genuine identity rescue;
- no trustworthy labelled source-review corpus or calibrated confidence model exists.

These figures measure coverage and latency, not labelled accuracy. They do not
justify unconditional Demucs or custom training.

## Versioned stage contracts

| Stage | Contract | Input | Operations | Output |
|---|---|---|---|---|
| Quick | `quick_identity` v2 | mono WAV extracted from the raw evidence asset | one raw/full-clip ACRCloud request, with at most one transient retry inside the total call budget | provider identity candidate |
| Lightweight | `lightweight_audio_analysis` v1 | same WAV, only after quick abstains | deterministic RMS/quality/source assistance and peak-window selection; at most two total raw-window ACR requests subject to the submission budget | technical usability, uncalibrated two-axis source assistance, optional candidate |
| Advanced | `advanced_audio_analysis` v2 | same WAV, only after policy preflight | one original-audio Demucs pass and bounded stem/window ACR requests | separate advanced candidate and derived signals |

Normalization passes and historical-stem reuse are experimental flags and are
off. Advanced automatic scheduling is off. A successful quick candidate is
never automatically escalated. A stale queued advanced job is preflight-skipped
before a provider call unless a currently authorized analyst requested it.

Scores are separate:

- `matched_track_provider_score`: provider-defined ACR score on its 0–100 scale;
- `matched_track_dsp_ranking_score`: deterministic ranking of an audio window;
- `matched_track_calibrated_probability`: reserved and null until validated on a labelled corpus.

The legacy `matched_track_confidence` mirrors the selected provider score for
compatibility. It is not a probability.

## Reliability, budget and telemetry

`audio_provider_attempts` records every started ACRCloud, MusicBrainz and
Demucs/Replicate operation: stage/run, provider/operation/model revision,
input asset/hash/byte count, window/pass, attempt, timing, output bytes,
outcome/error class, provider and DSP scores, estimated/billed cost when
available, and selected/not-selected status.

The allow-list intentionally excludes credentials, evidence/media bytes,
signed grants, precise location and content-bearing metadata. Timeouts,
transient/permanent classification, bounded retries and an in-process circuit
breaker apply at the adapter boundary. PostgreSQL-backed per-submission/day
budgets are checked before each call. A zero cost configuration means
“unknown/not configured,” never “free.”

Operational variables are documented in `server/.env.example`. Important
defaults:

- `AUTO_ADVANCED=false`
- `AUTO_ADVANCED_POLICY_APPROVED=false`
- `DEMUCS_MAX_CALLS_PER_SUBMISSION_PER_DAY=1`
- `DEMUCS_RETRY_LIMIT=0`
- `AUDIO_EXPERIMENTAL_NORMALIZATION_PASSES=false`
- `AUDIO_RETAIN_ADVANCED_DERIVATIVES=false`

## Candidates and artifacts

Quick, lightweight and advanced candidates are append-preserved in
`reports.audio_identity_candidates`. The initial selected candidate stays
selected. A different advanced identity sets `audio_candidate_conflict=true`
and requires review; the quick candidate is not overwritten. Provider and
MusicBrainz identifiers remain candidate metadata and do not resolve the
Music Rights recording. The authority endpoint
`POST /api/authority-prototype/cases/:id/audio-candidate-selection` lets an
authorized analyst choose among the preserved candidates with a required
reason; it versions the report and custody event but still leaves catalogue/
rights recording resolution unresolved.

Object keys remain deterministic and versioned by asset, stage, stage version
and SHA-256. Raw evidence retention and holds are unchanged. Newly produced
derived audio/stems are not persisted by default. They are retained only for:

1. a demonstrated advanced identity rescue;
2. an authorized active analyst review;
3. a legal hold or explicit retention policy.

This gate does not delete or reinterpret historical assets. The
`audio_capture_cost_summary` view reconciles derived-audio bytes, provider
attempts and provider cost per capture. Incremental correct-rescue cost/storage
requires labelled truth and is computed by the ablation evaluator.

## Production label protocol

`audio_source_reviews` is append-only and points to current production
`reports`/`submissions`, not the legacy collection. The authority/CRM API
accepts blinded labels and exports de-identified structured review rows.
Evidence access continues through existing grants and custody controls; media
bytes are not placed in the corpus export.

Each sample needs:

- identity: exact recording confirmed, incorrect candidate, no identifiable
  recording, or inconclusive; confirmation must cite catalogue/reference
  evidence, not the ACR score;
- acoustic emitter: `pa_system`, `small_speaker`, `television`,
  `live_performer`, `personal_device`, `other`, or `inconclusive`;
- content origin: `recorded_music`, `television_broadcast`,
  `radio_broadcast`, `live_performance`, `other`, or `inconclusive`;
- evidence basis and correction reason;
- independent blinded round-one labels, followed by adjudication on
  disagreement.

Television/live labels require visual, capture-label or analyst evidence.
Audio-only automation must abstain when that evidence is absent. Sampling
should be stratified across resolved/abstained/conflicting arms, provider-score
bands, technical-quality bands and venue/source strata without exporting
precise location. Freeze the fixture manifest and code/model revisions before
comparison. Do not reuse adjudication labels for threshold selection and final
reporting.

## Ablation and metrics

`npm --prefix server run audio:ablation -- <approved-fixture.json>` compares:

1. ACR-only;
2. ACR plus deterministic lightweight analysis;
3. conditional advanced processing.

The runner refuses fixtures not explicitly marked approved and
`containsRealEvidence=false`, and rejects media paths, URLs and provider
credentials. Automated tests therefore make no paid calls and process no
evidence.

Report by arm and meaningful strata:

- identity precision = correct predicted identities / all predicted identities;
- identity recall = correct predicted identities / all labelled identifiable recordings;
- coverage = non-abstained predictions / all samples;
- abstention/selective error rate;
- outcome and two-axis source confusion matrices;
- false-positive-weighted error cost (default FP weight 10, FN weight 1);
- calibration only for an actual held-out probability: Brier score, ECE and
  reliability plot. ACR score calibration remains “not validated”;
- p50/p95/max latency;
- derived bytes and estimated/billed provider cost per capture, correct result
  and incremental correct rescue;
- analyst correction rate, reason distribution, inter-annotator agreement and
  adjudication rate.

## Where deterministic systems win

- SHA-256 integrity, lineage, idempotency, retention/hold checks, PCM
  transcoding, RMS/clipping, peak selection and budgets are deterministic.
- ACRCloud is the specialist identity API; MusicBrainz is a bounded identifier
  candidate lookup.
- Demucs is a conditional signal transform, not an identity or source judge.
- LLMs may summarize already-derived signals for an analyst. They should not
  identify recordings, classify PA/TV/live origin, calibrate ACR scores or
  make rights/legal decisions.

## Experiment backlog and stopping rules

### P0 — safety and measurement

- Run the audio gate, migration repeatability, backend/security, evidence,
  mobile, rights, source and CRM suites.
- Pilot telemetry with all paid estimated-cost settings populated from current
  contracts; reconcile attempts and bytes daily.
- Collect blinded/adjudicated labels from current reports.

Stop/rollback if a successful quick report is auto-escalated, a provider call
exceeds the configured budget, retries exceed the bound, a conflict overwrites
the quick selection, evidence/hold lineage changes, or sensitive data appears
in telemetry. Do not enable automatic advanced processing during P0.

### P1 — frozen offline ablation

- Freeze a production-derived, approved and legally reviewable label manifest.
- Compare all three arms and report paired bootstrap/Wilson intervals plus
  strata, corrections, latency and incremental rescue cost.
- Tune only a declared policy set; evaluate once on a held-out split.

Stop advanced expansion if its lower confidence bound does not show a positive
incremental correct-rescue rate, if false-positive-weighted error cost worsens,
or if cost/latency exceeds the predeclared pilot envelope. Automatic selection
requires the lower 95% precision bound to meet the business-approved
false-positive tolerance; otherwise preserve abstention/human review.

### P2 — limited conditional pilot

- Enable only the reviewed unresolved/usable/case-value policy for a small
  budget-capped cohort.
- Compare predicted provider cost with billed cost and audit every conflict,
  correction and rescue.
- Promote source assistance only per class whose held-out precision,
  calibration (if a probability is introduced), coverage and reviewer burden
  meet predeclared thresholds.

Stop immediately on a budget/circuit/idempotency failure, evidence-contract
regression, rights-semantics regression, or material precision degradation.
Custom model training is not in this backlog. Reconsideration requires evidence
of a persistent residual need after provider/DSP baselines, a lawful labelled
corpus and a separate approved evaluation plan.

## Verification results

Verified on the working tree without provider calls, media processing,
production database access, deployment, retraining, commit or push:

| Check | Result |
|---|---|
| Audio policy/runtime/ablation gate | PASS |
| Additive migration applied twice to a self-deleting local PostgreSQL fixture | PASS |
| Backend/direct-PostgreSQL/object-storage/worker/security gate | PASS |
| Evidence Contract, custody, access, manifest and capture gate | PASS |
| Mobile reliability gate | PASS |
| Music Rights framework gate | PASS |
| Existing source-analysis regression gate | PASS |
| CRM TypeScript gate | PASS |
| Changed-file ESLint and syntax checks | PASS |
| Synthetic, provider-free three-arm ablation runner | PASS |

The broader repository lint command still reports three pre-existing,
out-of-scope unused-variable errors in `server/captureContext.js`,
`server/rights/resolutionRepository.js` and
`server/services/authorityPrototypeCase.js`; no new changed-file lint error
remains. The PostgreSQL Music Rights integration suite was not run because it
requires an already-migrated disposable PostGIS database through
`MIGRATION_DATABASE_URL`; no production connection was used. Its static
framework contract passed, and the audio changes leave rights resolution and
readiness semantics untouched.

## Changed files

- Contracts, policy, runtime, telemetry and evaluation:
  `server/audio/contracts.js`, `server/audio/providerRuntime.js`,
  `server/audio/providerTelemetry.js`, `server/audio/lightweight.js`,
  `server/audio/sourceReviews.js`, `server/audio/ablation.js`,
  `server/audio/fixtures/ablation.synthetic.json`.
- Provider and pipeline adapters:
  `server/lib/fingerprint.js`, `server/replicateDemucs.js`,
  `server/services/audioIdentity.js`, `server/pipeline/evidence.js`,
  `server/pipeline/index.js`, `server/jobQueue.js`,
  `server/storage/objectStorage.js`.
- Schema, direct-PostgreSQL and lineage:
  `server/migrations/011_audio_dsp_ml_optimization.sql`,
  `server/productionSchema.js`, `server/pgProductionSpec.js`,
  `server/repositories/pilotPgRepository.js`,
  `server/sql/runtime-roles.sql`, `server/evidence/provenance.js`.
- API and presentation contracts:
  `server/routes/admin.js`, `server/routes/authorityPrototype.js`,
  `server/routes/mobileCapture.js`,
  `server/services/authorityPrototypeView.js`.
- Operational configuration and verification:
  `server/.env.example`, `server/boot.js`, `server/package.json`,
  `server/scripts/run-audio-ablation.mjs`,
  `server/scripts/verify-audio-migration.mjs`,
  `server/test-audio-optimization-gate.mjs`,
  `server/test-production-security-config.mjs`,
  `server/test-worker-runtime-boundary.mjs`.
- Handoff: `docs/audio-dsp-ml-optimization-handoff.md`.

## Rollback

Set both advanced flags false and keep the worker on quick/lightweight only.
Disable normalization/historical reuse and derived retention flags. The
migration is additive; leave its tables/columns in place so telemetry,
candidate history and append-only reviews are not destroyed. Roll back
application code, not evidence or database facts.
