# Source-only evaluation

The source evaluation is deliberately separate from track identity and venue
resolution. It extracts the primary audio stream from every selected original
video and scores three different questions:

1. **Strict emitter:** exact `pa_system`, `small_speaker`, `personal_device`,
   `television`, or `live_performer` agreement.
2. **Coarse source:** venue playback (`pa_system` or `small_speaker`) versus
   personal device, television, or live performance.
3. **Content origin:** recorded music, TV/radio broadcast, or live performance,
   with `inconclusive` counted as an abstention.

The `legacyExact` descriptive tier includes only legacy fixture labels marked
`confidence=high` and `source_label_quality=exact`. It is **not** canonical
validation. The canonical `ground-truth-v1` source-label count is currently
zero. All other human labels are reported in a separate exploratory tier so
confidence and duration slices are visible without presenting provisional
assumptions as accuracy.

Run it against the original videos:

```bash
npm --prefix server run source:evaluate -- \
  --source-dir /Users/madhavpatel/Downloads/madhav \
  --output /Users/madhavpatel/Snitch_1/fixtures/runs/source-only-evaluation.json
```

The report includes confusion matrices, class recall, coverage/abstention,
label-confidence slices, and duration slices (`<10`, `10–19`, `20–39`, and
`>=40` seconds). It compares the stable and current FFT classifier on the same
clips. This is a descriptive paired comparison, not a tuning set.

## Evidence boundary

A fingerprint match can support `content_origin=recorded_music` because it
establishes that a recorded master is present. It must never change the
acoustic-emitter result: the same master could be playing through a club PA, a
small speaker, a television, or a phone. TV and live-performance labels need
separate visual or label evidence.

Single-phone-microphone PA versus small-speaker classification remains weak.
Room acoustics, phone automatic gain control, distance, obstruction, and mic
orientation can overwhelm the physical source signature. The coarse venue
playback classification is the more defensible product signal until a balanced
dataset includes personal-device, television, small-speaker, and live negative
examples.

The legacy sidecars are not yet the independent `ground-truth-v1` manifest.
Exact/high labels still require provenance adjudication before the resulting
percentages can be treated as external model validation.

## Current field-run finding (descriptive only)

The 2026-08-02 run processed all 19 original videos from 5.5 to 68.1 seconds.
Canonical validated source labels remain **0**. On the five legacy exact/high
labels, `source-v1` matched 3/5 strict emitters and `source-v2-fft` matched 4/5.
The current classifier recovered all four PA labels but classified the one live
concert as PA. Across the complete exploratory set it predicted `pa_system` for
all 19 clips. That is consistent with high recall on this PA-heavy collection,
but it shows no measured ability to discriminate PA from negative classes.

Audio-only content-origin coverage was 0/5 because the safe behavior is to
abstain. The production fusion path can now set `recorded_music` after a
separately established fingerprint match and can set TV/live only with direct
visual or label evidence. Those fused results need a new run with canonical
independent labels before an accuracy percentage is reported.
