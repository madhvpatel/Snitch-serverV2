-- Evidence & Legal Readiness v1.
--
-- Additive only: historical rows remain null/ungraded unless they already
-- carried the underlying fact. This migration does not backfill, delete, or
-- reinterpret old evidence. Migration 008 remains the backend pilot boundary.

ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS expires_at timestamptz;
ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS consumed_at timestamptz;
ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS finalized_submission_id text;
ALTER TABLE capture_sessions ADD COLUMN IF NOT EXISTS evidence_contract_version text;

ALTER TABLE submissions ADD COLUMN IF NOT EXISTS evidence_contract_version text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signed_payload_contract_version integer;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS canonicalization_version text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signed_payload jsonb;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signed_payload_canonical text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signature_base64 text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signature_algorithm text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS signature_verification jsonb;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS server_media_sha256 text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS ingestion_verified_at timestamptz;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS finalized_at timestamptz;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS local_start_time text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS local_end_time text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS evidence_strength_version text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS evidence_strength_grade text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS evidence_strength jsonb;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS hardware_attestation_status text;
ALTER TABLE submissions ADD COLUMN IF NOT EXISTS trusted_timestamp_status text;

ALTER TABLE assets ADD COLUMN IF NOT EXISTS retention_state text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS retention_until timestamptz;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS legal_hold_status text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS deletion_status text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS deletion_reason text;
ALTER TABLE assets ADD COLUMN IF NOT EXISTS deleted_at timestamptz;

ALTER TABLE reports ADD COLUMN IF NOT EXISTS report_evidence_hash text;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS report_evidence_version integer;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS assertion_provenance jsonb;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'capture_sessions_finalized_submission_fk') THEN
        ALTER TABLE capture_sessions ADD CONSTRAINT capture_sessions_finalized_submission_fk
            FOREIGN KEY (finalized_submission_id) REFERENCES submissions(id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submissions_media_sha256_format') THEN
        ALTER TABLE submissions ADD CONSTRAINT submissions_media_sha256_format
            CHECK (media_sha256 IS NULL OR media_sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'submissions_server_media_sha256_format') THEN
        ALTER TABLE submissions ADD CONSTRAINT submissions_server_media_sha256_format
            CHECK (server_media_sha256 IS NULL OR server_media_sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'assets_sha256_format') THEN
        ALTER TABLE assets ADD CONSTRAINT assets_sha256_format
            CHECK (sha256 IS NULL OR sha256 ~ '^[0-9a-f]{64}$') NOT VALID;
    END IF;
END $$;

-- Only evidence-contract-v2 rows are single-session by database constraint.
-- Historical/legacy rows are not reclassified or forced through this index.
CREATE UNIQUE INDEX IF NOT EXISTS submissions_evidence_v2_session_unique
    ON submissions (capture_session_id)
    WHERE evidence_contract_version = 'evidence-contract-v2' AND capture_session_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS asset_derivations (
    id                  bigserial PRIMARY KEY,
    submission_id       text NOT NULL REFERENCES submissions(id),
    parent_asset_ids    text[] NOT NULL,
    child_asset_id      text NOT NULL REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED,
    stage_name          text NOT NULL,
    stage_version       integer NOT NULL,
    service_identity    text NOT NULL,
    tool_name           text NOT NULL,
    tool_version        text,
    provider            text,
    model_version       text,
    input_hashes        jsonb NOT NULL,
    output_sha256       text NOT NULL,
    parameters          jsonb NOT NULL DEFAULT '{}',
    started_at          timestamptz,
    completed_at        timestamptz NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (child_asset_id)
);
CREATE INDEX IF NOT EXISTS asset_derivations_submission_idx
    ON asset_derivations (submission_id, created_at, id);

-- Legal/custody events are deliberately separate from structured_events and
-- submission_events, which remain operational workflow/audit streams.
CREATE TABLE IF NOT EXISTS evidence_custody_events (
    id                  bigserial PRIMARY KEY,
    submission_id       text NOT NULL REFERENCES submissions(id),
    sequence_no         bigint NOT NULL,
    event_type          text NOT NULL,
    event_version       integer NOT NULL DEFAULT 1,
    actor_type          text NOT NULL,
    actor_id            text,
    org_id              text,
    request_id          text,
    purpose             text,
    object_type         text,
    object_id           text,
    object_sha256       text,
    payload             jsonb NOT NULL DEFAULT '{}',
    occurred_at         timestamptz NOT NULL,
    previous_event_hash text,
    event_hash          text NOT NULL,
    service_identity    text NOT NULL,
    idempotency_key     text,
    recorded_at         timestamptz NOT NULL DEFAULT now(),
    UNIQUE (submission_id, sequence_no),
    UNIQUE (idempotency_key)
);
CREATE INDEX IF NOT EXISTS evidence_custody_events_submission_idx
    ON evidence_custody_events (submission_id, sequence_no);

CREATE TABLE IF NOT EXISTS evidence_report_versions (
    id                  bigserial PRIMARY KEY,
    report_id           text NOT NULL REFERENCES reports(id) DEFERRABLE INITIALLY DEFERRED,
    submission_id       text NOT NULL REFERENCES submissions(id),
    version_no          integer NOT NULL,
    report_sha256       text NOT NULL,
    canonical_report    text NOT NULL,
    assertion_provenance jsonb NOT NULL DEFAULT '{}',
    service_identity    text NOT NULL,
    reason              text NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    UNIQUE (report_id, version_no),
    UNIQUE (report_id, report_sha256)
);

CREATE TABLE IF NOT EXISTS evidence_access_grants (
    id              text PRIMARY KEY,
    submission_id   text NOT NULL REFERENCES submissions(id),
    asset_id         text NOT NULL REFERENCES assets(id),
    actor_type       text NOT NULL,
    actor_id         text NOT NULL,
    org_id           text,
    request_id       text,
    purpose          text NOT NULL,
    issued_at        timestamptz NOT NULL,
    expires_at       timestamptz NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_access_grants_asset_idx
    ON evidence_access_grants (asset_id, issued_at);

CREATE TABLE IF NOT EXISTS evidence_access_events (
    id              bigserial PRIMARY KEY,
    grant_id        text,
    submission_id   text,
    asset_id         text,
    actor_type       text,
    actor_id         text,
    org_id           text,
    request_id       text,
    purpose          text,
    action           text NOT NULL,
    result           text NOT NULL,
    reason           text,
    occurred_at      timestamptz NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_access_events_target_idx
    ON evidence_access_events (submission_id, asset_id, occurred_at);

CREATE TABLE IF NOT EXISTS evidence_legal_hold_events (
    id              bigserial PRIMARY KEY,
    submission_id   text NOT NULL REFERENCES submissions(id),
    asset_id         text REFERENCES assets(id),
    action           text NOT NULL CHECK (action IN ('placed', 'released')),
    reason           text NOT NULL,
    actor_id         text NOT NULL,
    org_id           text,
    request_id       text,
    occurred_at      timestamptz NOT NULL,
    created_at       timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS trusted_timestamp_receipts (
    id                  bigserial PRIMARY KEY,
    submission_id       text NOT NULL REFERENCES submissions(id),
    object_sha256       text NOT NULL,
    provider            text NOT NULL,
    policy_oid          text,
    receipt             bytea NOT NULL,
    verification_status text NOT NULL,
    verified_at         timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS evidence_exports (
    id                      text PRIMARY KEY,
    submission_id           text NOT NULL REFERENCES submissions(id),
    report_id               text REFERENCES reports(id),
    org_id                  text,
    exported_by             text NOT NULL,
    manifest_version        text NOT NULL,
    canonicalization_version text NOT NULL,
    manifest_sha256         text NOT NULL,
    canonical_manifest      text NOT NULL,
    signature_algorithm     text NOT NULL,
    signature_base64        text NOT NULL,
    signing_key_id          text NOT NULL,
    signing_public_key      text NOT NULL,
    request_id              text,
    created_at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS evidence_exports_submission_idx
    ON evidence_exports (submission_id, created_at);

-- DB-enforced append-only behavior for legal/custody fact tables. The
-- migration owner can still administer the database, so documentation avoids
-- claiming globally immutable storage.
CREATE OR REPLACE FUNCTION deny_evidence_fact_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only; write a superseding event/version', TG_TABLE_NAME;
END $$;

DO $$
DECLARE
    table_name text;
    trigger_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'asset_derivations', 'evidence_custody_events', 'evidence_report_versions',
        'evidence_access_grants', 'evidence_access_events', 'evidence_legal_hold_events',
        'trusted_timestamp_receipts', 'evidence_exports'
    ]
    LOOP
        trigger_name := 'deny_' || table_name || '_mutation';
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = trigger_name) THEN
            EXECUTE format(
                'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION deny_evidence_fact_mutation()',
                trigger_name, table_name
            );
        END IF;
    END LOOP;
END $$;

-- Exact signing-key material and session nonce bindings are write-once. Key
-- lifecycle/status fields and session lifecycle fields remain updateable.
CREATE OR REPLACE FUNCTION guard_device_key_material_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.id, NEW.install_id, NEW.public_key)
        IS DISTINCT FROM ROW(OLD.id, OLD.install_id, OLD.public_key) THEN
        RAISE EXCEPTION 'device key identity/material is write-once';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_capture_session_binding_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF ROW(NEW.id, NEW.install_id, NEW.mobile_user_id, NEW.session_nonce,
           NEW.issued_server_time, NEW.expires_at)
        IS DISTINCT FROM ROW(OLD.id, OLD.install_id, OLD.mobile_user_id, OLD.session_nonce,
                             OLD.issued_server_time, OLD.expires_at) THEN
        RAISE EXCEPTION 'capture session identity/nonce/expiry is write-once';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_sealed_submission_evidence_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.finalized_at IS NOT NULL AND ROW(
        NEW.capture_session_id, NEW.install_id, NEW.mobile_user_id, NEW.raw_video_asset_id,
        NEW.media_sha256, NEW.server_media_sha256, NEW.ingestion_verified_at,
        NEW.duration_seconds, NEW.mime_type, NEW.file_name, NEW.file_size,
        NEW.local_start_time, NEW.local_end_time,
        NEW.geolocation_start_raw, NEW.geolocation_end_raw, NEW.gps_track,
        NEW.radio_context, NEW.selected_venue_context, NEW.capture_context,
        NEW.audio_level_envelope, NEW.consent_version,
        NEW.has_valid_signature, NEW.signature_status, NEW.payload_signature,
        NEW.signature_verified_at, NEW.signing_device_key_id, NEW.signing_public_key_fp,
        NEW.evidence_contract_version, NEW.signed_payload_contract_version,
        NEW.canonicalization_version, NEW.signed_payload, NEW.signed_payload_canonical,
        NEW.signature_base64, NEW.signature_algorithm, NEW.signature_verification,
        NEW.finalized_at, NEW.evidence_strength_version, NEW.evidence_strength_grade,
        NEW.evidence_strength, NEW.hardware_attestation_status, NEW.trusted_timestamp_status
    ) IS DISTINCT FROM ROW(
        OLD.capture_session_id, OLD.install_id, OLD.mobile_user_id, OLD.raw_video_asset_id,
        OLD.media_sha256, OLD.server_media_sha256, OLD.ingestion_verified_at,
        OLD.duration_seconds, OLD.mime_type, OLD.file_name, OLD.file_size,
        OLD.local_start_time, OLD.local_end_time,
        OLD.geolocation_start_raw, OLD.geolocation_end_raw, OLD.gps_track,
        OLD.radio_context, OLD.selected_venue_context, OLD.capture_context,
        OLD.audio_level_envelope, OLD.consent_version,
        OLD.has_valid_signature, OLD.signature_status, OLD.payload_signature,
        OLD.signature_verified_at, OLD.signing_device_key_id, OLD.signing_public_key_fp,
        OLD.evidence_contract_version, OLD.signed_payload_contract_version,
        OLD.canonicalization_version, OLD.signed_payload, OLD.signed_payload_canonical,
        OLD.signature_base64, OLD.signature_algorithm, OLD.signature_verification,
        OLD.finalized_at, OLD.evidence_strength_version, OLD.evidence_strength_grade,
        OLD.evidence_strength, OLD.hardware_attestation_status, OLD.trusted_timestamp_status
    ) THEN
        RAISE EXCEPTION 'sealed submission evidence fields are write-once';
    END IF;
    RETURN NEW;
END $$;

CREATE OR REPLACE FUNCTION guard_ready_asset_identity_update()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.state IN ('ready', 'deleted') AND ROW(
        NEW.id, NEW.kind, NEW.storage_provider, NEW.bucket, NEW.object_key,
        NEW.file_name, NEW.mime_type, NEW.size_bytes, NEW.sha256
    ) IS DISTINCT FROM ROW(
        OLD.id, OLD.kind, OLD.storage_provider, OLD.bucket, OLD.object_key,
        OLD.file_name, OLD.mime_type, OLD.size_bytes, OLD.sha256
    ) THEN
        RAISE EXCEPTION 'ready asset identity/hash fields are write-once';
    END IF;
    IF OLD.state = 'ready' AND NEW.state NOT IN ('ready', 'deleted') THEN
        RAISE EXCEPTION 'ready asset cannot return to a mutable state';
    END IF;
    IF OLD.state = 'deleted' AND NEW.state IS DISTINCT FROM 'deleted' THEN
        RAISE EXCEPTION 'deleted asset cannot return to an active state';
    END IF;
    RETURN NEW;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_device_key_material') THEN
        CREATE TRIGGER guard_device_key_material
            BEFORE UPDATE ON device_keys
            FOR EACH ROW EXECUTE FUNCTION guard_device_key_material_update();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_capture_session_binding') THEN
        CREATE TRIGGER guard_capture_session_binding
            BEFORE UPDATE ON capture_sessions
            FOR EACH ROW EXECUTE FUNCTION guard_capture_session_binding_update();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_sealed_submission_evidence') THEN
        CREATE TRIGGER guard_sealed_submission_evidence
            BEFORE UPDATE ON submissions
            FOR EACH ROW EXECUTE FUNCTION guard_sealed_submission_evidence_update();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_ready_asset_identity') THEN
        CREATE TRIGGER guard_ready_asset_identity
            BEFORE UPDATE ON assets
            FOR EACH ROW EXECUTE FUNCTION guard_ready_asset_identity_update();
    END IF;
END $$;

CREATE OR REPLACE FUNCTION guard_evidence_asset_deletion()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF OLD.legal_hold_status = 'held' THEN
        RAISE EXCEPTION 'asset % is subject to a legal hold', OLD.id;
    END IF;
    IF OLD.deletion_status IS DISTINCT FROM 'approved' THEN
        RAISE EXCEPTION 'asset % deletion is not approved', OLD.id;
    END IF;
    IF OLD.retention_until IS NULL OR OLD.retention_until > now() THEN
        RAISE EXCEPTION 'asset % retention period has not expired', OLD.id;
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.deleted_at IS NULL OR nullif(btrim(NEW.deletion_reason), '') IS NULL THEN
            RAISE EXCEPTION 'asset % deletion transition requires timestamp and reason', OLD.id;
        END IF;
        RETURN NEW;
    END IF;
    RETURN OLD;
END $$;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_assets_delete') THEN
        CREATE TRIGGER guard_assets_delete
            BEFORE DELETE ON assets
            FOR EACH ROW EXECUTE FUNCTION guard_evidence_asset_deletion();
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'guard_assets_mark_deleted') THEN
        CREATE TRIGGER guard_assets_mark_deleted
            BEFORE UPDATE OF state ON assets
            FOR EACH ROW
            WHEN (NEW.state = 'deleted' AND OLD.state IS DISTINCT FROM NEW.state)
            EXECUTE FUNCTION guard_evidence_asset_deletion();
    END IF;
END $$;
