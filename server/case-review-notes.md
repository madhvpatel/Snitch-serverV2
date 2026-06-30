# Case Review Notes

## CASE-A0096A - Call Me Bread / Cafe WIP

- Ground truth from capture creator: actual venue was Cafe WIP.
- System result: venue was attributed to Call Me Bread, which is the neighboring cafe.
- What worked: song identity resolved to "Safe And Sound" by Capital Cities; media hash present; clock skew passed; GPS/device presence passed; raw video and extracted frames exist.
- What failed or needs improvement: venue attribution over-trusted nearby coordinates and selected the adjacent venue; visual/radio corroboration should be required when multiple venues sit inside the GPS accuracy envelope.
- Rights context: expected to remain pending for now because partner rights/license data is not connected. Do not count this as a processing failure during review.
- Payload signature: not verified. This means the capture payload was not cryptographically signed/verified by the server; useful as a tamper-resistance flag, but not currently expected for all local/test captures.
- Source classifier note: backend source analysis must be surfaced to the UI and preferred over narrative text scanning.

## CASE-36FE59 - Taphaus Sports Bar

- Ground truth from capture creator: venue was Taphaus Sports Bar.
- Ground truth source: venue playback, not live performance.
- System result: venue resolved correctly to Taphaus Sports Bar.
- What worked: song resolved to "Arjan Vailly (From \"ANIMAL\")"; ISRC/UPC present; Demucs completed with five stems; visual context described sports-bar environment; backend source classifier returned likely_pa_system with score 100 and 89% confidence.
- Live-performance note: there is no backend live-performance classifier. The UI has text heuristics that should only infer live performance from explicit performer/stage/snitch-comment cues. This case should stay classified as recorded venue playback.
- Scoring issue: previous backend quality score of 68 underweighted source classifier, Demucs completion, and visual venue context. Quality scoring should reward those signals more.

## CASE-2CB969 - Bean Theory Coffee

- Ground truth from capture creator: venue was Bean Theory Coffee.
- Ground truth source: music was played by the cafe through a small speaker.
- System result: venue resolved correctly to Bean Theory Coffee.
- What worked: song resolved to "I Can't Help Myself (Sugar Pie Honey Bunch)"; ISRC/UPC present; GPS/device presence passed; source classifier recognized room/venue playback rather than personal-device replay.
- What needs improvement: source label is too coarse. "likely_pa_system" is misleading for small cafes where the real source is a small venue speaker. The source classification layer should produce clearer operational labels such as small venue speaker, venue PA, TV/screen playback, live performer, personal device, or inconclusive.
- Visual prompt improvement: visual analysis should explicitly look for small speakers, counter speakers, ceiling/wall speakers, Bluetooth speakers used by the venue, TV playback, laptop/phone personal playback, and whether the observed object is likely the venue source or just a customer device.
- Radio context note: future source/venue attribution should use BLE/Wi-Fi context when available. This older submission lacks BLE/Wi-Fi signal context.

## Scoring Review Notes

- Check why each score is assigned and which evidence signals contribute to it.
- Investigate why some reports with unknown tracks score higher than reports with known tracks.
- Create a script/workflow to retry song identification using Demucs-separated stems when the raw audio returns an unknown track.
- Correct behavior for unknown-track cases: keep venue/source confidence high if supported, but keep song/enforcement confidence low; route these cases to Monitor / Enrich and do not assign high enforcement score until track identity is resolved.
- Monitor / Enrich should only be used for salvageable cases where venue/source evidence is plausible but song identity is missing. Bad cases should not be labeled Monitor / Enrich; they need a separate low-score bad-case handling path that marks why the case is weak and extracts whatever useful signals remain.

## CASE-C80CB8 - Maratha Katta / Office Space

- Ground truth from capture creator: this was an office space, not Maratha Katta.
- Ground truth audio/source: no track was playing in the video.
- System result: venue attribution correctly blocked the case as wrong venue or unit; visual context correctly described an office/co-working space.
- What worked: visual analysis caught the office/private-space context and contradicted the named venue; geofence continuity failed, which supports blocking the venue claim.
- What failed or needs improvement: source classifier returned likely_small_speaker even though there was no speaker or music playback. It likely interpreted office buzz and conversation as small-speaker/room playback.
- Source classifier note: add a no-music / speech-only / office-ambience guardrail before assigning any playback-source label.

## CASE-36BC1A - Blue Tokai Coffee Roasters | Hiranandani Estate

- Ground truth from capture creator: video was taken inside Blue Tokai.
- Ground truth source: background music was playing lightly through venue-fitted speakers.
- Ground truth music content: it was background music, not a clearly identifiable song.
- System result: venue attribution was correct/plausible for Blue Tokai.
- What worked: GPS was inside the venue accuracy envelope; visual context looked cafe-like; source classifier correctly leaned toward venue-fitted playback rather than personal-device playback.
- What needs improvement: the system scored this high despite the track being unknown and the music being light background ambience. Scoring should distinguish "venue background music present" from "specific protected track identified."
- Audio/visual note: visual analysis did not see speakers, but venue-fitted speakers can be hidden or ceiling-mounted. Absence of visible speakers should reduce certainty, not override the venue/source signal.

## CASE-DAAE2A - Approx Venue / Bean Theory Older Build

- Ground truth from capture creator: actual venue was Bean Theory Coffee.
- Build context: this came from an older build where the venue was not manually selected and appeared as unknown location / coordinate fallback.
- Ground truth audio/source: no music was playing.
- Review decision: can be ignored for current system scoring conclusions because it is from an older submission flow.
- What worked: system did not resolve a strong venue claim; venue attribution stayed coordinate-only / blocked.
- What failed or needs improvement: audio/source narrative still suggested music in a reverberant room even though no music was playing. This reinforces the need for a no-music / ambient-conversation guardrail.

## CASE-89CAB3 - Katty'z / Home TV Recording

- Ground truth from capture creator: this was recorded at home, not at Katty'z.
- Ground truth source: recorded scene was a TV show.
- Ground truth music content: no venue music playback.
- System result: venue attribution was blocked/ambiguous, which is directionally correct because the case should not be attributed to Katty'z.
- What worked: AI explanation said no music was clearly audible and described speech/room hum.
- What failed or needs improvement: source classifier returned likely_pa_system with a high score even though the source was home TV/speech ambience. Add a TV/screen-media and home/private-space guardrail before assigning venue playback labels.

## CASE-F535FB - Lounge 18 / Old Build

- Review decision: ignore this case for current system scoring conclusions.
- Build context: submission came from an old build.

## CASE-D49104 - Taphaus Sports Bar

- Ground truth from capture creator: this was indeed Taphaus Sports Bar.
- Direct-overlay note: direct overlay is not possible in the current capture flow because recording is done only inside the application at capture time and cannot be uploaded from another source.
- System result: song identity and Taphaus signals were strong, but venue attribution was blocked as adjacent_venue_ambiguous because Bean Theory Coffee was also inside the GPS accuracy envelope.
- What worked: track resolved to "Maston Ka Jhund"; Taphaus selected/matched; GPS was inside envelope; connected Wi-Fi context included "Taphaus Down Area"; source classifier supported venue-scale playback.
- What needs improvement: the system should not treat "direct overlay" as a likely blocker for app-native captures unless there is a real technical ingestion path or tamper evidence.
- Adjacent venue ambiguity improvement: when GPS includes multiple nearby venues, correlate interior visuals, venue signage, Wi-Fi SSID/BSSID, BLE/radio context, and visual venue identity cues before blocking or resolving location.

## CASE-4884A7 - Minetta Tavern / Actual MacDougal Street Ale House

- Ground truth from capture creator: actual venue was MacDougal Street Ale House, not Minetta Tavern.
- System result: selected/matched venue stayed Minetta Tavern and the case was marked adjacent_venue_ambiguous.
- What worked: the system detected MacDougal Street Ale House as a nearby alternate venue inside the GPS envelope.
- What failed or needs improvement: Wi-Fi context was "#THEALEHOUSE", which should have strongly favored MacDougal Street Ale House over Minetta Tavern. Venue resolution should use venue-specific Wi-Fi/radio context to correct the selected venue when GPS is ambiguous.
- Fix needed: if an alternate venue is inside the accuracy envelope and Wi-Fi/visual/signage cues match the alternate better than the selected venue, resolve or recommend the alternate venue instead of keeping the selected venue.

## CASE-76B5FB - MacDougal Street Ale House

- Ground truth from capture creator: actual venue was MacDougal Street Ale House.
- Submission flow note: the snitcher manually selected MacDougal Street Ale House from the app's probable nearby venue list based on coordinates.
- Product requirement: snitchers are allowed to choose from probable nearby venues, but the system must verify they did not record at one venue and select another venue to create false evidence.
- Verification signals to use: selected venue, GPS distance/envelope, interior visuals, signage, Wi-Fi SSID/BSSID, BLE/radio context, and nearby alternate venue candidates.

Wrong behaviour:

- System marked the case as wrong_venue_or_unit even though the selected venue, Wi-Fi context "#THEALEHOUSE", and visual context all support MacDougal Street Ale House.
- System over-penalized adjacent venue ambiguity because Minetta Tavern was nearby, even though supporting evidence favored the selected venue.
- Venue attribution should resolve strongly to MacDougal Street Ale House when selected venue + radio/Wi-Fi + visual context agree.
