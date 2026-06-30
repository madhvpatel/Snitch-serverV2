# Source Analyser Experiments

This folder is for isolated source-analyser experiments that should not affect
the production server path.

The local experiment input folder is:

```text
/Users/madhavpatel/Downloads/madhav
```

The attached Colab notebook was used as the workflow reference: scan local
videos, extract audio, run source analysis, and review outputs. This version is
local-first and does not copy the Colab token or Drive-specific paths.

## Run

From the server root:

```bash
node experimental/source-analyser-runner.mjs --limit 3
```

To point at another folder:

```bash
node experimental/source-analyser-runner.mjs --input /path/to/videos --limit 3
```

The runner compares both classifier modes:

- `source-v1`
- `source-v2-fft`

Outputs are written to `experimental/output/`:

- `audio/`: extracted 16-bit 44.1 kHz WAV files
- `source-analysis-results.json`: full analyzer responses
- `source-analysis-summary.csv`: one row per file and classifier mode

## Notebook

Open `notebooks/source-analyser-experiments.ipynb` from this repo. The notebook
uses the same runner and defaults to `/Users/madhavpatel/Downloads/madhav`.

