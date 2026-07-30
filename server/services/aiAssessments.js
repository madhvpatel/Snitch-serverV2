// AI assessment services (Groq). Home for the shared Groq plumbing —
// withTimeout, buildGroqContent, generateAIText — enrichMetadataWithAI, and the
// pure AI-call layer: the generate*/sanitize* assessment functions (forensic,
// visual, signage OCR, application, review brief). recomputeSubmissionAssessments
// and its context-builders are pipeline-tier and live in pipeline/, not here.

import Groq from 'groq-sdk';
import { config, GROQ_MODEL, AI_TIMEOUT_MS } from '../config.js';
import { normalizeRightsOrg } from '../lib/rightsOrg.js';
import { scoreZeroToOne } from '../lib/geo.js';
import {
    buildForensicPrompt,
    buildVisualAnalysisPrompt,
    buildSignageOcrPrompt,
    buildVenuePhotoExtractionPrompt,
    buildApplicationAssessmentPrompt,
    parseModelJson,
} from '../lib/aiPrompts.js';

const withTimeout = async (promise, timeoutMs, label) => {
    let timer = null;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
};

export async function enrichMetadataWithAI(title, artist) {
    try {
        const groq = new Groq({ apiKey: config.groq_key });
        const prompt = `Identified Song: "${title}" by "${artist}".
I need the record label and the primary performing rights organization for this song.

Return STRICT JSON only (no markdown, no explanation):
{"label": "Record label or null", "rights_org": "PRO acronym like ASCAP, BMI, SESAC, GMR, PRS, or GEMA, or null"}`;

        const completion = await withTimeout(
            groq.chat.completions.create({
                model: GROQ_MODEL,
                messages: [{ role: 'user', content: prompt }],
            }),
            AI_TIMEOUT_MS,
            'metadata enrichment',
        );
        const text = completion.choices[0].message.content.replace(/```json|```/g, '').trim();
        const parsed = JSON.parse(text);
        return {
            label: parsed.label || null,
            rights_org: normalizeRightsOrg(parsed.rights_org),
        };
    } catch (error) {
        console.error('AI metadata enrichment error:', error);
        return null;
    }
}

// Build an OpenAI-compatible content array for Groq from a list of parts.
// Each part is either { text } or { inlineData: { data, mimeType } }.
// Audio inlineData is skipped — Groq vision models don't support inline audio.
const buildGroqContent = (parts) => {
    const content = [];
    for (const part of parts) {
        if (part.text !== undefined) {
            content.push({ type: 'text', text: part.text });
        } else if (part.inlineData) {
            const { mimeType, data } = part.inlineData;
            if (mimeType.startsWith('image/')) {
                content.push({ type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } });
            }
            // audio inlineData intentionally dropped — not supported
        }
    }
    return content;
};

// jsonMode: true forces Groq to return a valid JSON object (no markdown/prose).
// Use for all calls where we parseModelJson the result.
export const generateAIText = async ({ parts, label, jsonMode = false }) => {
    const groq = new Groq({ apiKey: config.groq_key });
    const content = buildGroqContent(parts);
    const createParams = {
        model: GROQ_MODEL,
        messages: [
            ...(jsonMode ? [{ role: 'system', content: 'You are a JSON-only response assistant. Return only a valid JSON object. No markdown, no explanation, no text outside the JSON.' }] : []),
            { role: 'user', content },
        ],
        ...(jsonMode ? { response_format: { type: 'json_object' } } : {}),
    };
    const completion = await withTimeout(
        groq.chat.completions.create(createParams),
        AI_TIMEOUT_MS,
        label,
    );
    return completion.choices[0].message.content.trim();
};

// ─── Pure AI-call layer: prompt → Groq → sanitize. No data-model access. ───

const parseInlineDataUrl = (dataUrl) => {
    if (!dataUrl) {
        return null;
    }

    const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
    if (!match) {
        return null;
    }

    return {
        mimeType: match[1],
        data: match[2]
    };
};

export async function generateForensicReport({ frameDataUrl, mode, peakTime }) {
    const prompt = buildForensicPrompt({ mode, peakTime, hasFrame: Boolean(frameDataUrl) });
    const parts = [];
    const inlineFrame = parseInlineDataUrl(frameDataUrl);
    if (inlineFrame) {
        parts.push({ inlineData: { data: inlineFrame.data, mimeType: inlineFrame.mimeType } });
    }
    parts.push({ text: prompt });
    return generateAIText({ parts, label: 'forensic report generation' });
}

const sanitizeVisualAnalysis = (analysis, peakWindows = []) => {
    if (!analysis || typeof analysis !== 'object') {
        return null;
    }

    const frameObservationByTimestamp = new Map(
        Array.isArray(analysis.frameObservations)
            ? analysis.frameObservations
                .filter((entry) => entry && typeof entry === 'object')
                .map((entry) => [Number(entry.timestampSeconds), String(entry.observation || '').trim()])
                .filter(([, observation]) => observation)
            : []
    );

    const playbackContext = [
        'likely_installed_pa',
        'likely_small_portable_speaker',
        'likely_personal_device',
        'inconclusive'
    ].includes(analysis.playbackContext)
        ? analysis.playbackContext
        : 'inconclusive';

    return {
        playbackContext,
        confidence: Math.max(0, Math.min(1, Number(analysis.confidence || 0))),
        summary: String(analysis.summary || '').trim() || 'Visual evidence analysis was inconclusive.',
        visibleEquipment: Array.isArray(analysis.visibleEquipment)
            ? analysis.visibleEquipment.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 8)
            : [],
        venueIdentitySignals: Array.isArray(analysis.venueIdentitySignals)
            ? analysis.venueIdentitySignals.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 8)
            : [],
        obstructionFlags: Array.isArray(analysis.obstructionFlags)
            ? analysis.obstructionFlags.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 8)
            : [],
        frameObservations: peakWindows.map((window) => ({
            timestampSeconds: window.timestampSeconds,
            observation: frameObservationByTimestamp.get(window.timestampSeconds) || null
        })).filter((entry) => entry.observation),
        modelVersion: 'visual-v1',
    };
};

export async function generateVisualEvidenceAssessment({ frames = [], peakWindows = [], song, venue, sourceAnalysis }) {
    if (!frames.length) {
        return null;
    }

    const prompt = buildVisualAnalysisPrompt({ peakWindows, song, venue, sourceAnalysis });
    const parts = [];
    frames.forEach((frame, index) => {
        parts.push({ text: `Frame ${index + 1} was captured at ${frame.timestampSeconds.toFixed(2)} seconds.` });
        parts.push({ inlineData: { data: frame.buffer.toString('base64'), mimeType: frame.mimeType || 'image/jpeg' } });
    });
    parts.push({ text: prompt });

    const text = await generateAIText({ parts, label: 'visual evidence assessment', jsonMode: true });
    return sanitizeVisualAnalysis(parseModelJson(text), peakWindows);
}

const sanitizeSignageOcr = (analysis) => {
    if (!analysis || typeof analysis !== 'object') {
        return null;
    }
    const snippets = Array.isArray(analysis.detectedText)
        ? analysis.detectedText.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 12)
        : [];
    return {
        detectedSignageText: snippets.join(' '),
        rawTextSnippets: snippets,
        confidence: Math.max(0, Math.min(1, Number(analysis.confidence || 0))),
        modelVersion: 'signage-ocr-v1',
    };
};

// Separate model call from generateVisualEvidenceAssessment above: that one is
// told the matched venue name (needed for its own playback-context reasoning)
// which makes its venueIdentitySignals circular as a corroboration signal —
// the model just echoes back what it was told. This call gets ONLY the
// frames, no venue/song context, so a real venue-name match in the
// transcribed text is actual independent evidence.
export async function generateSignageOcrAssessment({ frames = [] }) {
    if (!frames.length) {
        return null;
    }

    const prompt = buildSignageOcrPrompt();
    const parts = [];
    frames.forEach((frame, index) => {
        parts.push({ text: `Frame ${index + 1}.` });
        parts.push({ inlineData: { data: frame.buffer.toString('base64'), mimeType: frame.mimeType || 'image/jpeg' } });
    });
    parts.push({ text: prompt });

    const text = await generateAIText({ parts, label: 'signage OCR assessment', jsonMode: true });
    return sanitizeSignageOcr(parseModelJson(text));
}

// GSTIN is a fixed 15-char shape (2-digit state code + 10-char PAN + entity
// code + 'Z' + checksum) — a sanity filter, not real validation. OCR can still
// misread individual characters, but a string that doesn't even match this
// shape is more likely a hallucinated completion than a genuine (if slightly
// wrong) read, so it's nulled out rather than surfaced as a wrong identifier.
const GSTIN_SHAPE = /^\d{2}[A-Z]{5}\d{4}[A-Z]\dZ[A-Z\d]$/;

const sanitizeVenuePhotoExtraction = (analysis) => {
    if (!analysis || typeof analysis !== 'object') {
        return null;
    }
    const cleanField = (value) => {
        const trimmed = typeof value === 'string' ? value.trim() : '';
        return trimmed || null;
    };
    const gstin = cleanField(analysis.gstin)?.toUpperCase() || null;
    const rawText = Array.isArray(analysis.rawText)
        ? analysis.rawText.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 12)
        : [];
    return {
        businessName: cleanField(analysis.businessName),
        gstin: gstin && GSTIN_SHAPE.test(gstin) ? gstin : null,
        upiId: cleanField(analysis.upiId),
        eventName: cleanField(analysis.eventName),
        eventDate: cleanField(analysis.eventDate),
        ticketPrice: cleanField(analysis.ticketPrice),
        licenseOrRegistrationNumber: cleanField(analysis.licenseOrRegistrationNumber),
        rawText,
        confidence: Math.max(0, Math.min(1, Number(analysis.confidence || 0))),
        modelVersion: 'venue-photo-extraction-v1',
    };
};

// Identifying-detail extraction for the one optional bonus venue photo (see
// captureProtocols.ts's bonusAsk) — a single image, not multi-frame, and
// role-aware via the submission's capture_protocol.
export async function generateVenuePhotoExtraction({ photoDataUrl, captureProtocol }) {
    const inline = parseInlineDataUrl(photoDataUrl);
    if (!inline) {
        return null;
    }
    const prompt = buildVenuePhotoExtractionPrompt(captureProtocol);
    const parts = [
        { inlineData: { data: inline.data, mimeType: inline.mimeType } },
        { text: prompt },
    ];
    const text = await generateAIText({ parts, label: 'venue photo extraction', jsonMode: true });
    return sanitizeVenuePhotoExtraction(parseModelJson(text));
}

const APPLICATION_LOCATION_CONTEXTS = [
    'inside_venue',
    'venue_perimeter',
    'adjacent_bleed',
    'private_home',
    'private_hotel_room',
    'vehicle',
    'screen_replay',
    'outlet_ambiguity',
    'inconclusive',
];

const APPLICATION_DISPOSITIONS = [
    'attack_now',
    'build_corroboration',
    'manual_review',
    'do_not_pursue',
];

const APPLICATION_EDGE_TAGS = [
    'home_recording',
    'adjacent_bleed',
    'venue_perimeter',
    'wrong_unit',
    'property_ambiguity',
    'private_room',
    'vehicle_capture',
    'screen_replay',
    'livestream_replay',
    'temporary_event',
    'gps_ambiguity',
    'radio_overclaim_risk',
    'farming_risk',
    'high_value_low_clarity',
    'chain_outlet_mismatch',
];

export const sanitizeApplicationAssessment = (assessment, context, fallbackModelVersion = 'application-v1') => {
    if (!assessment || typeof assessment !== 'object') {
        return null;
    }

    const reasons = Array.isArray(assessment.reasons)
        ? assessment.reasons.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 6)
        : [];
    const evidenceGaps = Array.isArray(assessment.evidenceGaps)
        ? assessment.evidenceGaps.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 6)
        : [];
    const edgeCaseTags = Array.isArray(assessment.edgeCaseTags)
        ? assessment.edgeCaseTags
            // inline normalize (cleanString lives in index.js and is used far
            // outside this cluster — same call as lib/geo.js made)
            .map((entry) => (entry || '').trim().toLowerCase().replace(/\s+/g, '_'))
            .filter((entry) => APPLICATION_EDGE_TAGS.includes(entry))
            .slice(0, 8)
        : [];

    return {
        locationContext: APPLICATION_LOCATION_CONTEXTS.includes(assessment.locationContext)
            ? assessment.locationContext
            : 'inconclusive',
        confidence: scoreZeroToOne(assessment.confidence, 0.35),
        venueAttributionRisk: scoreZeroToOne(assessment.venueAttributionRisk, 0.5),
        privateSpaceRisk: scoreZeroToOne(assessment.privateSpaceRisk, 0.3),
        replayRisk: scoreZeroToOne(assessment.replayRisk, 0.3),
        outletAmbiguityRisk: scoreZeroToOne(assessment.outletAmbiguityRisk, 0.3),
        farmingRisk: scoreZeroToOne(assessment.farmingRisk, 0.2),
        attackReadiness: scoreZeroToOne(assessment.attackReadiness, 0.35),
        recommendedDisposition: APPLICATION_DISPOSITIONS.includes(assessment.recommendedDisposition)
            ? assessment.recommendedDisposition
            : 'manual_review',
        reasons,
        evidenceGaps,
        edgeCaseTags,
        signalSummary: {
            geoDistanceMeters: context.capture.geoDistanceMeters,
            averageAccuracyMeters: context.capture.averageAccuracyMeters,
            geoBucket: context.capture.geoBucket,
            primaryVenueSource: context.locationDelta.primaryVenueSource,
            capturePathDeltaMeters: context.locationDelta.capturePathDeltaMeters,
            venueAnchorDeltaMeters: context.locationDelta.venueAnchorDeltaMeters,
            withinAccuracyEnvelope: context.locationDelta.withinAccuracyEnvelope,
            matchedVenueDistanceStartMeters: context.locationDelta.matchedVenueDistanceStartMeters,
            matchedVenueDistanceEndMeters: context.locationDelta.matchedVenueDistanceEndMeters,
            selectedVenueDistanceStartMeters: context.locationDelta.selectedVenueDistanceStartMeters,
            selectedVenueDistanceEndMeters: context.locationDelta.selectedVenueDistanceEndMeters,
            selectedMatchedAligned: context.venue.selectedMatchedAligned,
            venueCueCount: context.visual.venueCueCount,
            wifiConnected: Boolean(context.radio.wifi.connected),
            sourceClass: context.audio.sourceClass,
            visualPlaybackContext: context.visual.playbackContext,
            sameInstallRecentReports30d: context.installHistory.recentReportCount30d,
            sameInstallWeakReports30d: context.installHistory.weakReportCount30d,
            sameInstallDistinctVenues30d: context.installHistory.distinctVenueCount30d,
        },
        modelVersion: String(assessment.modelVersion || fallbackModelVersion),
    };
};

export async function generateApplicationAssessment({ context, frames = [] }) {
    const parts = [];
    frames.slice(0, 3).forEach((frame, index) => {
        parts.push({ text: `Frame ${index + 1} was captured at ${Number(frame.timestampSeconds || 0).toFixed(2)} seconds.` });
        parts.push({ inlineData: { data: frame.buffer.toString('base64'), mimeType: frame.mimeType || 'image/jpeg' } });
    });
    parts.push({ text: buildApplicationAssessmentPrompt(context) });

    const text = await generateAIText({ parts, label: 'application assessment', jsonMode: true });
    return sanitizeApplicationAssessment(parseModelJson(text), context, 'application-v1');
}

// AI review brief — a coherence-and-summary assistant for the human analyst.
// It runs over the STRUCTURED signals only (no raw media), and its job is to
// explain and flag, never to decide. See the assist/adjudicate boundary:
// it must not recommend a disposition, fill an unresolved field, call anything
// infringement, or treat the snitcher's declaration as fact. Its output is a
// clearly machine-generated artifact that mirrors the contract's discipline —
// every statement cites the signals it rests on.
const buildReviewBriefPrompt = (context) => `
You are a review-support assistant for a music-rights analyst. A human makes every decision. Your only job is to help them read the evidence faster.

You are given STRUCTURED signals from a single capture (no raw media). Reason ONLY about how these signals relate to one another.

Hard rules:
- "declared_context" is the reporter's CLAIM. Test it against the evidence; never treat it as a confirmed fact.
- Do NOT recommend a disposition, verdict, or action, and do NOT decide whether this is a public performance.
- Never write "infringement" or assert any licensing outcome.
- Do NOT invent or fill any value listed in "unresolved_fields". Name unknowns as unknown.
- Cite the signal key(s) in each note (e.g. "source_analysis", "signage_ocr").
- Keep every note to one short sentence.
- If "venue_discrepancy" is present, you MUST include a conflict naming BOTH venues explicitly — the one the reporter selected (userSelectedVenue) and the one the identity signals point to (systemRecommendedVenue) — and reflect this disagreement in "one_line". Cite "venue_resolution".

Signals:
${JSON.stringify(context, null, 2)}

Return ONLY this JSON object. Every value is a string or an array of strings — no nested objects, no booleans:
{
  "one_line": "one plain status sentence, no verdict",
  "agreements": ["note where two or more signals corroborate, citing their keys"],
  "conflicts": ["note where signals disagree, citing their keys"],
  "unresolved": ["field name from unresolved_fields"],
  "cited_signals": ["signal key"]
}

Example of a valid response:
{
  "one_line": "Song identified, but venue and ownership are unconfirmed.",
  "agreements": ["source_analysis and visual_playback both indicate small-speaker playback"],
  "conflicts": ["declared_context says cafe but visual_playback looks like a private home"],
  "unresolved": ["matched_track_id", "rights_owner_org_id", "merchant_master_id"],
  "cited_signals": ["source_analysis", "visual_playback", "declared_context"]
}
`.trim();

const sanitizeReviewBrief = (parsed) => {
    if (!parsed || typeof parsed !== 'object') {
        return buildFallbackReviewBrief();
    }
    const strList = (value, max) => (Array.isArray(value)
        ? value.map((entry) => String(entry).trim().slice(0, 300)).filter(Boolean).slice(0, max)
        : []);
    return {
        one_line: String(parsed.one_line || '').slice(0, 400),
        agreements: strList(parsed.agreements, 8),
        conflicts: strList(parsed.conflicts, 8),
        unresolved: strList(parsed.unresolved, 12),
        cited_signals: strList(parsed.cited_signals, 12),
        // Fixed, non-model fields keep the artifact honest about what it is.
        caveat: 'machine-generated assistance; not a disposition',
        model: GROQ_MODEL,
        modelVersion: 'review-brief-v1',
    };
};

export const buildFallbackReviewBrief = () => ({
    one_line: 'AI review brief unavailable — review the structured signals directly.',
    agreements: [],
    conflicts: [],
    unresolved: [],
    cited_signals: [],
    caveat: 'machine-generated assistance; not a disposition',
    model: GROQ_MODEL,
    modelVersion: 'review-brief-v1-fallback',
});

export async function generateAiReviewBrief({ context }) {
    const parts = [{ text: buildReviewBriefPrompt(context) }];
    const text = await generateAIText({ parts, label: 'AI review brief', jsonMode: true });
    return sanitizeReviewBrief(parseModelJson(text));
}
