# Snitch Closed Pilot — Finish Line

**Pitch goal:** showcase the end-to-end submission pipeline for a closed pilot in which the partner org's own internal agents use the app to report.

**Threat model for THIS pilot:** collaborative, not adversarial. The agents are vetted insiders. The pipeline must be **correct and complete**, not un-gameable. Every anti-abuse / anti-spoofing item is therefore out of scope (see §2).

**Build context (revised 2026-06-21):** decision changed — instead of a greenfield CRM, we are **retrofitting `Snitch-CRM-` to the production contract**. Pass 1 (done): `/api/authority-prototype/cases` now serves `data.production.reports` mapped into the CRM's `Case` shape (honest mapping — no fabricated fines/scores/verdicts; see `server/index.js` `buildProductionAuthorityCase`). The CRM renders production cases with zero frontend change. Pass 2 (done): disposition write-path `/cases/:id/stage` now persists to the production report (`analyst_stage` lossless + coarse `analyst_status`, audit trail, transition-validated) — verified round-trip. CRM UI surfaces the contract: `types.ts` extended with `CaseContract`, and a "Review readiness" panel renders the honest `license_verdict`, the `crm_readiness` analyst-action worklist, and the four resolution states (vite build clean). FK-resolution actions (resolve rights owner/merchant) are surfaced as worklist items but their write-path + `recomputeCrmReadiness` wiring is the remaining follow-up. **Pipeline correctness remains the gate**; the retrofit rides on top of the same production contract.

> Earlier versions of this doc treated the old CRM as throwaway. That is superseded — `Snitch-CRM-` is the pilot CRM, retrofitted, not replaced.

This changes the analysis from the previous version:
- The "reviewer can't see production data" seam is **moot** — no one is fixing the old CRM. The new CRM will read `data.production.*` natively.
- Disposition + export stop being "fix the legacy endpoint" items. The *fields already exist* on the production report (`analyst_status`, `export_status`) — what's missing is a v2 write API, which gets designed **with** the new CRM, not now.
- What's left on the critical path is purely: **is the pipeline's output right?**

---

## 0. The pipeline's actual output (ground truth)

Live production store (`server/data/platform-db.json`): 11 submissions, 4 reports, 5 sessions, 4 venues, 8 processing jobs, 1 install, 1 user. Phase 1 + Phase 2 both run and produce real reports (verified live this session).

Production collections: `mobile_users, device_installs, capture_sessions, submissions, assets, venues, reports, processing_jobs`.

**There is no `case` entity in production.** The schema is flat: 1 submission → 1 report. The legacy world had `data.cases` with corroboration (many reports → one case); production has nothing equivalent. This matters directly — see C1.

---

## 1. FINISH LINE — pipeline correctness (must be true before building the new CRM)

The new CRM can only be as good as the shape underneath it. These are the gaps in that shape.

### Case model
- [ ] **C1 — Define what a "case" is.** Production today is flat (submission→report, 1:1). The new CRM is "case-shaped." Decide whether a case = a single report, or a **corroboration cluster** (multiple reports about the same venue/song/time → one case, as legacy did). If clustering, the pipeline needs a grouping stage that does not exist yet. *This is the single most load-bearing decision — the CRM's entire data model hangs off it.*

### Unresolved foreign keys (pipeline emits `null`, never backfills)
Confirmed: at report creation (`index.js:~4124`) these are hardcoded `null` and assigned nowhere downstream.
- [ ] **C2 — `matched_track_id`.** ACRCloud returns a track match (title/artist/label populate fine) but it is never linked to a catalog track row. A rights CRM needs the catalog linkage to group "all reports of this work."
- [ ] **C3 — `rights_owner_org_id`.** Ownership is never resolved to an org row. The whole pitch is "report routed to the right rights-holder" — this is the field that does it, and it's null.
- [ ] **C4 — `venue_id`.** The selected venue is stored as free-form `selected_venue_context`, but never resolved to a persistent `venues` row on the report. Without it the CRM can't show "all incidents at this venue."
- [ ] **C5 — `merchant_master_id`.** Never resolved. Needed if the pilot shows billable-merchant attribution.

> C2–C5 are not necessarily *pipeline* bugs — some may be intended as **analyst-resolved at review time** against the partner's catalog. The decision (§3 D3) is *which of these the pipeline must resolve vs. which the CRM resolves*. Either way, today they are unresolved, and the new CRM cannot be designed until that line is drawn.

### Stubbed assessments
- [ ] **C6 — `license_assessment`.** Always `{ status: 'unknown', source: 'pending' }`. If the pitch shows a licensed-vs-unlicensed verdict, this must be wired; otherwise label it explicitly as a known gap in the new UI.
- [ ] **C7 — `device_trust_band`.** Always `'unscored'` (abuse scoring deliberately deferred). Correct for the pilot — just confirm the new CRM renders "unscored" cleanly rather than treating it as missing data.

### Processing completeness
- [ ] **C8 — Phase 2 runs for every pilot capture.** Reports must reach `processing_stage: 'full'`, not sit at `quick_id`. Today Phase 2 only fires via the manual admin endpoint. See D1.
- [ ] **C9 — Shape stability across submissions.** Confirm every report carries the same fields populated the same way (no report missing `source_analysis`/`visual_analysis`/`venue_resolution_review` that others have). The new CRM will assume a stable contract; verify the pipeline delivers one across the full set, not just the one happy-path capture.

---

## 2. OUT OF SCOPE for the pilot (deliberately not the finish line)

Bounding this is half the point. None of it blocks a correct end-to-end pipeline with trusted agents.

- ~~Old CRM (`Snitch-CRM-*`) visibility/disposition/export plumbing~~ — **being replaced; do not touch.**
- ~~New CRM build (UI/UX, review API, disposition + export endpoints)~~ — comes **after** the pipeline is confirmed correct; the report shape already reserves `analyst_status` / `export_status` for it.
- ~~GPS-to-venue distance gate, IP cross-check, video-timestamp check~~ — anti-spoofing; public rollout.
- ~~Install abuse scoring / `device_trust_band`~~ — adversarial; deferred by design.
- ~~BSSID Sybil-resistance hardening / registry population~~ — emerges from pilot data.
- ~~Native iOS build for SSID/BSSID~~ — Expo Go is fine; those fields stay null as a known limitation.
- ~~GPS-track signing + venue-commitment-before-capture~~ — built this session, but bonus hardening for public rollout, not a pilot blocker.

**Rule:** if an item only matters when the submitter is an attacker, or it lives in the not-yet-built CRM, it is out of scope for *pipeline correctness*.

---

## 3. DECISIONS FOR YOU (no code until answered)

- [ ] **D1 — Phase 2 trigger.** Auto-run on finalize, or accept a manual/batch trigger during the controlled pilot? (Flips C8 from blocker to non-issue.)
- [ ] **D2 — Case model.** Single-report cases, or corroboration clusters? (C1 — determines whether the pipeline needs a new grouping stage.)
- [ ] **D3 — Resolution boundary.** For `matched_track_id`, `rights_owner_org_id`, `venue_id`, `merchant_master_id` (C2–C5): which does the **pipeline** resolve automatically, and which does the **CRM/analyst** resolve at review time? Draw this line before designing the CRM — it defines both the pipeline's remaining work and the CRM's input contract.
- [ ] **D4 — License verdict.** Wire `license_assessment` (C6), or ship it as a labelled "manual / not assessed" state in the new UI?

---

## Finish line, stated once

The pipeline is **pilot-ready** when, for every agent submission, it emits a **complete, stable, correctly-resolved** production report — case model decided (D2), the FKs that the pipeline owns actually populated (D3), Phase 2 present (D1), licensing wired or labelled (D4) — such that a greenfield CRM can be built against a contract that won't shift under it. Everything about the *old* CRM, the *new* CRM's UI, and all anti-gaming hardening is explicitly after this line.
