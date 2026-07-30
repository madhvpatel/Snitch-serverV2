// reportContract.js — the CRM-facing evidence contract.
//
// Rule: nullable is allowed, silent null is not. Every unresolved foreign key
// on a report carries a resolution object stating WHY it is null, WHO resolves
// it (pipeline vs analyst), and its current STATUS — so a downstream CRM can
// build review queues, filters, and analyst workflows against a shape that is
// "incomplete in known places, but never ambiguous." See ReportContract.md.
//
// Pilot decisions encoded here:
//   D2 (case model): single_report — case_grouping_key = submission_id. No
//       corroboration clustering yet; this is the seam to evolve later into
//       hash(venue_id + matched_track_id + time_window).
//   D3 (resolution boundary): matched_track_id + venue_id are pipeline-owned
//       (the pipeline should attempt them); rights_owner_org_id + merchant_
//       master_id are analyst-owned for the pilot (no catalog/registry wired),
//       so the backend emits pending_analyst_review rather than faking certainty.

export const RESOLUTION_OWNER = { PIPELINE: 'pipeline', ANALYST: 'analyst' };
export const RESOLUTION_STATUS = {
    RESOLVED: 'resolved',
    UNRESOLVED: 'unresolved',
    PENDING_ANALYST: 'pending_analyst_review',
};

// A resolution object is the explicit form of a nullable FK. resolved_value
// mirrors the FK value once known (audit-friendly); resolved_at timestamps it.
export const makeResolution = ({ owner, status, reason, value = null, resolvedAt = null }) => ({
    status,
    owner,
    reason,
    resolved_value: value,
    resolved_at: resolvedAt,
});

// Creation-time defaults — nothing resolved yet. Owners follow D3.
export const defaultMatchedTrackResolution = () => makeResolution({
    owner: RESOLUTION_OWNER.PIPELINE,
    status: RESOLUTION_STATUS.UNRESOLVED,
    reason: 'catalog_not_connected',
});
export const defaultVenueResolution = () => makeResolution({
    owner: RESOLUTION_OWNER.PIPELINE,
    status: RESOLUTION_STATUS.UNRESOLVED,
    reason: 'venue_not_resolved',
});
export const defaultRightsOwnerResolution = () => makeResolution({
    owner: RESOLUTION_OWNER.ANALYST,
    status: RESOLUTION_STATUS.PENDING_ANALYST,
    reason: 'legacy_org_scope_not_ownership',
});
export const defaultMerchantResolution = () => makeResolution({
    owner: RESOLUTION_OWNER.ANALYST,
    status: RESOLUTION_STATUS.PENDING_ANALYST,
    reason: 'merchant_master_not_connected',
});

// License is never called "infringement" by the pipeline. Until a rights/
// license registry is connected, the honest verdict is not_assessed. The CRM
// renders this as "potential public performance event requiring rights review."
export const defaultLicenseVerdict = () => ({
    status: 'not_assessed', // assessed | not_assessed | unknown
    reason: 'authoritative_licence_source_unavailable',
});

// FK -> the analyst action label surfaced in crm_readiness.analyst_required_actions
const FK_TO_ANALYST_ACTION = {
    merchant_master_id: 'resolve_merchant',
    matched_track_id: 'resolve_track_catalog_link',
    venue_id: 'resolve_venue',
};

// Derive the crm_readiness block from the four resolution objects. This is the
// single contract surface a CRM reads to know "can I queue this, and what's
// left for a human." Kept pure so it can be recomputed wherever resolutions
// change (Phase 1 creation and Phase 2 enrichment).
export const buildCrmReadiness = ({
    submissionId,
    matchedTrackResolution,
    venueResolution,
    rightsOwnerResolution,
    merchantResolution,
}) => {
    const fields = {
        matched_track_id: matchedTrackResolution,
        venue_id: venueResolution,
        rights_owner_org_id: rightsOwnerResolution,
        merchant_master_id: merchantResolution,
    };
    const missing = [];
    const analystActions = [];
    for (const [fk, res] of Object.entries(fields)) {
        if (res?.status !== RESOLUTION_STATUS.RESOLVED) {
            missing.push(fk);
            // Only analyst-owned gaps become required human actions; pipeline-
            // owned gaps are listed as missing but are the backend's to close.
            if (res?.owner === RESOLUTION_OWNER.ANALYST) {
                analystActions.push(FK_TO_ANALYST_ACTION[fk]);
            }
        }
    }
    return {
        // Deprecated compatibility field. It must never be interpreted as
        // operational or legal readiness. The rights-v1 dimensions below are
        // the only actionability contract.
        is_case_ready: false,
        readiness_contract: 'music-rights-v1',
        evidence_reviewable: true,
        resolution_complete: false,
        operations_actionable: false,
        legal_review_eligible: false,
        blocking_reason_codes: [
            'authoritative_rights_source_unavailable',
            'licence_not_assessed',
            'human_review_required',
        ],
        readiness_dimensions: {
            recording_identity: 'not_evaluated',
            sound_recording_rights: 'unresolved',
            venue_identity: 'not_evaluated',
            venue_licence: 'not_evaluated',
            human_review: 'not_evaluated',
        },
        case_model: 'single_report',
        case_grouping_key: submissionId || null, // D2
        missing_resolution_fields: missing,
        analyst_required_actions: analystActions,
    };
};

// Recompute crm_readiness from a report's CURRENT resolution objects. Call this
// anywhere a resolution changes after creation — most importantly the CRM
// disposition write-path: when an analyst resolves an FK, recompute or the
// stored readiness lies (stale missing_resolution_fields / required actions).
export const recomputeCrmReadiness = (report) => buildCrmReadiness({
    submissionId: report.case_grouping_key || report.submission_id,
    matchedTrackResolution: report.matched_track_resolution,
    venueResolution: report.venue_resolution,
    rightsOwnerResolution: report.rights_owner_resolution,
    merchantResolution: report.merchant_resolution,
});

// Derive resolution objects from a report's CURRENT foreign-key values. Used to
// (a) backfill the contract onto reports created before contract-v1, and
// (b) rebuild a resolution after an analyst writes an FK. Honors D3 ownership:
// FK present => resolved; absent => the owner-appropriate default.
export const deriveResolutionsFromFks = (report) => ({
    matched_track_resolution: report.matched_track_id
        ? makeResolution({ owner: RESOLUTION_OWNER.PIPELINE, status: RESOLUTION_STATUS.RESOLVED, reason: 'catalog_link_present', value: report.matched_track_id })
        : defaultMatchedTrackResolution(),
    venue_resolution: report.venue_id
        ? makeResolution({ owner: RESOLUTION_OWNER.PIPELINE, status: RESOLUTION_STATUS.RESOLVED, reason: 'selected_venue_matched_registry', value: report.venue_id })
        : defaultVenueResolution(),
    // This legacy FK currently scopes a pilot organization. Its presence is
    // never converted into an ownership or repertoire-control fact.
    rights_owner_resolution: defaultRightsOwnerResolution(),
    merchant_resolution: report.merchant_master_id
        ? makeResolution({ owner: RESOLUTION_OWNER.ANALYST, status: RESOLUTION_STATUS.RESOLVED, reason: 'resolved_by_analyst', value: report.merchant_master_id })
        : defaultMerchantResolution(),
});
