import crypto from 'node:crypto';

export const RIGHTS_FRAMEWORK_VERSION = 1;

export const CLAIM_STATE = Object.freeze({
    AUTHORITATIVE: 'authoritative',
    ANALYST_SOURCED: 'analyst_sourced',
    CANDIDATE: 'candidate',
    CONFLICTING: 'conflicting',
    UNRESOLVED: 'unresolved',
    NOT_EVALUATED: 'not_evaluated',
    SUPERSEDED: 'superseded',
});

export const AUTHORITY_SCOPE = Object.freeze({
    RECORDING_IDENTITY: 'recording_identity',
    SOUND_RECORDING_RIGHTS: 'sound_recording_rights',
    VENUE_LICENSE: 'venue_licence',
});

export const RIGHTS_SUBJECT = Object.freeze({
    RECORDING_IDENTITY: 'recording_identity',
    SOUND_RECORDING_RIGHTS: 'sound_recording_rights',
    VENUE_IDENTITY: 'venue_identity',
    VENUE_LICENSE: 'venue_licence',
});

export const RIGHTS_BLOCKER = Object.freeze({
    AUTHORITATIVE_RECORDING_SOURCE_UNAVAILABLE: 'authoritative_recording_source_unavailable',
    AUTHORITATIVE_RIGHTS_SOURCE_UNAVAILABLE: 'authoritative_rights_source_unavailable',
    AUTHORITATIVE_LICENCE_SOURCE_UNAVAILABLE: 'authoritative_licence_source_unavailable',
    RECORDING_UNRESOLVED: 'recording_unresolved',
    RECORDING_CONFLICT: 'recording_conflict',
    RECORDING_SOURCE_NOT_AUTHORITATIVE: 'recording_source_not_authoritative',
    RIGHTS_MANDATE_UNRESOLVED: 'rights_mandate_unresolved',
    RIGHTS_MANDATE_CONFLICT: 'rights_mandate_conflict',
    RIGHTS_SOURCE_NOT_AUTHORITATIVE: 'rights_source_not_authoritative',
    RIGHTS_MANDATE_NOT_EFFECTIVE: 'rights_mandate_not_effective',
    RIGHTS_MANDATE_STATUS_NOT_ACTIVE: 'rights_mandate_status_not_active',
    RIGHTS_USE_SCOPE_NOT_CONFIRMED: 'rights_use_scope_not_confirmed',
    TERRITORY_NOT_CONFIRMED: 'territory_not_confirmed',
    VENUE_IDENTITY_UNRESOLVED: 'venue_identity_unresolved',
    LICENCE_NOT_ASSESSED: 'licence_not_assessed',
    LICENCE_CONFLICT: 'licence_conflict',
    LICENCE_NOT_EFFECTIVE: 'licence_not_effective',
    LICENCE_SCOPE_NOT_CONFIRMED: 'licence_scope_not_confirmed',
    LICENCE_STATUS_NOT_ACTIVE: 'licence_status_not_active',
    LICENCE_SOURCE_NOT_AUTHORITATIVE: 'licence_source_not_authoritative',
    HUMAN_REVIEW_REQUIRED: 'human_review_required',
    EVIDENCE_NOT_REVIEWABLE: 'evidence_not_reviewable',
});

export const canonicalJson = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

export const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');

export const normalizeIdentifier = (scheme, value) => {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    const normalizedScheme = String(scheme || 'OTHER').toUpperCase();
    if (normalizedScheme === 'ISRC') return raw.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
    if (normalizedScheme === 'MUSICBRAINZ') return raw.toLowerCase();
    return raw.toUpperCase();
};

export const isValidIsrc = (value) => /^[A-Z]{2}[A-Z0-9]{3}[0-9]{7}$/.test(normalizeIdentifier('ISRC', value) || '');

export const isDateEffective = ({ effectiveFrom = null, effectiveThrough = null, at }) => {
    const point = new Date(at);
    if (Number.isNaN(point.getTime())) return false;
    if (effectiveFrom && point < new Date(`${effectiveFrom}T00:00:00.000Z`)) return false;
    if (effectiveThrough && point > new Date(`${effectiveThrough}T23:59:59.999Z`)) return false;
    return true;
};

const hasAuthorityScope = (sources, scope) => sources.some((source) => (
    source.source_class === 'authoritative'
    && source.status === 'active'
    && Array.isArray(source.authority_scopes)
    && source.authority_scopes.includes(scope)
    && source.publication_state === 'active'
));

const latestBySubject = (decisions = []) => {
    const supersededIds = new Set(
        decisions.map((decision) => decision.supersedes_decision_id).filter(Boolean),
    );
    const terminal = decisions.filter((decision) => !supersededIds.has(decision.id));
    const sorted = terminal.sort((left, right) => {
        const timeDelta = new Date(left.created_at || 0).getTime() - new Date(right.created_at || 0).getTime();
        return timeDelta || String(left.id || '').localeCompare(String(right.id || ''));
    });
    return Object.fromEntries(sorted.map((decision) => [decision.subject_type, decision]));
};

const decisionConfirmed = (decision, field) => (
    Boolean(decision)
    && ['confirm', 'override'].includes(decision.decision_type)
    && Boolean(decision[field])
    && decision.decision_state === CLAIM_STATE.ANALYST_SOURCED
);

export const buildUnavailableRightsActionability = ({
    evidenceReviewable = false,
    evaluatedAt = null,
} = {}) => ({
    framework_version: RIGHTS_FRAMEWORK_VERSION,
    evidence_reviewable: Boolean(evidenceReviewable),
    resolution_complete: false,
    operations_actionable: false,
    legal_review_eligible: false,
    dimensions: {
        recording_identity: CLAIM_STATE.NOT_EVALUATED,
        sound_recording_rights: CLAIM_STATE.UNRESOLVED,
        venue_identity: CLAIM_STATE.NOT_EVALUATED,
        venue_licence: CLAIM_STATE.NOT_EVALUATED,
        human_review: CLAIM_STATE.NOT_EVALUATED,
    },
    blocking_reason_codes: [
        RIGHTS_BLOCKER.AUTHORITATIVE_RIGHTS_SOURCE_UNAVAILABLE,
        RIGHTS_BLOCKER.LICENCE_NOT_ASSESSED,
        RIGHTS_BLOCKER.HUMAN_REVIEW_REQUIRED,
        ...(!evidenceReviewable ? [RIGHTS_BLOCKER.EVIDENCE_NOT_REVIEWABLE] : []),
    ],
    evaluated_at: evaluatedAt,
    policy_note: 'Technical readiness only. No ownership, licence, infringement, liability or legal conclusion.',
});

export const evaluateRightsActionability = ({
    report,
    submission = null,
    sources = [],
    candidates = [],
    decisions = [],
    mandates = [],
    licences = [],
    evaluationTerritory = null,
    evaluationUseType = null,
    evaluationTime = report?.created_at || new Date().toISOString(),
    evidenceReviewable = Boolean(report?.id && submission?.id),
} = {}) => {
    const latest = latestBySubject(decisions);
    const recordingAuthorityAvailable = hasAuthorityScope(sources, AUTHORITY_SCOPE.RECORDING_IDENTITY);
    const rightsAuthorityAvailable = hasAuthorityScope(sources, AUTHORITY_SCOPE.SOUND_RECORDING_RIGHTS);
    const licenceAuthorityAvailable = hasAuthorityScope(sources, AUTHORITY_SCOPE.VENUE_LICENSE);

    const recordingCandidates = candidates.filter((candidate) => candidate.candidate_type === 'recording');
    const recordingConflict = recordingCandidates.filter((candidate) => candidate.state !== 'rejected').length > 1
        || recordingCandidates.some((candidate) => candidate.state === CLAIM_STATE.CONFLICTING);
    const recordingConfirmed = decisionConfirmed(latest[RIGHTS_SUBJECT.RECORDING_IDENTITY], 'recording_id');
    const selectedRecordingCandidate = recordingCandidates.find((candidate) => (
        candidate.recording_id === latest[RIGHTS_SUBJECT.RECORDING_IDENTITY]?.recording_id
        && candidate.publication_state === 'active'
    ));
    const recordingSelectionAuthoritative = Boolean(
        selectedRecordingCandidate?.source_class === 'authoritative'
        && selectedRecordingCandidate?.authority_scopes?.includes?.(AUTHORITY_SCOPE.RECORDING_IDENTITY)
    );
    const selectedMandate = mandates.find((mandate) => (
        mandate.id === latest[RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]?.rights_mandate_id
    ));
    const mandateConflict = candidates.some((candidate) => (
        candidate.candidate_type === 'rights_mandate' && candidate.state === CLAIM_STATE.CONFLICTING
    ));
    const rightsConfirmed = decisionConfirmed(latest[RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS], 'rights_mandate_id')
        && Boolean(selectedMandate);
    const mandateSelectionAuthoritative = Boolean(
        selectedMandate?.source_class === 'authoritative'
        && selectedMandate?.publication_state === 'active'
        && selectedMandate?.authority_scopes?.includes?.(AUTHORITY_SCOPE.SOUND_RECORDING_RIGHTS)
    );
    const mandateEffective = Boolean(selectedMandate && isDateEffective({
        effectiveFrom: selectedMandate.effective_from,
        effectiveThrough: selectedMandate.effective_through,
        at: evaluationTime,
    }));
    const territoryConfirmed = Boolean(
        selectedMandate
        && evaluationTerritory
        && Array.isArray(selectedMandate.included_territories)
        && selectedMandate.included_territories.includes(evaluationTerritory)
        && !selectedMandate.excluded_territories?.includes?.(evaluationTerritory)
    );
    const rightsUseScopeConfirmed = Boolean(
        selectedMandate
        && evaluationUseType
        && [evaluationUseType, 'all'].includes(selectedMandate.use_type)
    );
    const mandateStatusActive = selectedMandate?.mandate_status === 'active';
    const venueConfirmed = decisionConfirmed(latest[RIGHTS_SUBJECT.VENUE_IDENTITY], 'rights_venue_id');
    const selectedLicence = licences.find((licence) => (
        licence.id === latest[RIGHTS_SUBJECT.VENUE_LICENSE]?.licence_id
    ));
    const licenceConflict = candidates.some((candidate) => (
        candidate.candidate_type === 'licence' && candidate.state === CLAIM_STATE.CONFLICTING
    ));
    const licenceConfirmed = decisionConfirmed(latest[RIGHTS_SUBJECT.VENUE_LICENSE], 'licence_id')
        && Boolean(selectedLicence);
    const licenceSelectionAuthoritative = Boolean(
        selectedLicence?.source_class === 'authoritative'
        && selectedLicence?.publication_state === 'active'
        && selectedLicence?.authority_scopes?.includes?.(AUTHORITY_SCOPE.VENUE_LICENSE)
    );
    const licenceEffective = Boolean(selectedLicence && isDateEffective({
        effectiveFrom: selectedLicence.effective_from,
        effectiveThrough: selectedLicence.effective_through,
        at: evaluationTime,
    }));
    const licenceScopeConfirmed = Boolean(
        selectedLicence
        && latest[RIGHTS_SUBJECT.VENUE_IDENTITY]?.rights_venue_id
        && selectedLicence.rights_venue_ids?.includes?.(latest[RIGHTS_SUBJECT.VENUE_IDENTITY].rights_venue_id)
        && evaluationTerritory
        && selectedLicence.included_territories?.includes?.(evaluationTerritory)
        && !selectedLicence.excluded_territories?.includes?.(evaluationTerritory)
        && evaluationUseType
        && [evaluationUseType, 'all'].includes(selectedLicence.use_type)
    );
    const licenceStatusActive = selectedLicence?.licence_status === 'active';

    const dimensions = {
        recording_identity: recordingConfirmed && recordingSelectionAuthoritative
            ? CLAIM_STATE.AUTHORITATIVE
            : recordingConfirmed
                ? CLAIM_STATE.ANALYST_SOURCED
            : recordingConflict
                ? CLAIM_STATE.CONFLICTING
                : recordingCandidates.length
                    ? CLAIM_STATE.CANDIDATE
                    : recordingAuthorityAvailable
                        ? CLAIM_STATE.UNRESOLVED
                        : CLAIM_STATE.NOT_EVALUATED,
        sound_recording_rights: mandateConflict
            ? CLAIM_STATE.CONFLICTING
            : rightsConfirmed && mandateSelectionAuthoritative
            && mandateEffective && mandateStatusActive && territoryConfirmed && rightsUseScopeConfirmed
            ? CLAIM_STATE.AUTHORITATIVE
            : rightsConfirmed && !mandateSelectionAuthoritative
                ? CLAIM_STATE.ANALYST_SOURCED
            : selectedMandate?.claim_state === CLAIM_STATE.CONFLICTING
                ? CLAIM_STATE.CONFLICTING
                : rightsAuthorityAvailable
                    ? CLAIM_STATE.UNRESOLVED
                    : CLAIM_STATE.NOT_EVALUATED,
        venue_identity: venueConfirmed ? CLAIM_STATE.ANALYST_SOURCED : CLAIM_STATE.UNRESOLVED,
        venue_licence: licenceConflict
            ? CLAIM_STATE.CONFLICTING
            : licenceConfirmed && licenceSelectionAuthoritative && licenceEffective && licenceScopeConfirmed
            ? CLAIM_STATE.AUTHORITATIVE
            : licenceConfirmed && !licenceSelectionAuthoritative
                ? CLAIM_STATE.ANALYST_SOURCED
            : licenceAuthorityAvailable
                ? CLAIM_STATE.UNRESOLVED
                : CLAIM_STATE.NOT_EVALUATED,
        human_review: [
            RIGHTS_SUBJECT.RECORDING_IDENTITY,
            RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS,
            RIGHTS_SUBJECT.VENUE_IDENTITY,
            RIGHTS_SUBJECT.VENUE_LICENSE,
        ].every((subject) => Boolean(latest[subject]))
            ? CLAIM_STATE.ANALYST_SOURCED
            : CLAIM_STATE.NOT_EVALUATED,
    };

    const blockers = [];
    if (!evidenceReviewable) blockers.push(RIGHTS_BLOCKER.EVIDENCE_NOT_REVIEWABLE);
    if (!recordingAuthorityAvailable) blockers.push(RIGHTS_BLOCKER.AUTHORITATIVE_RECORDING_SOURCE_UNAVAILABLE);
    if (recordingConflict) blockers.push(RIGHTS_BLOCKER.RECORDING_CONFLICT);
    else if (!recordingConfirmed) blockers.push(RIGHTS_BLOCKER.RECORDING_UNRESOLVED);
    else if (!recordingSelectionAuthoritative) blockers.push(RIGHTS_BLOCKER.RECORDING_SOURCE_NOT_AUTHORITATIVE);
    if (!rightsAuthorityAvailable) blockers.push(RIGHTS_BLOCKER.AUTHORITATIVE_RIGHTS_SOURCE_UNAVAILABLE);
    else if (mandateConflict || selectedMandate?.claim_state === CLAIM_STATE.CONFLICTING) blockers.push(RIGHTS_BLOCKER.RIGHTS_MANDATE_CONFLICT);
    else if (!rightsConfirmed) blockers.push(RIGHTS_BLOCKER.RIGHTS_MANDATE_UNRESOLVED);
    else {
        if (!mandateSelectionAuthoritative) blockers.push(RIGHTS_BLOCKER.RIGHTS_SOURCE_NOT_AUTHORITATIVE);
        if (!mandateEffective) blockers.push(RIGHTS_BLOCKER.RIGHTS_MANDATE_NOT_EFFECTIVE);
        if (!mandateStatusActive) blockers.push(RIGHTS_BLOCKER.RIGHTS_MANDATE_STATUS_NOT_ACTIVE);
        if (!territoryConfirmed) blockers.push(RIGHTS_BLOCKER.TERRITORY_NOT_CONFIRMED);
        if (!rightsUseScopeConfirmed) blockers.push(RIGHTS_BLOCKER.RIGHTS_USE_SCOPE_NOT_CONFIRMED);
    }
    if (!venueConfirmed) blockers.push(RIGHTS_BLOCKER.VENUE_IDENTITY_UNRESOLVED);
    if (!licenceAuthorityAvailable) blockers.push(RIGHTS_BLOCKER.AUTHORITATIVE_LICENCE_SOURCE_UNAVAILABLE);
    if (licenceConflict) blockers.push(RIGHTS_BLOCKER.LICENCE_CONFLICT);
    else if (!licenceConfirmed) blockers.push(RIGHTS_BLOCKER.LICENCE_NOT_ASSESSED);
    else {
        if (!licenceSelectionAuthoritative) blockers.push(RIGHTS_BLOCKER.LICENCE_SOURCE_NOT_AUTHORITATIVE);
        if (!licenceEffective) blockers.push(RIGHTS_BLOCKER.LICENCE_NOT_EFFECTIVE);
        if (!licenceScopeConfirmed) blockers.push(RIGHTS_BLOCKER.LICENCE_SCOPE_NOT_CONFIRMED);
        if (!licenceStatusActive) blockers.push(RIGHTS_BLOCKER.LICENCE_STATUS_NOT_ACTIVE);
    }
    if (dimensions.human_review !== CLAIM_STATE.ANALYST_SOURCED) blockers.push(RIGHTS_BLOCKER.HUMAN_REVIEW_REQUIRED);

    const blockingReasonCodes = [...new Set(blockers)];
    const resolutionComplete = [
        dimensions.recording_identity,
        dimensions.sound_recording_rights,
        dimensions.venue_licence,
    ].every((state) => state === CLAIM_STATE.AUTHORITATIVE)
        && dimensions.venue_identity === CLAIM_STATE.ANALYST_SOURCED
        && dimensions.human_review === CLAIM_STATE.ANALYST_SOURCED;
    const operationsActionable = resolutionComplete && blockingReasonCodes.length === 0;

    return {
        framework_version: RIGHTS_FRAMEWORK_VERSION,
        evidence_reviewable: Boolean(evidenceReviewable),
        resolution_complete: resolutionComplete,
        operations_actionable: operationsActionable,
        legal_review_eligible: operationsActionable && Boolean(evidenceReviewable),
        dimensions,
        blocking_reason_codes: blockingReasonCodes,
        evaluated_at: new Date().toISOString(),
        evaluation_context: {
            territory: evaluationTerritory,
            use_type: evaluationUseType,
            use_time: evaluationTime,
            authoritative_source_availability: {
                recording_identity: recordingAuthorityAvailable,
                sound_recording_rights: rightsAuthorityAvailable,
                venue_licence: licenceAuthorityAvailable,
            },
        },
        selected_entities: {
            recording_id: recordingConfirmed ? latest[RIGHTS_SUBJECT.RECORDING_IDENTITY].recording_id : null,
            rights_mandate_id: rightsConfirmed ? selectedMandate?.id || null : null,
            rights_venue_id: venueConfirmed ? latest[RIGHTS_SUBJECT.VENUE_IDENTITY].rights_venue_id : null,
            licence_id: licenceConfirmed ? selectedLicence?.id || null : null,
        },
        policy_note: 'Technical readiness only. No ownership, licence, infringement, liability or legal conclusion.',
    };
};

export const deterministicRecordingCandidateKeys = (report = {}) => {
    const candidates = [];
    const isrc = normalizeIdentifier('ISRC', report.isrc);
    if (isrc) {
        candidates.push({
            candidateType: 'catalogue_lookup',
            identifierScheme: 'ISRC',
            identifierValue: isrc,
            matchRule: 'exact_normalized_isrc',
        });
    }
    if (report.musicbrainz_id) {
        candidates.push({
            candidateType: 'external_provider',
            providerName: 'musicbrainz',
            identifierScheme: 'MUSICBRAINZ',
            identifierValue: normalizeIdentifier('MUSICBRAINZ', report.musicbrainz_id),
            matchRule: 'external_provider_claim_only',
        });
    }
    if (report.matched_track_id) {
        candidates.push({
            candidateType: 'external_provider',
            providerName: 'legacy_matched_track',
            identifierScheme: 'PROVIDER',
            identifierValue: String(report.matched_track_id),
            matchRule: 'legacy_ambiguous_identifier_claim_only',
        });
    }
    return candidates;
};
