-- Deployment template. Run only as the migration owner after replacing role
-- names if the environment uses a prefix. Passwords/connection strings are
-- intentionally not part of this file.

DO $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'snitch_migration_owner') THEN
        CREATE ROLE snitch_migration_owner NOLOGIN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'snitch_migration_runtime') THEN
        CREATE ROLE snitch_migration_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'snitch_api_runtime') THEN
        CREATE ROLE snitch_api_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'snitch_worker_runtime') THEN
        CREATE ROLE snitch_worker_runtime LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;
    END IF;
END $$;

GRANT snitch_migration_owner TO snitch_migration_runtime;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
DO $$
BEGIN
    EXECUTE format(
        'GRANT CONNECT ON DATABASE %I TO snitch_migration_owner, snitch_api_runtime, snitch_worker_runtime',
        current_database()
    );
END $$;
GRANT USAGE, CREATE ON SCHEMA public TO snitch_migration_owner;
GRANT USAGE ON SCHEMA public TO snitch_api_runtime, snitch_worker_runtime;

GRANT SELECT ON schema_migrations TO snitch_api_runtime, snitch_worker_runtime;

GRANT SELECT, INSERT, UPDATE ON
    mobile_users, device_installs, device_keys, identity_events, user_sims,
    enrollment_challenges, capture_sessions, venues, submissions, assets,
    wifi_observations, bluetooth_observations, submission_events,
    upload_sessions, pipeline_outbox, processing_jobs, service_heartbeats,
    structured_events, analyst_actions, reports,
    pilot_organizations, pilot_authority_users,
    evidence_custody_events, asset_derivations, evidence_report_versions,
    evidence_access_grants, evidence_access_events, evidence_legal_hold_events,
    trusted_timestamp_receipts, evidence_exports
    , audio_provider_attempts, audio_source_reviews
TO snitch_api_runtime;
GRANT DELETE ON wifi_observations, bluetooth_observations TO snitch_api_runtime;

GRANT SELECT ON
    mobile_users, device_installs, device_keys, capture_sessions, venues,
    submissions, wifi_observations, bluetooth_observations,
    user_sims, enrollment_challenges,
    pilot_organizations
TO snitch_worker_runtime;

-- Rights catalogue configuration/import/publication is performed only by the
-- migration/operations owner. Runtime roles can read published source records;
-- only the API can append candidates, analyst decisions and evaluations.
GRANT SELECT ON
    rights_data_sources, rights_mapping_profiles, rights_import_batches,
    rights_import_raw_rows, rights_catalogue_versions,
    rights_catalogue_publication_events, rights_recordings,
    rights_recording_versions, rights_recording_identifiers, rights_works,
    rights_work_versions, rights_work_identifiers, rights_recording_work_links,
    rights_parties, rights_party_versions, rights_recording_credits,
    rights_territories, rights_mandates, rights_mandate_territories,
    rights_licensees, rights_licensee_versions, rights_venue_records,
    rights_venue_versions, rights_licences, rights_licence_versions,
    rights_licence_venues, rights_licence_territories,
    rights_resolution_candidates, rights_analyst_decisions,
    rights_report_evaluations
TO snitch_api_runtime, snitch_worker_runtime;
GRANT SELECT, INSERT, UPDATE ON audio_provider_attempts TO snitch_worker_runtime;
GRANT SELECT ON audio_provider_attempts, audio_source_reviews TO snitch_api_runtime;
GRANT SELECT ON audio_capture_cost_summary TO snitch_api_runtime, snitch_worker_runtime;
GRANT INSERT ON audio_source_reviews TO snitch_api_runtime;
GRANT INSERT ON
    rights_resolution_candidates, rights_analyst_decisions,
    rights_report_evaluations
TO snitch_api_runtime;
GRANT SELECT, INSERT, UPDATE ON
    processing_jobs, pipeline_outbox, service_heartbeats
TO snitch_worker_runtime;
GRANT SELECT, INSERT ON assets, reports, submission_events, structured_events,
    evidence_custody_events, asset_derivations, evidence_report_versions
TO snitch_worker_runtime;
GRANT UPDATE (status, derived_audio_asset_id, report_ids, integrity_flag, updated_at)
    ON submissions TO snitch_worker_runtime;
GRANT UPDATE (object_key, bucket, storage_provider, state, updated_at, sha256, size_bytes, metadata)
    ON assets TO snitch_worker_runtime;
GRANT UPDATE (
    venue_id, place_provider_id, matched_track_id, matched_track_confidence,
    matched_track_provider_score, matched_track_dsp_ranking_score,
    matched_track_calibrated_probability, audio_score_contract_version,
    audio_identity_candidates, selected_audio_candidate_id,
    audio_candidate_conflict, audio_escalation_policy,
    isrc, upc, musicbrainz_id, title, artist, label, rights_org,
    forensic_summary, device_trust_band, processing_stage, source_analysis,
    visual_analysis, venue_photo_extraction, application_assessment,
    license_assessment, space_class, context_reconciliation,
    venue_resolution_review, matched_track_resolution, venue_resolution,
    rights_owner_resolution, merchant_resolution, license_verdict,
    case_grouping_key, crm_readiness, ai_review_brief, audio_deconstruction,
    frame_asset_ids, report_evidence_hash, report_evidence_version,
    assertion_provenance, updated_at
) ON reports TO snitch_worker_runtime;

REVOKE UPDATE, DELETE ON
    evidence_custody_events, asset_derivations, evidence_report_versions,
    evidence_access_grants, evidence_access_events, evidence_legal_hold_events,
    trusted_timestamp_receipts, evidence_exports
FROM snitch_api_runtime, snitch_worker_runtime;

REVOKE INSERT, UPDATE, DELETE ON
    rights_data_sources, rights_mapping_profiles, rights_import_batches,
    rights_import_raw_rows, rights_catalogue_versions,
    rights_catalogue_publication_events,
    rights_recordings, rights_recording_versions, rights_recording_identifiers,
    rights_works, rights_work_versions, rights_work_identifiers,
    rights_recording_work_links, rights_parties, rights_party_versions,
    rights_recording_credits, rights_territories,
    rights_mandates, rights_mandate_territories,
    rights_licensees, rights_licensee_versions, rights_venue_records,
    rights_venue_versions, rights_licences, rights_licence_versions,
    rights_licence_venues, rights_licence_territories
FROM snitch_api_runtime, snitch_worker_runtime;
REVOKE INSERT, UPDATE, DELETE ON
    rights_resolution_candidates, rights_analyst_decisions,
    rights_report_evaluations
FROM snitch_worker_runtime;
REVOKE UPDATE, DELETE ON
    rights_resolution_candidates, rights_analyst_decisions,
    rights_report_evaluations
FROM snitch_api_runtime;
REVOKE UPDATE, DELETE ON audio_source_reviews
FROM snitch_api_runtime, snitch_worker_runtime;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO snitch_api_runtime, snitch_worker_runtime;

-- pg-boss creates/migrates its schema under the migration owner. Runtime
-- producer/consumer grants must be generated and regression-tested against the
-- pinned pg-boss version; runtime roles must never receive CREATE on schemas.
GRANT USAGE ON SCHEMA pgboss TO snitch_api_runtime, snitch_worker_runtime;
GRANT SELECT, INSERT, UPDATE ON ALL TABLES IN SCHEMA pgboss TO snitch_api_runtime;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA pgboss TO snitch_worker_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA pgboss TO snitch_api_runtime, snitch_worker_runtime;
GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA pgboss TO snitch_api_runtime, snitch_worker_runtime;

ALTER DEFAULT PRIVILEGES FOR ROLE snitch_migration_owner IN SCHEMA public
    GRANT SELECT, INSERT, UPDATE ON TABLES TO snitch_api_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE snitch_migration_owner IN SCHEMA public
    GRANT SELECT ON TABLES TO snitch_worker_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE snitch_migration_owner IN SCHEMA pgboss
    GRANT SELECT, INSERT, UPDATE ON TABLES TO snitch_api_runtime;
ALTER DEFAULT PRIVILEGES FOR ROLE snitch_migration_owner IN SCHEMA pgboss
    GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO snitch_worker_runtime;

-- Existing objects may predate the role split. Move only application objects
-- that are not owned by an extension; PostGIS-owned objects remain with the
-- database/extension owner. A migration login inherits this NOLOGIN owner role
-- and receives its password out of band.
DO $$
DECLARE
    relation record;
    routine record;
    standalone_type record;
BEGIN
    FOR relation IN
        SELECT n.nspname, c.relname, c.relkind
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname IN ('public', 'pgboss')
          AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.classid = 'pg_class'::regclass
                AND d.objid = c.oid
                AND d.deptype = 'e'
          )
          AND NOT (
              c.relkind = 'S'
              AND EXISTS (
                  SELECT 1
                  FROM pg_depend d
                  WHERE d.classid = 'pg_class'::regclass
                    AND d.objid = c.oid
                    AND d.refclassid = 'pg_class'::regclass
                    AND d.deptype IN ('a', 'i')
              )
          )
    LOOP
        EXECUTE format(
            'ALTER %s %I.%I OWNER TO snitch_migration_owner',
            CASE relation.relkind
                WHEN 'S' THEN 'SEQUENCE'
                WHEN 'v' THEN 'VIEW'
                WHEN 'm' THEN 'MATERIALIZED VIEW'
                WHEN 'f' THEN 'FOREIGN TABLE'
                ELSE 'TABLE'
            END,
            relation.nspname,
            relation.relname
        );
    END LOOP;

    FOR routine IN
        SELECT n.nspname, p.proname, pg_get_function_identity_arguments(p.oid) AS arguments
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname IN ('public', 'pgboss')
          AND p.prokind = 'f'
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.classid = 'pg_proc'::regclass
                AND d.objid = p.oid
                AND d.deptype = 'e'
          )
    LOOP
        EXECUTE format(
            'ALTER FUNCTION %I.%I(%s) OWNER TO snitch_migration_owner',
            routine.nspname,
            routine.proname,
            routine.arguments
        );
    END LOOP;

    FOR standalone_type IN
        SELECT n.nspname, t.typname
        FROM pg_type t
        JOIN pg_namespace n ON n.oid = t.typnamespace
        WHERE n.nspname IN ('public', 'pgboss')
          AND t.typrelid = 0
          AND t.typtype IN ('e', 'd')
          AND NOT EXISTS (
              SELECT 1
              FROM pg_depend d
              WHERE d.classid = 'pg_type'::regclass
                AND d.objid = t.oid
                AND d.deptype = 'e'
          )
    LOOP
        EXECUTE format(
            'ALTER TYPE %I.%I OWNER TO snitch_migration_owner',
            standalone_type.nspname,
            standalone_type.typname
        );
    END LOOP;
END $$;

ALTER SCHEMA public OWNER TO snitch_migration_owner;
ALTER SCHEMA pgboss OWNER TO snitch_migration_owner;
