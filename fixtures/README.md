# Field video fixtures (fixture-v1) — full set

> **Evaluation boundary:** the per-fixture sidecars below are capture metadata
> and legacy label references. New accuracy denominators must use the separate
> [independent ground-truth contract](./GROUND_TRUTH.md). In particular, an
> ACRCloud-derived identity cannot independently evaluate ACRCloud.

**19 matched video/JSON pairs** covering **every** source clip in
`/Users/madhavpatel/Downloads/madhav/`.

Path: `/Users/madhavpatel/Snitch_1/fixtures/`

## Layout

```text
fixtures/
  <fixture_id>.mp4
  <fixture_id>.json
  index.json
  README.md
```

## Capture profile

Videos are re-encoded toward the pilot capture profile in
`snitch_app_android/src/services/captureProfile.ts`:

- ~1080p H.264 (`libx264`), ~8 Mbps target
- AAC stereo audio @ 48 kHz
- **Preferred** duration 15–20 seconds

### Short sources (not padded)

Eight sources are **shorter than 15 s**. They are included as full-length
encodes **without padding or looping** (padding would corrupt audio identity
tests). Each JSON has:

```json
"media": { "profile_duration_compliant": false, ... }
```

Use `index.json` → `profile_duration_compliant` to filter harness cases that
require the strict pilot window.

| Band | Count |
|---|---|
| 15–20 s compliant | 11 |
| Under 15 s (full clip kept) | 8 |
| **Total** | **19** |

## Schema notes

- `fixture_id` + `video_sha256` bind JSON to exact MP4 bytes
- `music_status`: `identified` | `no_music` | `human_unknown`
- `human_source_label`: contract emitters/origins from `server/audio/contracts.js`
- `reported_location.location_confidence` + `location_basis` for provenance
- Wi‑Fi / Bluetooth: **unsupported** (not fabricated)
- Consent: all `approved_for_automated_testing: true`; most have faces

## Methodologies

| Topic | Doc |
|---|---|
| Location (GPS → map → visual confirm) | [`docs/fixture-location-methodology.md`](../docs/fixture-location-methodology.md) |
| Source (emitter + content origin) | [`docs/fixture-source-methodology.md`](../docs/fixture-source-methodology.md) |
| Build notes | [`docs/field-fixtures-v1.md`](../docs/field-fixtures-v1.md) |

## Full inventory

| fixture_id | source file | dur (s) | pilot OK | music_status | venue (conf) |
|---|---|---:|:---:|---|---|
| khar-social-001 | IMG_1107.MOV | 16.5 | yes | human_unknown | Khar Social (high) |
| bastian-001 | IMG_4343.MOV | 17.0 | yes | human_unknown | Bastian At The Top (high) |
| bastian-002 | IMG_4341.MOV | 8.7 | no | human_unknown | Bastian At The Top (high) |
| twister-khar-001 | IMG_5671.MOV | 18.0 | yes | identified | Twister / UniContinental (high) |
| twister-khar-002 | IMG_1555.MOV | 6.3 | no | identified | Twister / UniContinental (high) |
| twister-khar-003 | IMG_2072.MOV | 11.7 | no | human_unknown | Twister / UniContinental (high) |
| twister-khar-004 | IMG_2074.MOV | 12.8 | no | identified | Twister / UniContinental (high) |
| juhu-tara-001 | IMG_4769.MOV | 18.0 | yes | human_unknown | Juhu Tara TWISTER neon (low) |
| hammerzz-001 | IMG_8108.MOV | 17.5 | yes | human_unknown | Hammerzz Baga (high) |
| hammerzz-002 | IMG_8112.MOV | 7.5 | no | human_unknown | Hammerzz Baga (high) |
| goa-vagator-001 | IMG_1596.MOV | 18.0 | yes | identified | Vagator area club (medium) |
| sol-bar-001 | IMG_4110.MP4 | 18.0 | yes | human_unknown | Sol/Grey Goose bar (low) |
| sol-bar-002 | 2B97BFBA-….MP4 | 15.5 | yes | identified | Sol/Grey Goose bar (low) |
| concert-svp-001 | IMG_8874.MOV | 18.0 | yes | human_unknown | SVP Indoor Stadium (high) |
| linking-khar-001 | IMG_4828.MOV | 18.0 | yes | identified | Linking Rd club (medium) |
| linking-khar-002 | IMG_4824.MOV | 5.5 | no | human_unknown | Linking Rd club (medium) |
| asilo-001 | IMG_7851.MOV | 11.2 | no | identified | ASILO (high) |
| private-party-001 | 5A7785C0-….MP4 | 13.6 | no | human_unknown | Private/indoor (low) |
| party-indoor-001 | F6BA1DA9-….mov | 16.7 | yes | human_unknown | Indoor party (low) |

## Identified tracks (ground truth)

**Policy:** `music_status=identified` only if ACR on the **fixture MP4** scores **≥ 55**.  
Weaker hits live in `identity_assist` only — not `ground_truth.track`.  
See `CORRECTIONS.md` for demotions.

| fixture_id | title | artist | ISRC | ACR score |
|---|---|---|---|---|
| twister-khar-004 | Rolex | Ayo & Teo | USUYG1126838 | 100 |
| linking-khar-001 | Uff Teri Adaa | Shankar Mahadevan | INS180907643 | 64 |
| twister-khar-002 | Sahiba | Aditya Rikhari | INS182303606 | 64 |
| goa-vagator-001 | Paisa Mashup | Sonu Nigam | INV111305931 | 58 |

Demoted from identified (weak/miss on fixture re-run): `asilo-001`, `sol-bar-002`, `twister-khar-001`.

## How to verify

```bash
cd /Users/madhavpatel/Snitch_1/fixtures
python3 - <<'PY'
import json, hashlib
from pathlib import Path
idx = json.load(open('index.json'))
assert idx['count'] == 19
for m in idx['fixtures']:
    h = hashlib.sha256(Path(m['mp4']).read_bytes()).hexdigest()
    assert h == m['video_sha256'], m['fixture_id']
    d = json.load(open(m['json']))
    assert d['video_sha256'] == h
print('all 19 hashes match')
print('compliant', idx['profile_duration_compliant_count'])
print('noncompliant', idx['profile_duration_noncompliant_count'])
PY
```
