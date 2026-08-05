import { getStoreDriver, query } from '../db.js';

const noopUsage = Object.freeze({
    submission: Object.freeze({ calls: 0, costMicrousd: 0 }),
    daily: Object.freeze({ calls: 0, costMicrousd: 0 }),
});

const SAFE_METADATA_KEYS = new Set([
    'selected_candidate_id',
    'selection_reason',
    'retention_reason',
    'provider_request_id',
]);

export const safeProviderMetadata = (metadata = {}) => Object.fromEntries(
    Object.entries(metadata).filter(([key, value]) => (
        SAFE_METADATA_KEYS.has(key)
        && ['string', 'number', 'boolean'].includes(typeof value)
    )),
);

export const readProviderBudgetUsage = async ({ provider, stage, submissionId, day }) => {
    if (getStoreDriver() !== 'pg') return noopUsage;
    const result = await query(
        `SELECT
            count(*) FILTER (
                WHERE submission_id = $2 AND stage_name = $4
            )::int AS submission_calls,
            coalesce(sum(coalesce(billed_cost_microusd, estimated_cost_microusd, 0))
                FILTER (WHERE submission_id = $2 AND stage_name = $4), 0)::bigint AS submission_cost,
            count(*)::int AS daily_calls,
            coalesce(sum(coalesce(billed_cost_microusd, estimated_cost_microusd, 0)), 0)::bigint AS daily_cost
         FROM audio_provider_attempts
         WHERE provider = $1
           AND started_at >= $3::date
           AND started_at < ($3::date + interval '1 day')
           AND outcome NOT IN ('budget_blocked', 'circuit_open')`,
        [provider, submissionId, day, stage],
    );
    const row = result.rows[0] || {};
    return {
        submission: {
            calls: Number(row.submission_calls || 0),
            costMicrousd: Number(row.submission_cost || 0),
        },
        daily: {
            calls: Number(row.daily_calls || 0),
            costMicrousd: Number(row.daily_cost || 0),
        },
    };
};

export const recordProviderAttemptStart = async (attempt) => {
    if (getStoreDriver() !== 'pg') return;
    await query(
        `INSERT INTO audio_provider_attempts (
            id, processing_job_id, submission_id, report_id,
            stage_name, stage_version, provider, operation, model_revision,
            input_asset_id, input_sha256, input_bytes,
            window_start_ms, window_end_ms, pass_label, attempt_index,
            started_at, outcome, dsp_ranking_score,
            estimated_cost_microusd, currency, metadata
         ) VALUES (
            $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,
            'started',$18,$19,$20,$21::jsonb
         )
         ON CONFLICT (id) DO NOTHING`,
        [
            attempt.id,
            attempt.runId,
            attempt.submissionId,
            attempt.reportId,
            attempt.stage,
            attempt.stageVersion,
            attempt.provider,
            attempt.operation,
            attempt.modelRevision,
            attempt.inputAssetId,
            attempt.inputSha256,
            attempt.inputBytes,
            attempt.windowStartMs,
            attempt.windowEndMs,
            attempt.passLabel,
            attempt.attemptIndex,
            attempt.startedAt,
            attempt.dspRankingScore,
            attempt.estimatedCostMicrousd,
            attempt.currency,
            JSON.stringify(safeProviderMetadata(attempt.metadata)),
        ],
    );
};

export const recordProviderAttemptFinish = async (attempt) => {
    if (getStoreDriver() !== 'pg') return;
    await query(
        `UPDATE audio_provider_attempts SET
            finished_at = $2,
            latency_ms = greatest(0, extract(epoch FROM ($2::timestamptz - started_at)) * 1000)::bigint,
            outcome = $3,
            error_class = $4,
            http_status = $5,
            provider_code = $6,
            provider_score = $7,
            provider_score_scale = $8,
            billed_cost_microusd = $9,
            output_bytes = $10,
            model_revision = coalesce($11, model_revision),
            updated_at = now()
         WHERE id = $1`,
        [
            attempt.id,
            attempt.finishedAt,
            attempt.outcome,
            attempt.errorClass || null,
            attempt.statusCode || null,
            attempt.providerCode == null ? null : String(attempt.providerCode),
            attempt.providerScore,
            attempt.providerScoreScale,
            attempt.billedCostMicrousd,
            attempt.outputBytes,
            attempt.resolvedModelRevision,
        ],
    );
};

export const markProviderAttemptsSelected = async ({
    attemptIds = [],
    candidateId,
    reason,
    reportId = null,
}) => {
    if (getStoreDriver() !== 'pg' || !attemptIds.length) return;
    await query(
        `UPDATE audio_provider_attempts
         SET selected = true,
             report_id = coalesce(report_id, $3),
             metadata = metadata || $2::jsonb,
             updated_at = now()
         WHERE id = ANY($1::uuid[])`,
        [attemptIds, JSON.stringify(safeProviderMetadata({
            selected_candidate_id: candidateId,
            selection_reason: reason,
        })), reportId],
    );
};

export const providerTelemetryHooks = Object.freeze({
    readUsage: readProviderBudgetUsage,
    recordStart: recordProviderAttemptStart,
    recordFinish: recordProviderAttemptFinish,
});

const normalizeSubmissionIds = (submissionIds = []) => [...new Set(
    (Array.isArray(submissionIds) ? submissionIds : [submissionIds])
        .map((value) => String(value || '').trim())
        .filter((value) => value && value.length <= 128),
)];

export const getAudioOperationalMetrics = async ({ submissionIds = [] } = {}) => {
    if (getStoreDriver() !== 'pg') {
        throw new Error('Audio operational metrics require the direct PostgreSQL pilot store');
    }
    const scopedSubmissionIds = normalizeSubmissionIds(submissionIds);
    const isScoped = scopedSubmissionIds.length > 0;
    const params = isScoped ? [scopedSubmissionIds] : [];
    const scopeClause = (column) => isScoped ? `WHERE ${column} = ANY($1::text[])` : '';
    const providerScopeClause = isScoped
        ? 'WHERE submission_id = ANY($1::text[]) AND started_at >= now() - interval \'30 days\''
        : "WHERE started_at >= now() - interval '30 days'";
    const actionScopeClause = isScoped
        ? "WHERE submission_id = ANY($1::text[]) AND created_at >= now() - interval '30 days'"
        : "WHERE created_at >= now() - interval '30 days'";
    const sourceReviewScopeClause = isScoped
        ? 'WHERE submission_id = ANY($1::text[])'
        : '';
    const [totals, providers, corrections, cases] = await Promise.all([
        query(
            `SELECT
                count(*)::int AS capture_count,
                coalesce(sum(derived_audio_bytes), 0)::bigint AS derived_audio_bytes,
                coalesce(sum(provider_attempts), 0)::int AS provider_attempts,
                coalesce(sum(provider_cost_microusd), 0)::bigint AS provider_cost_microusd,
                coalesce(sum(selected_provider_attempts), 0)::int AS selected_provider_attempts
             FROM audio_capture_cost_summary
             ${scopeClause('submission_id')}`,
            params,
        ),
        query(
            `SELECT
                provider,
                date_trunc('day', started_at) AS day,
                count(*) FILTER (WHERE outcome NOT IN ('budget_blocked', 'circuit_open'))::int AS calls,
                count(*) FILTER (WHERE outcome = 'failed')::int AS failures,
                count(*) FILTER (WHERE outcome = 'budget_blocked')::int AS budget_blocks,
                count(*) FILTER (WHERE outcome = 'circuit_open')::int AS circuit_blocks,
                percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms)
                    FILTER (WHERE latency_ms IS NOT NULL) AS latency_p50_ms,
                percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms)
                    FILTER (WHERE latency_ms IS NOT NULL) AS latency_p95_ms,
                coalesce(sum(coalesce(billed_cost_microusd, estimated_cost_microusd, 0))
                    FILTER (WHERE outcome NOT IN ('budget_blocked', 'circuit_open')), 0)::bigint
                    AS cost_microusd
             FROM audio_provider_attempts
             ${providerScopeClause}
             GROUP BY provider, date_trunc('day', started_at)
             ORDER BY day DESC, provider`,
            params,
        ),
        query(
            `SELECT
                count(*) FILTER (WHERE action_type = 'audio_candidate_selected')::int
                    AS identity_candidate_corrections,
                count(*) FILTER (WHERE action_type = 'audio_candidate_selected'
                    AND previous_value->>'selected_audio_candidate_id'
                        IS DISTINCT FROM next_value->>'selected_audio_candidate_id')::int
                    AS changed_identity_selections,
                (SELECT count(*)::int FROM audio_source_reviews ${sourceReviewScopeClause}) AS source_review_count,
                (SELECT count(*)::int FROM audio_source_reviews
                    ${sourceReviewScopeClause ? `${sourceReviewScopeClause} AND` : 'WHERE'}
                    correction_reason_code <> 'prediction_correct') AS source_correction_count
             FROM analyst_actions
             ${actionScopeClause}`,
            params,
        ),
        query(
            `SELECT
                s.id AS submission_id,
                s.reference AS submission_reference,
                s.status AS submission_status,
                s.finalized_at,
                r.id AS report_id,
                r.reference AS report_reference,
                r.processing_stage,
                r.title,
                r.artist,
                r.isrc,
                r.venue_id,
                v.name AS resolved_venue_name,
                r.venue_resolution->>'status' AS venue_resolution_status,
                r.selected_audio_candidate_id,
                r.source_analysis->>'sourceClass' AS predicted_source_class,
                r.source_analysis->>'confidence' AS predicted_source_confidence,
                coalesce(
                    nullif(r.source_analysis->'taxonomy'->>'contentOrigin', ''),
                    nullif(r.source_analysis->>'contentOrigin', ''),
                    nullif(r.visual_analysis->>'playbackContext', '')
                ) AS predicted_content_origin,
                r.visual_analysis->>'modelVersion' AS visual_model_version,
                r.rights_actionability->>'operations_actionable' AS operations_actionable,
                r.analyst_status,
                full_run.finished_at AS analyst_ready_at,
                coalesce(cost.provider_calls, 0)::int AS provider_calls,
                coalesce(cost.priced_provider_attempts, 0)::int AS priced_provider_attempts,
                coalesce(cost.unpriced_provider_attempts, 0)::int AS unpriced_provider_attempts,
                cost.provider_cost_microusd::bigint AS provider_cost_microusd,
                coalesce(actions.analyst_action_count, 0)::int AS analyst_action_count,
                actions.first_analyst_action_at,
                actions.last_analyst_action_at,
                coalesce(actions.identity_selection_count, 0)::int AS identity_selection_count,
                coalesce(actions.changed_identity_selection_count, 0)::int AS changed_identity_selection_count,
                coalesce(source_reviews.source_review_count, 0)::int AS source_review_count,
                coalesce(source_reviews.source_correction_count, 0)::int AS source_correction_count
             FROM submissions s
             LEFT JOIN reports r ON r.submission_id = s.id
             LEFT JOIN venues v ON v.id = r.venue_id
             LEFT JOIN LATERAL (
                SELECT min(finished_at) AS finished_at
                FROM processing_jobs
                WHERE submission_id = s.id
                  AND job_type = 'full_pipeline'
                  AND status = 'done'
             ) full_run ON true
             LEFT JOIN LATERAL (
                SELECT
                    count(*) FILTER (WHERE outcome NOT IN ('budget_blocked', 'circuit_open'))::int AS provider_calls,
                    count(*) FILTER (
                        WHERE outcome NOT IN ('budget_blocked', 'circuit_open')
                          AND coalesce(billed_cost_microusd, estimated_cost_microusd, 0) > 0
                    )::int AS priced_provider_attempts,
                    count(*) FILTER (
                        WHERE outcome NOT IN ('budget_blocked', 'circuit_open')
                          AND coalesce(billed_cost_microusd, estimated_cost_microusd, 0) = 0
                    )::int AS unpriced_provider_attempts,
                    sum(coalesce(billed_cost_microusd, estimated_cost_microusd, 0)) FILTER (
                        WHERE outcome NOT IN ('budget_blocked', 'circuit_open')
                          AND coalesce(billed_cost_microusd, estimated_cost_microusd, 0) > 0
                    )::bigint
                        AS provider_cost_microusd
                FROM audio_provider_attempts
                WHERE submission_id = s.id
             ) cost ON true
             LEFT JOIN LATERAL (
                SELECT
                    count(*)::int AS analyst_action_count,
                    min(created_at) AS first_analyst_action_at,
                    max(created_at) AS last_analyst_action_at,
                    count(*) FILTER (WHERE action_type = 'audio_candidate_selected')::int
                        AS identity_selection_count,
                    count(*) FILTER (
                        WHERE action_type = 'audio_candidate_selected'
                          AND previous_value->>'selected_audio_candidate_id'
                              IS DISTINCT FROM next_value->>'selected_audio_candidate_id'
                    )::int AS changed_identity_selection_count
                FROM analyst_actions
                WHERE submission_id = s.id
             ) actions ON true
             LEFT JOIN LATERAL (
                SELECT
                    count(*)::int AS source_review_count,
                    count(*) FILTER (WHERE correction_reason_code <> 'prediction_correct')::int
                        AS source_correction_count
                FROM audio_source_reviews
                WHERE submission_id = s.id
             ) source_reviews ON true
             ${scopeClause('s.id')}
             ORDER BY s.finalized_at, s.id`,
            params,
        ),
    ]);
    return {
        schemaVersion: 'audio-operational-metrics-v1',
        scope: isScoped ? {
            kind: 'submission_ids',
            submissionIds: scopedSubmissionIds,
        } : { kind: 'last_30_days' },
        totals: totals.rows[0],
        providers: providers.rows,
        analystCorrections: corrections.rows[0],
        cases: cases.rows,
        incrementalCorrectRescue: {
            status: 'not_validated',
            reason: 'labelled_identity_truth_required',
            providerCostPerIncrementalCorrectRescueMicrousd: null,
            storagePerIncrementalCorrectRescueBytes: null,
        },
    };
};
