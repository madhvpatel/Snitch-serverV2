# Case Review Todo List by Signal

Grouped by the signal or analytics layer each task improves.

## Capture Integrity Signals

- [ ] Define when payload signature verification is expected in production.
- [ ] Keep payload signature as a tamper-resistance signal, but do not treat missing local/test signatures as automatic failure.
- [ ] Stop treating direct overlay as a likely blocker for app-native captures unless a real upload/tamper path exists.

## Rights and Legal Gate Signals

- [ ] Keep rights/license pending as expected until partner data is connected.
- [ ] Do not treat pending rights data as a system-processing failure during current review.
- [ ] Keep rights/license out of forensic score, but show it as a business/legal gate.

## Venue Attribution Signals

- [ ] Resolve adjacent venue ambiguity using more than GPS distance.
- [ ] Correlate selected venue, GPS envelope, interior visuals, signage, Wi-Fi SSID/BSSID, BLE/radio context, and nearby venue candidates.
- [ ] If Wi-Fi/radio or visual cues match an alternate venue better than the selected venue, recommend or correct to the alternate.
- [ ] If selected venue + Wi-Fi/radio + visual context agree, avoid over-penalizing nearby alternate venues.
- [ ] Support the submission flow where snitchers manually choose from probable nearby venues, while still detecting false selected-venue claims.
- [ ] Fix MacDougal/Minetta handling so `#THEALEHOUSE` supports MacDougal Street Ale House.
- [ ] Fix Taphaus/Bean Theory ambiguity so Taphaus Wi-Fi/interior cues can resolve Taphaus when valid.

## Visual Context Signals

- [ ] Prompt visual analysis to look for venue signage, interior identity, speaker placement, TV playback, laptop/phone playback, DJ booth, PA, ceiling/wall speakers, counter speakers, and small Bluetooth speakers.
- [ ] Use visual contradictions strongly: office, home, living room, screen test pattern, or private scene should block venue attribution.
- [ ] Treat hidden/ceiling venue speakers as possible when venue context supports them, but lower certainty if no speaker is visible.

## Audio Source Signals

- [ ] Add a no-music / silence / speech-only / office-ambience guardrail before assigning playback-source labels.
- [ ] Add home/private-space and TV/screen-media guardrails before assigning venue playback labels.
- [ ] Avoid treating office buzz, conversation, AC hum, or TV audio as venue speaker playback.
- [ ] Improve labels beyond `likely_pa_system`: use operational labels like small venue speaker, venue PA, TV/screen playback, live performer, personal device, inconclusive, no music.
- [ ] Distinguish small cafe venue speakers from large PA systems.
- [ ] Prefer backend source classifier output in UI, not text-only frontend heuristics.

## Song Identity Signals

- [ ] Create a script/workflow to retry song identification using Demucs-separated stems when raw audio returns unknown track.
- [ ] Keep raw-audio fallback, but mark reduced confidence when stems are unavailable.
- [ ] Do not over-score cases when Demucs fails.
- [ ] Treat background music present differently from specific protected track identified.
- [ ] Keep unknown-track cases out of enforcement-ready scoring until track identity is resolved.

## Case Quality and Disposition Analytics

- [ ] Define the canonical evidence dimensions: venue/source confidence, song identity confidence, enforcement confidence, rights/legal gate, and capture integrity.
- [ ] Split scoring into separate dimensions: venue/source confidence, song identity confidence, and enforcement confidence.
- [ ] Use `Monitor / Enrich` only for salvageable cases where venue/source evidence is plausible but song identity is missing.
- [ ] Use `Bad Case` for non-salvageable cases such as coordinate-only venues, home/private scenes, screen/test-pattern captures, silent clips, or no-music captures.
- [ ] Keep bad cases low-scored and extract only useful signals from them.
- [ ] Explain every score with the evidence signals that contributed to it.
- [ ] Investigate why unknown-track cases were previously scoring higher than known-track cases.

## Regression Cases by Signal

- [ ] Venue: `CASE-D49104` should resolve to Taphaus using Taphaus Wi-Fi/interior cues.
- [ ] Capture integrity: `CASE-D49104` should not use direct-overlay as a blocker for app-native capture.
- [ ] Song identity: `CASE-3D9055` should keep Taphaus venue/source confidence high but song confidence low because track is unknown.
- [ ] Song identity: `CASE-D66B86` should route to Monitor / Enrich unless track identity is resolved.
- [ ] Venue: `CASE-D66B86` should preserve Bean Theory venue/source evidence.
- [ ] Venue: `CASE-4884A7` should correct Minetta Tavern to MacDougal Street Ale House using `#THEALEHOUSE`.
- [ ] Venue: `CASE-76B5FB` should resolve strongly to MacDougal Street Ale House when selected venue, Wi-Fi, and visuals agree.
- [ ] Case quality: `CASE-B5CC3F` should stay Bad Case, score low, and extract coordinate-only/home/silent/test-pattern signals.
- [ ] Audio source: `CASE-C80CB8` should stay blocked as office/private-space no-music capture and avoid false small-speaker classification.
- [ ] Venue/source: `CASE-36BC1A` should preserve Blue Tokai venue attribution and classify light background venue music without identified song.
- [ ] Review scope: `CASE-DAAE2A` should be ignored for current scoring conclusions because it is old-build coordinate fallback.
- [ ] Audio source: `CASE-89CAB3` should classify as home TV recording, not venue playback.
- [ ] Review scope: `CASE-F535FB` should be ignored for current scoring conclusions because it is old-build.
