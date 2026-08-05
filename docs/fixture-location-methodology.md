# Fixture location methodology (field-v1)

How venue and capture locations were assigned for the field video fixtures in
`/Users/madhavpatel/Snitch_1/fixtures/` (**all 19 source videos** from
`/Users/madhavpatel/Downloads/madhav/`), how they were confirmed, and how sure
we can be about them.

This is **labeler methodology for test data**, not a product claim that Snitch
has legally proved a merchant location.

---

## Short answer

| Question | Answer |
|---|---|
| How were locations identified? | Phone GPS in the original video → reverse geocode → nearby OSM POIs → visual check of frames → light web cross-check when still ambiguous |
| How were they confirmed? | Prefer **two independent signals** agreeing (e.g. GPS + readable venue sign, or GPS + OSM amenity at that point) |
| Are they “accurate”? | **Capture coordinates** are as accurate as the phone’s recorded fix (often ~15–50 m). **Venue names** are only high-confidence when GPS and identity evidence align. Several fixtures are deliberately labeled unconfirmed |

We are **not** equally sure about every fixture. Confidence is written below and
in each fixture’s notes.

---

## Pipeline (step by step)

```text
Original .MOV / .MP4
        │
        ▼
[1] Extract capture metadata (ffprobe)
        │  lat/lng + horizontal accuracy when present
        ▼
[2] Reverse geocode (Nominatim / OpenStreetMap)
        │  “What place name sits on this coordinate?”
        ▼
[3] Nearby POI query (Overpass) if reverse geocode is only a road
        │  bars / pubs / restaurants / nightclubs within ~120 m
        ▼
[4] Visual confirmation (sample frames from the video)
        │  neon signs, stage, bar layout, PA speakers, room type
        ▼
[5] Web cross-check only when needed
        │  hotel page, Mappls, known lounge name for that address
        ▼
[6] Assign confidence + write reported_location
        │  high / medium / low; never invent Wi‑Fi or Bluetooth
        ▼
fixture JSON (capture + reported_location + notes)
```

Music identity (ACRCloud) is a **separate** pipeline. It does **not** decide
location.

---

## Step 1 — Capture coordinates (device evidence)

### What we used

For original iPhone movies, QuickTime tags were read with `ffprobe`:

| Tag | Meaning |
|---|---|
| `com.apple.quicktime.location.ISO6709` | Lat / lng / altitude string |
| `com.apple.quicktime.location.accuracy.horizontal` | Horizontal accuracy in metres |
| `com.apple.quicktime.creationdate` | Local capture time (context only) |
| `com.apple.quicktime.model` | Device model (context only) |

Example (source `IMG_1107.MOV`):

```text
location.ISO6709 = +19.0682+072.8380+020.015/
location.accuracy.horizontal ≈ 15.23 m
```

Those numbers became `capture.start` / `capture.end` in the fixture JSON.
For short clips with a single fix, start and end were set to the same point
(no fabricated drift).

### What this means

- **Capture location** answers: “Where did the phone think it was while
  recording?”
- It does **not** by itself prove the legal trading name of the business.
- Accuracy is the phone’s horizontal accuracy field (typically ~15–50 m in
  this batch). Indoors and dense urban canyons can be worse than the tag claims.

### Gaps

Some sources had **no** location tags:

- Shared / re-exported clips (e.g. Snapchat-style, UUID-named MP4s)
- `sol-bar-001` / `sol-bar-002` → venue name uncertain, `capture` lat/lng null

We did **not** invent coordinates for those.

---

## Step 2 — Reverse geocode (name the point)

### Tool

[OpenStreetMap Nominatim](https://nominatim.openstreetmap.org/) reverse API:

```text
GET .../reverse?lat={lat}&lon={lng}&format=json&zoom=18&addressdetails=1
```

User-Agent identified the offline labeling job; requests were rate-limited
(~1 request/second).

### What reverse geocode can return

| Result type | How we treated it |
|---|---|
| Named amenity (`class=amenity`, e.g. pub/restaurant) | Strong candidate for `venue_name` |
| Named leisure (stadium) | Strong for event venues |
| Only a road / neighbourhood | **Not** a venue name — go to Step 3 |
| Hotel / tourism | Useful building anchor; lounge name may need Step 3–5 |

### Examples from this batch

| Capture coords | Nominatim highlight | Fixture |
|---|---|---|
| 19.0682, 72.8380 | **Khar Social** (pub) | `khar-social-001` |
| 19.0249, 72.8415 | **Bastian At The Top** (restaurant) | `bastian-001` |
| 18.9942, 72.8240 | **ASILO** (bar) — used for short unused clips; pattern for Mahalakshmi |
| 18.9866, 72.8154 | **SVP Indoor Stadium** area | `concert-svp-001` |
| 19.0707, 72.8397 | Only **3rd Road**, Khar | needed Step 3 → UniContinental / Twister |
| 19.0812, 72.8346 | Only **Linking Road** | still no solid club name |

### Limits of reverse geocode

- OSM can map the **wrong** amenity as “nearest” if density is high.
- A pin 30 m off can jump to a neighbouring shop.
- OSM data can be incomplete or outdated in India nightlife areas.
- Therefore reverse geocode alone is **not** treated as final confirmation.

---

## Step 3 — Nearby POI confirmation (Overpass)

When reverse geocode returned only a street, we queried Overpass for amenities
within about **120 m**:

```text
amenity ~ bar|pub|restaurant|cafe|nightclub
tourism ~ hotel|hostel
leisure ~ stadium
```

### Why 120 m?

Phone accuracy tags were often 15–50 m. A ~100–150 m search radius absorbs
GPS error without swallowing half the city. It is still a **heuristic**, not a
proof radius.

### Useful hits

| Cluster | Nearby OSM names | Outcome |
|---|---|---|
| Khar 3rd Road | **The UniContinental** (hotel) | Combined with public pages → Twister Lounge |
| Baga | **Hammerzz** (nightclub) | Used for `hammerzz-001` |
| Juhu Tara | Bora Bora, Tap Resto Bar, Shiv Sagar, … | No clear “TWISTER” match → leave unconfirmed |

### Empty or weak results

Linking Road and some Juhu queries returned little usable club naming. We kept
`reported_location.venue_name` descriptive (“Unconfirmed multi-level club — …”)
rather than guessing a brand.

---

## Step 4 — Visual confirmation (the key “confirm” step)

GPS and OSM answer “where was the phone / what is mapped there?”  
Video answers “does the **scene** match that place?”

### How frames were inspected

For each source clip we extracted several stills (early / mid / late) with
ffmpeg, then inspected for:

| Visual cue | What it supports |
|---|---|
| Readable venue neon / wordmark | Direct venue identity |
| Distinctive interior (e.g. cave lounge) | Match to known venue photos / brand |
| Large PA cabinets, LED walls, dance floor | `dj_night` / club, not a quiet café |
| Stage + audience phones | Live concert / stadium |
| TV screens only | Possible TV audio, weaker music-source claim |
| No readable sign | Do not upgrade confidence |

### Confirmation rule used

Treat a **venue name as high confidence** only when **at least two** of these
agree:

1. Capture GPS near the claimed place  
2. Reverse geocode or Overpass names that place (or its building)  
3. On-screen branding / distinctive architecture matching that place  

If only GPS + neighbourhood exists → **medium** (area yes, trade name no).  
If only signage or only no-GPS interior → **low**.

### Concrete confirmations

| Fixture | GPS | Map / OSM | Visual | Confidence |
|---|---|---|---|---|
| `khar-social-001` | Yes (Khar Social pin) | Amenity name | Bar interior, TV, taps | **High** |
| `bastian-001` | Yes (Bastian pin) | Amenity name | Readable **Bastian** neon, cave lounge | **High** |
| `twister-khar-001` | Yes (UniContinental) | Hotel + public “Twister Lounge” at that hotel | Party interior (no wordmark in chosen frames) | **High** for building / lounge system; name from hotel mapping |
| `hammerzz-001` | Yes (Baga) | Nightclub **Hammerzz** | Club PA + neon stage | **High** for club at that pin |
| `concert-svp-001` | Yes (stadium area) | Stadium | Live stage, phones up | **High** for venue type + stadium; artist unknown |
| `goa-vagator-001` | Yes (Vagator road) | Nearby cafés only, no club name | Purple club dance floor | **Medium** (area only) |
| `linking-khar-001` | Yes (Linking Road) | Weak POI list | Multi-level club LEDs (sister short clip) | **Medium** |
| `juhu-tara-001` | Yes (Juhu Tara) | Mixed restaurants/pubs | **TWISTER** neon; not UniContinental GPS | **Low** trade name |
| `sol-bar-*` | **No** | n/a | Sol / Grey Goose / American bar signs | **Low** (same venue family only) |

### Important visual trap

`juhu-tara-001` shows **TWISTER** neon but GPS is **Juhu Tara Road**, not
Khar 3rd Road UniContinental. We deliberately **did not** force the Khar
Twister Lounge name onto the Juhu clip. Same word on a neon does not mean same
legal venue.

---

## Step 5 — Web cross-check (secondary only)

Used when Steps 1–4 left a plausible building without a lounge name, or to
sanity-check a famous pin.

Examples:

- UniContinental hotel pages / Mappls → **Twister Lounge / Twister Bar** at
  3rd Road Khar West (matches GPS cluster for `twister-khar-001`).
- Nominatim search for “Hammerzz Baga”, “Bastian At The Top Dadar”,
  “Khar Social Mumbai” → coordinates consistent with capture tags.

Web pages can be wrong or outdated. They never override a **direct conflict**
(e.g. neon + GPS pointing at different neighbourhoods).

---

## Step 6 — What gets written into fixture JSON

| Field | Role | Trust |
|---|---|---|
| `capture.start` / `capture.end` | Device-reported position + accuracy | As good as EXIF/QuickTime; null if missing |
| `reported_location.venue_name` | Human/labeler claim for the pilot | Only as good as confidence tier |
| `reported_location.address` | Postal / road string from OSM or public page | Approximate |
| `reported_location.place_provider_id` | Google/Foursquare ID | **null** in this batch (not fabricated) |
| `reported_location.event_type` | Snitch declared-context vocabulary | From scene (bar / dj_night / other) |
| `ground_truth.notes` / fixture README | Uncertainty and conflicts | Required reading for harness authors |

Wi‑Fi and Bluetooth were marked **unsupported**, not guessed.

---

## How sure are we, really?

### What we can be relatively sure about

1. **Phone position (when tags exist)**  
   The device wrote those coordinates into the file. Typical horizontal
   accuracy tags in this set: ~15–50 m. That is good enough for
   “this block / this venue footprint” testing, not for surveying property
   lines.

2. **High-confidence venue names**  
   For `khar-social-001`, `bastian-001`, `hammerzz-001`, and
   `concert-svp-001`, independent signals line up (GPS + map name and/or
   on-screen identity). Residual risk is still real (OSM error, indoor GPS
   offset, multi-tenant buildings).

3. **Scene type**  
   Even when trade name is unknown, we can usually tell bar vs club vs live
   stadium from audio energy + visuals. That supports `event_type` and
   `acoustic_emitter` more than merchant identity.

### What we are *not* sure about

| Uncertainty | Why it remains |
|---|---|
| Exact trade name on medium/low fixtures | No readable sign and/or weak OSM nightlife mapping |
| Whether the person was *inside* the named polygon | GPS can be 20–50 m off; multi-storey buildings share footprints |
| Whether “nearest OSM amenity” is the true source of music | Music can bleed from next door; phone can be on the street |
| sol-bar name and city | No GPS; branding only |
| juhu TWISTER neon identity | Conflicts with Khar Twister mapping |
| Live concert artist at SVP | Visual only; not labeled |

### Accuracy is multi-layered

Do not collapse “location accuracy” into one number:

| Layer | Question | Certainty in this batch |
|---|---|---|
| A. Capture GPS present | Did the file contain a fix? | High for most iPhone MOVs; null for some |
| B. Capture GPS precision | How many metres of error? | Roughly tag accuracy (~15–50 m); not re-surveyed |
| C. Neighbourhood / road | Correct suburb / street? | High when GPS present |
| D. Building / venue footprint | Right building? | Medium–high for high-confidence set |
| E. Legal trading name | Correct merchant for licensing? | **Only high-confidence rows; others are provisional** |

For product liability / rights work, **E requires human investigation** (visit,
receipt, staff statement, licensed place ID). These fixtures are for **pipeline
and harness testing**, not for sending demand letters.

---

## Per-fixture location scorecard (all 19)

| fixture_id | Capture GPS | Venue name certainty | Primary confirmation path |
|---|---|---|---|
| `khar-social-001` | Yes (~15 m) | High | GPS → Nominatim “Khar Social” → bar interior |
| `bastian-001` | Yes (~27 m) | High | GPS → Nominatim “Bastian At The Top” → **Bastian** neon |
| `bastian-002` | Yes (~34 m) | High | Same GPS pin as bastian-001 (short sister clip) |
| `twister-khar-001` | Yes (~20 m) | High (lounge at UniContinental) | GPS → hotel UniContinental → public Twister Lounge listing |
| `twister-khar-002` | Yes (~17 m) | High | Same UniContinental GPS cluster; origami décor interior |
| `twister-khar-003` | Yes (~17 m) | High | Same UniContinental GPS cluster |
| `twister-khar-004` | Yes (~45 m) | High | Same cluster; poorer accuracy tag |
| `hammerzz-001` | Yes (~19 m) | High | GPS → Overpass/Nominatim Hammerzz → club PA/neon |
| `hammerzz-002` | Yes (~38 m) | High | Same Baga GPS cluster as hammerzz-001 |
| `asilo-001` | Yes (~36 m) | High | GPS → Nominatim ASILO |
| `concert-svp-001` | Yes (~53 m) | High (stadium); artist unknown | GPS → stadium reverse geocode → live stage visual |
| `goa-vagator-001` | Yes (~15 m) | Medium (area only) | GPS Vagator road; club name unconfirmed |
| `linking-khar-001` | Yes (~17 m) | Medium | GPS Linking Road; club brand unconfirmed |
| `linking-khar-002` | Yes (~20 m) | Medium | Same pin as linking-khar-001; LED multi-level visual |
| `juhu-tara-001` | Yes (~33 m) | Low | GPS Juhu Tara; TWISTER neon; **not** mapped as Khar Twister |
| `sol-bar-001` | No | Low | Visual brand cues only |
| `sol-bar-002` | No | Low | Same visual venue family as sol-bar-001 |
| `private-party-001` | No | Low | Indoor private-looking space only |
| `party-indoor-001` | No | Low | Snapchat re-export; no GPS |

---

## What would make locations more certain

Human inputs that would raise medium/low rows to high:

1. **Named venue for sol-bar** (and optional city / Google place ID)  
2. **Named club for Linking Road** multi-level venue  
3. **Named club for Vagator** purple party clip  
4. **Confirm or rename** juhu-tara TWISTER neon venue  
5. **Concert artist / event** for SVP  
6. Optional: Google/Foursquare `place_provider_id` from the real capture app flow  

Process improvements for a v2 labeling pass:

- Store `location_basis` explicitly in JSON (`gps_exif`, `nominatim`,
  `overpass`, `visible_sign`, `web_listing`, `human_confirm`)  
- Store raw ISO6709 string and accuracy next to rounded lat/lng  
- Prefer place IDs from the mobile app’s venue picker when available  
- Never upgrade confidence on reverse geocode alone  

---

## Anti-patterns we avoided

| Bad practice | What we did instead |
|---|---|
| Invent lat/lng for clips without GPS | Left null |
| Force Khar Twister onto Juhu TWISTER neon | Kept conflict in notes; low confidence |
| Fabricate Wi‑Fi / Bluetooth | Marked unsupported |
| Treat ACR song ID as location evidence | Separate pipelines |
| Claim “legal proof of venue” | Document confidence tiers for test use only |

---

## Relation to other docs

- Fixture inventory and music labels: `docs/field-fixtures-v1.md`  
- Folder layout and hash verify: `fixtures/README.md`  
- Capture duration/bitrate target: `snitch_app_android/src/services/captureProfile.ts`  
- Declared `event_type` vocabulary: `server/captureContext.js`  

---

## Bottom line

**Locations were not guessed from thin air.** They were derived from device GPS
when present, named via OpenStreetMap tools, and **confirmed** when a second
channel (on-screen branding and/or a tightly matching mapped amenity / known
hotel lounge) agreed.

**Accuracy is conditional:**

- Capture coordinates: trustworthy as phone metadata (metre-scale, not survey-grade).  
- High-confidence venue names: good enough for pilot harness and regression tests.  
- Medium/low venue names: **area or visual family only** — do not treat as
  merchant ground truth until a human confirms.
