# Venue disambiguation: Snitch product vs fixture method vs hybrid

How multi-venue clusters are (or were) disambiguated in two systems, how they
differ, and a concrete way to **combine** them without breaking product policy.

---

## Shared problem

GPS error (~15–50 m, worse indoors) often covers **several** bars/clubs.  
Neither system should silently pick “nearest amenity” as legal venue identity.

Shared philosophy (both already agree):

| Principle | Snitch product | Fixture labeling |
|---|---|---|
| GPS = device locus, not merchant proof | Yes | Yes |
| Need candidates + extra signals | Yes | Yes |
| Do not auto-overwrite a human venue claim | Yes (`recommend_only_never_autocorrect`) | N/A (labeler *is* the human) |
| If ambiguous, surface uncertainty | `adjacentVenueAmbiguity`, discrepancy | `Unconfirmed…` + low/medium confidence |

---

## Side-by-side: disambiguation logic

### A. Snitch product (`buildVenueResolutionReviewV2` + `scoreVenueResolutionCandidates`)

**Inputs**

| Input | Source |
|---|---|
| User **selected** venue (name + optional `place_provider_id`) | Mobile pre-select / review |
| Candidate list | Google Places / Foursquare nearby (same family as picker) |
| Capture GPS + accuracy | Start/end raw accuracy |
| Connected Wi‑Fi SSID | Radio evidence |
| BSSID fingerprint history | Registry (needs ≥2 independent prior installs) |
| Signage OCR text | Blind OCR (not told claimed venue) |

**Scoring (per candidate)**

```text
support = wifi_ssid_score + visual_signage_score + bssid_score
sort by support desc, then distanceMeters asc
```

- SSID / signage: token overlap with venue name (`scoreVenueCueMatch`)  
- BSSID: historical link to that venue key (self-excluded)  
- **Distance does not add to support** — only breaks ties after support  

**Decision**

| Condition | `recommendation` |
|---|---|
| Best candidate is user pick and has support | `confirms_selected` |
| Best has support **greater than** user pick | `suggests_alternate` (+ discrepancy severity) |
| No candidate has identity support | `insufficient_evidence` |
| Alternate within accuracy envelope of selected | `adjacentVenueAmbiguity = true` (even if selected “supported”) |

**Accuracy envelope**

```text
envelope = max(25 m, round(accuracy_m * 1.25))
```

Adjacent ambiguity = another POI with `distanceMeters ≤ envelope`.

**What product deliberately excludes**

- AI narrative “looks like Khar Social” (circular if model was told the claim)  
- Free reverse-geocode name as identity  
- Auto-correct of `selected_venue` / `place_provider_id`  

**Strengths**

- Live commercial POI graph  
- Radio + OCR + geometry envelope for dense strips  
- Clear claim-holder (snitcher) + signed commitment path  
- Explicit alternate + severity for fraud/mis-pick review  

**Weaknesses**

- Cold start: empty BSSID registry ⇒ no fingerprint signal  
- Unusable SSID placeholders ignored (good) but many captures have no usable SSID  
- OCR only helps if literal text matches venue name tokens  
- Distance is weak (tie-break only); two clubs 10 m apart with zero identity cues → `insufficient_evidence`  
- Depends on user having picked *something*  

---

### B. Fixture offline method (field-v1 labeling)

**Inputs**

| Input | Source |
|---|---|
| Capture GPS | EXIF/QuickTime |
| Candidate set | Nominatim reverse + Overpass ~120 m |
| Visual frames | Human inspection (neon, interior, PA, stage) |
| Web listings | Hotel→lounge, Mappls, etc. |
| Sister clips same pin | Same cluster inheritance |

**Decision rule**

```text
high   = ≥2 independent channels agree
         (GPS near place + map name and/or visible brand / unique interior)
medium = area known; trade name not unique
low    = conflict or branding-only / no GPS
never  = force nearest OSM node if others still plausible
```

**No formal score.** Human judgment with written confidence.

**Strengths**

- Works on **files only** (no Places keys, no radio)  
- Strong use of **on-screen brand** (same idea as signage, human-powered)  
- Explicit refusal under conflict (Juhu TWISTER ≠ Khar Twister)  
- Building+listing pattern (UniContinental → Twister Lounge)  

**Weaknesses**

- No user claim / place ID  
- OSM coverage thinner than Google for nightlife  
- No SSID/BSSID  
- Not automated; not reproducible as a scorer  
- Labeler may over-weight “famous venue on that street” if not careful (we tried not to)  

---

## Comparison table (disambiguation only)

| Capability | Snitch product | Fixture method | Winner for dense clusters |
|---|---|---|---|
| Candidate generation | Google / Foursquare live | OSM reverse + Overpass | **Product** (coverage) |
| Who asserts name | Snitcher pick | Offline labeler | **Product** (field reality) |
| Geometry envelope / adjacent flag | Yes, coded | Implicit “~120 m + accuracy tag” | **Product** (precise) |
| Signage / neon match | Automated OCR token match | Human frames | **Tie** (auto vs rich human) |
| Wi‑Fi / BSSID | Yes | No | **Product** |
| Distinctive interior (no text) | Weak (OCR needs text) | Strong human | **Fixtures** |
| Hotel → named lounge inside | Via POI graph if listed | Web listing | **Tie** |
| Cross-neighbourhood conflict check | Weak (not geographic story) | Explicit (Juhu vs Khar) | **Fixtures** |
| Never auto-pick under zero signals | `insufficient_evidence` | Unconfirmed label | **Tie** |
| Offline / historical video | Needs simulated session | Native | **Fixtures** |
| Audit of claim vs system | Discrepancy object | Notes only | **Product** |

---

## Can we combine them? Yes.

Policy constraint that must stay:

> **Recommend only — never autocorrect the user’s selected venue.**

Hybrid = **product claim + product VRR scoring + fixture-style evidence channels** as *extra inputs* into the same support model.

### Hybrid architecture

```text
                    ┌─────────────────────────────┐
                    │  USER SELECTED VENUE (claim) │
                    │  + place_provider_id optional│
                    └──────────────┬──────────────┘
                                   │
         ┌─────────────────────────┼─────────────────────────┐
         ▼                         ▼                         ▼
   GPS + envelope            Candidate list            Extra evidence
   (product)                 Google/FSQ (+ optional    (combined)
                             OSM enrich for cold
                             areas)
         │                         │                         │
         │                         │              ┌──────────┴──────────┐
         │                         │              ▼                     ▼
         │                         │     existing product:        fixture-style:
         │                         │     • SSID token match       • human/OCR neon
         │                         │     • BSSID registry         • distinctive
         │                         │     • signage OCR              interior cues
         │                         │                              • listing/building
         │                         │                                link score
         │                         │                              • cluster conflict
         │                         │                                (geo story)
         └─────────────────────────┴──────────────────────────────┘
                                   │
                                   ▼
                    scoreVenueResolutionCandidates (extended)
                                   │
                    confirms_selected | suggests_alternate |
                    insufficient_evidence | adjacent_ambiguity
                                   │
                                   ▼
                    Analyst / harness compares to human GT
```

### Concrete extensions to product scoring

Keep `support = Σ signal scores`. Add channels inspired by fixture practice:

| New / upgraded signal | Fixture analog | How to implement without breaking circularity |
|---|---|---|
| `visual_signage` (existing) | Human neon read | Keep blind OCR; improve OCR quality |
| `visual_brand_logo` (optional) | Distinctive sign without full name | Separate vision model **not** told claimed name; only logo/text detections |
| `building_anchor` | UniContinental → Twister | If selected venue’s place hierarchy / “located in” matches capture pin’s building POI |
| `cluster_conflict` (negative) | Juhu vs Khar TWISTER | If OCR text matches venue A’s tokens but capture GPS is far outside A’s known location envelope → penalize A, flag conflict |
| `interior_type_prior` (weak) | Club PA floor vs café | Weak prior only; never sole winner (same as fixture venue prior) |
| `osm_enrichment` (optional candidates) | Overpass list | Merge OSM candidates into nearby list when Google thin; **still no auto-pick** |

Do **not** add raw “Nominatim display_name wins” as a support signal (circular / nearest-POI trap).

### Unified confidence (combine both rubrics)

| Hybrid confidence | Meaning |
|---|---|
| **high** | User pick **and** ≥1 strong identity signal (SSID/BSSID/signage) **and** no adjacent ambiguity **or** multi-signal confirm |
| **medium** | User pick with geometry OK but identity support 0, **or** confirm with adjacent ambiguity |
| **low** | Discrepancy flagged, or insufficient_evidence, or cluster_conflict |

Maps fixture high/medium/low onto product VRR outcomes for harness scoring.

### Source side hybrid (brief)

Same pattern:

| Layer | Keep from product | Keep from fixtures |
|---|---|---|
| Auto assist | DSP `sourceClass` | — |
| Identity | ACR track ID | ACR as track GT |
| Human truth | source-review-v2 | fixture `human_source_label` |
| Visual rule | TV/live need corroboration | Same |

Combined eval:  
`DSP class → map to emitter` vs `fixture/human emitter` → confusion matrix.

---

## Harness recipe (combine without rewriting production first)

1. **Fixtures** supply human GT (`reported_location`, confidence, source labels).  
2. For each fixture, build a **synthetic submission**:  
   - `geolocation_start/end` from fixture `capture`  
   - `selected_venue` = fixture `reported_location` (or deliberately wrong for negative tests)  
   - radio empty (unsupported)  
   - optional: inject fake OCR string from fixture notes when neon was readable  
3. Run **`scoreVenueResolutionCandidates` / VRR** on that bundle + live or cached nearby POIs.  
4. Score outcomes:  
   - high-GT name → expect `confirms_selected` or `insufficient_evidence` (not a wrong alternate)  
   - low-GT unconfirmed → expect `insufficient_evidence` or adjacent ambiguity, not confident confirm  
5. Run **`analyzeAudioSource`** on fixture MP4; compare to `human_source_label` via taxonomy map.

That is the practical combine: **product code as SUT, fixture method as GT + extra visual groundings**.

---

## Which disambiguation is “better” after this comparison?

| Question | Answer |
|---|---|
| Better field system? | **Snitch product** (user claim + live POIs + radio + OCR + never auto-correct) |
| Better offline GT / honest refusal? | **Fixture rules** |
| Best long-term? | **Hybrid**: product VRR core + fixture-style visual/building/conflict signals + fixture/human GT for eval |

---

## Bottom line

**Yes, combine them.**

- Disambiguation **core** should remain Snitch’s:  
  `candidates × (SSID + signage + BSSID) + envelope adjacent flag + recommend-only`.  
- Fixture method contributes:  
  **human visual brand/interior judgment as GT**, **conflict checking across geography**, and **explicit confidence tiers** for harnesses.  
- Do **not** replace Places/user pick with Nominatim nearest.  
- Do **use** fixture labels to measure and later train improvements to product disambiguation.

See also:

- `docs/fixture-location-methodology.md`  
- `docs/fixture-source-methodology.md`  
- `server/pipeline/context.js` (`buildVenueResolutionReviewV2`, `scoreVenueResolutionCandidates`)  
- `server/venueFingerprints.js` (`scoreVenueCueMatch`, BSSID registry)
