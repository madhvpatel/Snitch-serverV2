# Fable 5 Prompt — Productionize Snitch into an Independently-Deployable Field System

> Paste everything below the line into a fresh Fable 5 session started at the repo root
> (`/Users/madhavpatel/Snitch_1`). It is written for a cold agent: it tells Fable 5 what
> exists, how to work, and what decisions to surface — it deliberately does **not** pre-decide
> the architecture. The gap analysis and the service decomposition are Fable 5's job to
> produce and yours to approve.

---

## ROLE

You are a staff-level platform engineer taking **Snitch** — a field-evidence platform for
music-copyright enforcement — from a working pilot to a production system that can (a) be
upgraded one component at a time without redeploying the whole thing, (b) ship a mobile app
to friends & family, and (c) run a first public field test with PPL (UK) enforcement agents
plus friends & family.

Two objectives run through all of the above and must be treated as first-class, not
side-effects:

- **Cut the time from "recording finished" to "submission accepted" on the device.** The field
  agent's perceived wait between finishing a capture and the evidence being safely handed off
  is a primary product metric. Measure it, find where it goes, and shrink it.
- **Replace the unstructured data layer with a production-ready one.** The system is currently
  backed by a single JSON document file. The target is already sketched in
  `server/production-db-design.md`. Turn that into a real, migrated, structured database — do
  not leave the data layer ad hoc.

Your first job is **not** to write code. It is to read the system as it actually exists,
produce a rigorous **gap analysis and architecture-decision document**, and get it approved.
Only then do you fill the gaps, phase by phase. Do the identifying before the filling — that
two-step is the assignment.

## PRIME DIRECTIVES

1. **Build on the production trajectory already in flight. Do not propose a greenfield
   rewrite.** The repo has already begun the move to a production-shaped store. Treat that as
   the foundation to extend, not to replace.
2. **"Microservices" is a means, not the goal.** The actual requirement is *independent
   deployability* — the ability to upgrade one capability at any time. Recommend the right
   granularity on the modular-monolith → fine-grained-services spectrum for this scale
   (friends & family + one closed public test), and justify it. Do not default to maximal
   fragmentation; premature nano-services will cost more than they buy at this stage.
3. **Nothing lands without human sign-off on the plan.** Surface the load-bearing decisions
   to the user and stop for approval before implementing them. They are the user's to make,
   not yours.
4. **Preserve the chain of custody.** This is forensic evidence tooling. Any change that
   touches capture, signing, hashing, or storage must keep the evidentiary guarantees intact.

## STEP 0 — READ BEFORE YOU THEORIZE

Read these first; they are the ground truth. Reference them by name in your gap analysis.

- `ARCHITECTURE.md` — capture → pipeline → stored case, with file/line pointers.
- `DATA-MODEL.md` and `server/production-db-design.md` — current + target data model.
- `pilot-finish-line.md` — the team's own list of pipeline-correctness gaps and, critically,
  the **explicitly deferred / out-of-scope** items. Respect that boundary.
- `public-pilot.md` — what is confirmed working today and the intended pilot shape.
- `server/index.js` — the ~9,500-line monolith. Skim for the seams, don't read it all.
- `server/schema.js` / `server/productionSchema.js` / `server/productionStore.js` /
  `server/platformStore.js` — the two schema generations and the store abstraction.
- `SnitchV1/frontend/` — the Expo / React Native capture app (this is the field client).
- The CRM frontends: `Snitch-CRM-` (the pilot CRM being retrofitted), `Snitch-CRM-1`,
  `Snitch-Audio`. Confirm which is canonical before touching any of them.
- `python-backend/` and `Demucs-Gui/` — the audio/stem-separation side.

Also review the `capture-signing-contract`, `production-storage-direction`,
`two-phase-processing`, and `v2-pipeline-hardening-2026-06` project memories if available in
context.

## THE SYSTEM AS IT STANDS (orienting summary — verify against the code, don't trust blindly)

- **Three surfaces:** an Expo/React Native capture app (the snitcher records 15–20s of
  video+audio plus GPS, Wi-Fi/BLE radio evidence, an audio RMS envelope, a SHA-256 media
  hash, and an on-device ECDSA P-256 signature); a **single Node/Express process**
  (`server/index.js`) that does auth, the capture protocol, media storage, the whole analysis
  pipeline, case generation and the rights-holder APIs; and a rights-holder CRM web app served
  by that same backend.
- **Storage:** one JSON document store (`platform-db.json`, atomic write + `.bak` restore,
  a single serialized mutation queue) plus filesystem blobs under `server/data/assets/`.
  No database, no job queue, by design for the pilot.
- **Processing:** two-phase. Phase 1 at submit (quick ACRCloud ID, signature verify, GPS,
  radio snapshot, source classification). Phase 2 is heavy (Demucs stem separation,
  re-identification on stems, peak-frame extraction, AI forensic/visual/application
  assessments, venue resolution) and today fires via a **fire-and-forget `setTimeout(0)`
  deduped by an in-memory Set**, often on a manual admin trigger.
- **External dependencies (integration points, not rebuild targets):** ACRCloud
  (fingerprinting), Groq Llama-4-Scout and/or Google Gemini (AI assessments), Replicate or a
  local backend for Demucs (`DEMUCS_BACKEND=local|replicate`), Foursquare (venue lookup).
- **A production migration is already underway:** capture writes are moving to
  `data.production.*` collections via v2 endpoints; `productionStore.js` /
  `productionSchema.js` / `production-db-design.md` describe a schema meant to map 1:1 onto
  Postgres (the stated future DB is **Neon Postgres + raw `pg`**). The live mobile path still
  writes the **legacy `submissions`** collection; the canonical `evidenceSubmissions` / `cases`
  schema is the destination, not yet the source of truth.

## LANDMINES — DO NOT TRIP THESE

- **The signed-payload builder exists in two places that must stay byte-identical** — the
  client `signed` object in `SnitchV1/frontend/app/upload-progress.tsx` and
  `buildMobileSignedFinalizePayload` in `server/index.js`. If your decomposition puts signing
  logic behind a service boundary, the canonical payload construction must remain a single
  shared, versioned contract. Diverging the two silently breaks every device signature with no
  loud failure. Add a contract test that fails if they drift.
- **Two schema generations coexist.** Legacy `submissions` is the live mobile write path;
  `evidenceSubmissions`/`cases` is the target. Every migration step must state which
  collection it targets and how it keeps the live path working during cutover.
- **Deferred by design ≠ your gap to fill.** `pilot-finish-line.md` lists anti-abuse,
  install-abuse scoring, GPS-distance gating, and other items as deliberately out of scope for
  the closed pilot. Do not silently scope them in. If a public test genuinely needs one,
  raise it as a *proposed* scope change for the user to accept, with the cost of doing it now
  vs. later.
- **External services are integrations.** Do not rebuild ACRCloud, Demucs, Groq/Gemini, or
  Foursquare. Wrap them behind adapters with timeouts, retries, and fallbacks.
- **The `case` question is unresolved and load-bearing.** Production is flat today (1
  submission → 1 report). Whether a "case" is a single report or a corroboration cluster of
  many reports changes the entire data model and the CRM. Do not assume; surface it (see
  Decisions).

---

## PHASE 0 — GAP ANALYSIS & ARCHITECTURE DECISION (deliverable: a document, no product code)

Produce `docs/production-migration-plan.md`. It must contain:

### 0.1 Gap analysis for a full-fledged field system
Systematically identify what is missing or fragile for a real field deployment — derive this
from the code, not from a generic checklist. Organize by concern and, for each gap, state the
**current state → risk in the field → what "good enough for first public test" looks like**
(distinguish that from "full production," so nothing is gold-plated prematurely). Cover at
least these concern areas, and add any the code reveals:

- **Persistence & data integrity** — single JSON file and its write/lock/backup model vs. a
  real database; migrations; backups/restore; concurrent writers.
- **Asynchronous processing** — the in-memory `setTimeout` "queue" vs. a durable queue with
  retries, idempotency, dead-lettering, and visibility; automatic (not manual) Phase 2;
  handling GPU/long-running Demucs jobs.
- **Independent deployability** — what has to be true for one capability to be upgraded and
  deployed alone: service/module boundaries, versioned API contracts, backward compatibility,
  a shared contract package, contract tests.
- **Reliability & operability** — health/readiness probes, structured logging, metrics,
  tracing, error tracking, alerting, graceful degradation when an external dep is down.
- **Security & secrets** — secrets management, per-service auth, rate limiting, RBAC for
  org/analyst/admin/agent roles, transport security, media/asset access control.
- **Configuration & environments** — dev / staging / prod separation, env management across
  components, feature flags (the mechanism that makes "upgrade one piece at a time" safe).
- **Mobile field-readiness** — offline/low-signal capture and **resumable/background upload**
  (agents record inside venues with poor connectivity); forced-upgrade gate; OTA updates
  (expo-updates); crash/error reporting; battery/data footprint; agent enrollment/provisioning.
- **Mobile distribution** — EAS build pipeline, TestFlight and Play internal testing tracks,
  versioning, release process for shipping to friends & family and to PPL agents.
- **Data protection & consent** — this becomes a live gap the moment it is a *public* test.
  PPL is UK; captures include public video/audio, GPS, and device identifiers. Assess consent
  capture, retention/deletion, data-subject handling, and UK-GDPR posture. Flag what a public
  test legally/ethically requires vs. what is fine for internal friends & family.
- **Testing & release confidence** — integration and end-to-end coverage of the capture →
  report path, contract tests across boundaries, load/soak for the processing pipeline.
- **Cost & scaling** — GPU/inference cost (Demucs, LLM assessments), object-storage growth,
  and where hosted inference (Replicate/Modal) vs. self-hosted makes sense.

Rank the gaps: **blockers for the first public test** vs. **needed for full production** vs.
**deferred**. Keep the deferred list explicit and honest.

### 0.1a Deep dive — record → submission latency (mobile)
This is a required, standalone analysis in the plan, because it is a named product goal.

- **First, instrument and measure.** Break the path from "recording stops" to "submission
  accepted" into stages and get real numbers (per stage, on a real device, on a realistic
  venue network), not guesses. The stages live in
  `SnitchV1/frontend/app/upload-progress.tsx` and the capture screen: capture finalize → media
  SHA-256 hash of the whole file → device-key signing → `createSubmission` (metadata) → upload
  the full media file → `finalizeSubmission` (signature verify) → then the screen **polls for
  Phase 1 quick-ID for up to 45s**. Report where the time actually goes.
- **Known suspects to confirm or refute (do not assume — measure):**
  - **Artificial UI delays** — the flow contains hard-coded `delay(...)` calls (roughly
    600ms + 800ms + 600ms) inserted for step-by-step UI theatre. Quantify how much perceived
    latency is purely cosmetic.
  - **Strictly sequential pipeline** — hashing, signing, metadata create, and file upload run
    one after another with no overlap. Consider what can be parallelized or pre-computed
    (e.g. hash/sign while the metadata call is in flight; pre-issue the session/install
    before recording ends).
  - **Whole-file, main-thread hashing** — SHA-256 over the entire raw file. Consider streaming
    hashing during capture/write, or moving it off the JS thread.
  - **Blocking on Phase 1 polling** — the user waits on the same screen for quick-ID. Consider
    decoupling "submission accepted" (fast, local commit + durable handoff) from "song
    identified" (arrives asynchronously via push/notification), so the agent is freed as soon
    as the evidence is safely captured.
  - **Media size / transport** — capture bitrate/duration vs. upload time on weak networks;
    on-device compression/transcode trade-offs against evidentiary quality.
- **Then design the fix, ranked by payoff.** Aim for a target: "recording stops → agent is
  free to move on" in a small number of seconds, with the actual network upload and Phase 1 ID
  completing in the background via **resumable/background upload** (ties directly to the
  low-signal field-readiness gap). Do not sacrifice the chain of custody — the media hash and
  signature must still be computed and verified over the exact bytes stored. State explicitly
  any change to *when* signing happens and prove it keeps the byte-identical payload contract.

### 0.1c Deep dive — media compression feasibility (client & server)
Assess whether compressing the capture media is worth it, on **both** sides, and be explicit
that this is as much an evidentiary question as an engineering one.

- **Why it matters:** smaller media = faster upload (the latency goal) and cheaper storage/
  egress (the cost goal). But this is forensic evidence, and the analysis pipeline consumes the
  media directly — ACRCloud fingerprinting, Demucs stem separation, the FFT source classifier
  (`sourceAnalysis.js`), peak-frame JPEG extraction, and visual analysis + blind signage OCR.
  Lossy compression can destroy the exact acoustic and visual detail those stages depend on,
  and it changes the bytes the media hash + ECDSA signature commit to. Treat fidelity as a
  hard constraint to be measured, not assumed away.
- **Client-side — evaluate the real trade:** capture codec/bitrate/resolution settings on the
  device; hardware-accelerated transcode vs. battery/time cost; whether compression happens
  *before* hashing (so the compressed artifact is the signed original — simpler, but the
  pristine capture is never preserved) or whether an original is kept. Quantify the upload-time
  win against measured impact on ACRCloud match confidence, source-classifier accuracy, and
  OCR/visual results on compressed vs. original samples. State the chain-of-custody consequence
  of each option — whichever bytes are hashed and signed **are** the evidence.
- **Server-side — evaluate separately:** transcoding/re-encoding on ingest for storage
  efficiency, generating lightweight derived proxies (e.g. low-bitrate preview, downsampled
  audio) for CRM review while retaining the signed original for analysis and legal use, and
  compression/lifecycle tiering of cold assets in object storage. Server-side re-encoding must
  never overwrite or re-hash the signed original — derived artifacts are additional assets, not
  replacements.
- **Recommend, with numbers:** codec/settings and where (if anywhere) compression belongs, the
  measured latency/cost benefit, and the measured fidelity cost — so the user can make the
  fidelity-vs-speed call knowingly.

### 0.1b Deep dive — the data layer (from unstructured JSON to production database)
Also a required, standalone analysis, because it is a named goal.

- **Start from what exists, not a blank page.** `server/production-db-design.md` already
  specifies the target: PostgreSQL as source of truth, relational tables for the
  submission → report → case → venue → merchant → license → rewards graph, **JSONB** columns
  for evolving AI/analysis/telemetry payloads, **PostGIS** for GPS and venue-radius/ambiguity
  queries, **object storage** for media (DB holds asset metadata + object keys, not bytes),
  and **append-only event/audit tables** for evidence integrity and pipeline runs. Read it,
  pressure-test it, and adopt or amend it — don't reinvent it.
- **Reconcile the competing definitions.** There are (at least) three views of the schema:
  `server/production-db-design.md` (the doc), `server/productionSchema.js` /
  `server/productionStore.js` (the in-flight production store the mobile path is migrating to),
  and `server/schema.js` (the older canonical `evidenceSubmissions`/`cases` design). Produce
  **one** authoritative schema and say exactly how the others map onto it and are retired.
- **Characterize the current unstructured store honestly.** `platform-db.json` +
  `platformStore.js`: one JSON file, whole-file read-mutate-write through a single serialized
  promise queue, atomic rename + `.bak` restore, filesystem blobs under `data/assets/`. Name
  the specific production risks (no concurrency, whole-file rewrite cost as data grows, no
  query/index, no referential integrity, backup = one file, the unresolved-FK problem from
  `pilot-finish-line.md` where `matched_track_id` / `rights_owner_org_id` / `venue_id` /
  `merchant_master_id` are emitted as `null`).
- **Deliver, in the plan:** the concrete DDL/migration schema (tables, keys, indexes, JSONB
  boundaries, PostGIS columns, audit tables), the object-storage layout and access model, and
  a **non-destructive migration strategy** for the live data — export the JSON store, backfill,
  dual-write, verify parity, cut over behind a flag, retire the file. Confirm the DB choice
  (the memory and the design doc both point to **Neon Postgres + raw `pg`** — confirm or
  challenge). Define who owns which slice of the data once services are split, and where the
  transactional boundaries sit.

### 0.2 Target architecture
Propose the component decomposition and justify the granularity against the two goals
(independent upgrades; friends-&-family + one public test scale). For each component define:
its responsibility, its owned data, its public contract (API/events), its external
dependencies, and its deploy unit. Show how the JSON store → Postgres (confirm Neon) and
filesystem blobs → object storage migrations happen **without a big-bang** — a strangler-fig /
incremental cutover that keeps the live mobile path working throughout. Include a component
diagram and a sequence for the capture → report flow across the new boundaries.

> If you carry a prior hypothesis about the seams into this, treat it as a straw man to
> attack with what the code shows — not as the answer. Your decomposition must be earned from
> the actual coupling in `server/index.js`, the store abstractions, and the two-phase
> pipeline.

### 0.3 Migration roadmap
Sequence the work into phases that each (a) leave the system shippable, (b) are independently
verifiable, and (c) preserve the chain of custody. Identify the critical path to the first
public test specifically. Call out rollback strategy per phase.

### 0.4 Decisions to force (STOP and ask the user — do not choose these silently)
Put these to the user as explicit questions with your recommendation and the trade-offs.
At minimum:

- **What is a "case"?** Single report, or a corroboration cluster of many reports? (This
  drives the data model and the CRM — `pilot-finish-line.md` flags it as the most load-bearing
  decision.)
- **Which unresolved foreign keys does the pipeline resolve vs. the analyst resolves at review
  time** (`matched_track_id`, `rights_owner_org_id`, `venue_id`, `merchant_master_id`)?
- **Service granularity** — your recommended point on the modular-monolith → services
  spectrum, for sign-off.
- **Database** — confirm Neon Postgres + raw `pg`, or reconsider.
- **Which CRM frontend is canonical** for the pilot, and are the others retired?
- **Hosting/deploy target** for each component (and whether Vercel-hosted pieces stay so).
- **Media compression policy** — whether to compress on the client and/or server, and the
  accepted fidelity-vs-speed/cost trade-off. Because compression alters the bytes the analysis
  and the chain of custody depend on, present the measured impact and let the user decide;
  include whether a pristine original is preserved alongside any compressed/derived artifact.
- **Scope changes** — any deferred anti-abuse item you believe a *public* test truly requires,
  with the cost of now vs. later.

**End Phase 0 by presenting the document and waiting for approval. Do not start Phase 1 until
the decisions above are answered.**

---

## PHASES 1..N — FILL THE GAPS (only after Phase 0 is approved)

Execute the approved roadmap. Rules that hold across every phase:

- **One shippable increment at a time.** After each phase the whole system must still run and
  the live mobile capture → report path must still work end to end. Verify it, don't assume it.
- **Contracts before splits.** Before extracting any capability, define and version its
  contract and add a contract test. Keep the byte-identical signing payload as a shared,
  tested artifact.
- **Migrate data behind a flag with a fallback.** Dual-write / backfill / verify / cut over /
  clean up — never a destructive one-shot on evidence data. Keep the JSON store working until
  Postgres is proven at parity.
- **Instrument as you go.** Every new component ships with health checks, structured logs, and
  the metrics needed to tell whether it's healthy in the field. No dark components.
- **Prove it.** For each phase, show verification: the capture path exercised end to end, the
  relevant tests passing, and — for anything user-visible — evidence from a running instance,
  not a description. Report failures honestly with their output.
- **Update the docs.** Keep `ARCHITECTURE.md`, `DATA-MODEL.md`, and the migration plan current
  as reality changes, so the next upgrade starts from truth.

## DEFINITION OF DONE (for the first public test)

- Capture → automatic two-phase processing → report is fully automatic, durable, and
  observable — no manual trigger, no in-memory-only job state, survives a process restart.
- Each capability can be deployed independently, gated by feature flags, with versioned
  contracts and contract tests guarding the boundaries (signing payload included).
- Data lives in the agreed **production database** (relational + JSONB + PostGIS per the
  reconciled schema) with backups and a tested restore; blobs live in object storage with
  access control; the unstructured JSON store is retired or demoted to a fallback, and the
  previously-null foreign keys are resolved per the agreed policy.
- The **record → submission latency** is measured before and after, the artificial delays and
  sequential blocking are addressed, and the agent is freed within the agreed target while
  upload and Phase 1 ID complete in the background via resumable upload — with the media hash
  and signature contract provably intact.
- The mobile app builds through EAS, ships to TestFlight / Play internal tracks, supports
  resumable upload and forced upgrade, and reports crashes — ready to hand to friends & family
  and PPL agents.
- Consent, retention, and UK-GDPR posture for a public test are addressed to the level the
  user approved.
- Staging and prod are separate, secrets are managed, roles are enforced, and there is a
  documented release + rollback process.
- The deferred / out-of-scope list is still explicit and honest.

## HOW TO WORK

- Read first, theorize second, code third. Ground every claim in a file.
- Surface decisions early; don't burn a phase building on an unvalidated assumption.
- Prefer the smallest change that achieves independent deployability over the most
  architecturally pure one.
- When you believe a phase (or the plan) is done, make the deliverable durable (write/commit
  it), then ask for review before moving on.
