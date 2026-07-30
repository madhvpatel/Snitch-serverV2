# Snitch — Closed Pilot Proposal

## Concept

Propose to a rights holder organisation (label, PRO, or licensing body) that their own on-ground enforcement agents use the Snitch app to report public performances of their repertoire in a closed, controlled environment before any public rollout. The pilot generates real field data, validates the pipeline under real conditions, and gives the organisation direct visibility into the evidence quality before committing to a licensing or enforcement workflow.

This is not a public beta — it is a structured trust-building exercise between Snitch and a single partner organisation. Agents are vetted, enrolled, and briefed. The partner reviews reports through their own portal access.

---

## What the System Does Today

A capture submission flows through two phases:

**Phase 1 — at submit time (~2–5 seconds)**
- ACRCloud audio fingerprint identification (song, artist, label, rights org, confidence %)
- Device signature verification (ECDSA P-256, per-session nonce, media hash)
- GPS track ingestion and analysis (stationary / moving / velocity category)
- Radio context snapshot (WiFi network state, Bluetooth presence)
- Source classification (PA system / small speaker / personal device — `source-v1`)

**Phase 2 — deferred, manual trigger today**
- Demucs audio stem separation (vocals / drums / bass / other)
- Re-identification against separated stems (higher accuracy on mixed sources)
- Frame extraction at peak audio windows
- Visual analysis — playback context, visible equipment, venue identity signals
- Blind signage OCR — separate model call that never sees the claimed venue or song; transcribes only what is literally visible in frame
- Forensic summary — room acoustics, crowd noise, reverb, source confidence
- Application assessment — `privateSpaceRisk`, `venueAttributionRisk`, `farmingRisk`, `replayRisk`, disposition recommendation
- Venue resolution review — GPS delta, WiFi SSID match, BSSID fingerprint lookup, signage text corroboration, limitations statement

Output is a structured report (`REP-XXXXXX`) attached to each submission, stored in the production DB.

---

## What Is Confirmed Working (as of 2026-06-16)

| Component | Status | Evidence |
|---|---|---|
| ECDSA P-256 device signing | Working | 4 of 11 live submissions signed and verified; hard rejection on any of: missing sig, missing key, nonce mismatch, media hash mismatch |
| GPS continuous track | Working | Latest submission (`SC-BB907F`) has 10-point track with stationary analysis flowing into `venue_resolution_review.locationDelta.gpsTrackSummary` |
| ACRCloud identification | Working | Confirmed on multiple live submissions (100% confidence on "Signed Sealed Delivered", 85% on Nusrat Fateh Ali Khan tracks) |
| Demucs stem separation | Working (local backend) | Replicate backend also wired; switch via `DEMUCS_BACKEND=replicate` |
| Blind signage OCR | Working | Live result: "LEAN THEORY COF" on a Bean Theory Coffee capture — independent corroboration fragment without being told venue name |
| Visual analysis | Working | Correctly classified laptop-in-bedroom as `likely_personal_device`, flagged home capture vs. venue |
| Source classifier | Working | `likely_small_speaker` / `likely_personal_device` / `likely_pa_system` with confidence score and explanation chain |
| BSSID Sybil-resistance | Working | Registry requires 2 independent device installs before a BSSID→venue link is trusted; single-install cases correctly excluded |
| Forensic summary | Working | AI-generated evidence narrative with acoustic analysis |
| Application assessment | Working | Risk scores, disposition recommendation, evidence gaps enumerated |
| Admin review endpoints | Working | Full REST API for listing, reviewing, reprocessing submissions |
| Admin web portal | Exists | `AdminPage`, `AuthorityAnalystPage`, `AuthorityPage`, `AuthorityVenueMap` components in `/src` |

---

## Venue Confirmation Model — Current State

Venue attribution is **probabilistic and multi-signal**, not cryptographically locked. What the pipeline currently corroborates:

| Signal | How it works | Current state |
|---|---|---|
| ACRCloud ID | Identifies the track playing | Working — gives song, label, rights org |
| Declared context | Snitcher's stated venue/event type | Quarantined as a claim; `reconcileContext` fuses with evidence, declaration routes but evidence decides |
| GPS start/end (signed) | Coordinates at capture time, covered by ECDSA signature | Working — in signed payload, cannot be tampered post-signing |
| GPS track (unsigned) | Continuous location array during capture | **Gap: arrives alongside signed payload but is not itself signed** — see below |
| WiFi SSID/BSSID | Network the device is connected to | iOS Expo Go limitation: SSID/BSSID only available in a native build |
| BSSID fingerprint registry | Historical BSSID→venue links across ≥2 independent installs | Registry currently empty; populates as pilot agents make captures |
| Blind signage OCR | Verbatim text in video frames, no venue context given to model | Working |
| GPS-to-venue distance | Distance from GPS coordinates to venue's canonical Foursquare coordinates | **Not yet implemented** — Phase 1 item |

---

## What Can Still Be Gamed (honest assessment)

| Attack | Difficulty | What stops it today |
|---|---|---|
| GPS location spoofing (mock location on dev build) | Low | Nothing deterministic — the start/end point being signed means you'd have to spoof the right coordinates *at capture time*, which adds friction |
| BSSID cloning (home router with venue's MAC address) | Low | 2-install minimum reduces this but doesn't eliminate it |
| Signage staging (printed or displayed venue name in frame) | Medium | Blind OCR transcribes whatever it sees — cannot distinguish printed vs. real |
| Pre-recorded video replay | Low to Medium | Source classifier catches it probabilistically (`confidence ~0.6`); video creation timestamp cross-check (not yet implemented) would catch it deterministically |
| "Go once, game later" (real capture at real venue, then build on that credibility) | Very low effort | Pattern data (install history, cross-install frequency) is the right fix — abuse scoring deliberately deferred until pipeline is confirmed |

Manual review catches crude attempts because contradicting signals (GPS says Mumbai venue, visual says bedroom + laptop) are obvious to a reviewer. Sophisticated attacks require pre-planning a specific spoofed coordinate at capture time — which is significant friction but not a hard lock.

---

## Ideas / Hardening Items (from design sessions)

### Already shipped
1. **Mandatory signature enforcement** — v2 finalize hard-rejects on any signature failure; no silent degrade
2. **Continuous GPS track** — full point array ingested, analysed, and stored; flows into venue resolution review
3. **Blind signage OCR** — separate model call that never sees venue/song context; fixes a circularity bug in the prior visual analysis prompt
4. **BSSID Sybil-resistance** — `MIN_INDEPENDENT_INSTALLS_TO_TRUST = 2` in `venueFingerprints.js`

### Mobile changes (in progress)
5. **GPS track hash in signed payload** — include `gpsTrackSha256` in the ECDSA-signed finalize payload so later track modification is detectable against the signed commitment; this does not prove sensor truth
6. **Venue commitment before capture** — UX gate: venue must be selected before the record button appears; `venueId` included in signed payload so it cannot be changed post-signing
7. **GPS lock required to start capture** — record button disabled if accuracy > 50m or no GPS fix; submission rejected at finalize if no GPS lock was obtained

### Phase 1 server changes (next, after mobile)
8. **GPS-to-venue distance signal** — look up venue's canonical coordinates (Foursquare), compute distance from signed GPS start point; tiered output:
   - `distance < accuracy_envelope` → plausibly on-site
   - `accuracy_envelope < distance < accuracy_envelope + 300m` → ambiguous, soft-flag, manual review
   - `distance > accuracy_envelope + 300m` AND `accuracyMeters < 50m` → unambiguously elsewhere, hard reject
   - Note: hard reject only when both distance is large AND accuracy is good enough to be confident; GPS indoors can be 50–150m off legitimately
9. **IP geolocation cross-check** — compare request IP country/region to GPS coordinates; different country = hard flag (VPN-defeatable but another layer)
10. **Video file creation timestamp cross-check** — FFmpeg extracts `creation_date` from `.mov` metadata; compare to capture session window; delta > 60s flags pre-recorded content

### Deferred (after pipeline confirmed)
11. **Install abuse scoring** — `scoreInstallAbuse`, `buildInstallHistorySignals`, `deviceTrustBand`; deliberately not implemented until core pipeline data is trustworthy

---

## Readiness for Closed Pilot

### Capture side: ready
The mobile app submits signed captures with GPS track. ACRCloud identifies songs in real time. Phase 1 runs automatically. Reports are generated. Confirmed working with live mobile traffic.

### Review side: partial
Phase 2 (full report enrichment) requires a manual API trigger today. A reviewer needs to either call `/api/admin/v2/submissions/:id/process-advanced` or have an admin UI button wired to it. The admin web portal exists but Phase 2 auto-triggering on a schedule or threshold would reduce reviewer burden significantly.

### Critical gaps to close before handing to partner agents

| Item | Severity | Why |
|---|---|---|
| GPS track not in signed payload | High | Track can be injected post-signing; the core location integrity claim is hollow without this |
| Venue selected before capture | High | Without this, a snitcher can capture anything and attribute it to any venue after the fact — the venue attribution model has no binding |
| Phase 2 auto-trigger | Medium | Reviewers at the partner org cannot be expected to manually call API endpoints |
| Native iOS build (not Expo Go) | Medium | SSID/BSSID unavailable in Expo Go; the network corroboration signal is dead without it |
| Export pipeline | Medium | Rights holders need reports in a portable format (PDF, CSV, or API export) to act on them |

### What the pilot would validate

- Source classifier accuracy across real venues (PA systems, small bars, home speakers)
- False positive rate — how often legitimate private listening gets flagged
- GPS accuracy distribution in real field conditions (indoor vs. outdoor, dense vs. sparse urban)
- BSSID registry build-up rate (how many captures needed before fingerprint signals become useful)
- Reviewer workflow — time-to-decision per report, which signals reviewers actually look at
- Agent experience — friction points in the capture flow, battery/performance impact of continuous GPS

### Suggested pilot structure

- **Partner**: single PRO or label with on-ground inspection capacity (IPRS-scale or equivalent)
- **Agents**: 5–10 enrolled inspectors, each with a dedicated device install
- **Coverage**: 20–50 venues over 4–6 weeks, mix of bar/restaurant/retail/events
- **Review**: partner analyst gets read-only portal access; Snitch team reviews in parallel
- **Success metric**: ≥70% of Phase 2 reports produce a `recommendedDisposition` of `confirm` or `manual_review` with clear evidence rationale; <5% false positive rate on private-space captures

---

## Verdict

**The pipeline works. The integrity claims need 2 more mobile changes before they hold under scrutiny.**

Shipping the pilot without venue-commitment-before-capture and GPS-track signing would mean the reports are useful but unauditable — a reviewer couldn't confidently say "this capture definitely happened at this venue." With those two changes in, the report becomes a signed attestation: this enrolled device was within GPS range of this declared venue at this time, playing this identified track. That is a meaningful evidentiary claim.

Estimated time to pilot-ready: the 2 mobile changes + Phase 2 auto-trigger + basic export, then the system is deployable to vetted agents.
