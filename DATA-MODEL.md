# Snitch — Data Model & Dictionary

Audit of `server/data/platform-db.json`. Status legend:

- **LIVE** — written and read by the mobile capture → case pipeline.
- **LOSSY** — the client collects and sends it, the server **silently drops it** on ingest.
- **DEAD** — stored but nothing ever reads it (or a collection nothing writes).
- **SEED** — seeded/reference data, not produced by captures.
- **CANONICAL-UNUSED** — defined in [schema.js](server/schema.js) as the migration target; not written by the live path (a dormant CRM/import read-path exists).
- **DUPLICATE** — overlaps a LIVE collection; two models for one concept.

---

## A. Headline findings (the "dirty" parts)

### A1. LOSSY — collected on device, dropped at the server
The app gathers rich evidence, shows it in the review screen, signs the GPS/hash… and then the server **never stores most of it**.

| Signal | Client sends (in `createSubmission`) | Server handling | Status |
|---|---|---|---|
| **Device context** — compass heading, cellular carrier+generation, OS/timezone/locale, device name | `device_context` | **No extraction at all** — zero references to `device_context` in [index.js](server/index.js) | **LOSSY (whole blob)** |
| **GPS altitude / speed / heading** (start & end) | `start_altitude`, `start_speed`, `start_heading`, `end_*` | Payload extraction reads only `*_lat/_lng/_accuracy` ([index.js:6668](server/index.js:6668)) — the rest is ignored | **LOSSY** |
| **Wi-Fi nearby AP constellation** | `radioEvidence.*.wifi.networks[]` (up to 20 APs + RSSI) | `normalizeRadioEntry` returns `ssid/bssid/strength/frequency` but **no `networks`** ([index.js:3976](server/index.js:3976)) | **LOSSY** |
| **BLE device enrichment** — `displayName`, `inferredType`, `manufacturerId`, `manufacturerName` | `radioEvidence.*.bluetooth.devices[]` | `normalizeRadioEntry` keeps only `id/name/localName/rssi/serviceUUIDs/...` ([index.js:3946](server/index.js:3946)) | **LOSSY** |

> The irony: the BLE-naming fix, Wi-Fi nearby scan, GPS enrichment, and device-context work all function on-device, but the server persists almost none of it. Either wire these through normalization/extraction, or stop collecting them — right now it's effort with no stored payoff.

### A2. DEAD — stored but never read
| Field | Written | Read | Status |
|---|---|---|---|
| `submissions.audioLevelEnvelope` | createSubmission ([index.js:6765](server/index.js:6765)) | nobody | **DEAD** |

### A3. DEAD collections — defined, never written
`snitchers`, `snitcherDevices`, `companies` → **0 references** in the live server.
`evidenceSubmissions`, `venueIdentifiers`, `cases`, `caseEvents` → read only by a dormant canonical CRM/import path ([index.js:6053](server/index.js:6053)); never written by a live capture.

---

## B. Collection inventory

### Live capture → case pipeline
| Collection | Purpose | Status |
|---|---|---|
| `mobileUsers` | Authenticated snitcher (email/password) | LIVE |
| `anonymousInstalls` | Device(s) per user; holds signing `publicKey`, `abuseScore` | LIVE |
| `captureSessions` | Per-recording session + `sessionNonce` | LIVE |
| `submissions` | One capture; metadata + analysis outputs (see §C) | LIVE |
| `reports` | One per rights target after analysis | LIVE |
| `venues` | Venue master, upserted from GPS + user selection | LIVE |
| `caseLedger` | The **live** "case" record | LIVE |
| `rewardLedger` | Snitcher reward accrual | LIVE |
| `merchantMaster` | Merchant/licensee records | LIVE + SEED |
| `assets` | Index of filesystem blobs (video/audio/stems/frames) | LIVE |
| `contributors` | Rewards/trust-tier program identity | SEED + LIVE |

### Prototype / import + CRM
| Collection | Purpose | Status |
|---|---|---|
| `prototypeCases` | Imported demo cases | IMPORT |
| `cases` | Canonical case (imported/CRM) — **not** the live `caseLedger` | DUPLICATE / CANONICAL |
| `caseEvents` | Append-only case timeline (CRM actions) | CANONICAL (CRM-only) |
| `analystReviews`, `sourceReviews`, `casePackets` | Analyst workflow outputs | CRM |

### Canonical target ([schema.js](server/schema.js)) — unused by live
| Collection | Intended to replace | Status |
|---|---|---|
| `evidenceSubmissions` | `submissions` | CANONICAL-UNUSED |
| `snitchers` | `mobileUsers` | DEAD (0 refs) |
| `snitcherDevices` | `anonymousInstalls` | DEAD (0 refs) |
| `companies` | (new) holding-company master | DEAD (0 refs) |
| `venueIdentifiers` | `venueFingerprints` (admin-gated) | CANONICAL-UNUSED |

### Seed / reference
`orgs`, `orgUsers`, `catalogTracks`, `tariffTable`, `licenseStatus`, `venueCoverage` → SEED.
`venueFingerprints` → built **offline only** by `scripts/build-venue-fingerprints.mjs`; not written by live captures.

---

## C. `submissions` field dictionary

**Written at create** ([index.js:6715](server/index.js:6715)): `id`, `reference`, `captureSessionId`, `installId`, `mobileUserId`, `mediaSha256`, `durationSeconds`, `geolocationStart/End` (lat/lon/accuracy only), `radioEvidence` (normalized — lossy, §A1), `audioLevelEnvelope` (DEAD), `selectedVenue`, `mimeType`, `fileName`, `fileSize`, `localStartTime/EndTime`, `measuredStartOffsetMs/EndOffsetMs`, `appVersion`, `deviceModel` (just `"ios"`/`"android"`), `osVersion`, `note`, `businessName`, `gstin`, `sourceClassifierMode`, `consentVersion`, `uploadToken`, `status`, `hasValidSignature`, `createdAt`.

**Written at finalize** ([index.js:6893](server/index.js:6893)): `hasValidSignature`, `signatureVerifiedAt`, `mediaSha256`, `finalizedAt`, `processingStartedAt`, `integrityFlag`/`integrityComputedHash` (on hash mismatch), `status`.

**Written by processing** ([index.js:3796](server/index.js:3796)): `derivedAudioAssetId`, `keyFrameAssetIds`, `audioDeconstruction`, `songIdentity`, `songIdentityAttempts`, `bestSongIdentity`, `matchedSong`, `venueId`, `matchedVenue`, `sourceAnalysis`, `visualAnalysis`, `applicationAssessment`, `reportIds`, `processingCompletedAt`, `status: 'ready'`.

**Never stored (sent by client, dropped):** `device_context`, `start/end_altitude`, `start/end_speed`, `start/end_heading` (§A1).

All processing-output fields above are **LIVE** (consumed by the evidence package / CRM / scoring). The fluid analysis blobs live directly on the record rather than in the `raw` JSONB envelope that [schema.js](server/schema.js) intends.

---

## D. Duplicate / overlapping concepts (the schema duality)

One concept, two stores — the core structural debt:

| Concept | LIVE store | Canonical/parallel store |
|---|---|---|
| A capture | `submissions` | `evidenceSubmissions` |
| A case | `caseLedger` | `cases` (+ `caseEvents`) |
| Venue hardware identity | `venueFingerprints` (offline) | `venueIdentifiers` (admin-gated) |
| The snitcher | `mobileUsers` + `anonymousInstalls` + `contributors` | `snitchers` + `snitcherDevices` |

Plus a **third capture path** — the legacy anonymous web flow (`/api/capture/*`, [index.js:7174](server/index.js:7174)) writes the **same** `submissions`/`captureSessions`/`anonymousInstalls` collections as the mobile path, via separate handlers.

---

## E. Suggested cleanup order (derived from this audit)

1. **Stop the silent drops (decide collect-or-don't).** For each LOSSY item in §A1: either thread it through `normalizeRadioEntry` / createSubmission extraction and store it, or remove the client-side collection. No middle ground — collecting then discarding is the worst of both.
2. **Resolve the DEAD field.** Either consume `audioLevelEnvelope` (it can corroborate the source classifier) or drop its wiring.
3. **Delete or commit to the canonical schema.** `snitchers`/`snitcherDevices`/`companies` are 0-reference. Either start writing the canonical collections (migrate the live path) or remove them so the store reflects reality.
4. **Collapse the duplicate models** (§D) once #3 is decided — one capture model, one case model, one venue-identity model, one snitcher model.
5. **Then** build forward (e.g. the tracked Wi-Fi constellation work) on a clean base.
