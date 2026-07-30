-- Music Rights & PPL Data framework v1.
--
-- Source-neutral and additive only. This migration contains no PPL catalogue,
-- ownership, member, venue-licence or policy facts. A source can be marked
-- authoritative only by an authenticated human configuration decision.
-- Imported source rows and operational decisions are preserved as append-only
-- facts; publication and rollback change version state without deleting data.

CREATE TABLE IF NOT EXISTS rights_data_sources (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    owner_org_id          text REFERENCES pilot_organizations(id),
    source_key            text NOT NULL,
    display_name          text NOT NULL,
    source_class          text NOT NULL CHECK (
        source_class IN ('authoritative', 'analyst_supplied', 'external_provider', 'test_fixture')
    ),
    authority_scopes      text[] NOT NULL DEFAULT '{}',
    jurisdiction_codes    text[] NOT NULL DEFAULT '{}',
    status                text NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active', 'inactive', 'superseded')),
    policy_confirmation   jsonb NOT NULL DEFAULT '{}',
    authority_confirmed_by text,
    authority_confirmed_at timestamptz,
    created_by            text NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    updated_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (
        source_class = 'authoritative'
        OR cardinality(authority_scopes) = 0
    ),
    CHECK (
        source_class <> 'authoritative'
        OR (
            authority_confirmed_by IS NOT NULL
            AND authority_confirmed_at IS NOT NULL
            AND jsonb_typeof(policy_confirmation) = 'object'
            AND policy_confirmation <> '{}'::jsonb
        )
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS rights_data_sources_owner_key_unique
    ON rights_data_sources (coalesce(owner_org_id, ''), source_key);

CREATE TABLE IF NOT EXISTS rights_mapping_profiles (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    name                  text NOT NULL,
    profile_version       integer NOT NULL CHECK (profile_version > 0),
    entity_type           text NOT NULL CHECK (
        entity_type IN ('recording_rights', 'work_metadata', 'venue_licence')
    ),
    input_format          text NOT NULL CHECK (input_format IN ('csv', 'xlsx', 'json')),
    mapping_definition    jsonb NOT NULL,
    status                text NOT NULL DEFAULT 'draft'
                          CHECK (status IN ('draft', 'approved', 'superseded')),
    approved_by           text,
    approved_at           timestamptz,
    created_by            text NOT NULL,
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (
        status <> 'approved'
        OR (approved_by IS NOT NULL AND approved_at IS NOT NULL)
    ),
    UNIQUE (data_source_id, name, profile_version)
);

CREATE TABLE IF NOT EXISTS rights_import_batches (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    mapping_profile_id    uuid NOT NULL REFERENCES rights_mapping_profiles(id),
    owner_org_id          text REFERENCES pilot_organizations(id),
    file_name             text NOT NULL,
    media_type            text NOT NULL,
    file_sha256           text NOT NULL CHECK (file_sha256 ~ '^[0-9a-f]{64}$'),
    idempotency_key       text NOT NULL UNIQUE,
    import_mode           text NOT NULL DEFAULT 'commit'
                          CHECK (import_mode IN ('dry_run', 'commit')),
    status                text NOT NULL DEFAULT 'validating'
                          CHECK (status IN (
                              'validating', 'validated', 'imported', 'rejected',
                              'quarantined', 'failed', 'superseded'
                          )),
    row_count             integer NOT NULL DEFAULT 0 CHECK (row_count >= 0),
    accepted_count        integer NOT NULL DEFAULT 0 CHECK (accepted_count >= 0),
    rejected_count        integer NOT NULL DEFAULT 0 CHECK (rejected_count >= 0),
    quarantined_count     integer NOT NULL DEFAULT 0 CHECK (quarantined_count >= 0),
    validation_summary    jsonb NOT NULL DEFAULT '{}',
    imported_by           text NOT NULL,
    started_at            timestamptz NOT NULL DEFAULT now(),
    completed_at          timestamptz
);
CREATE INDEX IF NOT EXISTS rights_import_batches_source_idx
    ON rights_import_batches (data_source_id, started_at DESC);

CREATE TABLE IF NOT EXISTS rights_import_raw_rows (
    id                    bigserial PRIMARY KEY,
    batch_id              uuid NOT NULL REFERENCES rights_import_batches(id),
    row_number            integer NOT NULL CHECK (row_number > 0),
    raw_sha256            text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
    raw_payload           jsonb NOT NULL,
    mapped_payload        jsonb,
    disposition           text NOT NULL CHECK (
        disposition IN ('accepted', 'rejected', 'quarantined')
    ),
    reason_codes          text[] NOT NULL DEFAULT '{}',
    warnings              text[] NOT NULL DEFAULT '{}',
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (batch_id, row_number)
);
CREATE INDEX IF NOT EXISTS rights_import_raw_rows_disposition_idx
    ON rights_import_raw_rows (batch_id, disposition, row_number);

CREATE TABLE IF NOT EXISTS rights_catalogue_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    import_batch_id       uuid NOT NULL UNIQUE REFERENCES rights_import_batches(id),
    version_label         text NOT NULL,
    content_sha256        text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    publication_state     text NOT NULL DEFAULT 'draft' CHECK (
        publication_state IN ('draft', 'active', 'superseded', 'rolled_back')
    ),
    previous_version_id   uuid REFERENCES rights_catalogue_versions(id),
    rollback_target_id    uuid REFERENCES rights_catalogue_versions(id),
    published_by          text,
    published_at          timestamptz,
    deactivated_at        timestamptz,
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, version_label),
    CHECK (
        publication_state <> 'active'
        OR (published_by IS NOT NULL AND published_at IS NOT NULL)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS rights_catalogue_versions_one_active_per_source
    ON rights_catalogue_versions (data_source_id)
    WHERE publication_state = 'active';

CREATE TABLE IF NOT EXISTS rights_catalogue_publication_events (
    id                    bigserial PRIMARY KEY,
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    event_type            text NOT NULL CHECK (
        event_type IN ('created', 'activated', 'superseded', 'rolled_back', 'reactivated')
    ),
    previous_active_version_id uuid REFERENCES rights_catalogue_versions(id),
    actor_id              text NOT NULL,
    request_id            text,
    reason                text,
    occurred_at           timestamptz NOT NULL DEFAULT now()
);

-- A recording is a stable internal identity scoped to one source key. Its
-- mutable descriptive claims live in immutable catalogue-version rows below.
CREATE TABLE IF NOT EXISTS rights_recordings (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_recording_key  text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_recording_key)
);

CREATE TABLE IF NOT EXISTS rights_recording_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    recording_id          uuid NOT NULL REFERENCES rights_recordings(id),
    source_recording_id   text NOT NULL,
    title                 text NOT NULL,
    version_title         text,
    primary_artist_text   text,
    duration_ms           integer CHECK (duration_ms IS NULL OR duration_ms >= 0),
    release_title         text,
    release_date          date,
    label_display_text    text,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, source_recording_id),
    UNIQUE (catalogue_version_id, recording_id)
);

CREATE TABLE IF NOT EXISTS rights_recording_identifiers (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    recording_id          uuid NOT NULL REFERENCES rights_recordings(id),
    recording_version_id  uuid NOT NULL REFERENCES rights_recording_versions(id),
    identifier_scheme     text NOT NULL CHECK (
        identifier_scheme IN (
            'ISRC', 'SOURCE_RECORDING_ID', 'ACRCLOUD', 'MUSICBRAINZ',
            'PROVIDER', 'FUTURE_AUTHORITY_ID', 'OTHER'
        )
    ),
    identifier_value      text NOT NULL,
    normalized_value      text NOT NULL,
    issuer                text,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (recording_version_id, identifier_scheme, normalized_value)
);
CREATE INDEX IF NOT EXISTS rights_recording_identifiers_lookup_idx
    ON rights_recording_identifiers (identifier_scheme, normalized_value, catalogue_version_id);

-- Composition/work metadata is intentionally separate. No work or composition
-- row contributes to the sound-recording rights or venue-licence readiness gate.
CREATE TABLE IF NOT EXISTS rights_works (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_work_key       text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_work_key)
);

CREATE TABLE IF NOT EXISTS rights_work_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    work_id               uuid NOT NULL REFERENCES rights_works(id),
    source_work_id        text NOT NULL,
    title                 text NOT NULL,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, source_work_id)
);

CREATE TABLE IF NOT EXISTS rights_work_identifiers (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    work_version_id       uuid NOT NULL REFERENCES rights_work_versions(id),
    identifier_scheme     text NOT NULL CHECK (
        identifier_scheme IN ('ISWC', 'SOURCE_WORK_ID', 'OTHER')
    ),
    identifier_value      text NOT NULL,
    normalized_value      text NOT NULL,
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (work_version_id, identifier_scheme, normalized_value)
);

CREATE TABLE IF NOT EXISTS rights_recording_work_links (
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    recording_id          uuid NOT NULL REFERENCES rights_recordings(id),
    work_id               uuid NOT NULL REFERENCES rights_works(id),
    link_state            text NOT NULL DEFAULT 'candidate' CHECK (
        link_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (catalogue_version_id, recording_id, work_id)
);

CREATE TABLE IF NOT EXISTS rights_parties (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_party_key      text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_party_key)
);

CREATE TABLE IF NOT EXISTS rights_party_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    party_id              uuid NOT NULL REFERENCES rights_parties(id),
    source_party_id       text NOT NULL,
    display_name          text NOT NULL,
    party_type            text NOT NULL CHECK (
        party_type IN (
            'rights_owner', 'member', 'representative', 'label', 'performer',
            'composer', 'publisher', 'licensee', 'other'
        )
    ),
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, source_party_id)
);

CREATE TABLE IF NOT EXISTS rights_recording_credits (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    recording_id          uuid NOT NULL REFERENCES rights_recordings(id),
    party_id              uuid NOT NULL REFERENCES rights_parties(id),
    credit_role           text NOT NULL CHECK (
        credit_role IN (
            'primary_artist', 'featured_artist', 'performer', 'producer',
            'label', 'imprint', 'other'
        )
    ),
    credited_name         text,
    sequence_no           integer CHECK (sequence_no IS NULL OR sequence_no > 0),
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, recording_id, party_id, credit_role)
);

CREATE TABLE IF NOT EXISTS rights_territories (
    code                  text PRIMARY KEY,
    display_name          text,
    code_standard         text NOT NULL DEFAULT 'source_defined'
                          CHECK (code_standard IN ('iso_3166_1_alpha2', 'world', 'source_defined')),
    parent_code           text REFERENCES rights_territories(code),
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (code = upper(code) AND length(code) BETWEEN 2 AND 32)
);

CREATE TABLE IF NOT EXISTS rights_mandates (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    source_mandate_id     text NOT NULL,
    recording_id          uuid REFERENCES rights_recordings(id),
    work_id               uuid REFERENCES rights_works(id),
    rights_party_id       uuid NOT NULL REFERENCES rights_parties(id),
    rights_layer          text NOT NULL CHECK (
        rights_layer IN ('sound_recording', 'composition')
    ),
    mandate_role          text NOT NULL CHECK (
        mandate_role IN (
            'owner', 'controller', 'mandated_representative',
            'administrator', 'other'
        )
    ),
    use_type              text NOT NULL DEFAULT 'unspecified',
    share_percent         numeric(7,4)
                          CHECK (share_percent IS NULL OR (share_percent >= 0 AND share_percent <= 100)),
    effective_from        date,
    effective_through     date,
    mandate_status        text NOT NULL DEFAULT 'active'
                          CHECK (mandate_status IN ('active', 'revoked', 'disputed', 'unknown')),
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    supersedes_mandate_id uuid REFERENCES rights_mandates(id),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (num_nonnulls(recording_id, work_id) = 1),
    CHECK (
        (rights_layer = 'sound_recording' AND recording_id IS NOT NULL)
        OR (rights_layer = 'composition' AND work_id IS NOT NULL)
    ),
    CHECK (
        effective_from IS NULL OR effective_through IS NULL
        OR effective_from <= effective_through
    ),
    UNIQUE (catalogue_version_id, source_mandate_id)
);
CREATE INDEX IF NOT EXISTS rights_mandates_recording_idx
    ON rights_mandates (recording_id, rights_layer, effective_from, effective_through);

CREATE TABLE IF NOT EXISTS rights_mandate_territories (
    mandate_id            uuid NOT NULL REFERENCES rights_mandates(id),
    territory_code        text NOT NULL REFERENCES rights_territories(code),
    coverage              text NOT NULL CHECK (coverage IN ('include', 'exclude')),
    created_at            timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (mandate_id, territory_code, coverage)
);

CREATE TABLE IF NOT EXISTS rights_licensees (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_licensee_key   text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_licensee_key)
);

CREATE TABLE IF NOT EXISTS rights_licensee_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    licensee_id           uuid NOT NULL REFERENCES rights_licensees(id),
    source_licensee_id    text NOT NULL,
    legal_name            text NOT NULL,
    trading_name          text,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, source_licensee_id)
);

-- A rights venue is an imported licensing-site identity. It is not the same as
-- the observed/provider venue selected during mobile capture. Linking the two
-- requires an explicit analyst decision.
CREATE TABLE IF NOT EXISTS rights_venue_records (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_venue_key      text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_venue_key)
);

CREATE TABLE IF NOT EXISTS rights_venue_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    rights_venue_id       uuid NOT NULL REFERENCES rights_venue_records(id),
    source_venue_id       text NOT NULL,
    venue_name            text NOT NULL,
    address_line          text,
    city                  text,
    postal_code           text,
    country_code          text,
    zone_reference        text,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (catalogue_version_id, source_venue_id)
);

CREATE TABLE IF NOT EXISTS rights_licences (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data_source_id        uuid NOT NULL REFERENCES rights_data_sources(id),
    source_licence_key    text NOT NULL,
    owner_org_id          text REFERENCES pilot_organizations(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    UNIQUE (data_source_id, source_licence_key)
);

CREATE TABLE IF NOT EXISTS rights_licence_versions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalogue_version_id  uuid NOT NULL REFERENCES rights_catalogue_versions(id),
    licence_id            uuid NOT NULL REFERENCES rights_licences(id),
    source_licence_id     text NOT NULL,
    licensee_id           uuid NOT NULL REFERENCES rights_licensees(id),
    licence_status        text NOT NULL CHECK (
        licence_status IN ('active', 'inactive', 'expired', 'revoked', 'cancelled', 'unlicensed', 'unknown')
    ),
    product_code          text,
    use_type              text NOT NULL DEFAULT 'unspecified',
    effective_from        date,
    effective_through     date,
    scope_notes           text,
    claim_state           text NOT NULL DEFAULT 'candidate' CHECK (
        claim_state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded'
        )
    ),
    supersedes_licence_id uuid REFERENCES rights_licences(id),
    source_row_id         bigint NOT NULL REFERENCES rights_import_raw_rows(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (
        effective_from IS NULL OR effective_through IS NULL
        OR effective_from <= effective_through
    ),
    UNIQUE (catalogue_version_id, source_licence_id)
);

CREATE TABLE IF NOT EXISTS rights_licence_venues (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    licence_version_id    uuid NOT NULL REFERENCES rights_licence_versions(id),
    rights_venue_id       uuid NOT NULL REFERENCES rights_venue_records(id),
    zone_reference        text,
    created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS rights_licence_venues_scope_unique
    ON rights_licence_venues (licence_version_id, rights_venue_id, coalesce(zone_reference, ''));

CREATE TABLE IF NOT EXISTS rights_licence_territories (
    licence_version_id    uuid NOT NULL REFERENCES rights_licence_versions(id),
    territory_code        text NOT NULL REFERENCES rights_territories(code),
    coverage              text NOT NULL CHECK (coverage IN ('include', 'exclude')),
    created_at            timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (licence_version_id, territory_code, coverage)
);

CREATE TABLE IF NOT EXISTS rights_resolution_candidates (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id             text NOT NULL REFERENCES reports(id),
    submission_id         text NOT NULL REFERENCES submissions(id),
    org_id                text,
    catalogue_version_id  uuid REFERENCES rights_catalogue_versions(id),
    candidate_type        text NOT NULL CHECK (
        candidate_type IN ('recording', 'rights_mandate', 'venue', 'licence', 'external_recording')
    ),
    recording_id          uuid REFERENCES rights_recordings(id),
    rights_mandate_id     uuid REFERENCES rights_mandates(id),
    rights_venue_id       uuid REFERENCES rights_venue_records(id),
    licence_id            uuid REFERENCES rights_licences(id),
    provider_name         text,
    provider_identifier_scheme text,
    provider_identifier_value text,
    match_rule            text NOT NULL,
    match_score           numeric CHECK (match_score IS NULL OR (match_score >= 0 AND match_score <= 1)),
    deterministic         boolean NOT NULL DEFAULT true,
    state                 text NOT NULL DEFAULT 'candidate' CHECK (
        state IN (
            'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
            'unresolved', 'not_evaluated', 'superseded', 'rejected'
        )
    ),
    candidate_payload     jsonb NOT NULL DEFAULT '{}',
    idempotency_key       text NOT NULL UNIQUE,
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (
        (candidate_type = 'recording' AND num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 1 AND recording_id IS NOT NULL)
        OR (candidate_type = 'rights_mandate' AND num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 1 AND rights_mandate_id IS NOT NULL)
        OR (candidate_type = 'venue' AND num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 1 AND rights_venue_id IS NOT NULL)
        OR (candidate_type = 'licence' AND num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 1 AND licence_id IS NOT NULL)
        OR (candidate_type = 'external_recording' AND num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 0 AND provider_name IS NOT NULL)
    )
);
CREATE INDEX IF NOT EXISTS rights_resolution_candidates_report_idx
    ON rights_resolution_candidates (report_id, created_at, id);

CREATE TABLE IF NOT EXISTS rights_analyst_decisions (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id             text NOT NULL REFERENCES reports(id),
    submission_id         text NOT NULL REFERENCES submissions(id),
    org_id                text,
    decision_type         text NOT NULL CHECK (
        decision_type IN ('confirm', 'reject', 'override', 'mark_unresolved')
    ),
    subject_type          text NOT NULL CHECK (
        subject_type IN ('recording_identity', 'sound_recording_rights', 'venue_identity', 'venue_licence')
    ),
    candidate_id          uuid REFERENCES rights_resolution_candidates(id),
    recording_id          uuid REFERENCES rights_recordings(id),
    rights_mandate_id     uuid REFERENCES rights_mandates(id),
    rights_venue_id       uuid REFERENCES rights_venue_records(id),
    licence_id            uuid REFERENCES rights_licences(id),
    decision_state        text NOT NULL CHECK (
        decision_state IN ('analyst_sourced', 'unresolved', 'conflicting', 'superseded')
    ),
    reason_code           text NOT NULL,
    reason_detail         text,
    effective_at          timestamptz NOT NULL,
    territory_code        text,
    use_type              text,
    actor_id              text NOT NULL,
    actor_role            text,
    request_id            text,
    idempotency_key       text UNIQUE,
    evidence_references   jsonb NOT NULL DEFAULT '[]',
    source_references     jsonb NOT NULL DEFAULT '[]',
    supersedes_decision_id uuid REFERENCES rights_analyst_decisions(id),
    created_at            timestamptz NOT NULL DEFAULT now(),
    CHECK (
        decision_type IN ('reject', 'mark_unresolved')
        OR num_nonnulls(recording_id, rights_mandate_id, rights_venue_id, licence_id) = 1
    ),
    CHECK (
        decision_type IN ('reject', 'mark_unresolved')
        OR (subject_type = 'recording_identity' AND recording_id IS NOT NULL)
        OR (subject_type = 'sound_recording_rights' AND rights_mandate_id IS NOT NULL)
        OR (subject_type = 'venue_identity' AND rights_venue_id IS NOT NULL)
        OR (subject_type = 'venue_licence' AND licence_id IS NOT NULL)
    ),
    CHECK (
        territory_code IS NULL
        OR (territory_code = upper(territory_code) AND length(territory_code) BETWEEN 2 AND 32)
    )
);
CREATE INDEX IF NOT EXISTS rights_analyst_decisions_report_idx
    ON rights_analyst_decisions (report_id, subject_type, created_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS rights_report_evaluations (
    id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    report_id             text NOT NULL REFERENCES reports(id),
    submission_id         text NOT NULL REFERENCES submissions(id),
    org_id                text,
    catalogue_version_ids uuid[] NOT NULL DEFAULT '{}',
    recording_state       text NOT NULL,
    repertoire_state      text NOT NULL,
    venue_state           text NOT NULL,
    licence_state         text NOT NULL,
    human_review_state    text NOT NULL,
    evidence_reviewable   boolean NOT NULL DEFAULT false,
    resolution_complete   boolean NOT NULL DEFAULT false,
    operations_actionable boolean NOT NULL DEFAULT false,
    legal_review_eligible boolean NOT NULL DEFAULT false,
    blocking_reason_codes text[] NOT NULL DEFAULT '{}',
    evaluation_payload    jsonb NOT NULL DEFAULT '{}',
    trigger_type          text NOT NULL CHECK (
        trigger_type IN ('capture', 'catalogue_publication', 'analyst_decision', 'manual_reevaluation')
    ),
    actor_id              text,
    request_id            text,
    evaluated_at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS rights_report_evaluations_report_idx
    ON rights_report_evaluations (report_id, evaluated_at DESC, id DESC);

ALTER TABLE reports ADD COLUMN IF NOT EXISTS resolved_recording_id uuid;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS recording_catalogue_version_id uuid;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS recording_resolution_state text NOT NULL DEFAULT 'not_evaluated';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS repertoire_resolution_state text NOT NULL DEFAULT 'not_evaluated';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS venue_licence_resolution_state text NOT NULL DEFAULT 'not_evaluated';
ALTER TABLE reports ADD COLUMN IF NOT EXISTS rights_actionability jsonb NOT NULL DEFAULT
    '{"framework_version":1,"evidence_reviewable":false,"resolution_complete":false,"operations_actionable":false,"legal_review_eligible":false,"blocking_reason_codes":["authoritative_rights_source_unavailable","licence_not_assessed"]}'::jsonb;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS rights_evaluated_at timestamptz;

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_resolved_recording_fk') THEN
        ALTER TABLE reports ADD CONSTRAINT reports_resolved_recording_fk
            FOREIGN KEY (resolved_recording_id) REFERENCES rights_recordings(id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_recording_catalogue_version_fk') THEN
        ALTER TABLE reports ADD CONSTRAINT reports_recording_catalogue_version_fk
            FOREIGN KEY (recording_catalogue_version_id) REFERENCES rights_catalogue_versions(id) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_recording_resolution_state_valid') THEN
        ALTER TABLE reports ADD CONSTRAINT reports_recording_resolution_state_valid
            CHECK (recording_resolution_state IN (
                'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
                'unresolved', 'not_evaluated', 'superseded'
            )) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_repertoire_resolution_state_valid') THEN
        ALTER TABLE reports ADD CONSTRAINT reports_repertoire_resolution_state_valid
            CHECK (repertoire_resolution_state IN (
                'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
                'unresolved', 'not_evaluated', 'superseded'
            )) NOT VALID;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'reports_venue_licence_resolution_state_valid') THEN
        ALTER TABLE reports ADD CONSTRAINT reports_venue_licence_resolution_state_valid
            CHECK (venue_licence_resolution_state IN (
                'authoritative', 'analyst_sourced', 'candidate', 'conflicting',
                'unresolved', 'not_evaluated', 'superseded'
            )) NOT VALID;
    END IF;
END $$;

-- Imported snapshots, raw input, decisions and evaluations are facts. Correct
-- them by importing/publishing a new version or appending a superseding decision.
CREATE OR REPLACE FUNCTION deny_rights_fact_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only; create a new version or superseding decision', TG_TABLE_NAME;
END $$;

DO $$
DECLARE
    table_name text;
    trigger_name text;
BEGIN
    FOREACH table_name IN ARRAY ARRAY[
        'rights_import_batches', 'rights_import_raw_rows', 'rights_catalogue_publication_events',
        'rights_recordings', 'rights_recording_versions', 'rights_recording_identifiers',
        'rights_works', 'rights_work_versions', 'rights_work_identifiers',
        'rights_recording_work_links', 'rights_parties', 'rights_party_versions',
        'rights_recording_credits', 'rights_mandates', 'rights_mandate_territories',
        'rights_licensees', 'rights_licensee_versions', 'rights_venue_records',
        'rights_venue_versions', 'rights_licences', 'rights_licence_versions',
        'rights_licence_venues', 'rights_licence_territories',
        'rights_resolution_candidates', 'rights_analyst_decisions',
        'rights_report_evaluations'
    ]
    LOOP
        trigger_name := 'deny_' || table_name || '_mutation';
        IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = trigger_name) THEN
            EXECUTE format(
                'CREATE TRIGGER %I BEFORE UPDATE OR DELETE ON %I FOR EACH ROW EXECUTE FUNCTION deny_rights_fact_mutation()',
                trigger_name, table_name
            );
        END IF;
    END LOOP;
END $$;
