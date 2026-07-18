-- Phase 2 core schema (production-migration-plan.md §5.3) + identity/enrollment
-- schema (§10.3), combined into one initial migration since both land together.
--
-- Deviation from the plan's DDL sketch: all id/FK columns are TEXT rather than
-- native `uuid`. Real production rows include prefixed ids (mobile_users.id is
-- "mobile_<uuid>"), so a uniform TEXT type avoids cross-type FK/cast failures
-- during backfill. Uniqueness/PK constraints are unaffected.

CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS citext;

-- ─── Identity & access ───

CREATE TABLE mobile_users (
    id                text PRIMARY KEY,
    email             citext UNIQUE,
    display_name      text,
    referral_code     text,
    trust_tier        text NOT NULL DEFAULT 'new',
    status            text NOT NULL DEFAULT 'active',
    restrictions      jsonb NOT NULL DEFAULT '[]',
    submission_count  int NOT NULL DEFAULT 0,
    confirmed_count   int NOT NULL DEFAULT 0,
    total_rewards_inr numeric NOT NULL DEFAULT 0,
    password_hash     text,
    password_salt     text,
    -- §10.2.A: invite-gated enrollment + verification.
    phone_e164        text UNIQUE,
    phone_verified_at timestamptz,
    email_verified_at timestamptz,
    enrollment_source text,
    org_id            text,
    invite_id         text,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE enrollment_invites (
    id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    code              text UNIQUE NOT NULL,
    issued_by         text NOT NULL,
    org_id            text,
    role              text NOT NULL DEFAULT 'snitcher',
    enrollment_source text NOT NULL,
    max_uses          int NOT NULL DEFAULT 1,
    use_count         int NOT NULL DEFAULT 0,
    expires_at        timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now()
);

-- ─── Device & capture ───

CREATE TABLE device_installs (
    id                  text PRIMARY KEY,
    install_id          text UNIQUE NOT NULL,
    mobile_user_id      text REFERENCES mobile_users(id),
    contributor_id      text,
    public_key          text,
    device_key_id       text,
    device_profile_hash text,
    user_agent_hash     text,
    ip_hash             text,
    device_traits       jsonb NOT NULL DEFAULT '{}',
    device_model        text,
    os_version          text,
    app_version         text,
    capture_mode        text NOT NULL DEFAULT 'mobile_pilot',
    submission_count    int NOT NULL DEFAULT 0,
    abuse_score         int NOT NULL DEFAULT 0,
    -- §10.2.B: hardware attestation (recorded now, enforced later) + revocation.
    attestation         jsonb,
    binding_status      text NOT NULL DEFAULT 'active',
    revoked_at          timestamptz,
    revoked_by          text,
    first_seen_at       timestamptz NOT NULL DEFAULT now(),
    last_seen_at        timestamptz NOT NULL DEFAULT now()
);

-- device_keys — every signing key ever bound to an install (write-once policy,
-- IDV-1 fix). Exactly one active row per install; old keys retired, never
-- deleted, so historical signatures stay verifiable.
CREATE TABLE device_keys (
    id           text PRIMARY KEY,
    install_id   text NOT NULL REFERENCES device_installs(install_id),
    public_key   text NOT NULL,
    status       text NOT NULL DEFAULT 'active', -- pending|active|retired|revoked
    created_at   timestamptz NOT NULL DEFAULT now(),
    activated_at timestamptz,
    retired_at   timestamptz,
    approved_by  text
);
CREATE UNIQUE INDEX device_keys_one_active
    ON device_keys(install_id) WHERE status = 'active';

-- user_sims — verified phone/carrier history (§10.2.C: honest SIM binding).
CREATE TABLE user_sims (
    id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    mobile_user_id text NOT NULL REFERENCES mobile_users(id),
    phone_e164     text NOT NULL,
    carrier_name   text,
    mcc_mnc        text,
    status         text NOT NULL DEFAULT 'active', -- active|replaced|revoked
    verified_at    timestamptz NOT NULL,
    last_seen_at   timestamptz
);

-- identity_events — append-only audit of the enrollment/identity lifecycle.
CREATE TABLE identity_events (
    id             text PRIMARY KEY,
    mobile_user_id text,
    install_id     text,
    event_type     text NOT NULL,
    actor_type     text NOT NULL DEFAULT 'system',
    actor_id       text,
    payload        jsonb NOT NULL DEFAULT '{}',
    created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX identity_events_user_idx ON identity_events(mobile_user_id, created_at);
CREATE INDEX identity_events_install_idx ON identity_events(install_id, created_at);

CREATE TABLE capture_sessions (
    id                        text PRIMARY KEY,
    install_id                text,
    mobile_user_id            text REFERENCES mobile_users(id),
    session_nonce             text UNIQUE,
    issued_server_time        timestamptz,
    start_server_time         timestamptz,
    end_server_time           timestamptz,
    local_start_time          text,
    measured_start_offset_ms  int,
    measured_end_offset_ms    int,
    geolocation_start         geography(Point,4326),
    geolocation_end           geography(Point,4326),
    geolocation_start_raw     jsonb,
    geolocation_end_raw       jsonb,
    device_snapshot           jsonb,
    -- §10.2.C: carrier context captured regardless of active transport.
    sim_carrier               text,
    sim_mcc_mnc               text,
    status                    text NOT NULL DEFAULT 'stored',
    created_at                timestamptz NOT NULL DEFAULT now()
);

-- ─── Media & artifacts ───

CREATE TABLE assets (
    id               text PRIMARY KEY,
    kind             text NOT NULL,
    storage_provider text NOT NULL DEFAULT 'local',
    bucket           text,
    object_key       text NOT NULL,
    public_url       text,
    file_name        text,
    mime_type        text,
    size_bytes       bigint,
    sha256           text,
    metadata         jsonb NOT NULL DEFAULT '{}',
    created_at       timestamptz NOT NULL DEFAULT now()
);

-- ─── Venue & location ───

CREATE TABLE venues (
    id                text PRIMARY KEY,
    place_provider    text,
    place_provider_id text,
    fallback_key      text,
    name              text,
    address           text,
    city              text,
    location          geography(Point,4326),
    created_at        timestamptz NOT NULL DEFAULT now(),
    last_seen_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX venues_provider_idx ON venues(place_provider_id) WHERE place_provider_id IS NOT NULL;
CREATE INDEX venues_location_gix ON venues USING gist(location);

-- ─── Evidence processing ───

CREATE TABLE submissions (
    id                          text PRIMARY KEY,
    reference                   text UNIQUE NOT NULL,
    capture_session_id          text REFERENCES capture_sessions(id),
    install_id                  text,
    mobile_user_id              text REFERENCES mobile_users(id),
    raw_video_asset_id          text REFERENCES assets(id),
    derived_audio_asset_id      text REFERENCES assets(id),
    media_sha256                text,
    duration_seconds            numeric,
    mime_type                   text,
    file_name                   text,
    file_size                   bigint,
    consent_version             text NOT NULL DEFAULT 'snitchv1-mobile',
    status                      text NOT NULL DEFAULT 'received',
    upload_token_hash           text,
    has_valid_signature         boolean NOT NULL DEFAULT false,
    signature_status            text NOT NULL DEFAULT 'unsigned_or_unverified',
    payload_signature           boolean NOT NULL DEFAULT false,
    signature_verified_at       timestamptz,
    geolocation_start           geography(Point,4326),
    geolocation_end             geography(Point,4326),
    geolocation_start_raw       jsonb,
    geolocation_end_raw         jsonb,
    gps_track                   jsonb,
    gps_track_analysis          jsonb,
    gps_track_signed            boolean,
    gps_track_signed_supported  boolean,
    venue_committed             boolean,
    venue_committed_supported   boolean,
    radio_context               jsonb,
    selected_venue_context      jsonb,
    capture_context             jsonb,
    audio_level_envelope        jsonb,
    client_timings              jsonb,
    integrity_flag              text,
    report_ids                  text[] NOT NULL DEFAULT '{}',
    created_at                  timestamptz NOT NULL DEFAULT now(),
    updated_at                  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX submissions_status_idx  ON submissions(status, created_at DESC);
CREATE INDEX submissions_install_idx ON submissions(install_id, created_at DESC);
CREATE INDEX submissions_user_idx    ON submissions(mobile_user_id, created_at DESC);

CREATE TABLE reports (
    id                        text PRIMARY KEY,
    reference                 text UNIQUE NOT NULL,
    submission_id             text NOT NULL REFERENCES submissions(id),
    venue_id                  text REFERENCES venues(id),
    place_provider_id         text,
    matched_track_id          text,
    matched_track_confidence  numeric NOT NULL DEFAULT 0,
    isrc                      text,
    upc                       text,
    musicbrainz_id            text,
    rights_owner_org_id       text,
    rights_type               text,
    title                     text,
    artist                    text,
    label                     text,
    rights_org                text,
    forensic_summary          text,
    device_trust_band         text NOT NULL DEFAULT 'unscored',
    analyst_status            text NOT NULL DEFAULT 'unreviewed',
    analyst_stage             text,
    export_status             text NOT NULL DEFAULT 'not_exported',
    processing_stage          text NOT NULL DEFAULT 'quick_id',
    source_analysis           jsonb,
    visual_analysis           jsonb,
    application_assessment    jsonb,
    license_assessment        jsonb,
    space_class               text NOT NULL DEFAULT 'NEEDS_REVIEW',
    context_reconciliation    jsonb,
    venue_resolution_review   jsonb,
    merchant_master_id        text,
    matched_track_resolution  jsonb NOT NULL DEFAULT '{}',
    venue_resolution          jsonb NOT NULL DEFAULT '{}',
    rights_owner_resolution   jsonb NOT NULL DEFAULT '{}',
    merchant_resolution       jsonb NOT NULL DEFAULT '{}',
    license_verdict           jsonb NOT NULL DEFAULT '{}',
    case_grouping_key         text,
    crm_readiness             jsonb,
    ai_review_brief           jsonb,
    audio_deconstruction      jsonb,
    frame_asset_ids           text[] NOT NULL DEFAULT '{}',
    created_at                timestamptz NOT NULL DEFAULT now(),
    updated_at                timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX reports_submission_idx ON reports(submission_id);
CREATE INDEX reports_venue_idx      ON reports(venue_id, created_at DESC);
CREATE INDEX reports_analyst_idx    ON reports(analyst_status, created_at DESC);
CREATE INDEX reports_grouping_idx   ON reports(case_grouping_key);

CREATE TABLE processing_jobs (
    id                text PRIMARY KEY,
    submission_id     text REFERENCES submissions(id),
    report_id         text REFERENCES reports(id),
    case_id           text,
    job_type          text NOT NULL,
    provider          text NOT NULL DEFAULT 'internal',
    status            text NOT NULL DEFAULT 'pending',
    attempt           int NOT NULL DEFAULT 1,
    input_asset_id    text,
    output_asset_ids  text[] NOT NULL DEFAULT '{}',
    request_payload   jsonb,
    response_payload  jsonb,
    error_message     text,
    started_at        timestamptz,
    finished_at       timestamptz,
    created_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_status_idx ON processing_jobs(status, job_type, created_at);

-- submission_events — append-only audit of submission lifecycle (custody trail).
CREATE TABLE submission_events (
    id            bigserial PRIMARY KEY,
    submission_id text NOT NULL,
    event_type    text NOT NULL,
    actor_type    text NOT NULL DEFAULT 'system',
    actor_id      text,
    payload       jsonb NOT NULL DEFAULT '{}',
    created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX submission_events_idx ON submission_events(submission_id, created_at);
