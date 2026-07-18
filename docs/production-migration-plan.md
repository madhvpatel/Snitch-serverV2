# Snitch — Production Migration Plan (Phase 0)

> Gap analysis and architecture-decision document for taking Snitch from working pilot to a
> field system that can (a) be upgraded one component at a time, (b) ship the mobile app to
> friends & family, and (c) run a first public field test with PPL (UK) agents.
>
> Status: **APPROVED 2026-07-06 — all §7 decisions (D1–D10) signed off as recommended**
> (D5 = Snitch-CRM-1 canonical; D9 = option (b) background hand-off). One approved scope
> addition: **§10 Identity & enrollment (user / device / SIM binding)**, folded into the
> roadmap as noted there. Written 2026-07-05 from a full read of the repo; every claim is
> grounded in a file.

---

## 1. The system as it actually stands (corrections to the received brief)

The orienting summary I was given was right in shape but stale in three load-bearing places.
These change the plan, so they come first:

1. **The live mobile path already writes the production store, not legacy `submissions`.**
   `SnitchV1/frontend/src/services/api.ts` `createSubmission()` posts to
   `/api/mobile/v2/capture/submissions`; the v2 endpoints (`server/index.js:8091`, `:8214`,
   `:8293`) write snake_case rows into `data.production.*` via `productionStore.js`. The live
   store has **22 production submissions, 15 reports, 46 processing jobs and 0 legacy
   submissions**. The legacy `/api/mobile/capture/submissions` path and the `schema.js`
   canonical collections (`evidenceSubmissions`/`cases`) are both effectively dead weight —
   the migration the brief describes as "the destination" is, for capture writes, already the
   source of truth. This substantially de-risks the data-layer migration (§5).

2. **Phase 2 is no longer manual-only.** `AUTO_ADVANCED` (`server/index.js:3902`) defaults to
   `true`: finalize → Phase 1 quick-ID → Phase 2 advanced processing chains automatically.
   What remains broken is **durability**: the chain is an in-memory `Set` + `setTimeout(0)`
   (`index.js:416`, `:3904`), a restart mid-chain silently drops the work, and recovery is a
   manual `POST /api/admin/v2/process-advanced/batch`.

3. **The system is already deployed.** The backend runs on Render
   (`https://snitch-server-x3qn.onrender.com`, baked into `SnitchV1/frontend/eas.json`) with a
   persistent disk (`server/.env.deploy.local`: `SNITCH_DATA_DIR=/var/data/snitch`).
   `Snitch-CRM-1` has a `vercel.json`. EAS build profiles (development / preview / production /
   local-test) exist. Notably, `.env.deploy.local` already declares `SNITCH_STORE_DRIVER` and
   `DATABASE_URL` — **no code reads either yet**. The Postgres intent is provisioned but
   unimplemented; this plan implements it.

Also verified, per the landmine list:

- The signed-payload builders are currently byte-identical: client `signed` object
  (`upload-progress.tsx:160-175`) ↔ `buildMobileSignedFinalizePayload` (`index.js:2560-2584`),
  including the conditional-key backward-compat rule for `gpsTrackSha256` /
  `selectedVenuePlaceProviderId`. There is **no contract test** guarding this;
  `server/scripts/verify-v2-capture.mjs` exercises the real flow end-to-end (good) but a
  client-side TS change would not fail it.
- The unresolved-FK problem has moved since `pilot-finish-line.md` was written: every nullable
  FK on a report is now paired with an explicit resolution object
  (`reportContract.js`, wired in `productionSchema.js:290-296`), ISRC/`matched_track_id` is
  pipeline-resolved via ACRCloud `external_ids` with MusicBrainz fallback
  (`index.js:3822-3842`), and analyst resolve-field write paths exist
  (`/api/authority-prototype/cases/:id/resolve-field`). `rights_owner_org_id` and
  `merchant_master_id` remain analyst-side; `venue_id` is upserted into production venues but
  not consistently stamped onto the report row.
- The case model in production code is provisionally flat: `case_grouping_key = submission_id`
  ("D2: single-report model", `productionSchema.js:295`). §7-D1 asks you to ratify or change
  this.

### Component inventory (as deployed today)

| Component | Where it lives | Deploy state |
|---|---|---|
| API + pipeline + portal (one process) | `server/index.js` (9,457 lines) + helpers | Render web service, persistent disk |
| Document store | `server/data/platform-db.json` (1.0 MB) via `platformStore.js` | On the Render disk |
| Media blobs | `server/data/assets/` (**1.3 GB for 22 captures**, ≈60 MB/capture with stems/frames) | Same disk, served publicly at `/media` |
| Mobile capture app | `SnitchV1/frontend` (Expo SDK 54) | EAS profiles; no store distribution yet |
| CRM (pilot retrofit) | `Snitch-CRM-` (last commit 2026-04-17; retrofit uncommitted) | dist/ built; serving path unclear |
| CRM (active) | `Snitch-CRM-1` (last commit 2026-07-02; has `BACKEND-API-CONTRACT.md` + `vercel.json`) | Vercel |
| Audio analyzer | `Snitch-Audio` (separate tool, Jan 2026) | standalone |
| Demucs | `python-backend/` Flask + `Demucs-Gui` venv (local), or Replicate (`DEMUCS_BACKEND=replicate`, `replicateDemucs.js`) | local dev / Replicate in cloud |
| AI assessments | Groq `llama-4-scout` (`index.js:408`); Gemini SDK still a dependency | Groq API |

---

## 2. Gap analysis (§0.1)

Format per gap: **current state → risk in the field → good enough for first public test**
(vs. full production, so nothing is gold-plated). Ranking at the end of the section.

### 2.1 Persistence & data integrity

| # | Current state | Risk in the field | Good enough for public test |
|---|---|---|---|
| P1 | One JSON file; every mutation is read-whole → mutate → serialize-whole → atomic rename, through a single promise queue (`platformStore.js:330`). Some mutators `await` network work *inside* the queue (v2 finalize does ECDSA verify inside `mutatePlatformData`, `index.js:8304-8385`), stalling **every** write behind it. | Write throughput collapses as data grows (1 MB today; every capture rewrites the whole file ~6–10×). A slow verify or large JSON stalls all concurrent captures. One process only — no horizontal scaling ever. | Postgres (Neon) as source of truth behind the existing `productionStore.js` seam; JSON store demoted to fallback/export. See §5. |
| P2 | Backup = `.bak.json` **on the same disk**, one generation deep; corrupt-file quarantine exists (`platformStore.js:261-323`). No offsite backup, no restore drill. Media blobs have **no backup at all**. | Render disk loss/corruption = total loss of all evidence and the store. For forensic evidence this is disqualifying. | Neon gives PITR for rows. Media: object storage with versioning (§5.4) — until then, a nightly rsync/rclone of `data/assets` offbox is the stopgap. Tested restore documented. |
| P3 | No migrations mechanism; `normalizePlatformData` backfills defaults ad hoc. `SNITCH_STORE_DRIVER`/`DATABASE_URL` declared in `.env.deploy.local` but read by nothing. | Schema drift between code and stored rows is silent. | `node-pg-migrate` (or equivalent) with committed migration files, run on deploy. |
| P4 | Referential integrity by convention only; the DATA-MODEL.md audit found LOSSY/DEAD fields and duplicate models. The v2 path fixed lossiness (`productionSchema.js` keeps full radio bundle, device snapshot, GPS raw), but nothing *enforces* FK validity. | Dangling references surface as CRM blanks, discovered late. | Real FKs + NOT NULL where the contract says so; the reconciliation script from `production-db-design.md` §Migration run at cutover. |

### 2.2 Asynchronous processing

| # | Current state | Risk | Good enough for public test |
|---|---|---|---|
| A1 | Queue = `setTimeout(0)` + in-memory `processingSubmissions` Set (`index.js:416`, `3904-3926`). `processing_jobs` rows record history but are not a work queue — nothing resumes them. | Server restart (Render deploys restart!) mid-pipeline strands submissions in `identifying`/`processing` until a human runs the batch endpoint. Every deploy risks dropped work. | A durable Postgres-backed queue (pg-boss) — jobs survive restart, retry with backoff, dead-letter after N attempts, idempotent per (submission, stage). Startup reconciler re-enqueues stranded rows. |
| A2 | Phase 2 runs **in the API process**: ffmpeg spawns, Demucs waits (minutes on Replicate cold start), Groq calls — all sharing the event loop and RAM with live capture traffic. Upload buffers whole videos in RAM (`multer.memoryStorage()`, `index.js:100`; 50 MB cap ×N concurrent). | A Demucs run + two concurrent 30 MB uploads on a small Render instance = OOM or multi-second event-loop stalls exactly when agents are uploading. | Split the pipeline worker into its own process/deploy unit consuming the queue (§6). Multer switches to disk storage. |
| A3 | Retries: none (Phase 1 failure downgrades to `needs_advanced`, good; Phase 2 failure = job row `failed`, end). No visibility endpoint beyond admin list. | Transient ACRCloud/Replicate blips permanently degrade reports; nobody notices. | Retries w/ backoff per external call (adapter layer), DLQ status surfaced on an admin dashboard, alert on DLQ growth. |

### 2.3 Independent deployability

| # | Current state | Risk | Good enough |
|---|---|---|---|
| I1 | One 9,457-line `index.js` contains auth, capture protocol, pipeline, venue resolution, scoring, CRM/portal APIs, admin, rewards, and a Python proxy. Helpers are already modular (12+ modules); the routes are not. | Any change to anything redeploys everything; merge conflicts; no ownership boundaries. | Route modules extracted along the seams that already exist (§6.2); API + worker as separate deploy units. Full microservices **not** recommended at this scale (§6.1). |
| I2 | Signed-payload builder duplicated client (TS) / server (JS); no contract test. | Silent signature breakage on either side's refactor — every capture rejected (v2 hard-rejects) with no loud failure until agents hit it in the field. | A shared canonical-payload fixture test in CI: client builder output (compiled TS) byte-compared against server builder; plus `verify-v2-capture.mjs` in CI. Blocker-ranked. |
| I3 | API is implicitly versioned (`/v2/`) and the mobile client tolerates old/new key shapes; report contract documented (`ReportContract.md`). No forced-upgrade gate for old apps. | Old clients hit new servers indefinitely; conditional-key signing rule (`index.js:2575-2583`) must be preserved forever without a test asserting it. | Version handshake endpoint + minimum-supported-version gate in the app; contract tests for both old-client and new-client signature shapes. |

### 2.4 Reliability & operability

| # | Current state | Risk | Good enough |
|---|---|---|---|
| R1 | `/health`, `/api/health`, `/api/admin/health/dependencies` exist. Logging = `console.*` + a client-activity file log (`server/logs/client-activity.log`). No error tracking, no metrics, no alerting, no tracing. | Field failures are invisible until an agent complains; no way to answer "how long is Phase 1 taking today?" — which is a named product metric. | Sentry (server + React Native), pino structured logs, and a handful of counters/timings (submission latency stages, queue depth, job duration, external-call failure rates) exposed on an admin stats endpoint. Full metrics stack (Prometheus/Grafana) is *full-production*, not public-test. |
| R2 | Graceful degradation exists (every AI/fingerprint step has a fallback) — genuinely good. Timeouts exist on mobile fetch; server-side external calls have ad-hoc handling. | A hung ACRCloud call inside the mutation queue stalls the store (see P1). | Adapter layer per external service with explicit timeout/retry/circuit budget; **no network awaits inside `mutatePlatformData`** as a code rule (Postgres transactions fix this structurally). |

### 2.5 Security & secrets

| # | Current state | Risk | Good enough |
|---|---|---|---|
| S1 | JWT secrets fall back to hardcoded dev strings (`platformAuth.js:6`, `mobileAuth.js:12`). If Render env lacks `PORTAL_JWT_SECRET`/`MOBILE_JWT_SECRET`, tokens are forgeable with a public string. | Full account takeover, forged submissions. | Fail closed: refuse to boot in production without real secrets. Rotate current ones. Secrets live in Render/Vercel/EAS env stores (they already do locally in gitignored `.env`s — verified). |
| S2 | **`/media` is publicly served with no auth** (`index.js:432`). Raw evidence video of real venues/people behind unguessable-but-shareable UUIDs. | Personal-data leak (UK GDPR incident) — one URL shared and the video is public. Caches/proxies may retain it. | Signed, expiring media URLs (comes free with object storage, §5.4); until then an authenticated media route for the CRM. Blocker for a public test. |
| S3 | No rate limiting anywhere; CORS allows any localhost + any ngrok/cloudflare tunnel origin (`index.js:360-369`); demo users with printable TOTP secrets seeded into every fresh store (`platformStore.js:18-46`); `DEMO_FORCE_SIGNATURE_VERIFIED` flag can fake the signature gate. | Abuse of paid downstream APIs (ACRCloud/Groq/Replicate per submission); demo creds in prod; a mis-set env flag silently voids the custody claim. | express-rate-limit on auth + capture routes; prod config drops tunnel origins, demo seeds and the demo-force flag (boot-time refusal in prod). RBAC as-is (org/admin/mobile roles) is adequate for the pilot. |

### 2.6 Configuration & environments

| # | Current state | Risk | Good enough |
|---|---|---|---|
| C1 | One Render instance is dev-tunnel target, staging and prod at once; friends & family and PPL would share it with development. No staging. No feature-flag mechanism beyond env vars. | A bad deploy during the pilot takes evidence capture down; test data pollutes real evidence. | A staging service (Render) + Neon branch database + an EAS `staging` profile. Env-var flags are fine as the flag mechanism at this scale — the discipline that matters is *every risky change ships dark behind one*. |

### 2.7 Mobile field-readiness

| # | Current state | Risk | Good enough |
|---|---|---|---|
| M1 | Upload = one multipart POST of the whole 18–30 MB file, 180 s timeout, no resume (`api.ts:230-268`). On failure the capture survives only on the error screen for manual retry; leaving the screen or app death loses the pending upload path (video file stays in cache but nothing re-offers it). | Venue basements have 1–2 Mbps up: 25 MB = 2–4 min foreground wait; a timeout at 95% restarts from zero. This is the single biggest field-failure mode **and** the latency goal. | A durable client-side outbox + chunked/resumable background upload (§3 fix F3). |
| M2 | No crash reporting, no `expo-updates` OTA, no forced-upgrade gate (checked `SnitchV1/frontend/package.json`). | Field crashes are invisible; a broken build stays broken until a store review cycle; old clients hit new APIs forever. | Sentry RN + expo-updates + a `/api/mobile/version-gate` check on launch. |
| M3 | Enrollment is self-serve email signup; installs enroll keys silently. Fine for trusted agents. | For a public test, farming is the known deferred risk — see §7-D8. | Keep as-is for F&F + PPL (vetted agents); invite codes exist in the schema if needed. |

### 2.8 Mobile distribution

EAS profiles exist with remote versioning and per-profile backend URLs (`eas.json`) — the
foundation is there. Missing: an actual TestFlight / Play Internal track submission
(`eas submit` config), a release checklist, and the staging profile. Small, mechanical gap.

### 2.9 Data protection & consent (UK — PPL)

| # | Current state | Risk | Good enough for public test |
|---|---|---|---|
| G1 | A consent screen exists (`consent.tsx`) and `consent_version: 'snitchv1-mobile'` is stored per submission. Captures contain venue video/audio (bystanders' faces/voices), precise GPS, BSSIDs, IP hashes — personal data under UK GDPR; Snitch is controller/processor jointly with PPL. | Doing a *public* test in the UK without a lawful-basis analysis, privacy notice, retention schedule and deletion capability is a legal exposure for both parties; PPL will ask. | A lightweight DPIA; a privacy notice in-app; a written retention policy (design doc already sketches one) implemented as an actual deletion job; a data-subject-request path (admin endpoint that hard-deletes a submission + assets + derived rows); a DPA with PPL. **This is process + a small amount of code, but it is a blocker for "public" by definition.** F&F internal testing is fine with the current consent screen. |

### 2.10 Testing & release confidence

Current: `server/scripts/verify-v2-capture.mjs` (real e2e of the v2 path incl. signature —
excellent), `test-source-analysis-regressions.js`, assorted manual `test-*.js` scripts. No CI,
no signed-payload contract test (I2), no load test. Good enough for public test: GitHub
Actions running lint + source regressions + the e2e verify script against a throwaway
`SNITCH_DATA_DIR`/Neon branch on every PR, plus the contract test. Load/soak is
full-production tier — at 5–10 agents the pipeline load is trivial; the risk is upload
concurrency, covered by A2.

### 2.11 Cost & scaling

- **Storage** is the live cost driver: ≈60 MB/capture (raw + WAV + stems + frames). 50 venues
  × 6 weeks × a few captures/day ≈ 50–150 GB. Render disk pricing and fragility make object
  storage (R2: $0.015/GB-mo, zero egress fees) the obvious home — §5.4.
- **Per-capture inference**: one Replicate Demucs run (~$0.02–0.10, minutes), several Groq
  Scout calls (~fractions of a cent), 1–9 ACRCloud lookups. `AUTO_ADVANCED` makes every
  capture a paid Phase 2 — acceptable, but the flag stays the cost knob and the queue gives
  per-day budget caps if needed.
- Self-hosting Demucs GPU is **not** worth it below hundreds of captures/day; keep Replicate
  (or trial Modal) behind the existing `DEMUCS_BACKEND` switch.

### 2.12 Ranking

**Blockers for the first public test**
1. Durable processing queue + worker split (A1, A2) — evidence must survive a restart.
2. Postgres migration of `data.production.*` (P1–P4) — named goal; prerequisite for the queue.
3. Signed-payload contract test + CI (I2, 2.10).
4. Mobile upload durability: outbox + background/resumable upload (M1) — also the latency goal.
5. Media access control (S2) + secrets fail-closed (S1) + basic rate limiting (S3).
6. UK-GDPR pack for a public test (G1).
7. Crash reporting + forced-upgrade gate + OTA (M2); TestFlight/Play internal tracks (2.8).
8. Staging environment (C1).

**Needed for full production (not the public test)**: metrics stack, tracing, multi-region/HA,
formal SLOs, load/soak testing, secrets manager beyond platform env stores, penetration test,
full RBAC audit, automated retention enforcement at scale.

**Deferred (unchanged from `pilot-finish-line.md` §2 — explicitly not scoped in)**:
install-abuse scoring / `device_trust_band`, BSSID Sybil hardening beyond the shipped
2-install rule, IP cross-check, video-timestamp check, native iOS SSID work. Exceptions I
*propose* (not assume) for a public test are in §7-D8.

---

## 3. Deep dive — record → submission latency (§0.1a)

### 3.1 Where the time goes (from code; instrument to confirm)

The path after "recording stops":

| Stage | Code | What happens | Estimated cost |
|---|---|---|---|
| T0 capture-complete | `live-capture.tsx:401-432` | `Promise.all`: end GPS fix, file stat, **SHA-256 of whole file**, server-time ping, radio snapshot | Hash dominates: file read as **base64 string** into JS then digested (`live-capture.tsx:145-159`) — a 30 MB file becomes a 40 MB string on the JS thread; est. 1–4 s + memory spike. Gates entry to the review screen. |
| (user review) | `review-submission.tsx` | 4-step human review | User time — free overlap window, currently unused |
| T1 theatre | `upload-progress.tsx:60-68,129,143,182,186` | Hard-coded `delay()`s: 600+800+600+400+500+800+600 | **4,300 ms of pure cosmetics** — the "Hashing File" and "Signing" steps animate work that already happened or takes ms |
| T2 createSubmission | `api.ts:222` → `index.js:8091` | Metadata POST (JSON, includes full radio bundle) | ~0.2–1 s |
| T3 uploadMedia | `api.ts:230` → `index.js:8214` | **Single multipart POST of 18–30 MB** (live data: median ~23 MB per 20 s capture; no bitrate settings passed to `recordAsync`, `live-capture.tsx:546`) | On venue uplink 1–5 Mbps: **30–240 s**. The dominant real cost. No resume; 180 s timeout can kill it at 95%. |
| T4 finalize | `api.ts:270` → `index.js:8293` | GPS-track hash + ECDSA sign (fast) then server verify — **inside the global store mutation queue** | ~0.3–1 s, worse under write contention |
| T5 Phase 1 poll | `upload-progress.tsx:38-51` | Poll every 2 s, up to **45 s**, until quick-ID terminal | Server side: re-read + re-hash file, ffmpeg WAV extract, ACRCloud, MusicBrainz fallback (has a 1.1 s sleep, `index.js:3734`) → est. 4–15 s typical |

**Perceived wait ≈ 4.3 s theatre + upload (30–240 s on venue networks) + Phase 1 (4–15 s) + 1.4 s trailing delays.**
The agent is captive on one screen for all of it, warned "Do not close the app".

**Instrument first (before/after proof):** add a client-side stage-timing record (T0–T5
timestamps) sent with finalize or as a beacon, and server-side `processing_jobs` timings
(rows already have `started_at`/`finished_at`). One dashboard/endpoint that answers "p50/p95
per stage this week" — this is the named product metric, so it ships in Phase 1 of the roadmap
and stays.

### 3.2 Fixes, ranked by payoff (chain of custody preserved in each)

| # | Fix | Payoff | Custody impact |
|---|---|---|---|
| F1 | **Delete the artificial delays** and make the step UI reflect real events | −4.3 s, zero risk, an afternoon | None |
| F2 | **Free the agent at finalize, not at quick-ID.** Navigate to `evidence-saved` as soon as finalize returns; the screen shows "identifying…" and updates from the existing status endpoint (later: push). The 45 s poll dies. | −4 to −45 s perceived | None — signature already verified at finalize; quick-ID is presentation |
| F3 | **Durable outbox + background/resumable upload.** Persist the pending submission (metadata + file URI + hash + signature inputs) to disk before leaving the review screen; upload via a chunked/resumable protocol (TUS or ranged PUTs) with a foreground-service/background-task retry loop. "Submission accepted" then means *committed locally, hand-off guaranteed* — the agent walks away in **≤3 s** even offline. Server finalize + Phase 1 complete whenever connectivity allows; the app notifies. | Eliminates the whole upload wait from perceived latency; also the M1 field-failure fix | None: hash+signature are computed over the exact bytes at capture; the server verifies the same bytes after the last chunk. Signing time and payload are unchanged. Requires the server to accept chunked upload + a `finalize` that can arrive late (it already can — statuses are already `received→uploaded→stored`). |
| F4 | **Overlap work with user review time.** `createSubmission` (T2) fires when the review screen opens (it needs nothing from review except the note/venue, which can be PATCHed or sent at finalize); signing needs only ids+hash, all known at T0. | −1 to −2 s | None — the signed payload content is identical, only *when* the metadata row is created moves. Venue-commitment binding is unaffected (venue was committed pre-capture). |
| F5 | **Reduce media size at capture time** (see §4) | Upload time scales linearly with bytes: 23 MB → ~9 MB ≈ −60% of T3 wherever F3's background upload still contends with poor signal | See §4 — this is a user decision |
| F6 | **Hash off the JS thread / streaming.** Replace base64-string hashing with a native streaming SHA-256 (e.g. `react-native-quick-crypto` or chunked `expo-crypto` digest during file write). | −1 to −4 s at T0 + removes the memory spike | None — same bytes, same digest |

**Proposed target (for §7-D9):** with F1+F2 only: agent free in *(upload time + ~5 s)*. With
F3: **agent free ≤3 s after tapping submit, regardless of signal**, upload and quick-ID
complete in background. F3 is the real product answer for "agents record inside venues with
poor connectivity" and I recommend it as public-test scope.

---

## 4. Deep dive — media compression feasibility (§0.1c)

**Framing:** the capture is *already* compressed — `expo-camera` records hardware-encoded
H.264/AAC. The question is not "compress vs. raw" but **which encoding policy at capture
time**, and separately, **whether anything re-encodes after capture**. Today `recordAsync`
passes only `maxDuration` (`live-capture.tsx:546`), so the device default (~1080p, ≈10 Mbps)
produces the observed 18–30 MB / 20 s.

### 4.1 Client side

Three options, in order of preference:

1. **Capture-time bitrate/resolution policy (recommended for evaluation).** Set e.g. 720p +
   ~4 Mbps video + AAC 48 kHz 192 kbps audio → ≈9–11 MB per 20 s (−55–65% upload time/storage).
   No re-encode, no battery cost, no delay. **Custody consequence: clean** — the recorded
   file is the one-and-only original; hash and signature commit to it exactly as today. There
   is no "pristine higher-quality copy" because one never existed — this is a capture policy,
   not degradation of an artifact.
2. **Post-capture on-device transcode:** rejected. Adds seconds-to-minutes of CPU/battery,
   and forces the fidelity-vs-custody fork (sign original or sign transcode) for no benefit
   over option 1.
3. **Do nothing** — acceptable if measurements say fidelity needs it.

**Fidelity is the constraint to measure, not assume.** The consumers and their sensitivities:

| Consumer | What it needs | Expected sensitivity |
|---|---|---|
| ACRCloud fingerprint (`resolveSongIdentity`) | audio spectral features | Low above ~128 kbps AAC — fingerprinting is designed for lossy sources; **measure match confidence delta** |
| Demucs stems + re-ID | audio detail | Moderate — stems degrade with low-bitrate audio; keep audio bitrate high even if video drops |
| FFT source classifier (`sourceAnalysis.js`) | spectral envelope up to high bands | Moderate — AAC low-pass could shift band features; **run `test-source-analysis-regressions.js` corpus re-encoded** |
| Peak-frame JPEG + visual analysis + blind signage OCR | frame legibility | 720p usually suffices for signage at capture distance; **measure OCR hit rate** |

**Measurement plan (cheap, uses existing data):** take the 22 live captures, ffmpeg-re-encode
at a matrix of (1080p/720p × 6/4/2 Mbps × audio 256/192/128 kbps), replay each through
Phase 1 + Phase 2 against a throwaway store, and diff: ACRCloud confidence, source class +
confidence, OCR text recall, stem re-ID success. Report the table; you pick the point on the
curve (§7-D7). Offline re-encode is a *proxy* for capture-time encoding (same codec family);
confirm with a handful of real device captures at the chosen settings before rollout.

### 4.2 Server side

- **Never re-encode the signed original.** It is the evidence; asset rows already carry
  `sha256` and the pipeline re-verifies it. Derived artifacts are *additional* assets — the
  system already does this correctly (derived WAV, stems, frames as separate asset rows with
  `asset_derivations` planned in the design doc).
- **Add derived review proxies** (low-bitrate MP4 preview + downsampled audio) so the CRM
  never streams 30 MB originals — cheaper egress, faster analyst review. Additive change.
- **Lifecycle tiering** (cold originals → infrequent-access tier after case closure) is
  full-production scope, but the object-storage layout (§5.4) should name it now.

**Recommendation for §7-D7:** run the measurement matrix; if fidelity deltas are negligible
(expected at 720p/4 Mbps with ≥192 kbps audio), adopt the capture-time policy — the signed
original remains the sole original by construction. No server-side re-encoding of originals
under any option; review proxies yes.

---

## 5. Deep dive — the data layer (§0.1b)

### 5.1 The current store, honestly

`platform-db.json` + `platformStore.js`: whole-file read-mutate-write behind one serialized
promise queue; atomic tmp-rename with a single same-disk `.bak`; corrupt-quarantine and
re-seed recovery; blobs on the filesystem indexed by asset rows; public static serving.
Production risks, concretely: zero concurrency (P1), O(file-size) cost per write (every poll-
era mutation rewrites everything), no indexes (every lookup is a linear scan per request —
`readPlatformData` parses 1 MB JSON per API call), no referential integrity (P4), backup
inadequacy for evidence (P2), and awaits-inside-mutation stalls (P1). It was the right pilot
choice and it is disqualifying for a public field test.

### 5.2 One authoritative schema (reconciling the three views)

**Authority: `server/productionSchema.js` for row shapes, `server/production-db-design.md`
for the tables it doesn't yet implement.** Rationale: `productionSchema.js` is what 22 real
submissions and 15 real reports already conform to, it deliberately mirrors the design doc
1:1 in snake_case, and it has grown load-bearing extensions the doc lacks (gps_track +
analysis, capture_context, context reconciliation / `space_class`, resolution objects,
`license_verdict`, `crm_readiness`, `ai_review_brief`, `audio_deconstruction`,
`frame_asset_ids`, `case_grouping_key`). The mapping:

| View | Disposition |
|---|---|
| `productionSchema.js` (8 tables, live) | **Becomes the Postgres DDL** — columns as declared; typed columns stay typed, annotated-jsonb stays JSONB |
| `production-db-design.md` (~30 tables) | **Adopted as the target library**: tables beyond the live 8 (case_ledger, case_reports, evidence_signal_scores, license_status, merchant_master, catalog_tracks, reward_ledger, contributors, org tables, client-activity tables) are created **when the feature that writes them migrates**, not up front. Amend the doc's `reports` to include the extension columns above. |
| `server/schema.js` (evidenceSubmissions/cases/caseEvents…) | **Retired.** 0 live rows; only a dormant import/CRM read path uses it. `caseEvents`'s append-only-timeline idea survives as the design doc's `case_stage_events` + a new `submission_events` audit table; `venueIdentifiers`'s admin approval gate survives as a `status` column on `venue_fingerprints`. Delete after the dormant read path is ported or dropped. |
| Legacy top-level collections (`submissions`, `anonymousInstalls`, …) | Live path no longer writes capture rows to them; `mobileUsers` (auth), `caseLedger`/`rewardLedger`/`contributors` (rewards), seeds remain until their route families migrate (roadmap Phase 2b). |

### 5.3 Concrete DDL (core, first migration)

```sql
CREATE EXTENSION IF NOT EXISTS postgis;

CREATE TABLE mobile_users (
  id            text PRIMARY KEY,
  email         citext UNIQUE,
  display_name  text,
  referral_code text,
  trust_tier    text NOT NULL DEFAULT 'new',
  status        text NOT NULL DEFAULT 'active',
  restrictions  jsonb NOT NULL DEFAULT '[]',
  submission_count int NOT NULL DEFAULT 0,
  confirmed_count  int NOT NULL DEFAULT 0,
  total_rewards_inr numeric NOT NULL DEFAULT 0,
  password_hash text, password_salt text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE device_installs (
  id uuid PRIMARY KEY,
  install_id text UNIQUE NOT NULL,
  mobile_user_id text REFERENCES mobile_users(id),
  contributor_id text,
  public_key text, device_key_id text,
  device_profile_hash text, user_agent_hash text, ip_hash text,
  device_traits jsonb NOT NULL DEFAULT '{}',
  device_model text, os_version text, app_version text,
  capture_mode text NOT NULL DEFAULT 'mobile_pilot',
  submission_count int NOT NULL DEFAULT 0,
  abuse_score int NOT NULL DEFAULT 0,
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE capture_sessions (
  id text PRIMARY KEY,
  install_id text NOT NULL,
  mobile_user_id text REFERENCES mobile_users(id),
  session_nonce text UNIQUE,
  issued_server_time timestamptz, start_server_time timestamptz, end_server_time timestamptz,
  local_start_time text,
  measured_start_offset_ms int, measured_end_offset_ms int,
  geolocation_start geography(Point,4326), geolocation_end geography(Point,4326),
  geolocation_start_raw jsonb, geolocation_end_raw jsonb,
  device_snapshot jsonb,
  status text NOT NULL DEFAULT 'stored',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE assets (
  id uuid PRIMARY KEY,
  kind text NOT NULL,
  storage_provider text NOT NULL DEFAULT 'local',
  bucket text, object_key text NOT NULL,
  public_url text, file_name text, mime_type text,
  size_bytes bigint, sha256 text,
  metadata jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE venues (
  id uuid PRIMARY KEY,
  place_provider text, place_provider_id text, fallback_key text,
  name text, address text, city text,
  location geography(Point,4326),
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX venues_provider_idx ON venues(place_provider_id) WHERE place_provider_id IS NOT NULL;
CREATE INDEX venues_location_gix ON venues USING gist(location);

CREATE TABLE submissions (
  id uuid PRIMARY KEY,
  reference text UNIQUE NOT NULL,
  capture_session_id text REFERENCES capture_sessions(id),
  install_id text, mobile_user_id text REFERENCES mobile_users(id),
  raw_video_asset_id uuid REFERENCES assets(id),
  derived_audio_asset_id uuid REFERENCES assets(id),
  media_sha256 text, duration_seconds numeric,
  mime_type text, file_name text, file_size bigint,
  consent_version text NOT NULL DEFAULT 'snitchv1-mobile',
  status text NOT NULL DEFAULT 'received',
  upload_token_hash text,
  has_valid_signature boolean NOT NULL DEFAULT false,
  signature_status text NOT NULL DEFAULT 'unsigned_or_unverified',
  payload_signature boolean NOT NULL DEFAULT false,
  signature_verified_at timestamptz,
  geolocation_start geography(Point,4326), geolocation_end geography(Point,4326),
  geolocation_start_raw jsonb, geolocation_end_raw jsonb,
  gps_track jsonb, gps_track_analysis jsonb,
  gps_track_signed boolean, gps_track_signed_supported boolean,
  venue_committed boolean, venue_committed_supported boolean,
  radio_context jsonb, selected_venue_context jsonb,
  capture_context jsonb, audio_level_envelope jsonb,
  integrity_flag text,
  report_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX submissions_status_idx  ON submissions(status, created_at DESC);
CREATE INDEX submissions_install_idx ON submissions(install_id, created_at DESC);
CREATE INDEX submissions_user_idx    ON submissions(mobile_user_id, created_at DESC);

CREATE TABLE reports (
  id uuid PRIMARY KEY,
  reference text UNIQUE NOT NULL,
  submission_id uuid NOT NULL REFERENCES submissions(id),
  venue_id uuid REFERENCES venues(id), place_provider_id text,
  matched_track_id text, matched_track_confidence numeric NOT NULL DEFAULT 0,
  isrc text, upc text, musicbrainz_id text,
  rights_owner_org_id text, rights_type text,
  title text, artist text, label text, rights_org text,
  forensic_summary text,
  device_trust_band text NOT NULL DEFAULT 'unscored',
  analyst_status text NOT NULL DEFAULT 'unreviewed',
  analyst_stage text,
  export_status text NOT NULL DEFAULT 'not_exported',
  processing_stage text NOT NULL DEFAULT 'quick_id',
  source_analysis jsonb, visual_analysis jsonb,
  application_assessment jsonb, license_assessment jsonb,
  space_class text NOT NULL DEFAULT 'NEEDS_REVIEW',
  context_reconciliation jsonb, venue_resolution_review jsonb,
  merchant_master_id text,
  matched_track_resolution jsonb NOT NULL,
  venue_resolution jsonb NOT NULL,
  rights_owner_resolution jsonb NOT NULL,
  merchant_resolution jsonb NOT NULL,
  license_verdict jsonb NOT NULL,
  case_grouping_key text,
  crm_readiness jsonb,
  ai_review_brief jsonb, audio_deconstruction jsonb,
  frame_asset_ids uuid[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reports_submission_idx ON reports(submission_id);
CREATE INDEX reports_venue_idx      ON reports(venue_id, created_at DESC);
CREATE INDEX reports_analyst_idx    ON reports(analyst_status, created_at DESC);
CREATE INDEX reports_grouping_idx   ON reports(case_grouping_key);

CREATE TABLE processing_jobs (
  id uuid PRIMARY KEY,
  submission_id uuid REFERENCES submissions(id),
  report_id uuid REFERENCES reports(id), case_id text,
  job_type text NOT NULL, provider text NOT NULL DEFAULT 'internal',
  status text NOT NULL DEFAULT 'pending',
  attempt int NOT NULL DEFAULT 1,
  input_asset_id uuid, output_asset_ids uuid[] NOT NULL DEFAULT '{}',
  request_payload jsonb, response_payload jsonb, error_message text,
  started_at timestamptz, finished_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_status_idx ON processing_jobs(status, job_type, created_at);

-- Append-only audit of submission/report lifecycle (custody trail).
CREATE TABLE submission_events (
  id bigserial PRIMARY KEY,
  submission_id uuid NOT NULL,
  event_type text NOT NULL,          -- created|uploaded|finalized|signature_verified|phase1_done|phase2_done|status_change|deleted…
  actor_type text NOT NULL DEFAULT 'system',
  actor_id text,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX submission_events_idx ON submission_events(submission_id, created_at);
```

JSONB boundary rule (same as today's annotations): anything the AI/classifier/telemetry work
still churns stays JSONB; anything routing/sorting/filtering reads is a typed column
(`space_class`, `processing_stage`, `analyst_status` already follow this). PostGIS columns are
populated from the existing `{lat,lng}` JSON on backfill; raw JSON copies are retained
(`*_raw`) exactly as the schema already does.

### 5.4 Object storage layout & access model

- Provider: S3-compatible (recommend **Cloudflare R2** — zero egress fees matter because the
  CRM streams evidence; S3 fine too). Bucket `snitch-evidence-{env}`.
- Keys mirror today's `relativePath` exactly: `<kind>/<assetId>.<ext>` — the asset row's
  `object_key` column already holds this string, so migration is a copy + `storage_provider`
  flip from `'local'` to `'r2'`, no key rewriting.
- Originals: object-lock/versioning on (immutability supports custody); lifecycle rule for
  cold tiering later. Derived proxies in the same bucket under their kinds.
- **Access: no public bucket.** The API issues short-lived signed GET URLs
  (`buildAssetUrl` becomes a presigner); the public `/media` static mount is removed (fixes
  S2). Mobile/CRM already fetch URLs from API responses, so this is transparent to clients.

### 5.5 Non-destructive migration strategy

The seam is already in place: **`productionStore.js` is the only module that touches
`data.production.*`** (its header says exactly this). The plan honors the already-provisioned
`SNITCH_STORE_DRIVER` env var:

1. **Implement a `pg` driver** for the productionStore function surface (insert/upsert/find/
   update per table). Writes that today happen inside one `mutatePlatformData` become one
   Postgres transaction. `SNITCH_STORE_DRIVER=json|pg|dual`.
2. **Backfill**: script exports `data.production.*` → inserts into Neon (22 submissions,
   15 reports, 46 jobs, installs/sessions/users/venues/assets). Trivial volume; re-runnable
   (idempotent upserts by id).
3. **Dual-write window** (`dual`): primary read/write JSON as today, mirror writes to
   Postgres; a parity script diffs row counts + per-row canonical JSON nightly.
4. **Cutover** (`pg`): reads and writes go to Postgres; JSON store stays mounted read-only as
   the fallback. Flip back = env change, no data loss (dual-write kept both current).
5. **Retire**: after the pilot proves parity, stop mounting the JSON store for production
   tables; keep the export script as the emergency dump. Legacy/reward/auth collections
   migrate in a later phase (each route family moves behind the same driver switch).

**DB choice — confirm Neon Postgres + raw `pg` (§7-D4): yes.** Neon fits: serverless pricing
at pilot scale, PITR, branch databases (instant staging with prod-shaped data), PostGIS
supported. Raw `pg` (no ORM) matches the existing hand-rolled store functions and keeps the
seam thin; add `node-pg-migrate` for schema versioning and `pg-boss` for the queue **in the
same database** — one fewer moving part, and queue jobs join store writes in one transaction
(enqueue-with-commit fixes A1's lost-work race structurally).

**Data ownership once split (§6):** API service owns writes to identity/capture tables
(mobile_users, device_installs, capture_sessions, submissions, assets) and analyst fields on
reports; the pipeline worker owns reports' analysis fields, processing_jobs and derived
assets; both share the one Neon DB — separate *write ownership*, not separate databases.
Transactional boundaries: capture-create, upload-attach, finalize+enqueue, per-phase report
enrichment — each maps to what is today one `mutatePlatformData` call.

---

## 6. Target architecture (§0.2)

### 6.1 Granularity recommendation

**A modular monolith with one extracted worker — 4 deploy units.** I went looking for service
seams in `index.js` and the honest finding is: the coupling is one shared store and in-process
function calls between route families and the pipeline. At 5–50 agents there is no independent
*scaling* need except one — the heavy pipeline must not share a process with capture ingest
(A2). That is the only split that pays for itself now. Everything else gets independent
deployability *cheaper* through: module boundaries inside one service, versioned contracts,
feature flags, and separately-deployed frontends (which are already separate).

Rejected alternative (straw-manned deliberately): capture-service / venue-service /
identity-service / rights-service microservices. Cost: N deploys, N health surfaces, inter-
service auth, distributed transactions over what is today one atomic mutation — for zero
scaling benefit at this size. Revisit only if capture volume or team size grows an order of
magnitude.

### 6.2 Components

| # | Component | Responsibility | Owned data | Public contract | External deps | Deploy unit |
|---|---|---|---|---|---|---|
| 1 | **snitch-api** (Node/Express) | Mobile auth + capture protocol (v2), signed-URL media access, CRM/portal/admin APIs, version gate | identity/capture tables; analyst fields on reports | `/api/mobile/v2/*` (mobile), `/api/authority-prototype/*` + `/api/portal/*` (CRM, per `ReportContract.md`), `/api/admin/*` | Neon, R2, Foursquare/Google Places | Render web service |
| 2 | **snitch-worker** (same repo, own process) | Phase 1 + Phase 2 pipeline via pg-boss; ffmpeg; adapters for ACRCloud/Demucs/Groq | reports' analysis fields, processing_jobs, derived assets | queue job schemas (versioned payloads), `processing_jobs` rows as status surface | ACRCloud, Replicate/local Demucs, Groq, MusicBrainz | Render background worker |
| 3 | **CRM frontend** (canonical per §7-D5) | analyst review UI | none (API client) | consumes #1's CRM contract | — | Vercel |
| 4 | **Snitch mobile** (Expo) | capture, signing, outbox/background upload | on-device outbox + SecureStore keys | consumes `/api/mobile/v2/*`; **shared signing contract** | — | EAS → TestFlight/Play internal + expo-updates OTA |

Cross-cutting: **`packages/contract`** — one source of truth for the canonical signed-payload
builder (plain TS compiled for both the RN app and Node), the finalize/status API types, and
golden fixtures. CI runs: (a) fixture test — TS builder output byte-equals server builder
output for both old-client and new-client key shapes; (b) `verify-v2-capture.mjs` e2e against
a scratch server. This is the landmine guard.

The Python/Demucs Flask backend stays a dev-local adapter target behind `DEMUCS_BACKEND`;
production uses Replicate. It is not a deploy unit of ours.

### 6.3 Component diagram

```
 Mobile (Expo, EAS/OTA)          CRM (Vercel)
   │  /api/mobile/v2/*             │  /api/portal|authority/*
   │  (signed captures,            │
   │   chunked upload)             │
   ▼                               ▼
 ┌──────────────── snitch-api (Render) ────────────────┐
 │ auth │ capture v2 │ media presign │ CRM/admin APIs  │
 └──┬───────────────┬───────────────────────┬──────────┘
    │ SQL           │ enqueue (pg-boss)     │ presigned GET/PUT
    ▼               ▼                       ▼
 ┌───── Neon Postgres ─────┐         ┌── R2 object storage ──┐
 │ tables + queue + audit  │         │ originals + derived   │
 └───────────▲─────────────┘         └───────────▲───────────┘
             │ dequeue / write results           │ read media / write stems,frames
 ┌───────────┴──────── snitch-worker (Render) ───┴───────────┐
 │ Phase1 quick-ID │ Phase2 full pipeline │ retries/DLQ      │
 └── ACRCloud ── Replicate(Demucs) ── Groq ── MusicBrainz ───┘
```

### 6.4 Capture → report sequence (target)

```
Mobile                    api                     Neon/R2                worker
  │ createSubmission ───────▶ INSERT submission ────▶│
  │ (during review screen)   ◀─ id, upload grant     │
  │ chunked upload ─────────▶ stream → R2 (or PUT to presigned URL)
  │ finalize(sig,hash) ─────▶ verify ECDSA+nonce; UPDATE; enqueue quick_id ─▶ (tx commit)
  │ ◀─ accepted (agent FREE) │                       │◀── dequeue quick_id ──│
  │                          │                       │ ffmpeg→ACRCloud→report│
  │ status/push ◀────────────│◀──────────────────────│ enqueue advanced ─────│
  │                          │                       │ Demucs→frames→Groq→   │
  │                          │                       │ enrich report (full)  │
```

Strangler-fig order: contracts+CI first, then store driver (JSON→pg behind flag), then queue
(worker still in-process → separate process), then storage (local→R2 behind
`storage_provider`), then route-module extraction. The live mobile path keeps working at
every step because each seam already exists in code (`productionStore`, `queueQuickIdentify`,
`saveAsset`, `buildAssetUrl`).

---

## 7. Decisions to force — **ALL APPROVED as recommended, 2026-07-06**

**D1 — What is a "case"?**
Production is flat: 1 submission → 1 report, `case_grouping_key = submission_id`.
*Recommendation:* keep **single-report cases** for the public test, and ship corroboration as
a **query-level view** (group reports by `venue_id` + `matched_track_id`/`isrc` + time window
— the indexes in §5.3 support it) rather than a new entity. The design doc's
`case_ledger`/`case_reports` schema is the ready-made landing zone if/when you promote
clustering to a real entity; deciding that now would block the critical path on a CRM data-
model rebuild. Trade-off: analysts see "3 reports at Bean Theory" as a grouped list, not a
managed case object with its own stage.

**D2 — FK resolution boundary** (`matched_track_id`, `rights_owner_org_id`, `venue_id`,
`merchant_master_id`).
*Recommendation:* pipeline resolves `matched_track_id` (already live via ACRCloud
ISRC/MusicBrainz) and `venue_id` (already upserted; small fix to stamp it on the report row);
analyst resolves `rights_owner_org_id` and `merchant_master_id` at review time via the
existing resolve-field endpoints — these need the partner's catalog/registry, which the
pipeline doesn't have. The resolution objects on the report make either owner explicit.

**D3 — Service granularity.**
*Recommendation:* modular monolith + extracted pipeline worker (4 deploy units), per §6.1.

**D4 — Database.**
*Recommendation:* confirm **Neon Postgres + raw `pg`**, plus `node-pg-migrate` (migrations)
and `pg-boss` (queue, same DB), PostGIS enabled. No ORM.

**D5 — Canonical CRM.** The evidence conflicts: `pilot-finish-line.md` (2026-06-21) names
`Snitch-CRM-` as the retrofitted pilot CRM (its retrofit is present but **uncommitted**; last
commit April 17), while `Snitch-CRM-1` is the actively developed one (commits through
July 2, has `BACKEND-API-CONTRACT.md` against the Render prod URL and a `vercel.json`). Both
consume the same `/api/authority-prototype` contract.
*Recommendation:* **`Snitch-CRM-1` as canonical**, fold anything unique from the `Snitch-CRM-`
retrofit into it, retire `Snitch-CRM-` and keep `Snitch-Audio` as an internal tool. But this
is your call — you know which one you've been living in.

**D6 — Hosting/deploy targets.**
*Recommendation:* keep what exists — Render (api + new worker + staging copies), Neon (DB,
branch for staging), Vercel (CRM), Replicate (Demucs), R2 (new, object storage), EAS
(mobile). Consolidation to another platform is possible later; changing hosts now adds risk
with no capability gain.

**D7 — Media compression policy.**
*Recommendation:* run the §4 measurement matrix on the 22 live captures, then (expected
outcome) adopt a **capture-time policy of 720p / ~4 Mbps video / 192 kbps AAC** — the signed
original remains the only original (no pristine-copy fork). Server never re-encodes
originals; adds derived review proxies. You see the fidelity numbers before anything flips.

**D8 — Scope changes from the deferred list (public test only).** I propose pulling in
exactly two, both cheap, and keeping the rest deferred:
1. **GPS-to-venue distance signal, soft-flag only** (`public-pilot.md` item 8): the tiered
   design is already written; public-test agents include friends & family whose captures
   deserve the same sanity flag PPL will ask about. ~1–2 days now; retrofitting later means
   re-triaging old captures.
2. **Rate limiting on auth + capture endpoints** (S3): public app + paid downstream APIs.
   Hours, not days.
Install-abuse scoring, BSSID hardening beyond the shipped 2-install rule, IP cross-check and
video-timestamp check stay **deferred** as designed.

**D9 — Latency target.** Pick one:
(a) *Foreground-fast*: F1+F2+F4 (+F5 if D7 approves) — agent free at "upload done + ~2 s";
honest but still network-bound; smallest mobile change.
(b) **Background hand-off (recommended)**: additionally F3 (outbox + resumable background
upload) — agent free **≤3 s after submit regardless of signal**; this is also the offline
field-readiness fix. Costs the largest single mobile work item of the plan.

**D10 — UK-GDPR depth for the public test.** Minimum viable pack per §2.9 (privacy notice,
DPIA-lite, retention policy + deletion endpoint, DPA with PPL) — confirm this level, or tell
me if PPL's own compliance team will drive requirements (in which case we implement to their
spec instead of guessing).

---

## 8. Migration roadmap (§0.3) — after §7 sign-off

Each phase leaves the system shippable, is independently verifiable, preserves custody, and
names its rollback. Critical path to the public test: **1 → 2 → 3 → 4 → 5**; 6 runs parallel
from Phase 3; 7 is the gate.

**Phase 1 — Truth, guardrails, and free latency wins** *(days)* — **SHIPPED 2026-07-06**
Contract package + signing fixture test + CI (lint, source regressions, `verify-v2-capture`);
Sentry on server + mobile; stage-timing instrumentation (the latency baseline — captured
before anything else changes); mobile F1 (delete artificial delays) + F2 (free agent at
finalize). Secrets fail-closed in prod (S1) + rotate. **Plus the key-rebind fix (§10.2,
IDV-1): device signing keys become write-once with an explicit rotation flow — the current
silent overwrite is a live signature-forgery vector and does not wait for the identity
phase.**
*Verify:* CI green; a real capture round-trips; latency dashboard shows baseline vs. F1/F2.
*Rollback:* all additive; mobile changes are OTA-revertible once expo-updates lands (interim: EAS build rollback).

> **Phase 1 status (2026-07-06):** shipped and verified —
> • Signing contract extracted into paired modules (`server/signedPayloadContract.js` +
>   `SnitchV1/frontend/src/services/signedPayloadContract.js`) with
>   `server/test-signed-payload-contract.mjs` (10 checks incl. old-client shapes + real
>   ECDSA round trips) — all green.
> • IDV-1 fixed: write-once keys + pending-rotation flow + `device_keys` /
>   `identity_events` production tables + admin approve/history endpoints; proven by
>   `server/scripts/verify-key-rotation.mjs` (12 checks green).
> • Mobile F1 (4.3 s of artificial delays deleted) + F2 (agent freed at finalize;
>   `evidence-saved` polls quick-ID asynchronously) + stage timings
>   (`client_timings` sanitized + persisted; `[latency]` log line per capture).
> • Boot guards: production refuses missing JWT secrets and
>   `DEMO_FORCE_SIGNATURE_VERIFIED` (verified by booting).
> • CI at `.github/workflows/ci.yml`: contract test, both e2e suites against a scratch
>   server, boot-guard tests. `verify-v2-capture.mjs` re-run green after all changes.
> • Remaining Phase 1 items: Sentry DSNs (needs account credentials — user action),
>   secret rotation on Render (user action), on-device latency baseline numbers (needs a
>   real device build; instrumentation is in place).

**Phase 2 — Postgres (the data layer)** *(1–2 weeks)*
§5.3 DDL via node-pg-migrate on Neon; `pg` driver behind `SNITCH_STORE_DRIVER`; backfill;
dual-write + parity; cutover; JSON demoted to fallback. 2b (after soak): migrate auth/rewards/
legacy collections the same way.
*Verify:* parity script clean over the dual-write window; e2e verify runs against `pg` mode.
*Rollback:* env flip to `json` (dual-write kept it current).

> **Phase 2 status (2026-07-06): schema + backfill slice SHIPPED against a real Neon
> instance the user provisioned; dual-write wiring NOT yet done** — the live route path
> still reads/writes JSON only; `SNITCH_STORE_DRIVER` stays `json` by default.
> • `server/db.js` — the one module that opens a pg connection (pool + transaction
>   helper), gated by `SNITCH_STORE_DRIVER` (`json` / `pg` / `dual`) and `DATABASE_URL`.
> • `server/migrations/001_core_and_identity.sql` — §5.3 core DDL + §10.3 identity DDL in
>   one migration (device_keys/identity_events/user_sims/enrollment_invites landed now
>   rather than later, since IDV-1 already needs device_keys and the columns are cheap).
>   **Deviation from the plan:** all id/FK columns are `text`, not `uuid` — real data has
>   prefixed ids (`mobile_<uuid>`) that a uniform uuid typing would reject.
>   **Deviation from the plan:** a small custom migration runner
>   (`server/scripts/migrate.mjs`, tracked via a `schema_migrations` table) replaces
>   node-pg-migrate — same versioning guarantee, no extra framework surface. Applied
>   clean to Neon (PostgreSQL 18.4, PostGIS + citext extensions); CI also applies it
>   from scratch against a throwaway `postgis/postgis:16` container (not locally
>   re-verified — no Docker in this environment — but the SQL is already proven against
>   the real Neon instance, the stronger check).
> • `server/scripts/backfill-postgres.mjs` — non-destructive, idempotent (upsert-by-id)
>   backfill of `data.production.*` into Postgres. **Run against the live pilot store,
>   full parity on all 8 tables** (22 submissions, 15 reports, 46 jobs, etc. — json count
>   == pg count everywhere). PostGIS geography and JSONB spot-checked against real rows
>   (nearest-venue query returns correct real venues at correct real distances; matched-
>   track resolution objects intact).
> • **Two real referential-integrity gaps surfaced and reconciled, not backfilled
>   over**: (1) 1 mobile_user referenced by 2 device_installs existed only in the legacy
>   `mobileUsers` collection, never mirrored to `production.mobile_users`; (2) 60 assets
>   (derived-audio/video-frame) referenced by submissions/reports/jobs existed only in
>   the legacy `data.assets` collection (written by the pipeline's `saveAsset()` path),
>   never mirrored to `production.assets` (only raw-video goes there today, via the v2
>   upload endpoint — this is the exact asset-store duplication `DATA-MODEL.md` names).
>   The backfill recovers both from their legacy source before inserting, and would fail
>   loudly — not silently drop the row — on a reference that resolved nowhere at all;
>   none did. **This confirms the DATA-MODEL.md duplicate-store problem with real
>   numbers; the pipeline's legacy `saveAsset()` write path is unchanged and worth
>   retiring directly in a later slice** so new captures stop needing this reconciliation.
> **Phase 2 dual-write + cutover slice — SHIPPED 2026-07-06 (same day, second slice).**
> The write path is now wired through to Postgres and cut over locally:
> • **Mechanism:** a diff-based mirror (`server/pgMirror.js`) hooked into
>   `mutatePlatformData()` (`platformStore.js`) — snapshot production tables before the
>   mutator, diff after, flush changed rows as idempotent upserts-by-pk in FK order,
>   one pg transaction per mutation. Diffing (not per-function instrumentation) was
>   chosen deliberately: several handlers mutate production rows directly on the draft
>   (finalize, upload, quick-ID status flips), which write-point capture would miss.
>   Column mapping lives once in `server/pgProductionSpec.js`, shared by the mirror, the
>   backfill, and the parity/restore script so they cannot drift.
> • **Mode semantics** (`SNITCH_STORE_DRIVER`): `dual` = JSON primary, pg flush
>   best-effort (failures logged + counted on `/health.store.pg_mirror`, request
>   succeeds); `pg` = **Postgres is the system of record** — pg commits BEFORE the JSON
>   write, a pg failure fails the request (fail closed), and boot refuses if Neon is
>   unreachable/unmigrated. The JSON file remains fully written in every mode: in `pg`
>   mode it is demoted to the read model + rollback fallback (rollback = env flip).
> • **Read paths are NOT yet migrated** — all reads still come from the JSON store,
>   which stays in lockstep because every write flows through the same mutation. That is
>   the honest scope of this cutover: Postgres owns write durability; route-by-route
>   read migration is Phase 2b/3 work.
> • **Verified** (isolated `snitch_e2e` schema on the real Neon, then real config):
>   dual-mode e2e (capture + key-rotation suites) with **0 failed flushes** and the full
>   identity ledger (key_enrolled ×2, rotation_requested, rotation_approved) present in
>   pg; row-level parity (`scripts/pg-parity.mjs`) clean on both the e2e pair and the
>   real store (273 rows column-for-column); **restore drill** (pg → fresh JSON via
>   `pg-parity.mjs --restore`, restored file re-verified against pg) — the DR path that
>   makes "system of record" real; pg-mode e2e green; chaos test (poisoned table under a
>   live pg-mode server) → request 500s, process survives, JSON not written (pg-first
>   ordering held); boot refusal on unreachable DB in pg mode; dual mode with a dead DB
>   keeps serving captures on JSON with failures counted; json-mode regression green.
>   CI now runs migrate + dual-mode e2e + parity + the restore drill against a throwaway
>   postgis container.
> • **Three real bugs found by this verification and fixed:** (1) the install/session
>   endpoints wrote rows FK-referencing a production user that only `createSubmission`
>   ever mirrored — mirror flushes FK-failed until `mirrorMobileUser` was added to both;
>   (2) an async route throw (e.g. a fail-closed pg error) **crashed the whole process**
>   under Express 4 — the capture-path handlers are now wrapped (`asyncRoute`) so a
>   storage failure is a 500 for one request, never a server death; (3) first-time key
>   enrollment bypassed the `key_enrolled` identity event because the install upsert
>   bound the key before the ledger saw it — key binding is now owned solely by
>   `recordDeviceKeyEnrollment`.
> • **Cutover state:** local `server/.env` runs `SNITCH_STORE_DRIVER=pg` and the local
>   dev server (was running 5-day-old code on :3001) was restarted onto the new code —
>   verified live in pg mode. **Render is NOT cut over yet** and must not jump straight
>   to `pg`: its disk has its own platform-db.json (not the laptop copy). Rollout steps
>   are written into `server/.env.deploy.local`: deploy with `dual` → backfill + parity
>   ON Render's data → soak watching `failedFlushes` → flip to `pg`.
> • **Still open for later slices:** read-path migration to pg; nightly parity as a
>   scheduled job; retiring the legacy `saveAsset()` write path so derived assets land
>   in `production.assets` directly; mirroring deletes (arrives with the Phase 6 GDPR
>   erasure flow).

> **Phase 3 status (2026-07-07): SHIPPED and verified.**
> • **Queue:** pg-boss v12 on the same Neon DB (own `pgboss` schema;
>   `server/jobQueue.js`). Queues `quick-id` / `advanced-processing` with policy
>   `stately` + `singletonKey = submissionId` — at most one queued + one active job per
>   submission per queue, which both dedupes reconciler re-enqueues and prevents
>   cross-process double-processing. Retries with exponential backoff (quick-id 3×,
>   advanced 2× — advanced is the paid Demucs/Groq path, deliberately conservative);
>   exhausted jobs land in per-queue **dead-letter queues**, visible with queue depths on
>   `GET /api/admin/v2/pipeline` and `/health.pipeline`.
> • **The Phase 1 → Phase 2 chain is now durable**: `runQuickIdJob` enqueues the advanced
>   job in Postgres, replacing the in-memory `.then()` chain a restart used to drop.
> • **Deviation from the plan:** enqueue is *after* store-commit + a reconciler, not
>   "enqueue-in-transaction" — a literal shared transaction is impossible while the JSON
>   file is still the primary store in dual mode. The reconciler (boot + every 5 min,
>   `POST /api/admin/v2/pipeline/reconcile` manually) re-enqueues anything stranded in a
>   transient status past its threshold, closing the commit-then-crash window. It
>   replaces the manual batch endpoint as recovery (the endpoint remains for ops).
> • **Worker split:** `server/worker.js` (`npm run worker`) is the second deploy unit.
>   `PIPELINE_WORKER=embedded` (default) keeps single-service deploys processing;
>   `off` on the web + a separate worker gives the real split. `PIPELINE_MODE=inline`
>   is the rollback flag (legacy in-process behavior, still the default without
>   `DATABASE_URL`, so CI's json-mode path is unchanged).
> • **Multer off memory storage:** video uploads stream to disk temp files and are
>   renamed into the asset store (`saveAssetFromFile`) — 20–30 MB captures no longer sit
>   in the API heap per concurrent upload (gap A2).
> • **Verified** (isolated `snitch_e2e`/`pgboss_e2e` schemas on the real Neon):
>   inline-mode regression green (both e2e suites); queue-mode capture e2e green;
>   **kill -9 between finalize and processing → job survived in Postgres and processed
>   to terminal state on restart with zero manual intervention**; hash-matching capture
>   exercised the full durable chain (quick-id → advanced ×2 attempts with backoff →
>   dead-letter, admin endpoint showing DLQ=1); **reconciler drill** — stranded
>   submission with its queue jobs deleted was re-enqueued by the boot sweep and
>   processed; **split-worker drill** — web with worker off + separate `worker.js`
>   consumed and processed the capture (web logged zero processing lines), SIGTERM
>   drained gracefully. Real local server restarted onto Phase 3: pg store + queue mode,
>   reconciler scanned all 22 real submissions, correctly requeued 0 (15 `ready`,
>   7 abandoned `received` — ignored by design; checked *before* restarting so no
>   surprise paid runs). CI dual-write job now runs queue mode with a drain-wait +
>   quiesced parity.
> • **Still open for later:** enqueue-in-same-transaction once reads/writes are fully on
>   Postgres (Phase 2b); a DLQ redrive admin action (today: fix cause, then
>   `POST /api/admin/v2/submissions/:id/reprocess`); Render worker service creation
>   (config documented in `.env.deploy.local`).

**Phase 3 — Durable pipeline + worker split** *(1 week)*
pg-boss; enqueue-in-transaction at finalize; Phase 1/Phase 2 as idempotent jobs (keyed
submission+stage) with retries + DLQ; startup reconciler replaces the manual batch endpoint;
worker becomes a separate Render service; multer → disk storage; admin queue-visibility
endpoint.
*Verify:* kill -9 the worker mid-Demucs → job retries and completes; restart during a capture
storm loses nothing.
*Rollback:* `PIPELINE_MODE=inline` flag keeps the old in-process path callable for one release.

**Phase 4 — Object storage + media access control** *(2–4 days)*
R2 bucket; `saveAsset` writes R2 behind `STORAGE_DRIVER`; copy existing 1.3 GB (keys
unchanged); presigned GET replaces public `/media`; originals bucket versioned.
*Verify:* hash-check every migrated object against asset `sha256`; CRM + mobile playback work;
unauthenticated `/media` returns 404.
*Rollback:* flip `STORAGE_DRIVER=local`; files were copied, not moved.

**Phase 5 — Mobile field-readiness + distribution** *(1–2 weeks, parallel with 3–4 after 2)*
Per D9: outbox + chunked resumable background upload (server endpoint in api); F4 overlap; F6
native hashing; capture-bitrate policy per D7 measurements; expo-updates + forced-upgrade
gate; TestFlight + Play internal tracks; staging EAS profile.
*Verify:* airplane-mode capture → walk away → auto-uploads later with valid signature;
before/after latency report (the DoD metric).
*Rollback:* OTA revert; server chunk endpoint is additive alongside the single-POST path.

> **Phase 5 status (2026-07-07): the D9(b) background hand-off slice is SHIPPED —
> code-complete and server-side verified; on-device verification still owed.**
> • **Server (fully e2e-verified here):** chunked/resumable upload protocol —
>   `PUT …/upload/chunks/:index` (raw octet-stream, ≤5 MiB/part, cumulative cap),
>   `GET …/upload/chunks` (resume point), `POST …/upload/complete` (streams parts
>   together one-chunk-in-memory, verifies assembled SHA-256 against the hash committed
>   at createSubmission, attaches the asset via the same shared mutation as the multipart
>   path). Chunks persist on disk under `tmp-uploads/<submissionId>/`, so resume survives
>   client AND server restarts; stale dirs swept at boot after 7 days.
>   `verify-chunked-upload.mjs` (in CI): 12/12 — out-of-order parts, idempotent
>   re-upload, missing-part rejection naming the gap, crash-safe repeat `complete`,
>   stored bytes byte-identical to the original, signature finalize over chunked media,
>   **tampered upload rejected at complete (`hash_mismatch`)**, bounds enforcement.
> • **Mobile (tsc + eslint clean; NOT device-tested — no simulator/device in this
>   environment):** durable outbox (`src/services/outbox.ts`) — on submit the video
>   moves from evictable cache into app document storage and the full payload (metadata
>   + signing inputs) persists to AsyncStorage; a state machine (queued → creating →
>   uploading → completing → finalizing → done | blocked) runs create → chunk PUTs (2 MiB
>   parts via `FileSystem.uploadAsync` raw binary) → complete → sign+finalize with
>   exponential backoff, resumes across app restarts (server-reported received-chunk
>   set), and re-kicks on NetInfo connectivity changes. 4xx = blocked for human
>   attention with a retry button; everything else retries. `review-submission` submits
>   into the outbox and immediately frees the agent; `evidence-saved` narrates outbox
>   progress, then the quick-ID poll; the foreground `upload-progress` screen is
>   **deleted**. Stage timings (`hash/create/upload ms`) still flow to the server.
> • **Custody statement (per the D9 requirement):** the media hash is computed at
>   capture, the ECDSA payload is built by the same shared signing contract from
>   capture-time values, and the server verifies the assembled bytes against the
>   committed hash at complete AND at Phase 1. Only *when* the transfer happens moved.
> • **Still open in Phase 5:** on-device verification of the outbox flow (airplane-mode
>   drill — the named DoD check) on the next dev build; true OS-scheduled background
>   retry while the app is killed (needs expo-background-fetch + a native build; today
>   the outbox resumes on next app open/foreground); F6 native hashing; D7 bitrate
>   policy measurements; expo-updates + forced-upgrade gate; Sentry RN; TestFlight/Play
>   tracks; staging EAS profile.

> **Read-path migration status (2026-07-08): SHIPPED — reads now come FROM Postgres in
> `SNITCH_STORE_DRIVER=pg`, completing the §5 data-layer cut-over (Phase 2 migrated only
> writes; until now reads still came from the JSON file, making pg a durable mirror).**
> • **Mechanism:** `readPlatformData()` — the single choke point every read and every
>   `mutatePlatformData` transaction funnels through — overlays `data.production.*` with
>   rows hydrated from pg (`server/pgRead.js` → `hydrateProductionFromPg`, one bulk SELECT
>   per table in parallel), so all reads (the `productionStore` seam helpers, the async
>   wrappers, AND the ~24 direct `data.production.*` navigations in the routes) source pg
>   with **zero route changes**. Scope is the 10 `production.*` tables only; the legacy
>   top-level collections (caseLedger, cases, orgs, …) are not in pg and stay JSON-sourced.
>   Reuses the same shared transform (`pgProductionSpec.buildSelect` + `pgRowToJsonShape`,
>   extracted out of `pg-parity.mjs`) as the parity check and DR restore, so
>   read/write/restore can never drift. Ordered `created_at, id` so pg reads preserve the
>   JSON store's natural order. `/health.store.production_read_source` reports `pg|json`.
> • **Fail-closed:** the pg overlay sits OUTSIDE `readPlatformData`'s JSON-corruption
>   recovery path — in pg mode a pg failure fails the read (caller 500s) rather than
>   silently serving a stale JSON copy. Proven: pg unreachable ⇒ `readPlatformData` throws,
>   does not fall back to a valid on-disk store.
> • **Field-coverage gate (this caught a real bug):** parity/restore iterate spec columns
>   and are blind to fields present on a JSON row but absent from the spec — such a field
>   silently becomes `undefined` the instant reads move to pg. `scripts/check-read-field-
>   coverage.mjs` (in CI, both jobs) found `reports.analyst_note` + `analyst_audit`
>   (analyst review note + the CRM case audit trail) were unmirrored → fixed across factory
>   + spec + migration `002_reports_analyst_fields.sql` + backfill. This was also a latent
>   DR bug: restore silently dropped those two fields.
> • **Verified:** reads-from-pg proven on the live store (pg holds 204 assets / 10 users vs
>   the JSON file's 144 / 9 reconciled-superset — a read returning 204 can only be pg);
>   fail-closed probe; full regression battery green in JSON mode (no regression to the
>   default path); parity 337/337 clean. `scripts/verify-pg-read-path.mjs` (CI pg job):
>   creates a submission, mutates its row in pg out-of-band, asserts the API reflects the
>   pg-only value while the JSON file still holds the old one (reads FROM pg), plus
>   fail-closed. **Not run end-to-end locally** (no local PostGIS; won't pollute Neon) —
>   its home is the CI PostGIS container; the two claims are independently proven above.
> • **Latency:** hydration is RTT-bound (each SELECT ≈ one round-trip; ~1.5 s from this dev
>   machine to Neon us-east-1, but single-digit-ms co-located on Render). Verified **≤1
>   hydration per request** (read-heavy endpoints call `readPlatformData` exactly once; no
>   read loops), so no per-request multiplication. **Deferred optimization, gated on a real
>   Render measurement during the dual→pg soak:** request-scoped memoization or the
>   per-query seam (the `productionStore` read helpers are already isolated for a surgical
>   swap). Not built now — the deciding number only exists under prod co-location, and a
>   request-memo's invalidation-after-write path risks a stale read-after-write, which in an
>   evidence system is a correctness bug, not a slowdown.
> • **Cut-over note for the soak:** at the dual→pg flip, reads start surfacing the pg
>   superset (reconciled orphan rows: +1 user, +60 assets recovered from legacy
>   collections). Correct (real recovered data) and confirmed non-breaking locally — the
>   JSON read-model self-heals to match pg on the next write — but flag it during the soak.
> • **Crash-safety fix (found in UAT 2026-07-09):** a transient Neon connect-timeout made
>   `readPlatformData` throw inside the (unwrapped) `/api/authority-prototype/cases` handler
>   → Express 4 doesn't catch async rejections → Node crashed the whole process. Before the
>   read-path change `readPlatformData` never threw on infra failure, so the ~56 unwrapped
>   read routes were safe; now they aren't. Fix: (a) a process-level `unhandledRejection`
>   guard (logs, keeps the process alive — covers every route, timer, and the pg-boss error
>   path); (b) `asyncRoute` relocated to app-creation scope and applied to the hot read
>   routes (`/api/authority-prototype/cases`, `/api/user/{profile,trust,rewards,submissions}`,
>   mobile `/status`) for clean 500s. Proven by `scripts/verify-read-resilience.mjs` (in CI):
>   an unwrapped throwing route no longer crashes the process; a wrapped one returns 500;
>   `/health` stays 200 throughout. (Global router monkeypatch deliberately rejected —
>   `app.get` is also Express's settings getter and it misses `app.route()`/`app.use`.)
> • **Availability semantics changed — DECISION MADE 2026-07-09: Option A (strict 500)
>   + keep-warm.** pg-down now fails *reads* too (before: writes only) → a Neon blip is a
>   full read outage (every CRM/mobile read 500s) rather than degraded read-only. The user
>   chose to **keep strict fail-closed reads** (never serve stale evidence — the honest
>   system-of-record semantic; a read-only JSON fallback was offered and declined). To
>   shrink the cold-start blips that motivated the concern, added **Neon keep-warm** in
>   `db.js`: a periodic `SELECT 1` (`PG_KEEPWARM_MS`, default 240 s, 0=off) keeps the
>   serverless compute from scaling to zero, plus pool `keepAlive: true` and a bounded
>   `connectionTimeoutMillis` (`PG_CONNECT_TIMEOUT_MS`, default 10 s) so a stalled connect
>   fails fast+clean. Soak still wants Neon availability + latency monitoring. This dev box
>   being far from Neon makes blips look worse than a co-located Render would.

**Phase 6 — Public-test hardening** *(parallel from Phase 3)*
Rate limiting; prod config drops demo seeds/tunnel CORS/demo-force flag; staging env (Render
service + Neon branch); D8 GPS-distance soft flag; UK-GDPR pack per D10 (privacy notice,
retention job, deletion endpoint wired to R2 + Postgres, DPIA doc, DPA).
*Verify:* deletion request removes rows + objects + derived artifacts and writes a
`submission_events` tombstone; staging smoke passes.

**Phase 7 — Pilot readiness gate**
Run the Definition of Done checklist end-to-end on staging with real devices; PPL/F&F
enrollment runbook; release + rollback procedure documented; update `ARCHITECTURE.md` /
`DATA-MODEL.md` to the new truth.

---

## 9. Definition of done (restated against this plan)

Capture → two-phase processing is automatic, durable (pg-boss, restart-safe), observable
(Sentry + stage timings + queue dashboard). Four deploy units, each independently releasable,
contracts versioned and CI-tested — the signing payload guarded by a byte-equality fixture
test. Data in Neon Postgres (typed + JSONB + PostGIS per §5.3) with PITR and a tested
restore; media in R2 with signed URLs; JSON store demoted then retired; FKs resolved per D2.
Record→submission latency measured before/after; artificial delays gone; agent freed within
the D9 target with hash/signature provably intact. Mobile ships via EAS to TestFlight/Play
internal with OTA, forced-upgrade, crash reporting, and resumable upload. UK-GDPR pack at the
D10-approved level. Staging separated, secrets fail-closed, roles enforced, release+rollback
documented. **Identity: every submission resolves to a verified snitcher, a bound device key
(write-once, rotations audited), and a verified phone/SIM context per §10; enrollment is
invite-gated; revocation works.** Deferred list (§2.12) still explicit: install-abuse
scoring, BSSID hardening beyond 2-install, IP cross-check, video-timestamp check, metrics
stack, load/soak, HA.

---

## 10. Identity & enrollment — user / device / SIM binding (approved addition, 2026-07-06)

**Goal:** every submission must answer *who* (a verified, enrolled human), *from which
device* (a bound, non-reassignable signing key, optionally hardware-attested), and *on which
SIM/phone* (a verified number plus carrier context at capture) — recorded append-only, with
the schema provisions in place now so stricter binding is a flag flip, not a migration.

### 10.1 What exists today (grounded)

The provenance **chain** is already recorded and signed: submission → `capture_session`
(server nonce, device_snapshot) → `device_install` (ECDSA public key, model/OS/app,
ip/user-agent hashes) → `mobile_user`. The ECDSA signature binds install + session + media
hash (`index.js:8293`). The gaps are at the *ends* of the chain:

| # | Gap | Evidence |
|---|---|---|
| IDV-1 | **Device key is silently re-bindable.** Re-calling the authenticated install endpoint with a new `public_key` overwrites the stored one (`index.js:7950` → `productionStore.js:92`). A stolen 30-day mobile JWT lets an attacker rebind the victim's install to their own key and produce "signed_and_verified" captures. | `upsertDeviceInstall`: `existing.public_key = input.public_key ?? existing.public_key` |
| IDV-2 | **Signup is open and unverified.** Email/password, no email verification, no phone; `referralCode` is stored but gates nothing (`mobileAuth.js:31-49`). Anyone with the URL can enroll and submit. | `signupMobileUser` |
| IDV-3 | **No SIM identity.** No phone number anywhere; carrier name/generation is captured only opportunistically when the active transport is cellular (`radioEvidence.ts:769-778`) — on venue Wi-Fi it's null. No MCC/MNC, no SIM-change awareness. | `CellularContext` |
| IDV-4 | **No identity audit or revocation.** Key enrollment, re-binding, and user status changes leave no event trail; there is no way to revoke a lost device (JWTs live 30 days, installs live forever). | — |

### 10.2 Design

**A. Snitcher registration (user binding).**
- **Invite-gated enrollment** while `OPEN_SIGNUP=false` (default in prod): a new
  `enrollment_invites` table (code, issued_by org user, org_id, role, `enrollment_source`,
  max_uses, expires_at). PPL agents and F&F both enter via invites; the invite stamps
  `enrollment_source` ('ppl_agent' | 'friends_family' | 'public') and optional `org_id` onto
  the user.
- **Verification:** email link + **phone SMS OTP** at signup (provider: Twilio Verify —
  covers UK + India; MSG91 is the India-first alternative if cost matters; adapter-wrapped
  like every other external service). `mobile_users` gains `phone_e164 UNIQUE`,
  `phone_verified_at`, `email_verified_at`.
- **Gating:** when `ENFORCE_VERIFIED_IDENTITY=true`, v2 `createSubmission` requires an
  `active` user with a verified phone. Record-only until flipped.

**B. Device binding.**
- **Keys become write-once (fixes IDV-1, ships in Phase 1).** New `device_keys` table holds
  every key ever bound to an install with a status lifecycle
  (`pending → active → retired | revoked`); `device_installs.device_key_id` points at the
  single active row. The install endpoint refuses to change an existing active key. Rotation
  is an explicit endpoint that creates a `pending` key + an `identity_events` row and
  activates only on admin approval (pilot tier) or attested re-enrollment (later tier).
  **Custody rule: old public keys are never deleted** — historical signatures must verify
  against the key that was active at signature time.
- **Hardware attestation, provisioned now / enforced later:** `attestation jsonb` on
  `device_installs` (platform, verdict, token hash, verified_at) fed by iOS App Attest and
  Android Play Integrity. Pilot: record whatever the device offers. Public/full tier:
  enforce.
- **Install limits + revocation:** `binding_status` (`active|revoked`) + `revoked_at/by` on
  installs; max 2 active installs per user (admin-raisable); revoking an install retires its
  key, invalidates its sessions (token-version claim in the mobile JWT), and blocks
  submission — the lost-phone runbook.

**C. SIM binding (what is actually possible on mobile OSes).**
Platform truth first: iOS never exposes IMSI/ICCID; Android has blocked them since API 29.
Honest SIM binding is therefore three layers, and the plan says so rather than pretending at
cryptographic SIM identity:
1. **Verified phone number** (the OTP above) — binds person ↔ number; `user_sims` table
   (id, mobile_user_id, phone_e164, carrier_name, mcc_mnc, status
   `active|replaced|revoked`, verified_at, last_seen_at) keeps number history.
2. **Carrier context at every capture:** add `expo-cellular` so session start records
   carrier name + MCC/MNC regardless of active transport (fixes IDV-3's Wi-Fi blindness).
   Lands losslessly in `capture_sessions.device_snapshot.cellular` as today, plus typed
   columns `sim_carrier`, `sim_mcc_mnc` on `capture_sessions` for querying.
3. **SIM-change detection:** at session start, compare capture carrier/MCC-MNC to the user's
   active `user_sims` row; mismatch writes an `identity_events` `sim_context_mismatch` —
   flag-only during pilot, step-up re-OTP at public tier. Carrier-API silent network auth
   (tru.ID-style) is noted as a full-production option, not pilot scope.

**D. Append-only identity audit.** New `identity_events` table (mirrors
`submission_events`): `signup`, `invite_redeemed`, `email_verified`, `phone_verified`,
`key_enrolled`, `key_rotation_requested/approved`, `key_revoked`, `install_revoked`,
`sim_verified`, `sim_changed`, `sim_context_mismatch`, `attestation_recorded/failed` — with
actor, payload, timestamp. This is the "where did this submission come from" ledger the
evidence pack can cite.

**E. Provenance surfaced to the CRM.** The evidence package gains an **origin block**:
snitcher (display name, enrollment source, org, verified badges), device (model, key id +
key age, attestation verdict, install age, capture count), SIM (enrolled carrier vs.
carrier-at-capture match). Factual, not a score — `device_trust_band` stays `unscored`
(abuse scoring remains deferred by design).

**F. Enforcement tiers** (env flags, per the approved flag discipline):

| Tier | When | Enforced |
|---|---|---|
| 0 — pilot / F&F | now | invite required; phone OTP; key write-once + admin-approved rotation; attestation + SIM context recorded; mismatches flag |
| 1 — public test | Phase 6 gate | + max installs, live revocation, forced-upgrade gate; attestation still record-only unless PPL asks |
| 2 — full production | later | + attestation enforced, SIM-change step-up OTP, optional carrier-API check |

### 10.3 DDL additions (ride the Phase 2 migration set)

```sql
ALTER TABLE mobile_users
  ADD COLUMN phone_e164 text UNIQUE,
  ADD COLUMN phone_verified_at timestamptz,
  ADD COLUMN email_verified_at timestamptz,
  ADD COLUMN enrollment_source text,
  ADD COLUMN org_id text,
  ADD COLUMN invite_id uuid;

CREATE TABLE enrollment_invites (
  id uuid PRIMARY KEY,
  code text UNIQUE NOT NULL,
  issued_by text NOT NULL,
  org_id text,
  role text NOT NULL DEFAULT 'snitcher',
  enrollment_source text NOT NULL,
  max_uses int NOT NULL DEFAULT 1,
  use_count int NOT NULL DEFAULT 0,
  expires_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE device_keys (
  id uuid PRIMARY KEY,
  install_id text NOT NULL,
  public_key text NOT NULL,
  status text NOT NULL DEFAULT 'active',   -- pending|active|retired|revoked
  created_at timestamptz NOT NULL DEFAULT now(),
  activated_at timestamptz, retired_at timestamptz,
  approved_by text
);
CREATE UNIQUE INDEX device_keys_one_active
  ON device_keys(install_id) WHERE status = 'active';

ALTER TABLE device_installs
  ADD COLUMN attestation jsonb,
  ADD COLUMN binding_status text NOT NULL DEFAULT 'active',
  ADD COLUMN revoked_at timestamptz,
  ADD COLUMN revoked_by text;

CREATE TABLE user_sims (
  id uuid PRIMARY KEY,
  mobile_user_id text NOT NULL REFERENCES mobile_users(id),
  phone_e164 text NOT NULL,
  carrier_name text, mcc_mnc text,
  status text NOT NULL DEFAULT 'active',   -- active|replaced|revoked
  verified_at timestamptz NOT NULL,
  last_seen_at timestamptz
);

CREATE TABLE identity_events (
  id bigserial PRIMARY KEY,
  mobile_user_id text, install_id text,
  event_type text NOT NULL,
  actor_type text NOT NULL DEFAULT 'system',
  actor_id text,
  payload jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX identity_events_user_idx ON identity_events(mobile_user_id, created_at);

ALTER TABLE capture_sessions
  ADD COLUMN sim_carrier text,
  ADD COLUMN sim_mcc_mnc text;
```

### 10.4 Roadmap slotting

- **Phase 1** (amended above): IDV-1 key write-once fix + `identity_events` groundwork in
  the JSON store shape (so events aren't lost pre-Postgres).
- **Phase 2**: all §10.3 DDL ships in the initial migration set — columns are cheap now,
  migrations later are not.
- **New Phase 5b — Identity & enrollment** (runs with Phase 5/6, before the public-test
  gate): invite gating + email/phone verification (OTP adapter), rotation-approval admin
  endpoint + revocation runbook, `expo-cellular` capture + SIM-context matching, attestation
  recording (App Attest / Play Integrity), CRM origin block.
  *Verify:* fresh enroll end-to-end on a real device (invite → OTP → key enroll → capture →
  origin block renders); key-rotation attempt without approval is rejected; revoked install
  cannot submit; SIM swap on a test device produces the mismatch event.
  *Rollback:* every gate sits behind its tier flag; record-only mode is the fallback.
- **Phase 6**: Tier-1 enforcement flags flip for the public test.

Privacy note (ties to D10): phone numbers and SIM/carrier data are personal data — they join
the retention/deletion scope, the privacy notice, and the DPIA from §2.9. The deletion
endpoint must cover `user_sims` and `identity_events` for erasure requests, with the same
tombstone pattern.

**Open item for you (only one):** OTP provider — **Twilio Verify** is the default in this
plan (UK + India coverage, Verify handles resend/rate-limit logic); say the word if you'd
rather MSG91 (cheaper India SMS) or want both behind the adapter from day one.
