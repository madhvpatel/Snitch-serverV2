# Field fixtures v1 — what was built

## What was missing

The emulator pilot needed real paired video + ground-truth labels. Synthetic
ablation JSON existed under `server/audio/fixtures/`, but there were no field
MP4s with:

- stable `fixture_id` + SHA-256 binding  
- `no_music` vs `human_unknown` distinction  
- source-label categories (`acoustic_emitter`, `content_origin`)  
- consent/usage flags  

## What changed

Created **`/Users/madhavpatel/Snitch_1/fixtures/`** with **19 matched pairs**
(`*.mp4` + `*.json`) covering **every** file in
`/Users/madhavpatel/Downloads/madhav/`.

Each MP4 is re-encoded toward the pilot capture profile (`captureProfile.ts`:
~1080p H.264 ~8 Mbps, AAC audio).

- **11** clips meet the 15–20 s pilot duration band  
- **8** are shorter than 15 s: full source kept, **no padding/looping**, flagged
  `media.profile_duration_compliant: false`

## Methodologies

| Topic | Doc |
|---|---|
| Location | [`fixture-location-methodology.md`](./fixture-location-methodology.md) |
| Audio source | [`fixture-source-methodology.md`](./fixture-source-methodology.md) |
| Folder index | [`../fixtures/README.md`](../fixtures/README.md) + `index.json` |

## Music labels

| music_status | Meaning |
|---|---|
| `identified` | Title/artist present; ISRC when known (ACR-assisted provisional GT) |
| `human_unknown` | Music/performance may be present; track not reliably named |
| `no_music` | No recorded music — **unused** in this batch |

## How to verify

```bash
cd /Users/madhavpatel/Snitch_1/fixtures
python3 -c "import json; print(json.load(open('index.json'))['count'])"  # expect 19
```

See `fixtures/README.md` for the full hash-verify script.

## Noise vs product issues

- Short clips are a **source limitation**, not a harness bug  
- Wi‑Fi/Bluetooth intentionally unsupported  
- ACR scores vary; weak scores are noted in fixture notes  
