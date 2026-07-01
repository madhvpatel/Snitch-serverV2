# Snitch — Crowdsourced Evidence Infrastructure for Music Piracy Enforcement

## The problem

Public venues across India — bars, restaurants, gyms, retail stores, events — play copyrighted music every day without a public-performance license. Labels and collecting societies (like IPRS, Saregama) know this is happening at massive scale, but they have no scalable way to prove it. Today, enforcement depends on:

- expensive, slow manual field visits by investigators
- evidence that rarely holds up (a phone video with no chain of custody, no timestamp integrity, no proof of what was actually playing or how)
- no way to tell a licensed venue's personal Bluetooth speaker from an unlicensed venue's PA system blasting a hit song
- no systematic way to route confirmed cases to the right authority or rights-holder

The result: billions in unlicensed public performance revenue goes uncollected every year, and the labels/societies that should be capturing it have no reliable pipeline of proof.

## What Snitch does

Snitch turns anyone's phone into a forensically-credible evidence collector, and turns that evidence into a routed, triaged case pipeline for the organizations that can act on it.

**Anonymous contributors** open `/capture`, record a 15–20 second clip of a venue playing music, and submit it — no account, no exposed identity, just a locally-generated device keypair.

**The pipeline does the rest**: identifies the song, verifies the recording hasn't been tampered with, scores whether the audio came from a venue PA system or someone's phone, cross-references GPS/Wi-Fi context, and matches the venue against a rights and licensing database.

**Rights-holders** (`/portal`) get a queue of scored, exportable cases with recoverable-value estimates instead of raw tips.

**Authorities** (`/authority`) get a coordinate-based dashboard that clusters and triages reports by evidence quality, so they can act on the strongest cases first.

**Contributors** get paid — but only when the evidence actually converts into a licensing or settlement outcome, not just for submitting a clip.

## Why this is hard, and what's novel about how we solve it

**1. Cryptographically signed capture, not just a video file.**
Every recorder install generates its own P-256 device keypair on-device. Every submission — start time, GPS, media hash — is signed by that key, and the server verifies it. This means a submission can't be silently forged, backdated, or swapped after the fact. It's the difference between "someone uploaded a video" and "this specific device, at this specific time and place, captured this specific bytes-identical media."

**2. Two-phase processing — fast triage now, deep forensics later.**
At submission time, a lightweight pass (ACRCloud song ID + deterministic source classification) gives an instant identified/needs-advanced-review verdict. A deferred second pass runs heavier forensic analysis — Demucs source separation to isolate vocal/instrumental stems, peak-frame video extraction aligned to the loudest audio windows, AI-assisted visual corroboration (speaker cabinets, DJ booths, stage rigs) — without making the contributor wait or blocking the pipeline on compute-heavy work.

**3. PA system vs. personal device — the classifier that makes-or-breaks the whole case.**
The single hardest technical problem in this space: proving a venue's sound system played the track, not a customer's phone. Snitch scores this from multiple independent signal families — spectral balance (sub-bass/bass/mid distribution), room-playback acoustics (reverb, reflections, ambient bed), dynamic behavior (compression, crest factor), and distance/perspective cues — combined into a weighted, explainable score with guardrails against false positives (e.g., a phone held near a subwoofer). This is deliberately never a single-signal gate; it's a multi-signal probabilistic layer with human review left in the loop.

**4. A declared-context trust layer.**
The contributor can tell the app what they think they're hearing/seeing — but that claim is treated as a quarantined input, never a fact. A reconciliation step fuses the contributor's declared context with the actual evidence (audio ID, source classification, visual corroboration) to produce the report's real classification. Declarations route the investigation; evidence decides the verdict.

**5. Sybil-resistant crowdsourcing.**
Because contributors are anonymous and paid, the system needs to resist reward farming. Snitch requires corroborating signals (e.g., minimum distinct BSSID/install evidence) before treating repeat submissions from a single actor as independent proof, and reward payouts are staged — held at submission, confirmed at analyst review, and only realized (paid out) when a portal user records an actual settlement or license-signing outcome. No one gets paid for noise.

**6. An evidence package built for legal handoff, not just internal review.**
Every case exports as a structured packet: capture integrity (device, signature status, clock-skew checks, media hash), audio identification (ISRC/UPC/label/matched confidence), source assessment with raw signals and explanation, optional stem-separated audio, peak-aligned visual frames, venue/merchant/rights context, and a full review trail — versioned and ready for an outside reviewer or legal team, not just an internal dashboard.

## Why now / why this matters

- **For rights-holders**: a systematic, low-cost top-of-funnel for enforcement leads that used to require expensive field investigators — with evidence quality scored before a human ever looks at it.
- **For authorities**: reports arrive pre-triaged by coordinate and evidence strength, so scarce enforcement attention goes to the strongest cases first.
- **For the ecosystem**: a crowdsourced, incentive-aligned network of contributors who only get paid when the system's evidence actually results in real recovered value — aligning contributor incentive with case quality, not case volume.

## Where it stands today

Snitch is a working end-to-end prototype: live in-browser recording, signed capture, real ACRCloud identification, deterministic + AI-assisted source and visual analysis, portal/authority/admin surfaces, and a full crowdsourced rewards ledger — running on local file-backed persistence today, with a clear path to Postgres-backed production storage, managed queues, and a native mobile capture app already in pilot.

The hard, differentiated part — signed capture integrity and the PA-vs-personal-device evidence layer — is real and running, not a mockup. What's ahead is hardening (install-abuse scoring, richer motion-aware visual corroboration, formal legal-finality templates) and scale (managed infrastructure, broader rights-holder onboarding).
