# Snitch — India evidence-support planning assumptions

> **Not legal advice.** Every legal, regulatory, evidentiary, privacy,
> provider, and PPL/IPRS/RMPL statement in this document is an unverified
> planning assumption requiring incident-date validation by qualified Indian
> counsel and the relevant compliance owner. Technical controls do not
> establish legal admissibility.

> Product decision (2026-07-06): **India is the first jurisdiction for which
> counsel-facing evidence-support requirements are being designed**.
> This supersedes the PPL-UK/GDPR framing in `production-migration-plan.md` §2.9 (G1) and §7-D10.
> Everything else in the Phase 0 plan (Postgres, queue/worker, R2, resumable upload, CI) stands
> unchanged — those are prerequisites for the evidence-support work below.

---

## 1. Counsel-validation target: BSA 2023 §63

**Legal assumptions — counsel must validate the applicable law, proceeding
date, certificate form, source systems, signatories, and expert requirements.**
The current planning reference is Section 63, Bharatiya Sakshya Adhiniyam,
2023:

- A two-part certificate may be required — Part A signed by the person in charge of the
  computer/communication device or management of the relevant activities (= Snitch ops),
  Part B signed by an **independent expert**.
- Certificate must identify the record, describe how it was produced, and give device
  particulars per §63(2).
- Hash-value disclosure may be material. Engineering records SHA-256 values but
  does not claim they satisfy any certificate or admissibility requirement.

### Counsel-review evidence export (certificate support only)

Per-report technical export for counsel/expert review:

1. Original media file + SHA-256 (already on the asset row)
2. Trusted timestamp receipt, only if a separately approved service actually issued and verified one
3. Signed capture payload + ECDSA signature-verification transcript
4. Device attestation record (Play Integrity / App Attest — Tier 2 work)
5. GPS track + venue corroboration summary (signals enumerated, per-signal confidence)
6. Every derived artifact (WAV, stems, frames) with its own hash + derivation record
7. Dedicated custody/access/hold events; operational `submission_events` remain separate
8. Structured facts that counsel may use to prepare a certificate; the software does not issue one
9. Versioned **System Description & Methodology** doc for the Part B expert
10. Human analyst actions, with AI/provider results separately attributed rather than promoted into facts

Operational (non-code): counsel must decide whether an independent expert is
required, the qualifications and appointment process, and the approved
certificate/affidavit templates.

## 2. Trusted timestamping candidates (future; counsel/security approval required)

Counsel and security should evaluate qualified providers, policy OIDs, clock
sources, verification, revocation, retention and incident-date licensing before
integration. A timestamp receipt can corroborate that a digest existed by a
provider-asserted time; it does not prove capture truth or remove all system/key
administration risks. The current implementation provisions no external service.

## 3. Privacy planning assumptions (counsel validation required)

Dates, applicability, roles, lawful processing basis/notice, data-principal
rights, child/bystander treatment, transfers, breach duties and processor terms
must be revalidated at deployment and incident time. Candidate safeguards:

- Consent notice in-app (plain language, itemized purpose) — extend the existing
  `consent.tsx` + `consent_version` plumbing.
- Erasure pipeline: purpose-bound retention, deletion job across Postgres + R2 + derived
  artifacts, counsel-approved notice timing where applicable, hash-preserving tombstone in
  dedicated custody events (preserved material must never silently vanish).
- Security-safeguards documentation and tested incident/restore procedures.
- Bystander data: candidate face-blur on **derived review proxies only**; preserve
  the signed original under approved retention/hold and access controls. No
  persona profiling of attendees.

## 4. Rights/licensing status (counsel and PPL compliance validation required)

Historical planning notes referenced litigation and registration questions.
**Do not rely on those notes.** Counsel/PPL compliance must verify current and
incident-date status, repertoire, authority, licence instruments and standing
for PPL, IPRS, RMPL and any other relevant body.

Consequences for Snitch:

1. **Capture both identities**: sound recording (ISRC — already pipeline-resolved via
   ACRCloud/MusicBrainz) **and underlying musical work (ISWC / IPRS work ID)**. A capture that
   identifies a possible work claim for further corroboration; it does not prove
   performance, ownership or infringement. Any ISWC resolution remains future work.
2. **`license_assessment` must be society-aware**: a venue may hold RMPL and/or IPRS and/or
   PPL paper. "Unlicensed" is a per-society verdict, not a boolean. Registry integration
   conversations should target IPRS and RMPL alongside PPL.
3. **Partner strategy**: no society or court path is ranked by the software.
   Route only after current counsel/compliance review of the particular facts.

## 5. India field advantages to exploit

- **Android fleet concentration** may make BSSID capture and Play Integrity
  useful, but current market share, device/API coverage and platform limits
  require product/security validation.
- **GST-number OCR**: a signed photo of a bill may provide a claimed GSTIN as one
  corroborating merchant signal; it is not conclusive identity and does not by itself resolve `merchant_master_id`
  (currently analyst-null). Add "bill photo" to the venue-ID photo mode.
- **UPI QR codes** on venue walls/counters encode the merchant VPA — a free, machine-readable
  merchant identity signal for the same photo mode.

## 6. Sequencing (unchanged tiers, India-final)

1. **Tier 1 (days)**: kill impeachment surfaces — prod boot-refusal for
   `DEMO_FORCE_SIGNATURE_VERIFIED`/demo seeds/missing JWT secrets; signing contract test in
   CI; authenticated media plus approved object-lock/backup controls; dedicated
   custody/access events wired.
2. **Tier 2 (future estimate only)**: counsel/security-approved timestamping and
   hardware-attestation verification, separately surfaced from signature status.
3. **Tier 3 (future estimate only)**: counsel-review certificate-support workflow (§1 above).
4. **Tier 4 (parallel)**: source-classifier validation corpus + published error rates +
   versioned methodology; venue-fingerprint registry + barometer + photo mode (incl.
   GST/UPI signals).
5. **Tier 5 (process)**: flat per-capture rewards (never outcome-contingent);
   truthful technical strength grades that never imply court evidence; privacy
   and certificate procedures per §3; capture-protocol training.

Deferred: event prediction (structured sources only, post-pilot), Meta Glasses, cell-tower
fingerprint (Android-only, after barometer/WiFi/visual prove out), magnetic mapping,
persona profiling (dropped).
