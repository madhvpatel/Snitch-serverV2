# Backend Modularization Plan — `server/index.js`

Priority #3 from the Snitch brief. Goal: turn the 10,361-line `index.js` into a
navigable orchestrator, extracting cohesive modules **incrementally**, with
**API responses and middleware ordering unchanged**. Verified by a green gate
after every single commit so any regression bisects to one move.

## Findings that shape the plan (verified 2026-07-23)

- **10,361 lines.** 72 routes (28 GET / 43 POST / 1 PUT), grouped by prefix:
  mobile (`auth`/`identity`/`capture`/`v2`), admin (`v2`/`installs`/misc),
  portal (`reports`/`venues`/`cases`/`dashboard`), user, authority-prototype,
  python-proxy, and legacy (`identify`/`forensic-report`/`extract-audio`).
- **5 global middleware, fixed order:** `clientActivityLogger` → `cors` →
  `express.json()` → `/api-docs` (swagger) → `/media` static. **No global
  4-arg error middleware and no 404 catch-all** — errors are handled per-route
  by the `asyncRoute` wrapper (line 150). So there is *no* "error handler must
  stay last" constraint.
- **231 top-level helpers** (9 `function` + 222 `const` arrow). The large
  majority are **pure** (geo math, fingerprint scoring, AI-prompt builders,
  rights-org parsing, health probes) — trivial, near-zero-risk extractions.
- **`config` is read-only** (39 refs, zero runtime mutation) → trivial extract.
- **Mutable shared state is small:** `processingSubmissions` (11 refs, shared
  by the submit route, the status route, and the phase-2 `setTimeout` chaining)
  and `connectedClients` (4 refs, owned by the client-activity logger).
- **NOT a pure entrypoint — there is an export contract.** `worker.js` imports
  `runQuickIdJob` and `runAdvancedJob` from `index.js`, and *deliberately*
  relies on importing `index.js` for its boot side-effects (the HTTP listener
  is behind an `isMainModule` guard, so importing runs the guards without
  listening). `index.js` also exports `app` and `rescoreStoredEvidence` (no
  current importers found). **The extraction must keep those two job functions
  importable and preserve the worker's boot-guard behavior.**
- **Server boots green here in JSON mode** (~4s, `/health` → 200), so the
  JSON-mode HTTP harnesses are a viable *per-step* gate; `uat-full-spine`
  (needs Neon) is a *phase-boundary* gate.
- **Repositories already exist** (`productionStore.js`, `platformStore.js`) and
  auth/context/etc. are already extracted. Reuse them — do **not** build a new
  repository layer.

## Guardrails (non-negotiable)

- Each step = **one commit** that keeps the gate green.
- Preserve exactly: route paths + methods, the 5 middleware in registration
  order, response shapes, `asyncRoute` semantics, and the `runQuickIdJob` /
  `runAdvancedJob` export contract + worker boot-guard behavior.
- No new runtime dependency. No empty `controllers/` / `repositories/` scaffold
  dirs. Do not extract a one-caller 5-line helper into its own file — cluster
  by cohesion.
- **No separate controller layer.** For 72 routes at this size, controllers
  split from routes is over-engineering — handlers live inside their route
  module. (Deliberate simplification; revisit only if a handler grows past
  ~150 lines.)

## Step 0 — Safety net (before moving any code)

0.1 **Route-stack snapshot test** `scripts/verify-route-stack.mjs`: import the
    already-exported `app`, walk the router stack, and snapshot the **sorted,
    flattened** set of `${METHOD} ${path}` plus the ordered list of the 5
    global middleware. Assert unchanged after every step.
    ⚠️ Once routes move into `express.Router()`, `app._router.stack` nests —
    compare **flattened method+path**, not raw stack identity, or the test
    red-flags a correct refactor.

0.2 **Record the baseline** against current `index.js` and keep it as the gate:
    - Per-step gate (fast): `verify-route-stack` + the JSON-mode HTTP smokes
      (`verify-v2-capture`, `verify-identity-http`, `verify-chunked-upload`) +
      in-memory (`verify-reenrollment`, `test-signed-payload-contract`,
      `test-source-analysis-regressions`).
    - Phase-boundary gate (slow): add `uat-full-spine` (Neon) +
      `verify-pg-read-path` / `verify-read-resilience`.
    - Run all of these **now** and write down the pass counts — a step "keeps
      the gate green" only relative to this recorded baseline.

## Extraction order (lowest risk → highest)

**Phase A — shared micro-utils** (unblocks everything)
`lib/asyncRoute.js` (`asyncRoute`); `lib/httpUpstream.js`
(`sendUpstreamResponse`, `rewritePythonStemUrl`, `buildPublicBaseUrl`).

**Phase B — config + constants** → `config.js`
`config`, `GROQ_MODEL`, `CAPTURE_POLICY`, `CLOCK_SKEW_TOLERANCE_MS`,
`FINGERPRINT_*`, `AI_TIMEOUT_MS`, `MAX_UPLOAD_BYTES`, allowed-origins logic.
Read-only exports.

**Phase C — pure helper clusters** (biggest line win, near-zero risk)
- `lib/geo.js` — `toRadians`, `haversineDistanceMeters`, `analyzeGpsTrack`,
  `buildGeoBucket`, `toLatLonPoint`, `summarizeVenueDistances`,
  `buildLocationDelta`, `averageFiniteNumbers`, `scoreZeroToOne`,
  `namesLikelyMatch`.
- `lib/rightsOrg.js` — `RIGHTS_ORG_ALIASES`, `normalizeRightsOrg`,
  `parseRightsOrgFromText`.
- `lib/aiPrompts.js` — `buildForensicPrompt`, `buildVisualAnalysisPrompt`,
  `buildSignageOcrPrompt`, `buildApplicationAssessmentPrompt`,
  `summarizeSourceAnalysisSignals`, `parseModelJson`.
- `lib/fingerprint.js` — `buildFingerprintCandidates`, `evaluateFingerprintRun`,
  `compareFingerprintRuns`, `pickBetter*`, `scoreSongMatch`, `summarize*`,
  `resolveSongIdentityAcrossCandidates`, `buildBestSongIdentityRecord`,
  `getDecodedWindowRms`, `buildWavSnippet`, `normalizeIsolationWav`,
  `buildIsolationPasses`.
- `lib/health.js` — `getFfmpegStatus`, `getDatabaseHealth`, `buildHealthPayload`,
  `runCommand`.
- `lib/venueProviders.js` — `PROVIDER_KEYS`, `normalizeVenueProvider`,
  `getAvailableVenueProviders`, `getVenueProviderLabel`.
- `middleware/clientActivity.js` — the whole client-activity logger block; this
  module **owns `connectedClients`** and exports the `clientActivityLogger`
  middleware.

**Phase D — services** (behavior-bearing but self-contained)
- `services/audioIdentity.js` — `identifyAudio`, `resolveSongIdentity`,
  `saveStemAssetsFromDeconstruction`, `saveProductionAsset`,
  `loadHistoricalStemJobs`.
- `services/aiAssessments.js` — `enrichMetadataWithAI`, `generateForensicReport`,
  `generateVisualEvidenceAssessment`, `generateSignageOcrAssessment`,
  `generateApplicationAssessment`, `generateAiReviewBrief`,
  `recomputeSubmissionAssessments`.
- `services/installSignature.js` — `verifyInstallSignature`.

**Phase E — the mutable-state module** (highest care)
`state/processingSubmissions.js` — single home for the `processingSubmissions`
set. Imported by the submit route, the status route, **and** the phase-2 jobs.
⚠️ A naive split creates two copies and breaks phase-2 chaining **silently** —
the route-snapshot test will not catch it. **Gate this step with a live
submit→status→phase-2 flow** (`verify-v2-capture` / `uat-full-spine`), not the
snapshot alone.

**Phase F — the pipeline + worker contract** (the biggest lever)
Extract `runQuickIdJob`, `runAdvancedJob`, `rescoreStoredEvidence` and their
~50 helpers into `pipeline/index.js`. Then **`worker.js` imports from
`pipeline/` instead of `index.js`**, and the shared boot guards move into a
small `boot.js` that both `index.js` and `worker.js` import. This removes the
worker's dependency on the 10k-line entrypoint.
⚠️ Preserve the worker's boot-side-effect expectation: `boot.js` must run the
same guards (`assertOtpVerifierSafe`, config load, keep-warm setup) that
importing `index.js` runs today. Gate: run `worker.js` in queue mode against a
scratch queue and confirm it still consumes both queues.

**Phase G — routes via `express.Router`** (mount in the current order)
`routes/health.js`, `routes/mobileAuth.js`, `routes/mobileIdentity.js`,
`routes/mobileCapture.js`, `routes/user.js`, `routes/portal.js`,
`routes/admin.js`, `routes/authorityPrototype.js`, `routes/pythonProxy.js`,
`routes/legacyIdentify.js`. Handlers co-located (no controller layer). Each
router imports its services/repos/state. `index.js` mounts the routers in the
**same registration order** as today.

## End state

`index.js` ≈ 150–250 lines: imports, `dotenv`, express app, the 5 middleware in
order, router mounts in order, `startPgKeepWarm()` + `app.listen` behind the
`isMainModule` guard. Re-export `app` / job functions if any external importer
still needs them.

## Risks

| Risk | Mitigation |
|------|------------|
| `processingSubmissions` duplicated across route + job modules → phase-2 breaks silently | Phase E: single `state/` module; live submit→status→phase-2 gate |
| `worker.js` loses boot side-effects when it stops importing `index.js` | Phase F: shared `boot.js`; run worker in queue mode as the gate |
| `Router` nesting breaks a naive stack snapshot | Compare flattened method+path, not raw stack |
| Middleware order drift | Snapshot asserts the 5 register in order |
| `config` reference identity | Read-only — safe |

## Progress + revised ordering (updated 2026-07-26)

Shipped on `refactor/index-modularization` (10 gated commits, Step 0 → E;
index.js 10,361 → 8,887; UAT full-spine PASS on real Neon + audio):
A (asyncRoute+httpUpstream), B (config), C.1 geo, C.2 rightsOrg+aiPrompts,
C.3 venueProviders+clientActivity, C.5 health, D.1 installSignature,
D.2/D.3 aiAssessments(plumbing+enrich)+audioIdentity, C.4 fingerprint,
E processingSubmissions.

**Dependency findings that revise the phase ordering — do NOT re-plan without
these (each was hit empirically):**

1. **aiAssessments before audioIdentity before fingerprint.** `resolveSongIdentity`
   calls `enrichMetadataWithAI`; `fingerprint` calls `resolveSongIdentity`. Done.

2. **`recomputeSubmissionAssessments` is pipeline-tier, NOT aiAssessments.** It
   depends on ~10 index.js-resident context-builders + the data model
   (`buildApplicationAssessmentContext`, `loadStoredSubmissionFrames`,
   `buildStoredPeakWindows`, `buildFallbackVisualAnalysis`,
   `buildFallbackApplicationAssessment`, `looksLikeDegenerateVisualRefresh`,
   `shouldUseAIForRescore`, `findCaseForReport`, `getContributorByInstall`,
   `buildSongContextForAssessment`). Moving it to `services/aiAssessments.js`
   re-creates the circular import. **It moves in Phase F with the pipeline**,
   alongside its context-builders.

3. **Revised D.2b = the pure AI-call layer only:** `generateForensicReport`,
   `generateVisualEvidenceAssessment`, `generateSignageOcrAssessment`,
   `generateApplicationAssessment`, `generateAiReviewBrief`, the `sanitize*`
   quartet, and `parseInlineDataUrl` → `services/aiAssessments.js`. Watch these
   still-resident helper deps they pull (relocate or confirm importable):
   `cleanString`, `includesAnyPattern`, `hasDirectFeedReplayCue`, `strList`,
   `buildReviewBriefPrompt`, `buildFallbackReviewBrief`. `scoreZeroToOne` (geo),
   the prompt builders (aiPrompts), and `generateAIText` (aiAssessments) are
   already extracted.

4. **F unblock order:** do revised-D.2b first, then Phase F moves
   `runQuickIdJob`/`runAdvancedJob`/`rescoreStoredEvidence`/
   `recomputeSubmissionAssessments` + context-builders into `pipeline/`, with a
   shared `boot.js` (guards at index.js:244–311, keep-warm, `assertOtpVerifierSafe`).
   `worker.js` then imports from `pipeline/` + `boot.js` instead of `index.js`.
   Circular-import check: `pipeline/` → `aiAssessments`/`audioIdentity`/
   `fingerprint`/stores only; `index.js` → `pipeline/` (embedded worker) — one
   direction, no cycle.

5. Every step from revised-D.2b onward is AI/pipeline-path — the fast gate
   (route-stack + in-memory) does NOT exercise Groq/ACRCloud/assessment code.
   Gate these with `uat-full-spine` (Neon + real audio). Neon serverless
   cold-suspends between runs; a boot may hit the fail-closed pg guard — retry
   once to let it wake.

## Progress update (2026-07-26, session 2)

Shipped (gated, on `refactor/index-modularization`):
- **D.2b** (commit `0ce311e`) — pure AI-call layer → `services/aiAssessments.js`
  (generate*/sanitize* + `parseInlineDataUrl` + `APPLICATION_*` consts). `cleanString`
  stays in index.js (inlined the one call site, per `lib/geo.js` precedent).
  index.js 8887 → 8574. Gate: uat-full-spine PASS (inline).
- **F.1** (commit `84d61ca`) — boot guards → `boot.js` (`runBootGuards()`).

**Corrections to the plan, verified empirically this session (act on these, not the
doc's earlier paraphrase):**
- **boot.js scope = ONLY the old top-level guards (prod-secret + pg store-driver).**
  Finding #4 bundled "keep-warm + assertOtpVerifierSafe" with them — WRONG. Those two
  are `isMainModule`-gated (worker does NOT run them today); the top-level guards DO run
  on import. Guardrail "preserve worker boot-guard behavior" = today's behavior. So
  keep-warm + `assertOtpVerifierSafe()` stayed in index.js's listen block.
- **Gate recipe for anything worker-touching (F.2):** inline spine does NOT boot
  worker.js. Run QUEUE mode: `PIPELINE_MODE=queue PIPELINE_WORKER=off node index.js`
  (web) + `PIPELINE_MODE=queue node worker.js` (sole consumer), then the spine with a
  real decodable clip (ffmpeg tone works). Recorded queue baseline + F.1 both PASS this way.

**F.2 (next) — move the pipeline closure to `pipeline/`, repoint worker.js.**
Boundary rule (use per-helper, don't pre-enumerate the whole graph): a helper moves to
`pipeline/` only if called EXCLUSIVELY from the pipeline closure; anything shared with a
staying route goes to a lower-tier module (lib/ or a service) both import — NOT left in
index.js (that would make pipeline→index while index→pipeline = cycle). The job bodies
themselves (`quickIdentifySubmission` 2324, `runAdvancedProcessing` 2511,
`runQuickIdJob`/`runAdvancedJob`, `rescoreStoredEvidence`, `recomputeSubmissionAssessments`
3895 + context-builders) move to `pipeline/` and export; index.js routes import them
(index→pipeline, one direction). Then `worker.js` imports `runQuickIdJob`/`runAdvancedJob`
from `pipeline/` + `runBootGuards` from `boot.js` instead of `index.js`.

**G blind spot (none of the gates catch it):** index.js swagger `apis: [currentModuleFile]`
reads JSDoc from index.js ONLY. When routes move to `routes/*.js` their `@openapi` blocks
leave scope and `/api-docs` silently empties. Add the routes glob to `apis` in the same
commit that moves the first router, and assert a known path appears in the generated spec.

## Follow-on

After the tree stabilizes, seed **"Backend Module Map"** (one of the 9 docs due
in the brief) from the final module layout.
