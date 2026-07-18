# Snitch — System Architecture

> Field-evidence platform for music copyright enforcement. A field agent ("snitcher")
> records short video+audio at a venue; the backend verifies provenance, identifies the
> music, classifies the playback source, and packages it into an enforcement case for a
> rights holder.

This document walks the whole system from capture to stored case, and describes how data
is persisted. File/line references point at the current code so you can direct changes precisely.

---

## 1. The three surfaces

| Surface | Tech | Role |
|---|---|---|
| **Mobile capture app** (`SnitchV1/frontend`) | Expo / React Native (SDK 54), expo-router | The snitcher records evidence, confirms the venue, signs and uploads it. |
| **Backend / API** (`server/index.js`) | Node + Express, single process | Auth, capture protocol, media storage, the analysis pipeline, case generation, rights-holder APIs. |
| **Rights-holder web platform** (CRM) | Served by the same backend | Analysts (labels, collecting societies) review cases, approve venue identifiers, drive enforcement. Seeded org users in `platformStore.js`. |

Everything is backed by **one JSON document store** plus **filesystem blobs** (§4). There is no
separate database or job queue yet — by design, for the pilot.

---

## 2. Capture pipeline (mobile, client-side)

All capture logic lives in [live-capture.tsx](SnitchV1/frontend/app/live-capture.tsx).
A single 15–20s recording produces a bundle of correlated signals:

| Signal | Source | Notes |
|---|---|---|
| **Video + audio** | `expo-camera` `CameraView.recordAsync` | The primary evidence file. |
| **GPS (start & end)** | `expo-location` | Timeout + "watch for a better fix" + accuracy floor (`getCurrentPosition`). Captures lat/lng, accuracy, altitude, speed, heading. |
| **Radio evidence (start & end)** | [radioEvidence.ts](SnitchV1/frontend/src/services/radioEvidence.ts) | Wi-Fi + BLE snapshots. **Android**: nearby Wi-Fi AP scan + BLE device-type inference. **iOS**: connected network only (Apple sandbox limit). |
| **Device context** | NetInfo / Constants / `expo-location` | Compass heading, cellular carrier+generation, OS/timezone/locale. |
| **Audio RMS envelope** | parallel `expo-av` recording | Real mic levels, **Android only** — iOS meter is synthetic and deliberately *not* persisted. |
| **Media hash** | `expo-crypto` | SHA-256 over the raw file bytes (`hashRecordedFile`). The integrity commitment. |
| **Device signature** | [deviceKey.ts](SnitchV1/frontend/src/services/deviceKey.ts) | ECDSA P-256 signature over the capture's identity (§8). |

After recording, the flow moves through
[review-submission.tsx](SnitchV1/frontend/app/review-submission.tsx) (4 steps: review →
confirm venue via nearby-venue lookup → add context → final check). Submitting commits the
capture to the **durable on-device outbox**
([outbox.ts](SnitchV1/frontend/src/services/outbox.ts)): the video moves out of the evictable
cache into app document storage, the full payload persists to AsyncStorage, and the agent is
freed immediately — create → chunked upload → complete → sign+finalize run in the background
with retry/backoff, resume across app restarts, and re-kick when connectivity returns.
[evidence-saved.tsx](SnitchV1/frontend/app/evidence-saved.tsx) narrates progress and then the
quick-ID result. (The old foreground `upload-progress.tsx` screen is retired.)

---

## 3. Submission protocol (client ↔ server)

Three authenticated stages (all under `/api/mobile/capture/*`, bearer-token auth), driven by
the outbox. The media upload has two forms: the original single multipart POST, and the
**chunked/resumable protocol** the outbox uses (`PUT …/upload/chunks/:index` raw
octet-stream parts → `GET …/upload/chunks` for the resume point → `POST …/upload/complete`,
which streams the parts together, verifies the assembled SHA-256 against the hash committed
at create, and attaches the asset — chunks persist on disk, so resume survives client AND
server restarts):

1. **`createSubmission`** → `POST …/submissions`
   Sends all metadata: GPS, radio evidence, device context, audio envelope, selected venue,
   media hash, file info. Server creates the submission record (`status: 'received'`,
   `hasValidSignature: false`). [index.js:6658](server/index.js:6658)

2. **`uploadMedia`** → `POST …/submissions/:id/upload` (multipart)
   The raw video file. Server saves it as a `raw-video` asset, `status: 'uploaded'`.
   [index.js:6816](server/index.js:6816)

3. **`finalizeSubmission`** → `POST …/submissions/:id/finalize`
   Sends `media_hash` + `signature` + `signed_payload`. Server verifies the device
   signature and session nonce (§8), sets `hasValidSignature`, flips `status: 'processing'`,
   and enqueues processing. [index.js:6893](server/index.js:6893)

Registration beforehand: `registerInstall` enrolls the device's public key
([index.js:6545](server/index.js:6545)); `createSession` issues a server `sessionNonce`
([index.js:6597](server/index.js:6597)).

---

## 4. Storage model

Everything lives under `server/data/`, managed by [platformStore.js](server/platformStore.js).

### 4a. The document store
- **One file**: `platform-db.json` — the entire relational-style dataset as nested JSON arrays.
- **Atomic writes**: write to `.tmp.json` → rename over the live file; the previous version is
  copied to `.bak.json` first. ([platformStore.js:225](server/platformStore.js:225))
- **Crash/corruption recovery**: on a parse failure, the bad file is quarantined
  (`platform-db.corrupt.<ts>.json`), the `.bak.json` is restored, or a fresh default DB is
  seeded. ([platformStore.js:270](server/platformStore.js:270))
- **No concurrency**: every write goes through `mutatePlatformData`, a single serialized
  promise queue — read whole → mutate in memory → write whole.
  ([platformStore.js:314](server/platformStore.js:314)) This is also why the signature
  verification can safely `await` inside a mutation.
- **Postgres backing for `production.*` (`SNITCH_STORE_DRIVER`)**: the `production.*`
  subtree (the 10 tables the mobile capture path writes) is mirrored to Neon Postgres.
  `json` = JSON only (default); `dual` = JSON primary, pg mirrored best-effort
  ([pgMirror.js](server/pgMirror.js) diffs the tables per mutation and upserts changes);
  `pg` = **Postgres is the system of record** — writes commit to pg first (fail-closed),
  and **reads are hydrated from pg** in `readPlatformData` ([pgRead.js](server/pgRead.js)),
  with the JSON file kept as a read-model / DR backup. The legacy top-level collections are
  JSON-only in every mode. One shared column spec ([pgProductionSpec.js](server/pgProductionSpec.js))
  drives the live mirror, the read hydration, the parity check, and the DR restore, so they
  cannot drift; `/health.store` reports `driver` + `production_read_source`.

### 4b. Binary assets (filesystem, not in the JSON)
Raw videos, derived audio, isolated stems, and extracted video frames are written to
`server/data/assets/<kind>/<assetId>.<ext>` and indexed by an `assets[]` record in the JSON.
Served publicly at `/media/<relativePath>`. ([platformStore.js:358](server/platformStore.js:358))
Asset `kind`s: `raw-video`, `derived-audio`, stem kinds, `video-frame`.

### 4c. Two schema generations (migration in progress)
- **Legacy operational collections** — what the mobile pilot currently reads/writes:
  `submissions`, `captureSessions`, `anonymousInstalls`, `mobileUsers`, `reports`, `venues`,
  `catalogTracks`, `contributors`, `rewardLedger`, …
- **Canonical target schema** ([schema.js](server/schema.js)): `evidenceSubmissions`, `cases`,
  `caseEvents`, `venues`, `venueIdentifiers`, `snitchers`, `snitcherDevices`, `companies`.
  Designed to map 1:1 onto Postgres, with stable typed columns + a `raw` JSONB-style blob for
  fast-changing analysis output.

> **Important for directing work**: a live mobile capture is stored in the **legacy
> `submissions`** collection, *not* `evidenceSubmissions`. `schema.js` is the destination, not
> yet the source of truth for the mobile path. Know which collection a change targets.

### 4d. The mobile submission record (legacy `submissions[]`)
Set at create/finalize: `id`, `reference`, `captureSessionId`, `installId`, `mobileUserId`,
`rawVideoAssetId`, `mediaSha256`, `durationSeconds`, `geolocationStart/End`, `radioEvidence`,
`audioLevelEnvelope`, `selectedVenue`, `hasValidSignature`, `signatureVerifiedAt`, `status`,
`sourceClassifierMode`. Added by processing (§5): `derivedAudioAssetId`, `keyFrameAssetIds`,
`audioDeconstruction`, `songIdentity`, `sourceAnalysis`, `visualAnalysis`,
`applicationAssessment`, `reportIds`, `venueId`.

---

## 5. Server processing pipeline

Triggered at finalize via `queueSubmissionProcessing` — a fire-and-forget `setTimeout(0)`
deduped by an in-memory `processingSubmissions` Set ([index.js:3830](server/index.js:3830)).
The work happens in `processSubmission` ([index.js:3414](server/index.js:3414)):

1. **Integrity check** — recompute SHA-256 over the stored raw bytes; on mismatch, flag
   `integrityFlag: 'hash_mismatch'` and abort. ([index.js:3428](server/index.js:3428))
2. **Audio extraction** — `extractAudioFromFile` (ffmpeg) → WAV.
3. **Stem isolation** — `requestAudioDeconstruction` calls the external **Demucs** service to
   split vocals/drums/bass/other; the best isolation pass is chosen and stems are saved.
4. **Song identification** — `evaluateFingerprintRun` against **ACRCloud** over the raw audio
   and each stem; historical stem jobs as fallback; best match wins.
5. **Source classification** — `analyzeAudioSource` ([sourceAnalysis.js](server/sourceAnalysis.js))
   classifies the playback source: `venue_pa`, `small_venue_speaker`, `personal_device`,
   `tv_screen`, `live_performer`, `no_music`, etc. — the signal that distinguishes *venue
   playback* (enforceable) from a personal device. Two modes: `source-v1` (stable),
   `source-v2-fft` (experimental, server default).
6. **Peak frames** — `selectPeakWindows` + `extractPeakFramesFromVideo` (ffmpeg) pull JPEG
   frames at the loudest moments; saved as `video-frame` assets.
7. **AI assessments (Google Gemini, `gemini-flash-latest`)** — `generateForensicReport`
   (audio), `generateVisualEvidenceAssessment` (frames: signage, speakers, DJ booth, crowd),
   `generateApplicationAssessment`. Each has a deterministic fallback when no key is set.
8. **Venue upsert** — `upsertVenue` from GPS + the user's selected venue.
9. **Report generation** — one `report` per rights target (matched track → rights-owner org),
   carrying the forensic summary, source/visual analysis, device trust band, license
   assessment. ([index.js:3704](server/index.js:3704))
10. **Case clustering & rewards** — `buildCaseForReport` clusters reports into enforcement
    `cases`; `ensureStageRewardsForCase` accrues snitcher rewards.
11. **Finalize record** — `status: 'ready'`, derived asset ids and all analysis outputs
    written back to the submission. On any error → `status: 'failed'` with `processingError`.

---

## 6. Scoring & trust gates

The rights-holder case view is assembled by `buildEvidencePackage`
([index.js:5015](server/index.js:5015), "evidence-package-v2") and scored by
`deriveLiveCaseScores` ([index.js:5641](server/index.js:5641)) into **evidence validity** and
**enforcement readiness** bands. The trust gates:

| Gate | Passes when | Points |
|---|---|---|
| `mediaHashKey` | a media SHA-256 exists | — |
| **`payloadSignature`** | `signatureStatus === 'signed_and_verified'` (i.e. `hasValidSignature`) | **+14** |
| `clockSkewDetection` | measured client/server offset within tolerance | — |
| `geofencingContinuity` | GPS within accuracy envelope | — |
| `deviceTrustBand` | device abuse score is low | — |

The device-signing work (§8) is what now lets the `payloadSignature` gate pass for mobile
captures.

---

## 7. Venue resolution & fingerprints

`buildVenueResolutionReview` ([index.js:5718](server/index.js:5718)) scores every nearby venue
candidate against three independent signals — Wi-Fi SSID text, visual signage (OCR-style), and
**Wi-Fi BSSID history** (`scoreBssidVenueMatch` against the approved fingerprint registry) —
and reports what the system *thinks* vs. what the user *chose*, flagging discrepancies for
human review. **Policy: it never auto-rewrites the snitcher's selected venue.** Venue
identifiers are admin-gated (`proposed → approved`); only `approved` rows are trusted for
resolution.

---

## 8. Provenance & integrity (the signing chain)

This is the chain of custody. Detail lives in the `capture-signing-contract` memory; summary:

- **Keypair**: ECDSA P-256, generated on-device with `expo-crypto`'s CSPRNG; private key in
  SecureStore; public key (SPKI base64) enrolled at registration.
- **Hash**: SHA-256 over raw file bytes, committed by the client, **re-verified server-side**
  against the uploaded bytes (§5.1).
- **Signature**: at finalize the client signs a canonical payload
  `{installId, deviceKeyId, sessionId, sessionNonce, mediaSha256, times, duration, GPS}`.
  Server re-checks the nonce against the issued session (replay protection), binds ids+hash,
  and verifies the ECDSA signature.
- **Failure handling**: a present-but-invalid signature is a hard reject; an un-enrolled
  legacy install degrades to unsigned rather than breaking.

> ⚠️ The signed-payload builder exists in **two paired contract modules that must stay
> byte-identical** — [signedPayloadContract.js](SnitchV1/frontend/src/services/signedPayloadContract.js)
> (client: `buildSignedFinalizePayload` + `canonicalize`) and
> [signedPayloadContract.js](server/signedPayloadContract.js) (server:
> `buildMobileSignedFinalizePayload` + `canonicalizePayload`). Diverging them silently breaks
> every signature. The contract test
> [test-signed-payload-contract.mjs](server/test-signed-payload-contract.mjs) byte-compares
> both halves (new-client, sparse, and old-client key shapes, plus a real ECDSA round trip)
> and runs in CI — do not change either half without running it.
>
> Device keys are **write-once per install**: re-registering with a different public key is
> recorded as a *pending* rotation (`device_keys` + `identity_events` in the production
> store) and returns 409 until approved via
> `POST /api/admin/installs/:installId/keys/:keyId/approve`. Old keys are retired, never
> deleted, so historical signatures stay verifiable.

---

## 9. External dependencies

| Service | Used for | Env / config |
|---|---|---|
| **ffmpeg** | audio extraction, frame extraction | local binary |
| **Demucs** (`Demucs-Gui`) | stem isolation | external service, `requestAudioDeconstruction` |
| **ACRCloud** | music fingerprinting / song ID | `host` / `access_key` / `access_secret` |
| **Google Gemini** | forensic/visual/application AI assessments | `GEMINI_API_KEY`, `gemini-flash-latest` |
| **Google Maps / Foursquare** | nearby-venue lookup | venue providers |

Every AI/fingerprint step has a graceful fallback, so the pipeline completes even with no keys
configured (with lower-confidence output).

---

## 10. Status lifecycle

```
received → uploaded → processing → ready
                                  ↘ failed (processingError set)
                                  ↘ rejected_abuse (install abuse score ≥ threshold)
```

The mobile app polls `…/submissions/:id/status` after finalize until the status leaves the
pending set, then routes to the submission detail screen.

---

## 11. Known gaps / things to watch

- **Schema migration** is mid-flight: mobile writes the legacy `submissions` shape; `schema.js`
  (`evidenceSubmissions`/`cases`/`caseEvents`) is the target.
- **`audioLevelEnvelope` is stored but not yet consumed** — it isn't surfaced in the evidence
  package or fed into source classification yet.
- **Wi-Fi venue binding is single-AP and lossy** — fingerprinting uses only the *connected*
  BSSID; the nearby `networks[]` constellation is dropped at `normalizeRadioEntry`
  ([index.js:3922](server/index.js:3922)), and `scoreBssidVenueMatch` runs only on imported
  cases. **TODO (tracked):** persist `networks[]` + RSSI-weighted constellation matching wired
  into live processing, to handle overlapping Wi-Fi ranges in dense areas.
- **Processing is in-process and single-node** — fine for a pilot, not for scale; no retry/DLQ.
- **iOS radio + audio are thinner than Android** by platform limitation (no nearby Wi-Fi scan,
  no real mic metering).
- **On-device signing is verified in Node but not yet on Hermes** — confirm a real capture
  returns `hasValidSignature: true` after the next native build.
```
