-- Audio DSP & ML optimization gate v1.
--
-- Additive only. Provider identities are candidates, never rights facts.
-- Existing matched_track_confidence remains for compatibility but is now
-- accompanied by explicit score semantics; it must not be interpreted as a
-- calibrated probability.

ALTER TABLE reports ADD COLUMN IF NOT EXISTS matched_track_provider_score numeric;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS matched_track_dsp_ranking_score numeric;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS matched_track_calibrated_probability numeric;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS audio_score_contract_version text;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS audio_identity_candidates jsonb NOT NULL DEFAULT '[]'::jsonb;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS selected_audio_candidate_id text;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS audio_candidate_conflict boolean NOT NULL DEFAULT false;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS audio_escalation_policy jsonb NOT NULL DEFAULT '{}'::jsonb;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'reports_audio_calibrated_probability_range'
    ) THEN
        ALTER TABLE reports ADD CONSTRAINT reports_audio_calibrated_probability_range
            CHECK (
                matched_track_calibrated_probability IS NULL
                OR matched_track_calibrated_probability BETWEEN 0 AND 1
            ) NOT VALID;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
        WHERE conname = 'reports_audio_candidates_array'
    ) THEN
        ALTER TABLE reports ADD CONSTRAINT reports_audio_candidates_array
            CHECK (jsonb_typeof(audio_identity_candidates) = 'array') NOT VALID;
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS reports_audio_conflict_idx
    ON reports (audio_candidate_conflict, created_at DESC)
    WHERE audio_candidate_conflict = true;

CREATE TABLE IF NOT EXISTS audio_provider_attempts (
    id                      uuid PRIMARY KEY,
    processing_job_id       text REFERENCES processing_jobs(id),
    submission_id           text REFERENCES submissions(id),
    report_id               text REFERENCES reports(id),
    stage_name              text NOT NULL,
    stage_version           integer NOT NULL CHECK (stage_version > 0),
    provider                text NOT NULL,
    operation               text NOT NULL,
    model_revision          text,
    input_asset_id          text REFERENCES assets(id),
    input_sha256            text,
    input_bytes             bigint CHECK (input_bytes IS NULL OR input_bytes >= 0),
    output_bytes            bigint CHECK (output_bytes IS NULL OR output_bytes >= 0),
    window_start_ms         integer CHECK (window_start_ms IS NULL OR window_start_ms >= 0),
    window_end_ms           integer CHECK (window_end_ms IS NULL OR window_end_ms >= 0),
    pass_label              text,
    attempt_index           integer NOT NULL CHECK (attempt_index > 0),
    started_at              timestamptz NOT NULL,
    finished_at             timestamptz,
    latency_ms              bigint CHECK (latency_ms IS NULL OR latency_ms >= 0),
    outcome                 text NOT NULL CHECK (
        outcome IN ('started', 'succeeded', 'no_match', 'failed', 'budget_blocked', 'circuit_open')
    ),
    error_class             text,
    http_status             integer,
    provider_code           text,
    provider_score          numeric,
    provider_score_scale    text,
    dsp_ranking_score       numeric,
    calibrated_probability numeric CHECK (
        calibrated_probability IS NULL OR calibrated_probability BETWEEN 0 AND 1
    ),
    estimated_cost_microusd bigint CHECK (
        estimated_cost_microusd IS NULL OR estimated_cost_microusd >= 0
    ),
    billed_cost_microusd    bigint CHECK (
        billed_cost_microusd IS NULL OR billed_cost_microusd >= 0
    ),
    currency                text NOT NULL DEFAULT 'USD',
    selected                boolean NOT NULL DEFAULT false,
    metadata                jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at              timestamptz NOT NULL DEFAULT now(),
    updated_at              timestamptz NOT NULL DEFAULT now(),
    CHECK (input_sha256 IS NULL OR input_sha256 ~ '^[0-9a-f]{64}$'),
    CHECK (window_end_ms IS NULL OR window_start_ms IS NULL OR window_end_ms >= window_start_ms),
    CHECK (jsonb_typeof(metadata) = 'object')
);
CREATE INDEX IF NOT EXISTS audio_provider_attempts_submission_idx
    ON audio_provider_attempts (submission_id, started_at DESC);
CREATE INDEX IF NOT EXISTS audio_provider_attempts_provider_day_idx
    ON audio_provider_attempts (provider, started_at DESC);
CREATE INDEX IF NOT EXISTS audio_provider_attempts_run_idx
    ON audio_provider_attempts (processing_job_id, stage_name, attempt_index);

CREATE TABLE IF NOT EXISTS audio_source_reviews (
    id                      uuid PRIMARY KEY,
    report_id               text NOT NULL REFERENCES reports(id),
    submission_id           text NOT NULL REFERENCES submissions(id),
    reviewer_id             text NOT NULL,
    reviewer_org_id         text,
    acoustic_emitter        text NOT NULL CHECK (
        acoustic_emitter IN (
            'pa_system', 'small_speaker', 'television', 'live_performer',
            'personal_device', 'other', 'inconclusive'
        )
    ),
    content_origin          text NOT NULL CHECK (
        content_origin IN (
            'recorded_music', 'television_broadcast', 'radio_broadcast',
            'live_performance', 'other', 'inconclusive'
        )
    ),
    evidence_basis          text[] NOT NULL DEFAULT '{}',
    correction_reason_code  text NOT NULL,
    correction_note         text,
    blinded                 boolean NOT NULL DEFAULT true,
    review_round            integer NOT NULL DEFAULT 1 CHECK (review_round > 0),
    predicted_snapshot      jsonb NOT NULL DEFAULT '{}',
    request_id              text,
    idempotency_key         text NOT NULL UNIQUE,
    created_at              timestamptz NOT NULL DEFAULT now(),
    CHECK (jsonb_typeof(predicted_snapshot) = 'object'),
    CHECK (
        (
            acoustic_emitter NOT IN ('television', 'live_performer')
            AND content_origin NOT IN ('television_broadcast', 'live_performance')
        )
        OR evidence_basis && ARRAY[
            'blurred_frame', 'venue_photo', 'capture_label', 'analyst_external_record'
        ]::text[]
    )
);
CREATE INDEX IF NOT EXISTS audio_source_reviews_report_idx
    ON audio_source_reviews (report_id, review_round, created_at);
CREATE INDEX IF NOT EXISTS audio_source_reviews_taxonomy_idx
    ON audio_source_reviews (acoustic_emitter, content_origin, created_at);

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_trigger WHERE tgname = 'deny_audio_source_reviews_mutation'
    ) THEN
        CREATE TRIGGER deny_audio_source_reviews_mutation
            BEFORE UPDATE OR DELETE ON audio_source_reviews
            FOR EACH ROW EXECUTE FUNCTION deny_evidence_fact_mutation();
    END IF;
END $$;

CREATE OR REPLACE VIEW audio_capture_cost_summary AS
WITH asset_totals AS (
    SELECT
        metadata ->> 'submission_id' AS submission_id,
        sum(size_bytes)::bigint AS derived_audio_bytes
    FROM assets
    WHERE kind IN ('derived-audio', 'audio-stem')
      AND metadata ->> 'submission_id' IS NOT NULL
    GROUP BY metadata ->> 'submission_id'
),
provider_totals AS (
    SELECT
        submission_id,
        count(*)::int AS provider_attempts,
        coalesce(sum(coalesce(billed_cost_microusd, estimated_cost_microusd, 0)), 0)::bigint
            AS provider_cost_microusd,
        count(*) FILTER (WHERE selected)::int AS selected_provider_attempts
    FROM audio_provider_attempts
    WHERE outcome NOT IN ('budget_blocked', 'circuit_open')
    GROUP BY submission_id
)
SELECT
    s.id AS submission_id,
    coalesce(a.derived_audio_bytes, 0)::bigint AS derived_audio_bytes,
    coalesce(p.provider_attempts, 0)::int AS provider_attempts,
    coalesce(p.provider_cost_microusd, 0)::bigint AS provider_cost_microusd,
    coalesce(p.selected_provider_attempts, 0)::int AS selected_provider_attempts
FROM submissions s
LEFT JOIN asset_totals a ON a.submission_id = s.id
LEFT JOIN provider_totals p ON p.submission_id = s.id;

COMMENT ON COLUMN reports.matched_track_provider_score IS
    'Provider-defined match score; not a calibrated probability.';
COMMENT ON COLUMN reports.matched_track_dsp_ranking_score IS
    'Deterministic candidate ranking score; not a probability.';
COMMENT ON COLUMN reports.matched_track_calibrated_probability IS
    'Reserved for externally validated calibration; NULL until a labelled corpus exists.';
COMMENT ON TABLE audio_provider_attempts IS
    'Operational provider telemetry only; no credentials, media bytes, signed grants, precise location, or sensitive content.';
COMMENT ON TABLE audio_source_reviews IS
    'Append-only blinded human labels from current production reports; labels are review facts, not rights decisions.';
