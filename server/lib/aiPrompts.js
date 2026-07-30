// Prompt builders + response parsing for the Groq AI assessment calls
// (forensic audio review, visual evidence, signage OCR, application/edge-case
// triage). Pure string/JSON functions — no network, no config.

import { toOperationalSourceLabel } from '../sourceAnalysis.js';
import { summarizePeakWindows } from '../peakFrameAnalysis.js';

export const buildForensicPrompt = ({ mode = 'detail', peakTime, hasFrame }) => {
    const lead = mode === 'summary'
        ? 'You are reviewing a short venue recording excerpt. Provide a concise preliminary audio-only assessment.'
        : 'You are a forensic audio engineer reviewing venue evidence. Provide a practical, evidence-aware analysis.';

    const visualSection = hasFrame
        ? `
Visual frame:
- Note visible speakers, DJ booth, crowd activity, microphones, or staging.
- Flag any mismatch between the scene and the audio claim.
`
        : `
No frame was provided:
- Limit conclusions to audio evidence only.
`;

    return `
${lead}

Context:
- Peak timestamp: ${Number.isFinite(peakTime) ? `${peakTime.toFixed(2)}s` : 'unknown'}
- Keep conclusions calibrated. If the evidence is weak, say "inconclusive".

${visualSection}

Audio review:
- Is music clearly audible?
- Does the audio sound like room playback, direct feed, or an uncertain mix?
- Note crowd noise, ambience, reverberation, clipping, and low-end characteristics.

Output requirements:
- Return 3 to 5 bullet points.
- End with a final line in the form: "Conclusion: ...".
- Do not use markdown headings.
`.trim();
};

export const summarizeSourceAnalysisSignals = (signals) => {
    if (!signals) {
        return null;
    }

    return [
        `reverb decay ${signals.reverbDecayMs}ms (score ${signals.reverbScore})`,
        `ambient continuity ${signals.ambientContinuity}`,
        `silence ratio ${signals.silenceRatio}`,
        `crest factor ${signals.crestFactor}`,
        `dynamic range ${signals.dynamicRange}`,
        `sub/mid ${signals.subToMidRatio}, bass/mid ${signals.bassToMidRatio}, high/mid ${signals.highToMidRatio}`,
        `near-field bloom suspicion: ${signals.nearFieldBloomSuspicion ? 'yes' : 'no'}`,
    ].join(', ');
};

export const buildVisualAnalysisPrompt = ({ peakWindows = [], song, venue, sourceAnalysis }) => `
You are reviewing still frames extracted from a short venue evidence clip.

Important:
- These frames were selected from timestamps where music energy was relatively high.
- Stay conservative. If the visuals do not clearly support a venue-scale playback claim, say "inconclusive".
- Do not invent equipment that is not visible.
- Small wall-mounted, shelf-mounted, or corner-mounted speakers in cafes/restaurants count as valid installed venue playback cues when actually visible.
- A laptop, AC unit, framed art, or a patron wearing earbuds does not by itself imply replay or private-home capture when strong venue cues are present.

Known context:
- Peak windows: ${summarizePeakWindows(peakWindows).join(', ') || 'unknown'}
- Matched song: ${song?.title ? `${song.title} - ${song.artist || 'Unknown Artist'}` : 'unknown'}
- Matched venue: ${venue?.name || 'unknown'}
- Audio source classifier: ${sourceAnalysis?.operationalLabel || toOperationalSourceLabel(sourceAnalysis?.sourceClass)} (${sourceAnalysis?.confidence != null ? `${Math.round(Number(sourceAnalysis.confidence) * 100)}% confidence` : 'n/a'})
- Audio heuristic signals: ${summarizeSourceAnalysisSignals(sourceAnalysis?.signals) || 'unknown'}
- Classifier reasoning: ${sourceAnalysis?.explanation?.length ? sourceAnalysis.explanation.join(' ') : 'n/a'}

Look for:
- installed PA speakers, ceiling speakers, compact wall-mounted cafe speakers, DJ booth, mixer, stage, mic setup
- visible personal device playback like a phone, laptop, or tiny table speaker
- venue identity cues like signage, menu, branded walls, bar, tables, crowd, service area
- obstruction or weakness cues like floor-only framing, darkness, blur, blocked camera, irrelevant subject

Return strict JSON with this shape:
{
  "playbackContext": "likely_installed_pa|likely_small_portable_speaker|likely_personal_device|inconclusive",
  "confidence": 0.0,
  "summary": "one short paragraph",
  "visibleEquipment": ["..."],
  "venueIdentitySignals": ["..."],
  "obstructionFlags": ["..."],
  "frameObservations": [
    { "timestampSeconds": 0, "observation": "..." }
  ]
}
`.trim();

// Deliberately blind to any claimed/matched venue name — this is the one
// signal genuinely hard to spoof without being there, but only if the model
// never sees what venue it's "supposed" to confirm. Pure verbatim
// transcription, no speculation about identity.
export const buildSignageOcrPrompt = () => `
You are transcribing visible text from still frames of a short video clip.

Important:
- Transcribe ONLY text that is clearly, legibly visible in the frames — signage, menus, branded walls, receipts, posters, screens, price boards, etc.
- Do not guess, infer, or complete partially-obscured or blurry text. If it is not clearly legible, omit it.
- Do not speculate about what business, brand, or venue this might be. You have no other context — report only the literal characters you can read.
- If no legible text is visible in any frame, return an empty array.

Return strict JSON with this shape:
{
  "detectedText": ["...verbatim transcribed snippet...", "..."],
  "confidence": 0.0
}
`.trim();

// Role-aware framing for the one bonus venue-evidence photo, keyed by
// submissions.capture_protocol (the only form of this the server validates
// and stores — snitch_app_android/src/services/captureProtocols.ts's
// per-protocol bonusAsk.kind is a client-only concept). Mirrors that file's
// bonusAsk by protocol key; update both together if either changes. Tunes
// what the model looks for without changing the output shape, so downstream
// code and the CRM always get the same fields regardless of protocol.
const VENUE_PHOTO_ROLE_HINTS = {
    fixed_premise_background: 'This is a bill, receipt, or UPI payment QR code from a counter.',
    small_commercial: 'This is a bill, receipt, or UPI payment QR code from a counter.',
    nightlife_featured_use: 'This is an event poster or promotional flyer.',
    hotel_multizone: 'This is the venue entrance or signage indicating which zone this is.',
    community_event: 'This is an entry ticket or wristband.',
    unclassified: 'This is the venue entrance or signage.',
};

export const buildVenuePhotoExtractionPrompt = (captureProtocol) => `
You are extracting identifying details from a single photo submitted as supporting evidence.
${VENUE_PHOTO_ROLE_HINTS[captureProtocol] || 'This photo was submitted to help identify the business or event.'}

Important:
- Extract ONLY details that are clearly, legibly visible in the photo.
- Do not guess, infer, or complete partially-obscured or blurry text (this applies especially to GSTIN and UPI ID — a wrong identifier is worse than a missing one). If a field is not clearly legible, return null for it.
- Do not speculate beyond what is literally visible.
- rawText should still capture every other clearly legible snippet, even ones that don't fit a named field below.

Return strict JSON with this shape:
{
  "businessName": "...or null",
  "gstin": "...or null",
  "upiId": "...or null",
  "eventName": "...or null",
  "eventDate": "...or null",
  "ticketPrice": "...or null",
  "licenseOrRegistrationNumber": "...or null",
  "rawText": ["...verbatim transcribed snippet...", "..."],
  "confidence": 0.0
}
`.trim();

export const buildApplicationAssessmentPrompt = (context) => `
You are an evidence triage assistant for venue music enforcement.

You are not making a legal conclusion. Your job is to classify likely edge cases conservatively using the existing signals already captured.

Important rules:
- Song identification alone is not proof of venue attribution.
- Wi-Fi/Bluetooth context is corroborating only, never primary proof.
- If the evidence looks like a phone, laptop, TV, livestream, or small-speaker replay, raise replay/private-space risk.
- If the capture appears near a venue but not clearly inside it, prefer "venue_perimeter" or "adjacent_bleed" over "inside_venue".
- If the property may be correct but the exact outlet is unclear, prefer "outlet_ambiguity".
- Recommend "attack_now" only when venue attribution is strong and the major edge-case risks stay low.
- Do not classify a cafe/restaurant/coffeeshop as "private_home" just because an AC unit, laptop, art, tables, or chairs are visible.
- When strong venue identity cues and aligned geo are present, a laptop by itself should not drive replay risk.
- Small mounted cafe speakers are valid venue playback cues when visible.
- radio.bluetooth.audioAccessoryCount counts nearby BLE devices identified as audio accessories (e.g. Fast Pair speakers/headsets). This is corroborating only — a detected accessory could be a patron's own earbuds, not installed venue equipment. Do not treat it as proof of venue playback by itself.

Allowed locationContext values:
- inside_venue
- venue_perimeter
- adjacent_bleed
- private_home
- private_hotel_room
- vehicle
- screen_replay
- outlet_ambiguity
- inconclusive

Allowed recommendedDisposition values:
- attack_now
- build_corroboration
- manual_review
- do_not_pursue

Known context JSON:
${JSON.stringify(context, null, 2)}

Return strict JSON only:
{
  "locationContext": "inside_venue",
  "confidence": 0.0,
  "venueAttributionRisk": 0.0,
  "privateSpaceRisk": 0.0,
  "replayRisk": 0.0,
  "outletAmbiguityRisk": 0.0,
  "farmingRisk": 0.0,
  "attackReadiness": 0.0,
  "recommendedDisposition": "manual_review",
  "reasons": ["..."],
  "evidenceGaps": ["..."],
  "edgeCaseTags": ["..."]
}
`.trim();

export const parseModelJson = (value) => {
    if (!value) {
        return null;
    }

    const sanitized = value.replace(/```json|```/g, '').trim();
    return JSON.parse(sanitized);
};
