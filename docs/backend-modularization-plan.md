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

**F.2 (SHIPPED, this session) — pipeline closure → `pipeline/index.js`, worker.js decoupled
from index.js.** The job bodies + their transitive closure (runEvidencePipeline,
quickIdentifySubmission, runAdvancedProcessing, the inlineQueue*/queue* dispatchers,
runQuickIdJob/runAdvancedJob, AUTO_ADVANCED, the audio/asset/frame helpers, AND the whole
assessment-heuristics subsystem — buildApplicationAssessmentContext,
buildFallbackApplicationAssessment + its pattern constants, cleanString, the radio helpers,
buildInstallHistorySignals, buildVenueResolutionReviewV2/scoreVenueResolutionCandidates,
buildReviewBriefContext) moved to `pipeline/index.js`. `index.js` imports them back
(index → pipeline, one direction, verified no cycle). `worker.js` now imports
`runQuickIdJob`/`runAdvancedJob` from `./pipeline/index.js` and `runBootGuards` from
`./boot.js`, and calls `await runBootGuards()` **explicitly** (the guards used to run as a
free side effect of importing index.js; nothing gates their absence, so the worker owns the
call now). `ffmpegPath` moved to `config.js` (shared by health routes + pipeline; keeps the
direction one-way instead of re-importing from pipeline). SCOPE CUT held: `rescoreStoredEvidence`
+ `recomputeSubmissionAssessments` stayed in index.js and import the 3 shared context-builders
back from pipeline.

**Corrections to the earlier F.2 recipe, verified this session (act on these):**
- The boundary rule "shared helper → lower-tier module (lib/), not pipeline" was NOT followed:
  per the task's simpler rule, shared helpers moved INTO `pipeline/` and index re-imports them.
  Keeps everything one-directional with one re-import block; a later pass can relocate pure
  utils (cleanString, the pattern consts) to `lib/` if desired.
- Enumeration was done with **ESLint `no-undef`** as the loader (not runtime boot per missing
  ref — Neon cold-starts make that too slow, and hand/parse enumeration over/under-counted
  before). Loop: move a seed, `eslint pipeline/index.js` names the next undefined layer, move
  it; `eslint index.js` names what to re-import + which now-dead imports to prune. Landed at
  **zero new lint errors** in both files (only the pre-existing baseline set remains).
- **Gate assertion substitution:** `grep -c "index.js" server/worker.js` is **3**, not 0 —
  `./pipeline/index.js` contains the substring plus two comment mentions. The real check is
  `grep -cE "from '\./index\.js'" server/worker.js` **== 0** (worker imports only boot.js,
  pipeline/index.js, jobQueue.js). Use the precise form.
- `dotenv`/`AUTO_ADVANCED`: fine — `config.js` loads dotenv and `pipeline/index.js` imports
  config.js, so config's body (dotenv) evaluates before pipeline's top-level `AUTO_ADVANCED`
  env read. `DATABASE_URL` is `.env`-only (not shell-exported), so the worker log's
  "Postgres reachable" is a genuine proof its own `runBootGuards()` ran.

**Worker keep-warm fix (folded into F.2).** `startPgKeepWarm()` was — like the boot guards —
an index.js-only concern, but gated on `isMainModule` (index.js:6087, its listen block), so
the worker NEVER got it (before OR after F.2; importing index.js as a non-main module didn't
trigger it). That is a real durability gap the worker's long jobs expose: an advanced-processing
job runs for minutes with idle gaps between pg writes, and an unpinged Neon serverless
connection dies mid-job — observed live as `full_pipeline` failing with
"timeout exceeded when trying to connect" (08:21→08:27, ~6 min) on the worker while the
in-process inline run (which HAS keep-warm) passed clean. Added `startPgKeepWarm()` to worker.js
after `runBootGuards()` (no-op unless pg mode; `PG_KEEPWARM_MS=0` disables). Worker boot log now
shows both "Postgres reachable" and "[pg-keepwarm] pinging Postgres every 240s".

**F.2 gate results:** index.js 8574 → 6102 lines; `pipeline/index.js` = 2551 lines.
- **Inline spine: PASS** (`PIPELINE_MODE=inline`, all 8 checks green, reached
  processing_stage=full) — proves the embedded-worker path through pipeline/index.js.
- **Web process after prune: OK** — `/health` 200, `/api-docs` serves (the 31-import prune
  didn't drop anything the routes still use).
- **Queue spine: PASS** (`PIPELINE_MODE=queue PIPELINE_WORKER=off node index.js` +
  `PIPELINE_MODE=queue node worker.js`). Captured after the keep-warm fix landed: all 8 checks
  green, reached `processing_stage=full`, waited=240s (no connect-timeout, faster than the
  pre-fix runs) — the discriminating confirmation that the earlier ~6-min `full_pipeline`
  connect-timeout was the worker's missing keep-warm, now resolved. The earlier same-session
  FAILs were that connect-timeout (fixed) plus independent mobile-auth SETUP flakiness
  ("no session_nonce", "Account is unavailable") that pre-empted the pipeline — never pipeline
  code. Note the default 240s poll can be shorter than Replicate-Demucs + 5×Groq latency on a
  slow day — use `POLL_TIMEOUT_MS=420000` if it times out mid-advanced.

**`pipeline/index.js` is 2551 lines — over the 800 ceiling.** Deliberately NOT split during
F.2 (the loader loop needs one target file).

**Phase G (SHIPPED, 2026-07-26 session 3) — `pipeline/index.js` split into two
self-contained leaves + a thin orchestrator.** Executed the mapping below exactly as
worked out (no re-derivation). Dependency graph held: `index → {evidence, context}`,
evidence ⊥ context (verified both directions — the two context call sites live only in
`runAdvancedProcessing`/`quickIdentifySubmission`, i.e. the orchestrator, and no context
function references an evidence name). Method reused from F.2: throwaway espree slicer
(`scripts/_split-pipeline.mjs`, deleted before commit) moved exact byte ranges by decl name;
ESLint `no-unused-vars`/`no-undef` enumerated the import prune; a 19-name ESM link smoke test
proved the re-export wiring (eslint `no-undef` is intra-file and CANNOT catch a misspelled
cross-module import — the link test is the load-bearing check).
- **`pipeline/evidence.js`** (732 lines; audio → evidence signals; leaf): `bufferToDataUrl`,
  `saveStemAssetsFromDeconstruction`, `saveProductionAsset`, `loadHistoricalStemJobs`,
  `fetchBinaryPayload`, `requestAudioDeconstruction`, `buildAudioDeconstructionRecord`,
  `extractAudioFromFile`, `extractFrameAtTimestamp`, `extractPeakFramesFromVideo`,
  `buildFallbackSignageOcr`, `buildFallbackVisualAnalysis`, `buildFallbackForensicSummary`,
  `runEvidencePipeline`, `lookupMusicBrainzIsrc`. Exports 6 to the orchestrator.
- **`pipeline/context.js`** (**1150 lines — STILL over the 800 ceiling; G.2 follow-up**;
  assessment context + heuristics + venue resolution; leaf): `buildApplicationAssessmentContext`,
  `buildFallbackApplicationAssessment` (355 lines by itself), `buildReviewBriefContext`,
  `buildVenueResolutionReviewV2`, `scoreVenueResolutionCandidates`, `findGoogleNearbyVenues`,
  `findFoursquareNearbyVenues`, `cleanString`, `getLatestRadioEntry`, `summarizeRadioEntry`,
  `BLUETOOTH_AUDIO_ACCESSORY_TYPES`, `isUsableWifiCue`, `includesAnyPattern`,
  `hasDirectFeedReplayCue`, `buildInstallHistorySignals`, + the 10 pattern consts. Exports 11.
- **`pipeline/index.js`** (2551 → **764 lines**; orchestrator only): `quickIdentifySubmission`,
  `runAdvancedProcessing`, `AUTO_ADVANCED`, `inlineQueueQuickIdentify`/`queueQuickIdentify`,
  `inlineQueueAdvancedProcessing`/`queueAdvancedProcessing`, `runQuickIdJob`, `runAdvancedJob`.
  Imports 6 from evidence.js + 11 from context.js; its bottom re-export block is unchanged in
  surface (still exports the same 19 names index.js imports). **`index.js` (main) NOT touched** —
  its re-import block still points at `./pipeline/index.js` (confirmed absent from the diff).

**G gate results:** static — `node --check` PASS ×3; ESLint zero NEW errors (only the
pre-existing baseline `_err`, now relocated into evidence.js:716; `clientActivity*` stays in the
main index.js); 19-name ESM link smoke test PASS. Spines — **INLINE PASS** (stage=full, 8/8,
waited=163s) and **QUEUE PASS** (`PIPELINE_MODE=queue PIPELINE_WORKER=off` web + separate
`worker.js`; stage=full, 8/8, waited=193s; worker log showed BOTH "Postgres reachable" AND
"[pg-keepwarm]"). First inline attempt FAILed on a Neon cold-suspend connect-timeout mid-advanced
(a `hydrateProductionFromPg` transient, NOT pipeline code — the whole quick_id path passed);
re-ran on a warm connection → PASS. `grep -cE "from '\./index\.js'" server/worker.js` == 0 holds.
Caveat (same as F.2): the `/tmp/tone.wav` fixture has no video stream, so every frame
extraction returns code 234 and the evidence.js frame-success paths
(`extractPeakFramesFromVideo`/`extractFrameAtTimestamp` success branches, real
`generateSignageOcrAssessment`) ran only their fallbacks — covered statically (`node --check`
+ link test + AST-driven prune, no edits inside the moved bodies), not by the spine.

**G.2 (open follow-up):** context.js is 1150 lines, over the 800 ceiling — the committed G
mapping put the 355-line `buildFallbackApplicationAssessment` there. Natural seam: extract the
heuristics (`buildFallbackApplicationAssessment` + `includesAnyPattern` + `hasDirectFeedReplayCue`
+ the 10 pattern consts, ≈480 lines) to `pipeline/heuristics.js`, leaving context.js ≈670. Same
slicer/lint/smoke/spine method. Not done in G (would expand the committed scope); flagged for the
user's call.

**G blind spot (none of the gates catch it):** index.js swagger `apis: [currentModuleFile]`
reads JSDoc from index.js ONLY. When routes move to `routes/*.js` their `@openapi` blocks
leave scope and `/api-docs` silently empties. Add the routes glob to `apis` in the same
commit that moves the first router, and assert a known path appears in the generated spec.
Addressed in the admin router commit below — `apis` now includes `routes/*.js`.

## Progress update (2026-07-27, routes phase — SHIPPED)

All 10 routers extracted, one per commit, snapshot-gated: `health`, `pythonProxy`, `user`,
`mobileAuth`, `mobileIdentity`, `portal`, `admin`, `authorityPrototype`, `mobileCapture`,
`legacyIdentify`. Handlers co-located (no controller layer); each router imports only
lower-tier services/repos, never `index.js`. `index.js`: 6102 → **218 lines** — beats the
plan's 150–250 target. It is now just imports, the 5 middleware in order, the 10
`app.use(...)` mounts in the position of each family's first original route, and the
`isMainModule`-gated `app.listen` block.

Notable extractions beyond the straightforward ones:
- **authorityPrototype** (last tangled-trio member, ~1225 lines of helpers) split into
  `services/authorityPrototypeCase.js` (stage/audit/scoring primitives) +
  `services/authorityPrototypeView.js` (case-view/narrative assembly, one-directional import
  of 12 symbols from case.js) + `routes/authorityPrototype.js` (5 routes). The split boundary
  was verified mechanically (bucket every candidate symbol's call sites by line range) rather
  than eyeballed — caught a real bug where two view-only constants sat physically inside what
  looked like the case range.
- **mobileCapture** (14 routes, ~990 lines) kept as ONE file rather than split: pulling the
  pure normalizers out still leaves the remainder over the 800-line ceiling, so a split would
  fail its own justification while producing a helpers file with exactly one consumer. Flagged
  for a future pass if the router grows further. New `lib/chunkUploadDir.js` holds
  `CHUNK_UPLOAD_DIR`, shared between this router and index.js's startup chunk-dir sweep.
- **legacyIdentify** (5 routes) was the simplest family — fully contiguous, no interleaving,
  no shared state to extract.
- Post-phase cleanup commit removed 7 dead imports from index.js (`Groq`, `AI_TIMEOUT_MS`, and
  the pre-existing `lib/geo.js`/`lib/aiPrompts.js` unused imports the routes phase had been
  carrying but not touching) plus 2 orphaned comment blocks referencing code that had already
  moved. ESLint problem count for the phase's files dropped 9 → 4 (admin.js's 3 pre-existing
  `no-undef` + authorityPrototypeCase.js's 1 pre-existing unused-param remain — both predate
  this phase and are out of its scope).

**Gate results:** route-table snapshot (flattened `METHOD path` set) identical across every
commit — 72 routes, unchanged from the pre-phase baseline. Baseline was captured with
`server/scripts/_route-snapshot.mjs` (kept on disk, uncommitted — still needed as the
behavior-gate for the pending dead-cluster-deletion commit below) at commit `8ab4f04`: 76 lines
/ 72 routes. Reconstructible any time via `git stash -u && git checkout 8ab4f04 -- server/ &&
node server/scripts/_route-snapshot.mjs > baseline.txt && git checkout HEAD -- server/ && git
stash pop` if the working copy is ever lost. Body-equivalence proof style varied
by what was safely testable: real-data curl diffs where Neon had rows (authorityPrototype, 34
cases byte-identical excluding `generatedAt`); the existing `scripts/verify-v2-capture.mjs` E2E
harness run against an isolated `SNITCH_STORE_DRIVER=json` + throwaway-data-dir server for
mobileCapture (18/18 assertions, including signature verification and radio/geo losslessness);
direct functional round-trips for legacyIdentify's `/api/identify-lyrics` (zero external
dependencies) plus safe validation-branch smoke tests for the rest.

**Real-pg spine check (`scripts/uat-full-spine.mjs`, inline mode, live Neon): PASS.** First
attempt used a local `data/assets/raw-video/*.mp4` fixture and did NOT reach
`processing_stage=full` within the poll window — Phase 2's frame-extraction step hit `FFmpeg
... exited with code 234`. Root-caused (not just attributed to the G-phase caveat by exit-code
match): `ffprobe` against EVERY file in `data/assets/raw-video/` shows audio-only streams (PCM/
AAC, one file outright corrupt) — none have a video track despite the folder name and `.mp4`
extension. This is a local dev-data gap, not a pipeline bug: `extractFrameAtTimestamp`
(`pipeline/evidence.js:325`) correctly throws when ffmpeg has no video stream to grab a frame
from, and the caller (`extractPeakFramesFromVideo`) correctly catches and logs it per-window
rather than crashing. Fixed by generating a real audio+video fixture and re-running:
```
ffmpeg -f lavfi -i "testsrc=duration=8:size=640x480:rate=15" -f lavfi -i "sine=frequency=440:duration=8" \
  -c:v libx264 -pix_fmt yuv420p -c:a aac -shortest synthetic-av-clip.mp4
```
Re-run against this fixture: `stage=full`, `waited=180s`, all 8 checks OK (finalize signature
verification; the `mirrorMobileUser`/`prodUpsertDeviceInstall`/`prodInsertSubmission`/
`prodInsertRadioObservations` write chain; CRM read-back through `routes/authorityPrototype.js`
with songAssessment/audioDeconstruction/chainOfCustody all present). `UAT SPINE: PASS`. `git
diff` across every commit in this phase touching `server/pipeline/`, `replicateDemucs.js`, or
`services/audioIdentity.js` was empty throughout — Phase 2's own code was never in question, only
the local fixture used to exercise it. Anyone hitting the same `code 234` locally: check
`ffprobe -show_entries stream=codec_type` on the fixture before suspecting the pipeline.

`grep -cE "from '\./index\.js'" server/worker.js` == 0 still holds (untouched by this phase;
verified directly, not inferred from the earlier `grep -c` substring count).

## Follow-on

After the tree stabilizes, seed **"Backend Module Map"** (one of the 9 docs due
in the brief) from the final module layout.
