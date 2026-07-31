export const ASSERTION_PROVENANCE = Object.freeze({
    DEVICE_SIGNED: 'device_signed_observation',
    SERVER_DERIVED: 'server_derived_result',
    PROVIDER_CLAIM: 'provider_claim',
    ANALYST_DECISION: 'analyst_decision',
    UNRESOLVED: 'unresolved',
});

export const buildReportAssertionProvenance = (report = {}, previous = {}, { submission = null } = {}) => ({
    ...previous,
    capture_integrity: submission?.server_media_sha256 && submission?.ingestion_verified_at
        ? ASSERTION_PROVENANCE.SERVER_DERIVED
        : ASSERTION_PROVENANCE.UNRESOLVED,
    capture_signature: submission?.has_valid_signature
        ? ASSERTION_PROVENANCE.DEVICE_SIGNED
        : ASSERTION_PROVENANCE.UNRESOLVED,
    geolocation: submission?.has_valid_signature && submission?.gps_track_signed
        ? ASSERTION_PROVENANCE.DEVICE_SIGNED
        : ASSERTION_PROVENANCE.UNRESOLVED,
    source_analysis: report.source_analysis ? ASSERTION_PROVENANCE.SERVER_DERIVED : ASSERTION_PROVENANCE.UNRESOLVED,
    visual_analysis: report.visual_analysis ? ASSERTION_PROVENANCE.PROVIDER_CLAIM : ASSERTION_PROVENANCE.UNRESOLVED,
    matched_track: report.matched_track_id || report.title !== 'Unknown Track'
        ? ASSERTION_PROVENANCE.PROVIDER_CLAIM
        : ASSERTION_PROVENANCE.UNRESOLVED,
    audio_identity_candidates: report.audio_identity_candidates?.length
        ? ASSERTION_PROVENANCE.PROVIDER_CLAIM
        : ASSERTION_PROVENANCE.UNRESOLVED,
    audio_provider_score: report.matched_track_provider_score != null
        ? ASSERTION_PROVENANCE.PROVIDER_CLAIM
        : ASSERTION_PROVENANCE.UNRESOLVED,
    audio_dsp_ranking_score: report.matched_track_dsp_ranking_score != null
        ? ASSERTION_PROVENANCE.SERVER_DERIVED
        : ASSERTION_PROVENANCE.UNRESOLVED,
    // Reserved until a separately validated calibration process exists.
    audio_calibrated_probability: ASSERTION_PROVENANCE.UNRESOLVED,
    venue_resolution: report.venue_resolution?.owner === 'analyst'
        ? ASSERTION_PROVENANCE.ANALYST_DECISION
        : (report.venue_id ? ASSERTION_PROVENANCE.SERVER_DERIVED : ASSERTION_PROVENANCE.UNRESOLVED),
    rights_owner_resolution: report.rights_owner_org_id && report.rights_owner_resolution?.owner === 'analyst'
        ? ASSERTION_PROVENANCE.ANALYST_DECISION
        : ASSERTION_PROVENANCE.UNRESOLVED,
    merchant_resolution: report.merchant_master_id && report.merchant_resolution?.owner === 'analyst'
        ? ASSERTION_PROVENANCE.ANALYST_DECISION
        : ASSERTION_PROVENANCE.UNRESOLVED,
    license_verdict: report.license_verdict?.owner === 'analyst'
        && report.license_verdict?.status && report.license_verdict.status !== 'not_assessed'
        ? ASSERTION_PROVENANCE.ANALYST_DECISION
        : ASSERTION_PROVENANCE.UNRESOLVED,
    analyst_status: report.analyst_status && report.analyst_status !== 'unreviewed'
        ? ASSERTION_PROVENANCE.ANALYST_DECISION
        : ASSERTION_PROVENANCE.UNRESOLVED,
    analyst_note: report.analyst_note ? ASSERTION_PROVENANCE.ANALYST_DECISION : ASSERTION_PROVENANCE.UNRESOLVED,
});
