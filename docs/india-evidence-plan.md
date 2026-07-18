# Snitch — India Evidence & Compliance Plan (Jurisdiction Delta)

> Decision (2026-07-06): **India is the first-court design target** for the evidence layer.
> This supersedes the PPL-UK/GDPR framing in `production-migration-plan.md` §2.9 (G1) and §7-D10.
> Everything else in the Phase 0 plan (Postgres, queue/worker, R2, resumable upload, CI) stands
> unchanged — those are prerequisites for the court-pack work below.

---

## 1. Legal target: BSA 2023 §63

Admissibility of electronic records in India is governed by **Section 63, Bharatiya Sakshya
Adhiniyam, 2023** (successor to §65B Evidence Act):

- **Dual certificate** required — Part A signed by the person in charge of the
  computer/communication device or management of the relevant activities (= Snitch ops),
  Part B signed by an **independent expert**.
- Certificate must identify the record, describe how it was produced, and give device
  particulars per §63(2).
- **Hash-value disclosure** is treated by the Supreme Court as a substantive safeguard,
  not a formality. Snitch already computes every hash needed; it just doesn't emit the pack.

### The §63 evidence-pack generator (Tier 3 of the court-proof plan)

One-click per-report court bundle:

1. Original media file + SHA-256 (already on the asset row)
2. CCA-licensed TSA timestamp token over the media hash (see §2)
3. Signed capture payload + ECDSA signature-verification transcript
4. Device attestation record (Play Integrity / App Attest — Tier 2 work)
5. GPS track + venue corroboration summary (signals enumerated, per-signal confidence)
6. Every derived artifact (WAV, stems, frames) with its own hash + derivation record
7. Append-only `submission_events` log for the submission (incl. access events)
8. Pre-filled **§63(4) Part A certificate** (statutory schedule format)
9. Versioned **System Description & Methodology** doc for the Part B expert
10. Human analyst attestation — AI output (Groq) is triage only, never in the bundle as evidence

Operational (non-code): retain an India-based digital-forensics expert qualified to sign
Part B; standardize the affidavit/certificate templates with counsel.

## 2. Trusted timestamping: use an Indian CCA-licensed TSA

Anchor every finalize to **eMudhra** or **(n)Code** — both CCA-licensed Time Stamping
Authorities under the IT Act, RFC 3161-compliant, IST synchronized to NPL. An Indian
regulator-licensed TSA reads far better in an Indian courtroom than a foreign one, and it
removes Snitch (a party with server control) from the trust equation: no one can allege
back-dating or post-hoc alteration when the hash was sealed by a licensed third party at
capture time. Batch as daily Merkle roots only if per-capture cost becomes material.

## 3. DPDP compliance (replaces the UK-GDPR pack)

DPDP Rules 2025 notified **13 Nov 2025** (G.S.R. 846(E)). Phased enforcement:
Board immediate; consent managers by Nov 2026; **all substantive fiduciary obligations from
13 May 2027**. The pilot runs before hard enforcement — build compliant now, cheaply:

- Consent notice in-app (plain language, itemized purpose) — extend the existing
  `consent.tsx` + `consent_version` plumbing.
- Erasure pipeline: purpose-bound retention, deletion job across Postgres + R2 + derived
  artifacts, **48-hour pre-erasure notice** where applicable, hash-preserving tombstone in
  `submission_events` (evidence never silently vanishes).
- Security-safeguards documentation (top penalty tier ₹250 crore is for safeguard failure —
  the Tier 1/2 hardening doubles as this).
- Bystander data: automatic face-blur on **derived review proxies only**; the signed original
  stays sealed and access-logged. No persona profiling of attendees (DPDP + bias + discovery risk).

## 4. The PPL standing landmine (strategy, not code — but it shapes the schema)

**PPL India is not a registered copyright society.** In *Azure Hospitality v PPL*, the Delhi
HC Division Bench (Apr 2025) held PPL cannot issue public-performance licences for sound
recordings while unregistered; the Supreme Court stayed parts of that order (Apr–Jun 2025)
and the matter remains live. **Verify current status with counsel** — as of this writing the
question of PPL's licensing/suing capacity is unsettled.

Meanwhile: **IPRS is a registered copyright society** (musical works + lyrics);
**RMPL is the registered society for sound recordings**.

Consequences for Snitch:

1. **Capture both identities**: sound recording (ISRC — already pipeline-resolved via
   ACRCloud/MusicBrainz) **and underlying musical work (ISWC / IPRS work ID)**. A capture that
   proves the *work* was performed supports an IPRS-side case even if PPL's standing stays
   shaky. Add ISWC resolution to the pipeline's track-resolution step.
2. **`license_assessment` must be society-aware**: a venue may hold RMPL and/or IPRS and/or
   PPL paper. "Unlicensed" is a per-society verdict, not a boolean. Registry integration
   conversations should target IPRS and RMPL alongside PPL.
3. **Partner strategy**: IPRS-routed cases are currently the safest court path; PPL-routed
   evidence retains full value (the evidence layer is society-agnostic) but case risk is
   upstream of evidence quality.

## 5. India field advantages to exploit

- **Android ≈ 95% of Indian smartphones** → BSSID capture and Play Integrity attestation
  cover nearly the whole fleet; the iOS SSID gap is marginal in this market.
- **GST-number OCR**: the problem statement itself names GST bills. A signed photo of a bill
  yields the venue's GSTIN → conclusive merchant identity → resolves `merchant_master_id`
  (currently analyst-null). Add "bill photo" to the venue-ID photo mode.
- **UPI QR codes** on venue walls/counters encode the merchant VPA — a free, machine-readable
  merchant identity signal for the same photo mode.

## 6. Sequencing (unchanged tiers, India-final)

1. **Tier 1 (days)**: kill impeachment surfaces — prod boot-refusal for
   `DEMO_FORCE_SIGNATURE_VERIFIED`/demo seeds/missing JWT secrets; signing contract test in
   CI; authenticated media + R2 object-lock + offsite backup; `submission_events` wired
   (incl. access logging).
2. **Tier 2 (~2–3 wks)**: eMudhra/(n)Code RFC 3161 anchoring at finalize; Play Integrity +
   App Attest at key enrollment, surfaced in `signature_status`.
3. **Tier 3 (~2 wks)**: §63 evidence-pack generator (§1 above).
4. **Tier 4 (parallel)**: source-classifier validation corpus + published error rates +
   versioned methodology; venue-fingerprint registry + barometer + photo mode (incl.
   GST/UPI signals).
5. **Tier 5 (process)**: flat per-capture rewards (never outcome-contingent); two evidence
   grades (agent-grade = court evidence, crowd-grade = leads that dispatch agents); DPDP pack
   per §3; capture-protocol training.

Deferred: event prediction (structured sources only, post-pilot), Meta Glasses, cell-tower
fingerprint (Android-only, after barometer/WiFi/visual prove out), magnetic mapping,
persona profiling (dropped).
