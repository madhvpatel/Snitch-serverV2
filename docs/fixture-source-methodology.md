# Fixture source methodology (field-v1)

How **audio source** labels were assigned for field fixtures in
`/Users/madhavpatel/Snitch_1/fixtures/`, how they relate to the app’s
source-review contract, and how sure we can be.

This is separate from **location** labeling
([`fixture-location-methodology.md`](./fixture-location-methodology.md))
and separate from **track identity** (`ground_truth.music_status` / ACR).

---

## Short answer

| Question | Answer |
|---|---|
| What is “source” here? | Where the sound is **coming from** (emitter) and what kind of content it is (origin) — not the video file path |
| How was it labeled? | Listen + energy cues + **visual** speakers/stage/TV + venue context; map to contract enums |
| How was it confirmed? | Prefer visual emitter (PA cabinet, performer, TV) agreeing with acoustic scene; never invent precision |
| Are we sure? | **High** only when emitter is visible or scene is unambiguous (stadium live set). Most bars are **medium** `pa_system` by convention, not lab measurement |

---

## What “source” means in the fixture schema

Each JSON has:

```json
"human_source_label": {
  "acoustic_emitter": "pa_system",
  "content_origin": "recorded_music",
  "confidence": "medium",
  "basis": ["audio", "visible_speaker", "venue_context"]
}
```

These enums match the app contract in `server/audio/contracts.js`:

### `acoustic_emitter` (allowed)

| Value | Meaning |
|---|---|
| `pa_system` | Venue / room PA or installed club sound |
| `small_speaker` | Portable / shelf Bluetooth-style speaker |
| `personal_device` | Phone, laptop, tablet speaker of a person |
| `television` | Sound primarily from a TV set |
| `live_performer` | Live vocalist/band/DJ performing into a live rig |
| `other` | Known but outside the list |
| `inconclusive` | Cannot choose |

### `content_origin` (allowed)

| Value | Meaning |
|---|---|
| `recorded_music` | Pre-recorded track or DJ mix of recorded tracks |
| `television_broadcast` | TV programme / ads as the music source |
| `radio_broadcast` | Radio |
| `live_performance` | Live performance content (not just PA playing a CD) |
| `other` / `inconclusive` | As named |

### Related but different fields

| Field | Question it answers |
|---|---|
| `human_source_label.*` | **How** is sound being emitted / what kind of content? |
| `ground_truth.music_status` | Is there recorded music, and **which track** (if known)? |
| `ground_truth.track` | Title / artist / ISRC when `music_status = identified` |
| `reported_location` | **Where** was the capture? |

A clip can be:

- `music_status: identified` + `acoustic_emitter: pa_system` (club PA playing a known Bollywood track)
- `music_status: human_unknown` + `acoustic_emitter: live_performer` (concert; track not labeled)
- `music_status: human_unknown` + `content_origin: inconclusive` (bar with TV + possible background music)

We deliberately **do not** collapse source into the old boolean `speaker: true/false`.

---

## Pipeline used for this batch

```text
Original video + extracted audio sample
        │
        ▼
[1] Acoustic scene (ear + simple energy stats)
        │  continuous beat / loud room vs speech-only vs live stage
        ▼
[2] Visual emitter scan (frames)
        │  PA cabinets, stage performer, TV screens, small speakers, phones
        ▼
[3] Venue / event context
        │  bar_restaurant_cafe vs dj_night vs stadium concert
        ▼
[4] Optional ACR assist (track only)
        │  supports "recorded music present"; does NOT prove emitter type
        ▼
[5] Map to contract enums + confidence + basis[]
        │
        ▼
human_source_label in fixture JSON
```

No ML source classifier output was frozen as ground truth for this batch.
Labels are **human-assigned** for the pilot harness (with ACR only helping
music identity).

---

## Step 1 — Acoustic scene

### What we looked at

- Overall loudness / RMS energy of a ~12 s mono extract  
- Whether energy looked continuous (music bed) vs bursty (speech, claps)  
- Live concert “feel” (crowd + stage PA + low ZCR / high energy) vs bar chatter  

### What this can and cannot show

| Can suggest | Cannot prove |
|---|---|
| Music-like energy is present | Exact speaker brand or wattage |
| Room is “loud club” vs “quiet talk” | Whether source is PA vs neighbour bleed |
| Live show vs background playlist (sometimes) | ISRC / rights owner |

**`no_music`** would require a clear absence of recorded music (speech/ambient
only). None of the ten long fixtures met that bar cleanly, so
`music_status: no_music` was unused. That is different from source labeling:
even with music present, emitter can still be `inconclusive`.

---

## Step 2 — Visual confirmation of the emitter (main confirm step)

Same philosophy as location: **do not upgrade confidence without a second
channel**.

| Visual evidence | Prefer emitter | Prefer origin |
|---|---|---|
| Large hanging / stacked PA cabinets | `pa_system` | usually `recorded_music` or live-fed PA |
| DJ booth / dance floor LED walls, no band | `pa_system` | `recorded_music` |
| On-stage singer/band + phones up | `live_performer` | `live_performance` |
| Dominant TV screen, bar-level volume | `television` (if audio seems TV-led) | `television_broadcast` |
| Person holding phone playing audio | `personal_device` | often `recorded_music` |
| No speaker visible, bar ambient only | `pa_system` **or** `inconclusive` | often `recorded_music` at **medium/low** confidence |

### Confirmation rule for source

| Confidence | Rule |
|---|---|
| **high** | Emitter visible **or** scene is unambiguous (e.g. stadium live set with performer in frame) **and** audio matches |
| **medium** | Venue type implies installed PA / playlist, but speaker not clearly framed; audio is music-like |
| **low** | Weak audio + weak visual; guess from “looks like a bar” only |
| use `inconclusive` | Competing sources (e.g. TV + possible PA) cannot be ranked |

### Concrete examples from this batch

| Fixture | Why this source label |
|---|---|
| `hammerzz-001` | **Visible large PA** + club floor → `pa_system` / `recorded_music` / **high** |
| `bastian-001` | Ceiling speakers / lounge PA-like install in frame + music bed → `pa_system` / medium |
| `concert-svp-001` | **Visible live performer** on stadium stage → `live_performer` / `live_performance` / **high** |
| `khar-social-001` | TV visible **and** bar ambient; cannot isolate TV vs PA music → emitter `pa_system` (venue default) but origin **`inconclusive`** / medium |
| `linking-khar-001` / `goa-vagator-001` | Club context + strong ACR track hits → `pa_system` / `recorded_music` / high (origin supported by ID; emitter still contextual) |
| `juhu-tara-001` | Party audio + neon venue vibe only → `pa_system` / low |

---

## Step 3 — Venue / event context (weak prior, not proof)

`reported_location.event_type` was used as a **prior**, not a hard rule:

| event_type | Source prior |
|---|---|
| `bar_restaurant_cafe` | Often `pa_system` + `recorded_music` (or TV) |
| `dj_night` | Stronger prior for `pa_system` + `recorded_music` |
| `other` (stadium concert) | Prior for `live_performer` + `live_performance` |

Priors never overrode a clear visual conflict (e.g. would not label a visible
phone speaker as `pa_system` just because the GPS said “bar”).

---

## Step 4 — ACRCloud’s role (and non-role)

ACR was used for **track identity** only (`ground_truth.track` when score was
usable).

| ACR result | Effect on source |
|---|---|
| Strong track match | Supports `content_origin: recorded_music` and `music_status: identified` |
| No match | Does **not** mean `no_music`; often `human_unknown` |
| Live concert / mashup / low score | Does not force emitter type |

ACR **cannot** tell PA vs small speaker vs phone. Emitter always came from
human visual/acoustic judgment.

---

## Step 5 — Basis tags

`basis` lists evidence channels used for that label:

| Tag | Meaning |
|---|---|
| `audio` | Heard / energy analysis of the clip |
| `visible_speaker` | PA or speaker hardware in frame |
| `visible_performer` | Live performer in frame |
| `visible_television` | TV in frame (may or may not own the audio) |
| `venue_context` | Bar/club/stadium type from location + scene |

High-confidence rows should usually include a **visual** basis tag, not only
`venue_context`.

---

## Per-fixture source scorecard (all 19)

| fixture_id | acoustic_emitter | content_origin | conf | Main evidence | Residual risk |
|---|---|---|---|---|---|
| `hammerzz-001` | `pa_system` | `recorded_music` | high | Visible PA + club audio | Track unknown |
| `hammerzz-002` | `pa_system` | `recorded_music` | medium | Same venue cluster; short | Emitter not framed |
| `concert-svp-001` | `live_performer` | `live_performance` | high | Visible stage performer | Artist/track unknown |
| `goa-vagator-001` | `pa_system` | `recorded_music` | high | Club scene + ACR track | Emitter not framed clearly |
| `linking-khar-001` | `pa_system` | `recorded_music` | high | Club + strong ACR | Emitter not framed in main window |
| `linking-khar-002` | `pa_system` | `recorded_music` | medium | LED multi-level club visual | Very short; no ACR hit |
| `bastian-001` | `pa_system` | `recorded_music` | medium | Lounge speakers + music bed | Track unknown |
| `bastian-002` | `pa_system` | `recorded_music` | medium | Same venue as bastian-001 | Short clip |
| `twister-khar-001` | `pa_system` | `recorded_music` | medium | Party room + ACR (weaker score) | Emitter not wordmark-confirmed |
| `twister-khar-002` | `pa_system` | `recorded_music` | medium | Same venue + ACR Sahiba | Short (~6 s) |
| `twister-khar-003` | `pa_system` | `recorded_music` | medium | Same venue cluster | No ACR hit; short |
| `twister-khar-004` | `pa_system` | `recorded_music` | high | Same venue + ACR Rolex (100) | Short |
| `sol-bar-001` | `pa_system` | `recorded_music` | medium | Bar playlist energy | No GPS; emitter assumed |
| `sol-bar-002` | `pa_system` | `recorded_music` | medium | Same venue family + ACR hit | Emitter assumed |
| `asilo-001` | `pa_system` | `recorded_music` | medium | Club confetti scene + weak ACR | Short; weak score |
| `khar-social-001` | `pa_system` | **`inconclusive`** | medium | Bar + **TV** visible | TV vs PA music mix |
| `juhu-tara-001` | `pa_system` | `recorded_music` | low | Party audio + neon only | Weak visual emitter |
| `private-party-001` | `inconclusive` | `recorded_music` | low | Indoor dance; no GPS | Could be small/personal speaker |
| `party-indoor-001` | `inconclusive` | `recorded_music` | low | Group dance re-export | Emitter unknown |

---

## How sure are we about source?

### Relatively sure

1. **`concert-svp-001` is live performance content** from a stage performer  
   (not a café Bluetooth speaker playing Spotify as the sole story).
2. **`hammerzz-001` has a venue PA-class install** (cabinets in frame).  
3. **Several clips contain recorded music** when ACR returned a coherent track  
   with usable score (`linking-khar-001`, `goa-vagator-001`, `sol-bar-002`, …).

### Not sure / deliberately soft

| Uncertainty | Why |
|---|---|
| Exact emitter for most bars | Hardware often off-camera; we default to `pa_system` for commercial rooms |
| TV vs PA at Khar Social | Both plausible; origin left `inconclusive` |
| Bleed from adjacent room/street | Phone mic cannot isolate legally |
| “PA” vs “small_speaker” boundary | Not measured (no SPL / multi-mic geometry) |
| Live rig still uses PA | `live_performer` describes **content production**, not “no speakers” |

### Accuracy layers (source)

| Layer | Question | Certainty in this batch |
|---|---|---|
| A. Music-like signal present | Is there non-speech musical energy? | High for most club/bar clips |
| B. Content class | Recorded vs live vs TV | High for concert; medium elsewhere |
| C. Emitter class | PA vs small vs personal vs TV | **High only with visible hardware / stage**; else medium/low |
| D. Classifier-ready ground truth | Safe to train a model as hard labels? | **No** for medium/low without human re-review |

For training a source classifier, treat **high + visual basis** rows as
primary positives; treat medium `pa_system` as weak labels.

---

## What we did *not* do

| Avoided | Instead |
|---|---|
| Boolean only (`speaker: true`) | Full emitter + origin enums |
| Fabricating `small_speaker` / `personal_device` without evidence | Almost unused in this batch |
| Claiming lab-grade source separation | Confidence tiers + notes |
| Using ACR score as emitter proof | ACR only for track / recorded-music support |
| Labeling `no_music` on loud venues | Used `human_unknown` or `identified` |

---

## Relation to product source-review

App / server side:

- Contract enums: `server/audio/contracts.js` (`ACOUSTIC_EMITTER`, `CONTENT_ORIGIN`)  
- Automated assist is explicitly **not validated** as sole authority
  (`sourceClassifierRole: 'analyst_assistance_not_validated'` in audio policy)  
- Human source reviews are a first-class path in the product model  

These fixture labels are **human provisional GT for harness tests**, aligned to
that contract vocabulary. They are not a substitute for analyst review on
production cases.

---

## Improving source labels (v2)

Human inputs that would tighten this set:

1. Confirm whether Khar Social audio was **TV-led** vs **room playlist**  
2. Confirm sol-bar / Linking / Vagator emitter (photo of speaker if any)  
3. Name the SVP concert artist (still `live_performer`, better notes)  
4. Provide any true **`no_music`** and **`personal_device`** examples (≥15 s)  

Schema improvements:

- Add `source_basis` detail object (same idea as location_basis)  
- Optional `competing_sources: ["television", "pa_system"]` for mixed rooms  
- Store ACR score next to track when music is identified  

---

## Bottom line

**Source** in these fixtures means **acoustic emitter + content origin**, using
the same contract values as the app.

Labels were assigned by **audio scene + visual emitter check + venue prior**,
with ACR only helping **track / recorded-music** identity.

We are **confident** about live stadium performance and clearly visible PA
cabinets. We are **only moderately confident** that most bar music is
“venue PA playing recorded music,” and we marked mixed cases (TV + bar) as
`content_origin: inconclusive` rather than over-claiming.
