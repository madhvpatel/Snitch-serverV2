import crypto from 'node:crypto';
import { getStoreDriver, query, withTransaction } from '../db.js';
import { ACOUSTIC_EMITTER, CONTENT_ORIGIN } from './contracts.js';

const EMITTERS = new Set(Object.values(ACOUSTIC_EMITTER));
const ORIGINS = new Set(Object.values(CONTENT_ORIGIN));
const CORRECTION_REASONS = new Set([
    'prediction_correct',
    'wrong_emitter',
    'wrong_content_origin',
    'unsupported_without_evidence',
    'insufficient_audio',
    'mixed_sources',
    'other',
]);
const EVIDENCE_BASIS = new Set([
    'audio',
    'blurred_frame',
    'venue_photo',
    'capture_label',
    'analyst_external_record',
]);

const stringValue = (value) => typeof value === 'string' ? value.trim() : '';
const optionalNonNegativeInteger = (value, label) => {
    if (value == null || value === '') return null;
    const parsed = Number(value);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
        throw new Error(`${label} must be a non-negative integer`);
    }
    return parsed;
};

export const normalizeAudioSourceReview = (input = {}) => {
    const acousticEmitter = stringValue(input.acousticEmitter ?? input.acoustic_emitter);
    const contentOrigin = stringValue(input.contentOrigin ?? input.content_origin);
    const correctionReasonCode = stringValue(input.correctionReasonCode ?? input.correction_reason_code);
    const evidenceBasis = [...new Set(
        (input.evidenceBasis ?? input.evidence_basis ?? [])
            .map(stringValue)
            .filter(Boolean),
    )];

    if (!EMITTERS.has(acousticEmitter)) throw new Error('Invalid acoustic emitter label');
    if (!ORIGINS.has(contentOrigin)) throw new Error('Invalid content origin label');
    if (!CORRECTION_REASONS.has(correctionReasonCode)) throw new Error('Invalid correction reason code');
    if (evidenceBasis.some((value) => !EVIDENCE_BASIS.has(value))) throw new Error('Invalid source-review evidence basis');

    const needsCorroboration = (
        acousticEmitter === ACOUSTIC_EMITTER.TELEVISION
        || acousticEmitter === ACOUSTIC_EMITTER.LIVE_PERFORMER
        || contentOrigin === CONTENT_ORIGIN.TELEVISION_BROADCAST
        || contentOrigin === CONTENT_ORIGIN.LIVE_PERFORMANCE
    );
    const hasVisualOrLabelEvidence = evidenceBasis.some((value) => (
        value === 'blurred_frame'
        || value === 'venue_photo'
        || value === 'capture_label'
        || value === 'analyst_external_record'
    ));
    if (needsCorroboration && !hasVisualOrLabelEvidence) {
        throw new Error('Television/live labels require visual, capture-label, or analyst evidence');
    }
    const sourceAssetId = stringValue(input.sourceAssetId ?? input.source_asset_id) || null;
    const clipWindowStartMs = optionalNonNegativeInteger(
        input.clipWindowStartMs ?? input.clip_window_start_ms,
        'Clip window start',
    );
    const clipWindowEndMs = optionalNonNegativeInteger(
        input.clipWindowEndMs ?? input.clip_window_end_ms,
        'Clip window end',
    );
    if ((clipWindowStartMs == null) !== (clipWindowEndMs == null)) {
        throw new Error('Clip window start and end must be provided together');
    }
    if (clipWindowStartMs != null && clipWindowEndMs <= clipWindowStartMs) {
        throw new Error('Clip window end must be after its start');
    }

    return {
        acousticEmitter,
        contentOrigin,
        evidenceBasis,
        correctionReasonCode,
        correctionNote: stringValue(input.correctionNote ?? input.correction_note).slice(0, 1000) || null,
        blinded: input.blinded !== false,
        reviewRound: Math.max(1, Number(input.reviewRound ?? input.review_round ?? 1) || 1),
        sourceAssetId,
        clipWindowStartMs,
        clipWindowEndMs,
    };
};

export const recordAudioSourceReviewPg = async ({
    reportId,
    reviewerId,
    reviewerOrgId = null,
    requestId = null,
    idempotencyKey,
    input,
}) => {
    if (getStoreDriver() !== 'pg') {
        throw new Error('Audio source review v2 requires the direct PostgreSQL pilot store');
    }
    const normalized = normalizeAudioSourceReview(input);
    const stableIdempotencyKey = idempotencyKey || crypto.createHash('sha256')
        .update(JSON.stringify({ reportId, reviewerId, normalized }))
        .digest('hex');

    return withTransaction(async (client) => {
        const reportResult = await client.query(
            `SELECT id, submission_id, source_analysis, visual_analysis, processing_stage,
                    audio_score_contract_version
             FROM reports WHERE id = $1`,
            [reportId],
        );
        const report = reportResult.rows[0];
        if (!report) return null;

        const predictedSnapshot = {
            sourceAnalysis: report.source_analysis || null,
            visualPlaybackContext: report.visual_analysis?.playbackContext || null,
            processingStage: report.processing_stage,
            scoreContractVersion: report.audio_score_contract_version || null,
            calibrationStatus: 'not_validated',
        };
        const id = crypto.randomUUID();
        const result = await client.query(
            `INSERT INTO audio_source_reviews (
                id, report_id, submission_id, reviewer_id, reviewer_org_id,
                acoustic_emitter, content_origin, evidence_basis,
                correction_reason_code, correction_note, blinded, review_round,
                predicted_snapshot, request_id, idempotency_key,
                source_asset_id, clip_window_start_ms, clip_window_end_ms
             ) VALUES (
                $1,$2,$3,$4,$5,$6,$7,$8::text[],$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18
             )
             ON CONFLICT (idempotency_key) DO NOTHING
             RETURNING *`,
            [
                id,
                report.id,
                report.submission_id,
                reviewerId,
                reviewerOrgId,
                normalized.acousticEmitter,
                normalized.contentOrigin,
                normalized.evidenceBasis,
                normalized.correctionReasonCode,
                normalized.correctionNote,
                normalized.blinded,
                normalized.reviewRound,
                JSON.stringify(predictedSnapshot),
                requestId,
                stableIdempotencyKey,
                normalized.sourceAssetId,
                normalized.clipWindowStartMs,
                normalized.clipWindowEndMs,
            ],
        );
        if (result.rows[0]) return result.rows[0];
        const existing = await client.query(
            'SELECT * FROM audio_source_reviews WHERE idempotency_key = $1',
            [stableIdempotencyKey],
        );
        return existing.rows[0] || null;
    });
};

export const exportAudioSourceReviewsPg = async ({ reviewerOrgId = null, platformAdmin = false } = {}) => {
    if (getStoreDriver() !== 'pg') {
        throw new Error('Audio source review v2 requires the direct PostgreSQL pilot store');
    }
    const result = await query(
        `SELECT
            asr.id, asr.report_id, asr.submission_id,
            asr.acoustic_emitter, asr.content_origin, asr.evidence_basis,
            asr.correction_reason_code, asr.blinded, asr.review_round,
            asr.predicted_snapshot, asr.source_asset_id,
            asr.clip_window_start_ms, asr.clip_window_end_ms, asr.created_at
         FROM audio_source_reviews asr
         WHERE $1::boolean OR asr.reviewer_org_id = $2
         ORDER BY asr.created_at, asr.id`,
        [platformAdmin, reviewerOrgId],
    );
    return {
        schemaVersion: 'audio-source-corpus-v1',
        calibrationStatus: 'not_validated',
        customModelReadiness: 'not_validated',
        rows: result.rows,
    };
};

export const audioSourceReviewConstants = {
    acousticEmitters: [...EMITTERS],
    contentOrigins: [...ORIGINS],
    correctionReasons: [...CORRECTION_REASONS],
    evidenceBasis: [...EVIDENCE_BASIS],
};
