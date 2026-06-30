# Snitch Authority Console

Static authority frontend for reviewing the `evidenceValidity/enforcementReadiness` case shape. It first tries the live server endpoint:

`/api/authority-prototype/cases`

If that endpoint is unavailable, it falls back to:

`../data/prototype-cases-new-shape.json`

Run it from the server root so the browser can fetch the JSON:

```sh
python3 -m http.server 8765
```

Open:

`http://127.0.0.1:8765/protoype%20ui/`

The UI is intentionally organized around three review questions:

- Is the venue confirmed?
- Is the song confirmed, and is the use playback or performance?
- Is the submitted evidence trustable?

It derives answers from the current case fields and presents them as an authority triage console with queue filters, readiness metrics, evidence previews, audit context, and agent handoff prompts.
