# Case Review Todo List

Sorted by dependency and impact. Earlier phases should be done first because later scoring, UI, and case fixes depend on them.

## Phase 1 - Ground Rules and Data Contracts

- [ ] Define the canonical evidence dimensions: venue/source confidence, song identity confidence, enforcement confidence, rights/legal gate, and capture integrity.
- [ ] Keep rights/license pending as expected until partner data is connected.
- [ ] Do not treat pending rights data as a system-processing failure during current review.
- [ ] Keep rights/license out of forensic score, but show it as a business/legal gate.
- [ ] Define when payload signature verification is expected in production.
- [ ] Keep payload signature as a tamper-resistance signal, but do not treat missing local/test signatures as automatic failure.
- [ ] Stop treating direct overlay as a likely blocker for app-native captures unless a real upload/tamper path exists.
- [ ] Support the submission flow where snitchers manually choose from probable nearby venues, while still detecting false selected-venue claims.

## Phase 2 - Evidence Extraction Guardrails

- [ ] Add a no-music / silence / speech-only / office-ambience guardrail before assigning playback-source labels.
- [ ] Add home/private-space and TV/screen-media guardrails before assigning venue playback labels.
- [ ] Avoid treating office buzz, conversation, AC hum, or TV audio as venue speaker playback.
- [ ] Prompt visual analysis to look for venue signage, interior identity, speaker placement, TV playback, laptop/phone playback, DJ booth, PA, ceiling/wall speakers, counter speakers, and small Bluetooth speakers.
- [ ] Use visual contradictions strongly: office, home, living room, screen test pattern, or private scene should block venue attribution.
- [ ] Treat hidden/ceiling venue speakers as possible when venue context supports them, but lower certainty if no speaker is visible.

## Phase 3 - Venue Attribution Core

- [ ] Resolve adjacent venue ambiguity using more than GPS distance.
- [ ] Correlate selected venue, GPS envelope, interior visuals, signage, Wi-Fi SSID/BSSID, BLE/radio context, and nearby venue candidates.
- [ ] If Wi-Fi/radio or visual cues match an alternate venue better than the selected venue, recommend or correct to the alternate.
- [ ] If selected venue + Wi-Fi/radio + visual context agree, avoid over-penalizing nearby alternate venues.
- [ ] Fix MacDougal/Minetta handling so `#THEALEHOUSE` supports MacDougal Street Ale House.
- [ ] Fix Taphaus/Bean Theory ambiguity so Taphaus Wi-Fi/interior cues can resolve Taphaus when valid.

## Phase 4 - Source Classification

- [ ] Improve labels beyond `likely_pa_system`: use operational labels like small venue speaker, venue PA, TV/screen playback, live performer, personal device, inconclusive, no music.
- [ ] Distinguish small cafe venue speakers from large PA systems.
- [ ] Prefer backend source classifier output in UI, not text-only frontend heuristics.

## Phase 5 - Audio Identification and Demucs

- [ ] Create a script/workflow to retry song identification using Demucs-separated stems when raw audio returns unknown track.
- [ ] Keep raw-audio fallback, but mark reduced confidence when stems are unavailable.
- [ ] Do not over-score cases when Demucs fails.
- [ ] Treat background music present differently from specific protected track identified.

## Phase 6 - Scoring and Case Disposition

- [ ] Split scoring into separate dimensions: venue/source confidence, song identity confidence, and enforcement confidence.
- [ ] Keep unknown-track cases out of enforcement-ready scoring until track identity is resolved.
- [ ] Use `Monitor / Enrich` only for salvageable cases where venue/source evidence is plausible but song identity is missing.
- [ ] Use `Bad Case` for non-salvageable cases such as coordinate-only venues, home/private scenes, screen/test-pattern captures, silent clips, or no-music captures.
- [ ] Keep bad cases low-scored and extract only useful signals from them.
- [ ] Explain every score with the evidence signals that contributed to it.
- [ ] Investigate why unknown-track cases were previously scoring higher than known-track cases.

## Phase 7 - Specific Case Regression Fixes

- [ ] `CASE-D49104`: resolve to Taphaus; remove direct-overlay blocker for app-native capture; use Taphaus Wi-Fi/interior cues.
- [ ] `CASE-3D9055`: keep Taphaus venue/source confidence high, but enforce low song confidence because track is unknown.
- [ ] `CASE-D66B86`: route to Monitor / Enrich unless track identity is resolved; preserve Bean Theory venue/source evidence.
- [ ] `CASE-4884A7`: correct venue from Minetta Tavern to MacDougal Street Ale House using `#THEALEHOUSE`.
- [ ] `CASE-76B5FB`: resolve strongly to MacDougal Street Ale House; do not mark as wrong venue when selected venue, Wi-Fi, and visuals agree.
- [ ] `CASE-B5CC3F`: keep as Bad Case; score low; extract coordinate-only/home/silent/test-pattern signals.
- [ ] `CASE-C80CB8`: keep blocked as office/private-space no-music capture; prevent false small-speaker classification.
- [ ] `CASE-36BC1A`: preserve Blue Tokai venue attribution; classify as light background venue music without identified song.
- [ ] `CASE-DAAE2A`: ignore for current scoring conclusions because it is old-build coordinate fallback.
- [ ] `CASE-89CAB3`: classify as home TV recording, not venue playback.
- [ ] `CASE-F535FB`: ignore for current scoring conclusions because it is old-build.
