// One-off diagnostic: can the Groq review-brief call HIGHLIGHT the venue
// selection delta once the discrepancy is in its context + the prompt rule is
// added? Builds the exact enriched context for a given report from the live
// store and makes a single cheap text call (no Demucs, no full pipeline).
//
//   node scripts/test-venue-delta-brief.mjs [reportId]
//
// Mirrors buildReviewBriefContext + buildReviewBriefPrompt in index.js so the
// test reflects what the pipeline now sends. Keep in sync if those change.

import 'dotenv/config';
import Groq from 'groq-sdk';
import { readPlatformData } from '../platformStore.js';

const REPORT_ID = process.argv[2] || 'c50ab95b-7b9f-4761-a94c-e57e5ba3ee1a';
const GROQ_MODEL = process.env.GROQ_MODEL || 'meta-llama/llama-4-scout-17b-16e-instruct';

const buildContext = (report, submission) => {
    const vrr = report.venue_resolution_review || null;
    const song = report.title && report.title !== 'Unknown Track'
        ? { title: report.title, artist: report.artist, label: report.label, confidence: report.matched_track_confidence }
        : null;
    return {
        declared_context: submission?.capture_context?.declared || null,
        song_match: song,
        source_analysis: report.source_analysis ? {
            sourceClass: report.source_analysis.sourceClass,
            operationalLabel: report.source_analysis.operationalLabel,
            supportsVenuePlayback: report.source_analysis.supportsVenuePlayback,
            confidence: report.source_analysis.confidence,
        } : null,
        visual_playback: report.visual_analysis ? {
            playbackContext: report.visual_analysis.playbackContext,
            confidence: report.visual_analysis.confidence,
            visibleEquipment: report.visual_analysis.visibleEquipment || [],
        } : null,
        signage_ocr: report.visual_analysis?.signageOcr
            ? { detectedSignageText: report.visual_analysis.signageOcr.detectedSignageText || '' } : null,
        venue_resolution: vrr ? {
            recommendation: vrr.recommendation, agreement: vrr.agreement, signalsAvailable: vrr.signalsAvailable,
        } : null,
        venue_discrepancy: vrr?.discrepancy?.flagged ? {
            userSelectedVenue: vrr.discrepancy.userSelectedVenue || vrr.userSelectedVenue || null,
            systemRecommendedVenue: vrr.discrepancy.systemRecommendedVenue || vrr.systemRecommendedVenue || null,
            severity: vrr.discrepancy.severity || null,
            note: vrr.discrepancy.note || null,
        } : null,
        declared_venue: submission?.selected_venue_context?.name || null,
        context_reconciliation: report.context_reconciliation ? {
            spaceClass: report.context_reconciliation.spaceClass,
            agreement: report.context_reconciliation.agreement,
            mismatchFlags: report.context_reconciliation.mismatchFlags || [],
        } : null,
        unresolved_fields: [
            { field: 'matched_track_id', owner: 'pipeline' },
            { field: 'rights_owner_org_id', owner: 'analyst' },
            { field: 'merchant_master_id', owner: 'analyst' },
        ],
    };
};

const buildPrompt = (context) => `
You are a review-support assistant for a music-rights analyst. A human makes every decision. Your only job is to help them read the evidence faster.

You are given STRUCTURED signals from a single capture (no raw media). Reason ONLY about how these signals relate to one another.

Hard rules:
- "declared_context" is the reporter's CLAIM. Test it against the evidence; never treat it as a confirmed fact.
- Do NOT recommend a disposition, verdict, or action.
- Never write "infringement" or assert any licensing outcome.
- Do NOT invent or fill any value listed in "unresolved_fields".
- Cite the signal key(s) in each note.
- Keep every note to one short sentence.
- If "venue_discrepancy" is present, you MUST include a conflict naming BOTH venues explicitly — the one the reporter selected (userSelectedVenue) and the one the identity signals point to (systemRecommendedVenue) — and reflect this disagreement in "one_line". Cite "venue_resolution".

Signals:
${JSON.stringify(context, null, 2)}

Return ONLY this JSON object:
{ "one_line": "", "agreements": [], "conflicts": [], "unresolved": [], "cited_signals": [] }
`.trim();

const run = async () => {
    if (!process.env.GROQ_API_KEY) { console.error('GROQ_API_KEY not set'); process.exit(1); }
    const data = await readPlatformData();
    const report = (data.production?.reports || []).find((r) => r.id === REPORT_ID);
    if (!report) { console.error('Report not found:', REPORT_ID); process.exit(1); }
    const submission = (data.production?.submissions || []).find((s) => s.id === report.submission_id);

    const context = buildContext(report, submission);
    console.log('venue_discrepancy fed to model:', JSON.stringify(context.venue_discrepancy));
    console.log('\nCalling Groq (' + GROQ_MODEL + ')…\n');

    const groq = new Groq({ apiKey: process.env.GROQ_API_KEY });
    const completion = await groq.chat.completions.create({
        model: GROQ_MODEL,
        messages: [
            { role: 'system', content: 'You are a JSON-only response assistant. Return only a valid JSON object.' },
            { role: 'user', content: buildPrompt(context) },
        ],
        response_format: { type: 'json_object' },
    });
    const parsed = JSON.parse(completion.choices[0].message.content);
    console.log('one_line:', parsed.one_line);
    console.log('conflicts:', JSON.stringify(parsed.conflicts, null, 1));

    const both = JSON.stringify(parsed).toLowerCase();
    const sel = (context.venue_discrepancy?.userSelectedVenue || '').toLowerCase();
    const sys = (context.venue_discrepancy?.systemRecommendedVenue || '').toLowerCase();
    const namesBoth = sel && sys && both.includes(sel) && both.includes(sys);
    console.log('\n>>> Groq named BOTH venues:', namesBoth ? 'YES ✓ (capable once informed)' : 'NO ✗');
};

run().catch((e) => { console.error(e); process.exit(1); });
