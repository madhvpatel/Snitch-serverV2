# Snitch — Capture Features & Backend Hardening Plan

*Created 2026-07-09. Companion to `production-migration-plan.md`. Covers three
threads the user asked to fit together:*

1. **Backend tightening remaining for production** (what's actually left).
2. **Discreet / "stealth" recording mode** with customizable duration.
3. **Venue-hardening photo evidence mode** (signage / menu / storefront / interior).

*House style: honest constraints first, decisions surfaced (not silently
chosen), phased. Nothing here is implemented yet — this is the plan for sign-off.
All work stays on `main` per the user's instruction.*

---

## Part A — Backend tightening remaining for production

### A.0 Already shipped this cycle (context, not TODO)
Read-path → Postgres (reads now fail-closed from pg), crash-safety guard +
`asyncRoute` on hot reads, Neon keep-warm, field-coverage gate, durable
pipeline (pg-boss), durable mobile outbox + chunked upload. See
`production-migration-plan.md`.

### A.1 Deferred by explicit user decision (2026-07-08) — parked, not gone
| Item | Why it still matters | Status |
|---|---|---|
| **Phase 4 — R2 object storage + close public `/media`** | `/media` is world-readable by URL (S2): raw footage of venues + bystanders is a live GDPR/DPDP exposure regardless of where bytes live. | Deferred. **Interim mitigation available cheaply** (see A.2.6). |
| **Twilio / OTP (identity §10 anchor)** | Phone-verified enrollment is the abuse anchor for a public test. | Deferred. Schema (`device_keys`, `user_sims`, `enrollment_invites`, `identity_events`) already exists; only the verify step is unbuilt. |

### A.2 Genuinely open before a production (Render) cutover
| # | Item | What's needed | Priority |
|---|---|---|---|
| A.2.1 | **Render dual→pg rollout** | Execute the runbook in `server/.env.deploy.local`: deploy `dual` → backfill+parity on Render's own disk data → soak → flip `pg`. Ops, not code; gated on the UAT bar. | **P0 (blocks prod)** |
| A.2.2 | **Prod secrets & config hardening** | Real `PORTAL_JWT_SECRET`/`MOBILE_JWT_SECRET`, `IP_HASH_SALT`; `DEMO_FORCE_SIGNATURE_VERIFIED` off; drop demo seed users; **lock CORS** — remove the `ngrok`/`trycloudflare` tunnel allowance and localhost in prod (`isAllowedOrigin` currently accepts them). Boot guards exist; the values + a prod-CORS switch don't. | **P0** |
| A.2.3 | **Rate limiting** | None today on `/auth/*`, `/capture/*`, chunked-upload. Add per-IP + per-install limits (farming, upload abuse). | **P0** |
| A.2.4 | **Observability + alerting** | No backend error tracking; no alerts on pg-boss DLQ growth, `pg_mirror.failedFlushes`, or — now critical post-read-path — **Neon availability** (a blip = read outage). Add Sentry (or equiv) + a `/health`-scraping alert. | **P0** (read-path raised this) |
| A.2.5 | **Nightly parity + backup** | `scripts/pg-parity.mjs` exists but isn't scheduled. Add a cron (JSON vs pg drift) + confirm Neon PITR/backup cadence. | P1 |
| A.2.6 | **Interim `/media` auth gate** | Without full R2: gate `/media` behind an auth check or short-lived signed URLs. Closes S2 now; R2 later. | P1 (or fold into Phase 4) |
| A.2.7 | **UK-GDPR / India-DPDP pack** | Privacy notice, retention job, **right-to-erasure endpoint** wired to pg + media + derived artifacts, DPIA, DPA. Requires teaching `pgMirror` to mirror **deletes** (today it warns on row shrink, Phase-6 erasure flow). DPDP enforce ~May 2027; jurisdiction = India. | P1 |
| A.2.8 | **Retire legacy `saveAsset()` dup write path** | DATA-MODEL.md duplication, confirmed with real numbers. Cleanup, low risk. | P2 |
| A.2.9 | **Read-latency optimization** | Deferred to a real Render (co-located) measurement: request-scoped memo or per-query seam. Don't build speculatively. | P2 (measure first) |

> **The new capture features below add backend surface** (a `venue-photo` asset
> kind, photo-manifest verification, a `capture_mode` field). Those additions
> are specced in Parts B/C and fold into this hardening list, not on top of it.

---

## Part B — Discreet / "stealth" recording mode + customizable duration

### B.0 The load-bearing constraint (read this first)
`expo-camera`'s `CameraView` **must be mounted, foregrounded, and rendering a
preview to record.** Consequences:
- **True "screen off" or "app in background" recording is NOT possible** in the
  current Expo Go setup, and **iOS forbids background camera capture** for
  consumer apps (App Store rejection risk; no entitlement path for covert use).
- What *is* achievable now: make the screen **look** off/innocuous while the
  camera keeps rolling underneath. That's a UI illusion over a normal
  foreground recording — fully within platform rules and Expo Go.

So "stealth" splits into two tiers. **Custody is byte-identical in both** — the
hash, the signed payload, the timing are unchanged; only the on-screen
presentation differs.

### B.1 Tier 1 — Discreet Capture Mode *(works in Expo Go / current build, now)*
**Implementation status (2026-07-12): code complete; physical-device QA pending.**

A toggle on the capture screen. When armed and recording starts:
- **Screen dimmed to minimum** (`expo-brightness`), restored on stop.
- **Opaque cover over the live preview** — either pure black ("screen appears
  off") or a low-key decoy (clock/lock-screen look). `CameraView` stays mounted
  underneath and keeps recording.
- **REC UI, audio meter, haptics, shutter sounds suppressed.**
- **Stop gesture** that doesn't look like using a camera: long-press anywhere,
  or a volume-button / tap-pattern stop, since the visible UI is gone.
- A faint, deniable "tap to wake" affordance so the agent can confirm it's still
  recording without lighting up an obvious camera UI.

Effort: **small–medium**, all client-side, no server change (except B.3).

### B.2 Tier 2 — Deeper background/screen-off *(requires a native dev build; later)*
- **Android**: a foreground-service recording path can keep capture alive with
  the screen genuinely off — needs a custom **EAS dev/prod build + config
  plugin** (not Expo Go), Android-only.
- **iOS**: still not feasible/allowed — document the limitation honestly; iOS
  tops out at Tier 1.
- Naturally lands **after** the EAS TestFlight/Play build work already on the
  Phase-5 roadmap. Treat as its own phase; don't block Tier 1 on it.

### B.3 Customizable duration
- Replace hardcoded `MIN_DURATION=15 / MAX_DURATION=20` in `live-capture.tsx`.
- **Agent picks a duration** (pre-capture control) within a policy band.
- **Enforce the band server-side too**, not just client — add `min/max` to the
  server `CAPTURE_POLICY` so a tampered client can't submit a 2-second clip.
  `durationSeconds` is **already in the signed payload**, so the chosen duration
  is already cryptographically bound — good.
- Longer clips *help* forensics (per audio-pipeline notes: longer windows aid
  the source classifier; more audio helps ACRCloud). Raising the ceiling is a
  net evidence win; the durable chunked upload (Phase 5) already handles large
  files, so file size is no longer the constraint it was.
- Keep a **MIN floor** (evidence sufficiency) and a **MAX ceiling** (sane upload
  / storage). Proposed defaults surfaced as **D-b** below.

### B.4 Custody & transparency (important)
**Implementation status (2026-07-12): shipped with Tier 1.** The submission
field is distinct from the pre-existing device-install transport field of the
same name (`mobile_pilot`).

- Add a `capture_mode` field (`standard | discreet`) to the submission **and**
  the signed finalize payload (additive signed field, backward-compatible via
  the existing `in payload` guard pattern — same trick as `gpsTrackSha256`).
- **Rationale:** stealth hides the capture from *bystanders*, never from the
  *CRM / court*. Evidence should record **how** it was captured; concealing the
  mode from the case file would itself be a chain-of-custody weakness. Transparent
  to analysts, invisible in the field.

---

## Part C — Venue-hardening photo evidence mode

### C.1 Concept
Alongside the video, capture a small set of **still photos** that pin the venue's
identity — the weakest link in attribution today. Especially for salons / retail
where "what's the venue and is it commercial" matters as much as "what track."

**Photo roles** (guided slots): `storefront` (exterior), `signage`, `menu` /
price-list, `interior`. Optional "other". Captured **before and/or after** the
video in a short guided checklist.

### C.2 Data model & custody (the part that must be right)
- **New asset kind `venue-photo`** (add to `productionSchema` asset kinds +
  `platformStore`). Each photo row carries: own **SHA-256**, **GPS at capture**,
  **timestamp**, and a **`photo_role`**.
- **Signed manifest**: hash every photo, and include an ordered
  **`venueEvidenceManifest`** (array of `{role, sha256}`) as a **new additive
  signed field** in the finalize payload — same backward-compatible guard as
  `gpsTrackSha256`. The server re-hashes each uploaded photo and verifies it
  against the committed manifest, exactly like it does the video. This makes the
  photos first-class chain-of-custody evidence, not loose attachments.
- **Upload via the existing durable outbox / chunked path** — photos are small,
  but routing them through the outbox keeps the background hand-off + resume
  guarantees uniform with the video.
- **Link** on the submission: a `venue_evidence[]` (asset_id, role, sha256, gps,
  captured_at).

### C.3 Server / CRM surface
- Feeds the existing **`venue_resolution_review` / `venue_committed`** — more
  corroboration points strengthen venue attribution and `space_class` routing.
- **Signage photo** becomes a first-class input to the **blind-signage OCR**
  that already shipped (v2 hardening); **menu photo** corroborates
  `business_name` / `gstin` the agent already enters at review.
- **CRM**: a venue-evidence gallery in case detail (roles + thumbnails + the
  custody hash per photo).

### C.4 Legal flag (one line, not a blocker)
Covert recording + photos in semi-private spaces (salons) touches bystander
privacy + India DPDP. Route to the **legal review already on the roadmap** (A.2.7)
— note it, don't stall on it. This is authorized copyright-enforcement evidence
collection; the flag is about *consent/retention hygiene*, not legitimacy.

---

## Shared plumbing (all three threads touch these)
`live-capture.tsx`, `review-submission.tsx`, `signedPayloadContract.js` (both
halves + the byte-equality test), the outbox, and the server upload/asset model.
Sequencing below batches the shared edits so the signing contract is touched once.

---

## Decisions to confirm (house style — pick, then I build)
- **D-a — Stealth scope now:** Tier 1 discreet mode in Expo Go *(recommended
  first step)*, or commit now to the Tier 2 native-build background path?
- **D-b — Duration band:** proposed **min 15s / max 60s**, enforced client + server.
  Raise the max further (e.g. 120s) for better forensics, or keep tighter?
- **D-c — Photo roles:** which are **required** vs optional, and do we want
  **per-venue-type templates** (e.g. salon = storefront+interior; café =
  signage+menu)?
- **D-d — Photo custody:** include photo hashes in the **signed manifest**
  *(recommended)* vs. hashed-and-stored-but-unsigned?
- **D-e — `capture_mode` in evidence:** record it in the signed payload + CRM
  *(recommended — transparent to court, hidden from bystanders)*?

## Suggested sequencing (after decisions)
1. **B.3 duration policy** (smallest; client + server band; already-signed field). 
2. **B.1 discreet mode** (client-only + `capture_mode` signed field from B.4).
3. **C venue photos** (biggest: asset kind + signed manifest + outbox + CRM gallery).
4. **B.2 Tier-2 native stealth** — only alongside the EAS build work.
Backend hardening (Part A) proceeds in parallel; **A.2.1–A.2.4 are the P0 gate**
before any Render production cutover, independent of these features.
