// Production-shaped row factories for the capture write path.
//
// These mirror the PostgreSQL tables in production-db-design.md EXACTLY:
// snake_case columns, every field present (no undefineds), so the rows are
// stable on disk and a future migration to Postgres is a 1:1 per-table insert.
// They live in the JSON store under data.production.<table> for now; the only
// module that reads/writes them is productionStore.js (the repository seam).
//
// Columns marked "(extension)" are lossless additions beyond the doc — they
// carry signals the app already sends that the doc did not enumerate. They map
// cleanly to extra jsonb columns when we move to Postgres.

import crypto from 'crypto';
import {
    defaultMatchedTrackResolution,
    defaultVenueResolution,
    defaultRightsOwnerResolution,
    defaultMerchantResolution,
    defaultLicenseVerdict,
    buildCrmReadiness,
} from './reportContract.js';

const uuid = () => crypto.randomUUID();
const now = () => new Date().toISOString();

// mobile_users — snitching app users. Mirrored from the legacy mobileUser at
// submission time so the production store is self-consistent for migration.
export const makeMobileUser = ({
    id = `mobile_${uuid()}`,
    phone_e164 = null,               // primary identifier since 2026-07-15; null on legacy accounts
    email = null,
    display_name = null,
    referral_code = null,
    trust_tier = 'new',
    status = 'active',
    restrictions = [],
    submission_count = 0,
    confirmed_count = 0,
    total_rewards_inr = 0,
    password_hash = null,
    password_salt = null,
    created_at = now(),
    updated_at = now(),
} = {}) => ({
    id,
    phone_e164,
    email,
    display_name,
    referral_code,
    trust_tier,
    status,
    restrictions,
    submission_count,
    confirmed_count,
    total_rewards_inr,
    password_hash,
    password_salt,
    created_at,
    updated_at,
});

// device_installs — one row per app/browser install. Holds the signing public
// key the finalize step verifies against.
export const makeDeviceInstall = ({
    id = uuid(),
    install_id,
    mobile_user_id = null,
    contributor_id = null,
    public_key = null,
    device_key_id = null,
    device_profile_hash = null,
    user_agent_hash = null,
    ip_hash = null,
    device_traits = {},
    device_model = null,
    os_version = null,
    app_version = null,
    capture_mode = 'mobile_pilot',
    submission_count = 0,
    abuse_score = 0,
    attestation = null,
    binding_status = 'active',
    revoked_at = null,
    revoked_by = null,
    first_seen_at = now(),
    last_seen_at = now(),
} = {}) => ({
    id,
    install_id,
    mobile_user_id,
    contributor_id,
    public_key,
    device_key_id,
    device_profile_hash,
    user_agent_hash,
    ip_hash,
    device_traits,
    device_model,
    os_version,
    app_version,
    capture_mode,
    submission_count,
    abuse_score,
    attestation,
    binding_status,
    revoked_at,
    revoked_by,
    first_seen_at,
    last_seen_at,
});

// capture_sessions — capture timing + device state. device_snapshot is the
// previously-dropped device_context (compass, cellular, OS/timezone/locale).
export const makeCaptureSession = ({
    id,
    install_id,
    mobile_user_id = null,           // owner — used for per-user session ownership checks
    session_nonce = null,
    issued_server_time = null,
    start_server_time = null,
    end_server_time = null,
    local_start_time = null,
    measured_start_offset_ms = null,
    measured_end_offset_ms = null,
    geolocation_start = null,        // { lat, lng } — PostGIS geography later
    geolocation_end = null,
    geolocation_start_raw = null,    // full jsonb incl. altitude/speed/heading
    geolocation_end_raw = null,
    device_snapshot = null,          // jsonb ← device_context (lossless)
    status = 'stored',
    expires_at = null,
    consumed_at = null,
    finalized_submission_id = null,
    evidence_contract_version = null,
    created_at = now(),
} = {}) => ({
    id,
    install_id,
    mobile_user_id,
    session_nonce,
    issued_server_time,
    start_server_time,
    end_server_time,
    local_start_time,
    measured_start_offset_ms,
    measured_end_offset_ms,
    geolocation_start,
    geolocation_end,
    geolocation_start_raw,
    geolocation_end_raw,
    device_snapshot,
    status,
    expires_at,
    consumed_at,
    finalized_submission_id,
    evidence_contract_version,
    created_at,
});

// submissions — the raw capture package. radio_context keeps the FULL radio
// bundle (incl. wifi.networks[] + BLE enrichment) that the legacy path drops.
export const makeSubmission = ({
    id = uuid(),
    reference,
    capture_session_id = null,
    install_id = null,
    mobile_user_id = null,
    raw_video_asset_id = null,
    derived_audio_asset_id = null,
    // Optional, non-blocking bonus evidence photo (bill/UPI QR, event poster,
    // signage, ...) whose ask is derived from capture_protocol's bonusAsk —
    // never a separately stored role, so the two can't disagree.
    venue_photo_asset_id = null,
    venue_photo_sha256 = null,
    media_sha256 = null,
    duration_seconds = null,
    capture_mode = 'standard',
    capture_mode_signed_supported = false,
    // Venue-based capture protocol: the archetype recipe the app applied for
    // this capture (fixed_premise_background, nightlife_featured_use, …), and
    // the evidence grade of the capturing persona. Declared by the client;
    // validated against known keys at ingest. Neither is signed.
    capture_protocol = 'unclassified',
    evidence_grade = 'crowd',
    mime_type = null,
    file_name = null,
    file_size = null,
    consent_version = 'snitchv1-mobile',
    status = 'received',
    upload_token_hash = null,
    has_valid_signature = false,
    signature_status = 'unsigned_or_unverified',
    payload_signature = false,
    signature_verified_at = null,
    // The EXACT device_keys ledger row that verified this capture, pinned at
    // finalize (Device Identity & Key Lifecycle v1 §6). Null on rows finalized
    // before this column existed — those fall back to install.public_key.
    signing_device_key_id = null,
    signing_public_key_fp = null,
    evidence_contract_version = null,
    signed_payload_contract_version = null,
    canonicalization_version = null,
    signed_payload = null,
    signed_payload_canonical = null,
    signature_base64 = null,
    signature_algorithm = null,
    signature_verification = null,
    server_media_sha256 = null,
    ingestion_verified_at = null,
    finalized_at = null,
    local_start_time = null,
    local_end_time = null,
    evidence_strength_version = null,
    evidence_strength_grade = null,
    evidence_strength = null,
    hardware_attestation_status = null,
    trusted_timestamp_status = null,
    geolocation_start = null,        // { lat, lng } — PostGIS geography later
    geolocation_end = null,
    geolocation_start_raw = null,    // full jsonb incl. altitude/speed/heading
    geolocation_end_raw = null,
    gps_track = null,                // jsonb array — continuous {lat,lng,accuracy,capturedAt} samples
    gps_track_analysis = null,       // jsonb — analyzeGpsTrack() summary (path length, deviation, velocity)
    radio_context = null,            // jsonb — full, lossless radio bundle
    selected_venue_context = null,   // jsonb — chosen venue payload
    capture_context = null,          // jsonb (extension) — note/business/gstin/classifier mode
    audio_level_envelope = null,     // jsonb array (extension) — Android RMS envelope
    client_timings = null,           // jsonb (extension) — on-device stage timings (hash/create/upload ms); latency baseline
    created_at = now(),
    updated_at = now(),
} = {}) => ({
    id,
    reference,
    capture_session_id,
    install_id,
    mobile_user_id,
    raw_video_asset_id,
    derived_audio_asset_id,
    venue_photo_asset_id,
    venue_photo_sha256,
    media_sha256,
    duration_seconds,
    capture_mode,
    capture_mode_signed_supported,
    capture_protocol,
    evidence_grade,
    mime_type,
    file_name,
    file_size,
    consent_version,
    status,
    upload_token_hash,
    has_valid_signature,
    signature_status,
    payload_signature,
    signature_verified_at,
    signing_device_key_id,
    signing_public_key_fp,
    evidence_contract_version,
    signed_payload_contract_version,
    canonicalization_version,
    signed_payload,
    signed_payload_canonical,
    signature_base64,
    signature_algorithm,
    signature_verification,
    server_media_sha256,
    ingestion_verified_at,
    finalized_at,
    local_start_time,
    local_end_time,
    evidence_strength_version,
    evidence_strength_grade,
    evidence_strength,
    hardware_attestation_status,
    trusted_timestamp_status,
    geolocation_start,
    geolocation_end,
    geolocation_start_raw,
    geolocation_end_raw,
    gps_track,
    gps_track_analysis,
    radio_context,
    selected_venue_context,
    capture_context,
    audio_level_envelope,
    client_timings,
    created_at,
    updated_at,
});

// assets — metadata for media artifacts. The bytes live in object storage
// (local filesystem for now); object_key is the storage path.
export const makeAsset = ({
    id = uuid(),
    kind,
    storage_provider = 'local',
    bucket = null,
    object_key,
    public_url = null,
    file_name = null,
    mime_type = null,
    size_bytes = null,
    sha256 = null,
    metadata = {},
    created_at = now(),
    state = 'ready',
    updated_at = now(),
    idempotency_key = null,
    stage_version = null,
    retention_state = null,
    retention_until = null,
    legal_hold_status = null,
    deletion_status = null,
    deletion_reason = null,
    deleted_at = null,
} = {}) => ({
    id,
    kind,
    storage_provider,
    bucket,
    object_key,
    public_url,
    file_name,
    mime_type,
    size_bytes,
    sha256,
    metadata,
    created_at,
    state,
    updated_at,
    idempotency_key,
    stage_version,
    retention_state,
    retention_until,
    legal_hold_status,
    deletion_status,
    deletion_reason,
    deleted_at,
});

// reports — processed evidence report generated from a submission.
export const makeReport = ({
    id = uuid(),
    reference,
    submission_id,
    venue_id = null,
    place_provider_id = null,
    matched_track_id = null,
    matched_track_confidence = 0,
    // Compatibility field above mirrors the selected provider's score. It is
    // not a probability. The three explicit fields below prevent provider
    // scores, deterministic DSP ranking and future calibration from being
    // conflated by APIs or analyst tooling.
    matched_track_provider_score = null,
    matched_track_dsp_ranking_score = null,
    matched_track_calibrated_probability = null,
    audio_score_contract_version = 'audio-score-v1',
    audio_identity_candidates = [],
    selected_audio_candidate_id = null,
    audio_candidate_conflict = false,
    audio_escalation_policy = {},
    // ISRC resolved by the pipeline (from ACRCloud external_ids or MusicBrainz lookup).
    // Null until a fingerprint pass succeeds and an ISRC can be derived. The companion
    // matched_track_resolution object carries status/owner/reason so null is never silent.
    isrc = null,
    upc = null,
    musicbrainz_id = null,
    rights_owner_org_id = null,
    rights_type = null,
    title = 'Unknown Track',
    artist = 'Unknown Artist',
    label = 'Unknown Label',
    rights_org = null,
    forensic_summary = null,
    device_trust_band = 'unscored',
    analyst_status = 'unreviewed',
    // Analyst review state written inline by the stage-transition handler:
    // analyst_note is the latest human note/reason; analyst_audit is the
    // append-only stage-change history ({id,timestamp,action,actor,previous/
    // newStage,details}) the CRM renders as the case audit trail. Both are
    // first-class columns so pg reads (and the DR restore) never drop them.
    analyst_note = null,
    analyst_audit = [],
    export_status = 'not_exported',
    // Two-phase processing marker: 'quick_id' = light ACRCloud-only pass at
    // submit (song + ownership for the snitcher); 'full' = deferred advanced
    // pass (Demucs, source/visual/application analysis, reconciliation).
    processing_stage = 'quick_id',
    source_analysis = null,
    visual_analysis = null,
    // AI extraction of identifying details (business name, GSTIN, UPI ID,
    // event name/date, license number) from the optional bonus venue photo.
    // Null until Phase 2 runs AND a photo was uploaded — same "absent until
    // advanced processing" contract as visual_analysis/signageOcr.
    venue_photo_extraction = null,
    application_assessment = null,
    license_assessment = null,
    // Derived routing fields fused from the snitcher's declared context and the
    // detected evidence (see captureContext.reconcileContext). space_class is a
    // top-level column so routing/sorting can index it directly; the full fusion
    // record (agreement, mismatch flags, review reason) lives in
    // context_reconciliation. These are the ONLY context fields routing reads —
    // never the raw declaration on the submission.
    space_class = 'NEEDS_REVIEW',
    context_reconciliation = null,
    // Recommend-only venue corroboration: scores nearby venue candidates
    // against Wi-Fi/visual/BSSID-fingerprint signals and flags disagreement
    // with the snitcher's selected venue for human review. Never overwrites
    // venue_id/place_provider_id above. See buildVenueResolutionReviewV2.
    venue_resolution_review = null,
    merchant_master_id = null,
    // CRM evidence contract (see reportContract.js + ReportContract.md).
    // Nullable FKs above are paired with an explicit resolution object so the
    // null is never silent: why, who resolves it, and current status.
    matched_track_resolution = defaultMatchedTrackResolution(),
    venue_resolution = defaultVenueResolution(),
    rights_owner_resolution = defaultRightsOwnerResolution(),
    merchant_resolution = defaultMerchantResolution(),
    license_verdict = defaultLicenseVerdict(),
    case_grouping_key = submission_id, // D2: single-report model
    crm_readiness = null, // computed from the resolutions below if not supplied
    // AI review brief — machine-generated coherence/summary assist (Phase 2).
    // Null until the advanced pass runs; never authoritative, never a verdict.
    ai_review_brief = null,
    // Demucs stem-separation result (Phase 2). The summary + stem asset linkage
    // ({stem, assetId}) so the CRM can attach/play isolated stems and draw the
    // raw-vs-isolated waveform. Previously this lived only in the processing
    // job's response_payload; persisting it here makes it a first-class,
    // mappable report field. Null until advanced processing has run.
    audio_deconstruction = null,
    // Production asset ids for the peak video frames extracted in Phase 2, so
    // the CRM's visual-enrichment surface can resolve them to /media URLs.
    frame_asset_ids = [],
    report_evidence_hash = null,
    report_evidence_version = null,
    assertion_provenance = {},
    resolved_recording_id = null,
    recording_catalogue_version_id = null,
    recording_resolution_state = 'not_evaluated',
    repertoire_resolution_state = 'not_evaluated',
    venue_licence_resolution_state = 'not_evaluated',
    rights_actionability = {
        framework_version: 1,
        evidence_reviewable: false,
        resolution_complete: false,
        operations_actionable: false,
        legal_review_eligible: false,
        blocking_reason_codes: [
            'authoritative_rights_source_unavailable',
            'licence_not_assessed',
            'human_review_required',
        ],
    },
    rights_evaluated_at = null,
    created_at = now(),
    updated_at = now(),
} = {}) => ({
    id,
    reference,
    submission_id,
    venue_id,
    place_provider_id,
    matched_track_id,
    matched_track_confidence,
    matched_track_provider_score,
    matched_track_dsp_ranking_score,
    matched_track_calibrated_probability,
    audio_score_contract_version,
    audio_identity_candidates,
    selected_audio_candidate_id,
    audio_candidate_conflict,
    audio_escalation_policy,
    isrc,
    upc,
    musicbrainz_id,
    rights_owner_org_id,
    rights_type,
    title,
    artist,
    label,
    rights_org,
    forensic_summary,
    device_trust_band,
    analyst_status,
    analyst_note,
    analyst_audit,
    export_status,
    processing_stage,
    source_analysis,
    visual_analysis,
    venue_photo_extraction,
    application_assessment,
    license_assessment,
    space_class,
    context_reconciliation,
    venue_resolution_review,
    merchant_master_id,
    matched_track_resolution,
    venue_resolution,
    rights_owner_resolution,
    merchant_resolution,
    license_verdict,
    case_grouping_key,
    crm_readiness: crm_readiness || buildCrmReadiness({
        submissionId: submission_id,
        matchedTrackResolution: matched_track_resolution,
        venueResolution: venue_resolution,
        rightsOwnerResolution: rights_owner_resolution,
        merchantResolution: merchant_resolution,
    }),
    ai_review_brief,
    audio_deconstruction,
    frame_asset_ids,
    report_evidence_hash,
    report_evidence_version,
    assertion_provenance,
    resolved_recording_id,
    recording_catalogue_version_id,
    recording_resolution_state,
    repertoire_resolution_state,
    venue_licence_resolution_state,
    rights_actionability,
    rights_evaluated_at,
    created_at,
    updated_at,
});

// processing_jobs — tracks async pipeline work (ACRCloud, Gemini, Demucs, frames).
// One row per processing run; no per-provider granularity this slice.
export const makeProcessingJob = ({
    id = uuid(),
    submission_id = null,
    report_id = null,
    case_id = null,
    job_type = 'full_pipeline',
    provider = 'internal',
    status = 'pending',
    attempt = 1,
    input_asset_id = null,
    output_asset_ids = [],
    request_payload = null,
    response_payload = null,
    error_message = null,
    started_at = null,
    finished_at = null,
    created_at = now(),
    stage_version = 1,
    input_fingerprint = null,
    idempotency_key = null,
    queue_job_id = null,
    attempt_count = 0,
    heartbeat_at = null,
    worker_instance_id = null,
    next_retry_at = null,
    error_code = null,
    updated_at = now(),
} = {}) => ({
    id,
    submission_id,
    report_id,
    case_id,
    job_type,
    provider,
    status,
    attempt,
    input_asset_id,
    output_asset_ids,
    request_payload,
    response_payload,
    error_message,
    started_at,
    finished_at,
    created_at,
    stage_version,
    input_fingerprint,
    idempotency_key,
    queue_job_id,
    attempt_count,
    heartbeat_at,
    worker_instance_id,
    next_retry_at,
    error_code,
    updated_at,
});

// device_keys — every signing key ever bound to an install, with a status
// lifecycle (pending → active → retired | revoked). Exactly one active row per
// install (the key finalize verifies against). Old keys are NEVER deleted:
// historical signatures must remain verifiable against the key that was active
// when they were made (chain-of-custody rule). A differing key presented at
// re-registration lands here as 'pending' and only activates via the admin
// rotation-approval endpoint — fixes the silent key-rebind vulnerability.
export const makeDeviceKey = ({
    id = uuid(),
    install_id,
    public_key,
    status = 'active',               // pending | active | retired | revoked
    created_at = now(),
    activated_at = null,
    retired_at = null,
    approved_by = null,              // org user id for approved rotations
} = {}) => ({
    id,
    install_id,
    public_key,
    status,
    created_at,
    activated_at,
    retired_at,
    approved_by,
});

// identity_events — append-only audit of the enrollment/identity lifecycle
// (who/which device/which SIM a submission traces back to). Mirrors the
// submission_events pattern in the migration plan. Event types include:
// key_enrolled, key_rotation_requested, key_rotation_approved, key_revoked,
// install_revoked, signup, phone_verified, sim_context_mismatch, ...
export const makeIdentityEvent = ({
    id = uuid(),
    mobile_user_id = null,
    install_id = null,
    event_type,
    actor_type = 'system',           // system | staff | snitcher
    actor_id = null,
    payload = {},
    created_at = now(),
} = {}) => ({
    id,
    mobile_user_id,
    install_id,
    event_type,
    actor_type,
    actor_id,
    payload,
    created_at,
});

// wifi_observations — one row per Wi-Fi access point visible during a capture
// (the constellation the client scans on Android). Relational so venue
// RF-profile matching can query by BSSID instead of digging through the
// radio_context jsonb. phase = which snapshot the AP appeared in.
export const makeWifiObservation = ({
    id = uuid(),
    submission_id,
    phase = 'start',                 // start | end
    bssid,
    ssid = null,
    rssi = null,
    frequency_mhz = null,
    capabilities = null,
    is_connected = false,            // true for the AP the device was joined to
    captured_at = null,
    created_at = now(),
} = {}) => ({
    id,
    submission_id,
    phase,
    bssid,
    ssid,
    rssi,
    frequency_mhz,
    capabilities,
    is_connected,
    captured_at,
    created_at,
});

// bluetooth_observations — one row per BLE device advertising near a capture.
// Audio accessories (Fast Pair speakers, soundbars) corroborate playback
// hardware; the full device set doubles as a venue fingerprint signal.
export const makeBluetoothObservation = ({
    id = uuid(),
    submission_id,
    phase = 'start',                 // start | end
    device_id,
    display_name = null,
    inferred_type = null,
    manufacturer_id = null,
    manufacturer_name = null,
    rssi = null,
    tx_power_level = null,
    service_uuids = [],
    is_audio_accessory = false,
    captured_at = null,
    created_at = now(),
} = {}) => ({
    id,
    submission_id,
    phase,
    device_id,
    display_name,
    inferred_type,
    manufacturer_id,
    manufacturer_name,
    rssi,
    tx_power_level,
    service_uuids,
    is_audio_accessory,
    captured_at,
    created_at,
});

// venues — canonical venue records, upserted as captures arrive.
export const makeVenue = ({
    id = uuid(),
    place_provider = null,
    place_provider_id = null,
    fallback_key = null,
    name = null,
    address = null,
    city = null,
    location = null,                 // { lat, lng } — PostGIS geography later
    created_at = now(),
    last_seen_at = now(),
} = {}) => ({
    id,
    place_provider,
    place_provider_id,
    fallback_key,
    name,
    address,
    city,
    location,
    created_at,
    last_seen_at,
});

// user_sims — verified phone/carrier for a mobile user; the number an OTP is
// sent to during re-enrollment (Device Identity & Key Lifecycle v1 §D1).
// Existing accounts have no phone at signup, so a row is created the first time
// a phone is verified. One active row per user (prior rows → 'replaced').
export const makeUserSim = ({
    id = uuid(),
    mobile_user_id,
    phone_e164,
    carrier_name = null,
    mcc_mnc = null,
    status = 'active',               // active | replaced | revoked
    verified_at = now(),
    last_seen_at = null,
} = {}) => ({
    id,
    mobile_user_id,
    phone_e164,
    carrier_name,
    mcc_mnc,
    status,
    verified_at,
    last_seen_at,
});

// enrollment_challenges — single-use, expiry-bound challenge binding a
// re-enrollment request to {install, new public key, user}. Replay protection
// that OTP alone does not give (spec §7). Consumed atomically at OTP verify.
export const makeEnrollmentChallenge = ({
    id = uuid(),
    install_id,
    mobile_user_id,
    new_public_key,
    new_public_key_fp,
    status = 'pending',              // pending | consumed | expired
    expires_at,
    created_at = now(),
    consumed_at = null,
} = {}) => ({
    id,
    install_id,
    mobile_user_id,
    new_public_key,
    new_public_key_fp,
    status,
    expires_at,
    created_at,
    consumed_at,
});

// The set of production tables this slice writes. Used by the store to seed
// empty arrays and by tooling/migration.
export const PRODUCTION_TABLES = Object.freeze([
    'mobile_users',
    'device_installs',
    'device_keys',
    'identity_events',
    'capture_sessions',
    'submissions',
    'assets',
    'venues',
    'reports',
    'processing_jobs',
    'wifi_observations',
    'bluetooth_observations',
    'user_sims',
    'enrollment_challenges',
]);

export const productionTableDefaults = () => Object.fromEntries(
    PRODUCTION_TABLES.map((table) => [table, []]),
);
