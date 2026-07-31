// Single source of truth for mapping data.production.* JSON rows onto the
// Postgres tables created by server/migrations/001_core_and_identity.sql.
//
// Three consumers share this so their column handling can never drift:
//   - scripts/backfill-postgres.mjs  (one-off/nightly bulk backfill)
//   - pgMirror.js                    (live per-mutation dual-write mirror)
//   - scripts/pg-parity.mjs          (parity check + disaster-recovery restore)
//
// Column transform types:
//   'scalar' — passed through as-is (SQL NULL when the key is absent)
//   'jsonb'  — JSON.stringify'd, cast ::jsonb
//   'geo'    — {lat,lng|lon} object → PostGIS geography(Point,4326) via WKT
//   'array'  — Postgres text[] (defaults to empty array)

const toWkt = (point) => {
    if (!point) return null;
    const lat = point.lat;
    const lng = point.lng ?? point.lon;
    if (!Number.isFinite(Number(lat)) || !Number.isFinite(Number(lng))) return null;
    return `SRID=4326;POINT(${Number(lng)} ${Number(lat)})`;
};

const toJsonb = (value) => (value === undefined || value === null ? null : JSON.stringify(value));

// Insertion order respects foreign keys.
export const TABLE_ORDER = [
    'mobile_users', 'device_installs', 'device_keys', 'identity_events',
    'capture_sessions', 'assets', 'venues', 'submissions', 'reports',
    'processing_jobs', 'wifi_observations', 'bluetooth_observations',
    'user_sims', 'enrollment_challenges',
];

export const TABLES = {
    mobile_users: {
        pk: 'id',
        columns: {
            id: 'scalar', phone_e164: 'scalar', email: 'scalar', display_name: 'scalar', referral_code: 'scalar',
            trust_tier: 'scalar', status: 'scalar', restrictions: 'jsonb',
            submission_count: 'scalar', confirmed_count: 'scalar', total_rewards_inr: 'scalar',
            password_hash: 'scalar', password_salt: 'scalar', created_at: 'scalar', updated_at: 'scalar',
        },
    },
    device_installs: {
        pk: 'id',
        columns: {
            id: 'scalar', install_id: 'scalar', mobile_user_id: 'scalar', contributor_id: 'scalar',
            public_key: 'scalar', device_key_id: 'scalar', device_profile_hash: 'scalar',
            user_agent_hash: 'scalar', ip_hash: 'scalar', device_traits: 'jsonb',
            device_model: 'scalar', os_version: 'scalar', app_version: 'scalar', capture_mode: 'scalar',
            submission_count: 'scalar', abuse_score: 'scalar',
            attestation: 'jsonb', binding_status: 'scalar', revoked_at: 'scalar', revoked_by: 'scalar',
            first_seen_at: 'scalar', last_seen_at: 'scalar',
        },
    },
    device_keys: {
        pk: 'id',
        columns: {
            id: 'scalar', install_id: 'scalar', public_key: 'scalar', status: 'scalar',
            created_at: 'scalar', activated_at: 'scalar', retired_at: 'scalar', approved_by: 'scalar',
        },
    },
    identity_events: {
        pk: 'id',
        columns: {
            id: 'scalar', mobile_user_id: 'scalar', install_id: 'scalar', event_type: 'scalar',
            actor_type: 'scalar', actor_id: 'scalar', payload: 'jsonb', created_at: 'scalar',
        },
    },
    capture_sessions: {
        pk: 'id',
        columns: {
            id: 'scalar', install_id: 'scalar', mobile_user_id: 'scalar', session_nonce: 'scalar',
            issued_server_time: 'scalar', start_server_time: 'scalar', end_server_time: 'scalar',
            local_start_time: 'scalar', measured_start_offset_ms: 'scalar', measured_end_offset_ms: 'scalar',
            geolocation_start: 'geo', geolocation_end: 'geo',
            geolocation_start_raw: 'jsonb', geolocation_end_raw: 'jsonb', device_snapshot: 'jsonb',
            sim_carrier: 'scalar', sim_mcc_mnc: 'scalar',
            status: 'scalar', expires_at: 'scalar', consumed_at: 'scalar', finalized_submission_id: 'scalar',
            evidence_contract_version: 'scalar', created_at: 'scalar',
        },
    },
    assets: {
        pk: 'id',
        columns: {
            id: 'scalar', kind: 'scalar', storage_provider: 'scalar', bucket: 'scalar',
            object_key: 'scalar', public_url: 'scalar', file_name: 'scalar', mime_type: 'scalar',
            size_bytes: 'scalar', sha256: 'scalar', metadata: 'jsonb', created_at: 'scalar',
            state: 'scalar', updated_at: 'scalar', idempotency_key: 'scalar', stage_version: 'scalar',
            retention_state: 'scalar', retention_until: 'scalar', legal_hold_status: 'scalar',
            deletion_status: 'scalar', deletion_reason: 'scalar', deleted_at: 'scalar',
        },
    },
    venues: {
        pk: 'id',
        columns: {
            id: 'scalar', place_provider: 'scalar', place_provider_id: 'scalar', fallback_key: 'scalar',
            name: 'scalar', address: 'scalar', city: 'scalar', location: 'geo',
            created_at: 'scalar', last_seen_at: 'scalar',
        },
    },
    submissions: {
        pk: 'id',
        columns: {
            id: 'scalar', reference: 'scalar', capture_session_id: 'scalar', install_id: 'scalar',
            mobile_user_id: 'scalar', raw_video_asset_id: 'scalar', derived_audio_asset_id: 'scalar',
            venue_photo_asset_id: 'scalar', venue_photo_sha256: 'scalar',
            media_sha256: 'scalar', duration_seconds: 'scalar', capture_mode: 'scalar', capture_mode_signed_supported: 'scalar',
            capture_protocol: 'scalar', evidence_grade: 'scalar', mime_type: 'scalar', file_name: 'scalar',
            file_size: 'scalar', consent_version: 'scalar', status: 'scalar', upload_token_hash: 'scalar',
            has_valid_signature: 'scalar', signature_status: 'scalar', payload_signature: 'scalar',
            signature_verified_at: 'scalar',
            signing_device_key_id: 'scalar', signing_public_key_fp: 'scalar',
            evidence_contract_version: 'scalar', signed_payload_contract_version: 'scalar',
            canonicalization_version: 'scalar', signed_payload: 'jsonb', signed_payload_canonical: 'scalar',
            signature_base64: 'scalar', signature_algorithm: 'scalar', signature_verification: 'jsonb',
            server_media_sha256: 'scalar', ingestion_verified_at: 'scalar', finalized_at: 'scalar',
            local_start_time: 'scalar', local_end_time: 'scalar',
            evidence_strength_version: 'scalar', evidence_strength_grade: 'scalar', evidence_strength: 'jsonb',
            hardware_attestation_status: 'scalar', trusted_timestamp_status: 'scalar',
            geolocation_start: 'geo', geolocation_end: 'geo',
            geolocation_start_raw: 'jsonb', geolocation_end_raw: 'jsonb',
            gps_track: 'jsonb', gps_track_analysis: 'jsonb',
            gps_track_signed: 'scalar', gps_track_signed_supported: 'scalar',
            venue_committed: 'scalar', venue_committed_supported: 'scalar',
            radio_context: 'jsonb', selected_venue_context: 'jsonb', capture_context: 'jsonb',
            audio_level_envelope: 'jsonb', client_timings: 'jsonb', integrity_flag: 'scalar',
            report_ids: 'array', created_at: 'scalar', updated_at: 'scalar',
        },
    },
    reports: {
        pk: 'id',
        columns: {
            id: 'scalar', reference: 'scalar', submission_id: 'scalar', venue_id: 'scalar',
            place_provider_id: 'scalar', matched_track_id: 'scalar', matched_track_confidence: 'scalar',
            matched_track_provider_score: 'scalar', matched_track_dsp_ranking_score: 'scalar',
            matched_track_calibrated_probability: 'scalar', audio_score_contract_version: 'scalar',
            audio_identity_candidates: 'jsonb', selected_audio_candidate_id: 'scalar',
            audio_candidate_conflict: 'scalar', audio_escalation_policy: 'jsonb',
            isrc: 'scalar', upc: 'scalar', musicbrainz_id: 'scalar',
            rights_owner_org_id: 'scalar', rights_type: 'scalar', title: 'scalar', artist: 'scalar',
            label: 'scalar', rights_org: 'scalar', forensic_summary: 'scalar', device_trust_band: 'scalar',
            analyst_status: 'scalar', analyst_stage: 'scalar', analyst_note: 'scalar', analyst_audit: 'jsonb',
            export_status: 'scalar', processing_stage: 'scalar',
            source_analysis: 'jsonb', visual_analysis: 'jsonb', venue_photo_extraction: 'jsonb',
            application_assessment: 'jsonb',
            license_assessment: 'jsonb', space_class: 'scalar', context_reconciliation: 'jsonb',
            venue_resolution_review: 'jsonb', merchant_master_id: 'scalar',
            matched_track_resolution: 'jsonb', venue_resolution: 'jsonb', rights_owner_resolution: 'jsonb',
            merchant_resolution: 'jsonb', license_verdict: 'jsonb', case_grouping_key: 'scalar',
            crm_readiness: 'jsonb', ai_review_brief: 'jsonb', audio_deconstruction: 'jsonb',
            frame_asset_ids: 'array', report_evidence_hash: 'scalar', report_evidence_version: 'scalar',
            assertion_provenance: 'jsonb', resolved_recording_id: 'scalar',
            recording_catalogue_version_id: 'scalar', recording_resolution_state: 'scalar',
            repertoire_resolution_state: 'scalar', venue_licence_resolution_state: 'scalar',
            rights_actionability: 'jsonb', rights_evaluated_at: 'scalar',
            created_at: 'scalar', updated_at: 'scalar',
        },
    },
    processing_jobs: {
        pk: 'id',
        columns: {
            id: 'scalar', submission_id: 'scalar', report_id: 'scalar', case_id: 'scalar',
            job_type: 'scalar', provider: 'scalar', status: 'scalar', attempt: 'scalar',
            input_asset_id: 'scalar', output_asset_ids: 'array',
            request_payload: 'jsonb', response_payload: 'jsonb', error_message: 'scalar',
            started_at: 'scalar', finished_at: 'scalar', created_at: 'scalar',
            stage_version: 'scalar', input_fingerprint: 'scalar', idempotency_key: 'scalar',
            queue_job_id: 'scalar', attempt_count: 'scalar', heartbeat_at: 'scalar',
            worker_instance_id: 'scalar', next_retry_at: 'scalar', error_code: 'scalar', updated_at: 'scalar',
        },
    },
    wifi_observations: {
        pk: 'id',
        columns: {
            id: 'scalar', submission_id: 'scalar', phase: 'scalar', bssid: 'scalar',
            ssid: 'scalar', rssi: 'scalar', frequency_mhz: 'scalar', capabilities: 'scalar',
            is_connected: 'scalar', captured_at: 'scalar', created_at: 'scalar',
        },
    },
    bluetooth_observations: {
        pk: 'id',
        columns: {
            id: 'scalar', submission_id: 'scalar', phase: 'scalar', device_id: 'scalar',
            display_name: 'scalar', inferred_type: 'scalar', manufacturer_id: 'scalar',
            manufacturer_name: 'scalar', rssi: 'scalar', tx_power_level: 'scalar',
            service_uuids: 'array', is_audio_accessory: 'scalar',
            captured_at: 'scalar', created_at: 'scalar',
        },
    },
    user_sims: {
        pk: 'id',
        columns: {
            id: 'scalar', mobile_user_id: 'scalar', phone_e164: 'scalar',
            carrier_name: 'scalar', mcc_mnc: 'scalar', status: 'scalar',
            verified_at: 'scalar', last_seen_at: 'scalar',
        },
    },
    enrollment_challenges: {
        pk: 'id',
        columns: {
            id: 'scalar', install_id: 'scalar', mobile_user_id: 'scalar',
            new_public_key: 'scalar', new_public_key_fp: 'scalar', status: 'scalar',
            expires_at: 'scalar', created_at: 'scalar', consumed_at: 'scalar',
        },
    },
};

// NOT NULL columns whose safe fallback is the productionSchema.js factory
// default rather than SQL NULL. Applied ONLY when a row lacks the key entirely
// (undefined) — older rows written before the schema grew a field — never when
// a value (including an explicit null) is present.
export const NOT_NULL_DEFAULTS = {
    mobile_users: { trust_tier: 'new', status: 'active', submission_count: 0, confirmed_count: 0, total_rewards_inr: 0, restrictions: [] },
    device_installs: { capture_mode: 'mobile_pilot', submission_count: 0, abuse_score: 0, device_traits: {}, binding_status: 'active' },
    device_keys: { status: 'active' },
    identity_events: { actor_type: 'system', payload: {} },
    capture_sessions: { status: 'stored' },
    assets: { storage_provider: 'local', metadata: {}, state: 'ready' },
    submissions: { consent_version: 'snitchv1-mobile', status: 'received', capture_mode: 'standard', capture_mode_signed_supported: false, capture_protocol: 'unclassified', evidence_grade: 'crowd', has_valid_signature: false, signature_status: 'unsigned_or_unverified', payload_signature: false },
    wifi_observations: { phase: 'start', is_connected: false },
    bluetooth_observations: { phase: 'start', is_audio_accessory: false, service_uuids: [] },
    user_sims: { status: 'active' },
    enrollment_challenges: { status: 'pending' },
    reports: {
        matched_track_confidence: 0, device_trust_band: 'unscored', analyst_status: 'unreviewed',
        export_status: 'not_exported', processing_stage: 'quick_id', space_class: 'NEEDS_REVIEW',
        matched_track_provider_score: null, matched_track_dsp_ranking_score: null,
        matched_track_calibrated_probability: null, audio_score_contract_version: 'audio-score-v1',
        audio_identity_candidates: [], selected_audio_candidate_id: null,
        audio_candidate_conflict: false, audio_escalation_policy: {},
        matched_track_resolution: {}, venue_resolution: {}, rights_owner_resolution: {},
        merchant_resolution: {}, license_verdict: {},
        recording_resolution_state: 'not_evaluated', repertoire_resolution_state: 'not_evaluated',
        venue_licence_resolution_state: 'not_evaluated', rights_actionability: {
            framework_version: 1,
            evidence_reviewable: false,
            resolution_complete: false,
            operations_actionable: false,
            legal_review_eligible: false,
            blocking_reason_codes: ['authoritative_rights_source_unavailable', 'licence_not_assessed'],
        },
    },
    processing_jobs: { provider: 'internal', status: 'pending', attempt: 1, stage_version: 1, attempt_count: 0 },
};

// Columns that were JS numbers in the JSON store but come back from pg as
// strings (numeric / bigint). Used by the restore/parity transform.
export const NUMERIC_COLUMNS = new Set([
    'duration_seconds', 'file_size', 'size_bytes', 'total_rewards_inr',
    'matched_track_confidence', 'matched_track_provider_score',
    'matched_track_dsp_ranking_score', 'matched_track_calibrated_probability',
]);

export const buildValue = (row, column, type, tableDefaults = {}) => {
    const hasKey = Object.prototype.hasOwnProperty.call(row, column);
    const raw = hasKey
        ? row[column]
        : (column === 'updated_at' ? (row.created_at || '1970-01-01T00:00:00.000Z') : tableDefaults[column]);
    if (type === 'geo') return toWkt(raw ?? null);
    if (type === 'jsonb') return toJsonb(raw === undefined ? null : raw);
    if (type === 'array') return Array.isArray(raw) ? raw : [];
    return raw === undefined ? null : raw;
};

// Column each table is ordered by when hydrated/restored, so pg-sourced reads
// preserve the JSON store's natural (insertion ≈ chronological) order — some
// list views take row [0] as "latest". Default created_at; device_installs
// predates that column and uses first_seen_at.
// user_sims predates the created_at convention (migration 001) and orders by
// its verification time instead.
export const ORDER_COLUMN = { device_installs: 'first_seen_at', user_sims: 'verified_at' };
const orderColumn = (table) => ORDER_COLUMN[table] || 'created_at';

// SELECT that converts geography columns back to lat/lng doubles and returns
// rows in stable order. Shared by the live read hydration (pgRead.js), the
// parity check and the DR restore (scripts/pg-parity.mjs) so their column
// handling can never diverge.
export const buildSelect = (table) => {
    const spec = TABLES[table];
    const parts = [];
    for (const [col, type] of Object.entries(spec.columns)) {
        if (type === 'geo') {
            parts.push(`ST_Y(${col}::geometry) AS "${col}__lat"`, `ST_X(${col}::geometry) AS "${col}__lng"`);
        } else {
            parts.push(`"${col}"`);
        }
    }
    return `SELECT ${parts.join(', ')} FROM ${table} ORDER BY ${orderColumn(table)} ASC NULLS LAST, ${spec.pk} ASC`;
};

// pg result row -> JSON-store-shaped row (the exact reverse of buildValue).
// Timestamps come back as Date, jsonb/array as parsed JS values, numerics as
// strings — normalize each back to what the JSON store held.
export const pgRowToJsonShape = (table, pgRow) => {
    const spec = TABLES[table];
    const out = {};
    for (const [col, type] of Object.entries(spec.columns)) {
        if (type === 'geo') {
            const lat = pgRow[`${col}__lat`];
            const lng = pgRow[`${col}__lng`];
            out[col] = lat == null || lng == null ? null : { lat: Number(lat), lng: Number(lng) };
        } else if (type === 'jsonb' || type === 'array') {
            out[col] = pgRow[col] ?? null;
            if (type === 'array' && out[col] === null) out[col] = [];
        } else {
            let value = pgRow[col];
            if (value instanceof Date) value = value.toISOString();
            else if (typeof value === 'string' && NUMERIC_COLUMNS.has(col) && value.trim() !== '' && Number.isFinite(Number(value))) value = Number(value);
            out[col] = value ?? null;
        }
    }
    return out;
};

// Upserts one JSON-shaped row into its Postgres table on the given client
// (caller owns the transaction). Idempotent by primary key.
export const upsertRowWithClient = async (client, table, row) => {
    const spec = TABLES[table];
    const tableDefaults = NOT_NULL_DEFAULTS[table] || {};
    const columns = Object.keys(spec.columns);
    const values = columns.map((col) => buildValue(row, col, spec.columns[col], tableDefaults));
    const placeholders = columns.map((col, i) => {
        const n = `$${i + 1}`;
        if (spec.columns[col] === 'geo') return `ST_GeogFromText(${n})`;
        if (spec.columns[col] === 'jsonb') return `${n}::jsonb`;
        return n;
    });
    const updateSet = columns
        .filter((col) => col !== spec.pk)
        .map((col) => `${col} = EXCLUDED.${col}`)
        .join(', ');
    await client.query(
        `INSERT INTO ${table} (${columns.join(', ')})
         VALUES (${placeholders.join(', ')})
         ON CONFLICT (${spec.pk}) DO UPDATE SET ${updateSet}`,
        values,
    );
};
