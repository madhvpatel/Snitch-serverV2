-- Controlled PPL pilot: additive direct-SQL, durable-stage and audit support.
-- Existing application rows are never rewritten by this migration.

CREATE TABLE IF NOT EXISTS pilot_organizations (
    id          text PRIMARY KEY,
    name        text NOT NULL,
    status      text NOT NULL DEFAULT 'active',
    created_at  timestamptz NOT NULL DEFAULT now(),
    updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS pilot_authority_users (
    id                  text PRIMARY KEY,
    org_id              text REFERENCES pilot_organizations(id),
    email               text NOT NULL,
    display_name        text,
    role                text NOT NULL,
    is_platform_admin   boolean NOT NULL DEFAULT false,
    totp_secret         text,
    password_hash       text NOT NULL,
    password_salt       text NOT NULL,
    status              text NOT NULL DEFAULT 'active',
    created_at          timestamptz NOT NULL DEFAULT now(),
    updated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS pilot_authority_users_email_unique
    ON pilot_authority_users (lower(email));
CREATE INDEX IF NOT EXISTS pilot_authority_users_org_idx
    ON pilot_authority_users (org_id, status);

ALTER TABLE assets ADD COLUMN IF NOT EXISTS state text NOT NULL DEFAULT 'ready';
ALTER TABLE assets ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE assets ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS stage_version integer;
CREATE UNIQUE INDEX IF NOT EXISTS assets_idempotency_key_unique
    ON assets (idempotency_key) WHERE idempotency_key IS NOT NULL;

ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS stage_version integer NOT NULL DEFAULT 1;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS input_fingerprint text;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS idempotency_key text;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS queue_job_id text;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS attempt_count integer NOT NULL DEFAULT 0;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS heartbeat_at timestamptz;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS worker_instance_id text;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS next_retry_at timestamptz;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS error_code text;
ALTER TABLE processing_jobs ADD COLUMN IF NOT EXISTS updated_at timestamptz NOT NULL DEFAULT now();
CREATE UNIQUE INDEX IF NOT EXISTS processing_jobs_idempotency_key_unique
    ON processing_jobs (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS processing_jobs_reconcile_idx
    ON processing_jobs (status, heartbeat_at, next_retry_at);

CREATE TABLE IF NOT EXISTS pipeline_outbox (
    id                bigserial PRIMARY KEY,
    idempotency_key   text NOT NULL UNIQUE,
    submission_id     text NOT NULL REFERENCES submissions(id),
    processing_job_id text NOT NULL REFERENCES processing_jobs(id),
    stage             text NOT NULL,
    stage_version     integer NOT NULL,
    input_fingerprint text,
    payload           jsonb NOT NULL,
    status            text NOT NULL DEFAULT 'pending',
    attempt_count     integer NOT NULL DEFAULT 0,
    available_at      timestamptz NOT NULL DEFAULT now(),
    locked_at         timestamptz,
    published_at      timestamptz,
    last_error        text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS pipeline_outbox_pending_idx
    ON pipeline_outbox (status, available_at, id);

CREATE TABLE IF NOT EXISTS upload_sessions (
    id                 text PRIMARY KEY,
    submission_id      text NOT NULL REFERENCES submissions(id),
    mobile_user_id     text NOT NULL REFERENCES mobile_users(id),
    storage_provider   text NOT NULL,
    bucket             text,
    object_key         text NOT NULL,
    provider_upload_id text,
    expected_sha256    text,
    expected_bytes     bigint,
    status             text NOT NULL DEFAULT 'pending',
    metadata           jsonb NOT NULL DEFAULT '{}',
    expires_at         timestamptz NOT NULL,
    completed_at       timestamptz,
    created_at         timestamptz NOT NULL DEFAULT now(),
    updated_at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS upload_sessions_reconcile_idx
    ON upload_sessions (status, expires_at);

CREATE TABLE IF NOT EXISTS analyst_actions (
    id             bigserial PRIMARY KEY,
    report_id      text NOT NULL REFERENCES reports(id),
    submission_id  text REFERENCES submissions(id),
    org_id         text,
    actor_id       text NOT NULL,
    actor_role     text,
    action_type    text NOT NULL,
    previous_value jsonb,
    next_value     jsonb,
    request_id     text,
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS analyst_actions_report_idx
    ON analyst_actions (report_id, created_at);

CREATE TABLE IF NOT EXISTS structured_events (
    id             bigserial PRIMARY KEY,
    event_type     text NOT NULL,
    aggregate_type text NOT NULL,
    aggregate_id   text NOT NULL,
    actor_type     text NOT NULL DEFAULT 'system',
    actor_id       text,
    org_id         text,
    request_id     text,
    idempotency_key text,
    payload        jsonb NOT NULL DEFAULT '{}',
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS structured_events_aggregate_idx
    ON structured_events (aggregate_type, aggregate_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS structured_events_idempotency_unique
    ON structured_events (idempotency_key) WHERE idempotency_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS service_heartbeats (
    service_name text NOT NULL,
    instance_id  text NOT NULL,
    boot_id      text NOT NULL,
    release_sha  text,
    metadata     jsonb NOT NULL DEFAULT '{}',
    last_seen_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (service_name, instance_id)
);

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assets_state_check') THEN
        ALTER TABLE assets ADD CONSTRAINT assets_state_check
            CHECK (state IN ('pending', 'ready', 'quarantined', 'deleted')) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'processing_jobs_stage_version_check') THEN
        ALTER TABLE processing_jobs ADD CONSTRAINT processing_jobs_stage_version_check
            CHECK (stage_version > 0) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submissions_capture_session_fk') THEN
        ALTER TABLE submissions ADD CONSTRAINT submissions_capture_session_fk
            FOREIGN KEY (capture_session_id) REFERENCES capture_sessions(id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submissions_install_fk') THEN
        ALTER TABLE submissions ADD CONSTRAINT submissions_install_fk
            FOREIGN KEY (install_id) REFERENCES device_installs(install_id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'processing_jobs_input_asset_fk') THEN
        ALTER TABLE processing_jobs ADD CONSTRAINT processing_jobs_input_asset_fk
            FOREIGN KEY (input_asset_id) REFERENCES assets(id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submission_events_submission_fk') THEN
        ALTER TABLE submission_events ADD CONSTRAINT submission_events_submission_fk
            FOREIGN KEY (submission_id) REFERENCES submissions(id) NOT VALID;
    END IF;
END $$;
