# Snitch Custodian Portal Prototype

Open `index.html` from the repo root server:

```bash
python3 -m http.server 5000 --bind 127.0.0.1
```

Then visit:

```text
http://127.0.0.1:5000/experimental%20dashboard/index.html
```

## Live Data

The portal hydrates from:

```text
https://saige-unemotive-su.ngrok-free.dev/api/authority-prototype/cases
```

The portal renders every case returned by the live endpoint. Media URLs returned as `/media/...` are mapped to local `/data/assets/...` files so images and audio render from the port 5000 static server without ngrok's browser-warning interstitial. If the tunnel is unavailable, the UI falls back to the local curated case model so the review cockpit still renders.

## Product Direction

This version is an evidence triage cockpit for rights custodians, not a generic CRM.

- First screen is a triage table with integrity, venue confidence, source risk, review status, export readiness, blockers, and priority.
- Detail view uses an iPad-style single-column flow so case summary, evidence timeline/stack, media, and analyst decision panels share the same readable width.
- The portal constantly separates observed evidence, declared claims, machine inference, and adjudication gaps.
- The UI avoids overclaiming. Song identified ≠ venue infringement proven.
- Export actions are evidence-aware and disabled when venue, ownership, merchant, or license blockers remain unresolved.
