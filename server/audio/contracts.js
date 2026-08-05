import crypto from 'node:crypto';

export const AUDIO_SCORE_CONTRACT_VERSION = 'audio-score-v1';
export const AUDIO_POLICY_VERSION = 'audio-escalation-v1';

export const AUDIO_STAGE_CONTRACTS = Object.freeze({
    QUICK: Object.freeze({
        name: 'quick_identity',
        version: 2,
        input: 'raw-derived-mono-wav',
        operations: ['acrcloud_full_clip'],
        output: 'identity_candidate',
        defaultProviderCallBudget: 2,
        allowsRightsAssertions: false,
    }),
    LIGHTWEIGHT: Object.freeze({
        name: 'lightweight_audio_analysis',
        version: 1,
        input: 'raw-derived-mono-wav',
        operations: ['deterministic_quality', 'deterministic_source_assist', 'peak_window_selection'],
        output: 'quality_source_assist_and_optional_identity_candidates',
        defaultProviderCallBudget: 2,
        allowsRightsAssertions: false,
    }),
    ADVANCED: Object.freeze({
        name: 'advanced_audio_analysis',
        version: 2,
        input: 'raw-derived-mono-wav',
        operations: ['demucs_original_pass', 'bounded_acrcloud_stem_windows'],
        output: 'advanced_identity_candidates_and_derived_signals',
        defaultProviderCallBudget: 4,
        allowsRightsAssertions: false,
    }),
});

export const DEFAULT_AUDIO_POLICY = Object.freeze({
    version: AUDIO_POLICY_VERSION,
    autoAdvanced: false,
    maxDemucsPasses: 1,
    experimentalNormalizationPasses: false,
    quickAcrMaxCalls: AUDIO_STAGE_CONTRACTS.QUICK.defaultProviderCallBudget,
    lightweightAcrWindowMaxCalls: AUDIO_STAGE_CONTRACTS.LIGHTWEIGHT.defaultProviderCallBudget,
    advancedAcrMaxCalls: AUDIO_STAGE_CONTRACTS.ADVANCED.defaultProviderCallBudget,
    sourceClassifierRole: 'analyst_assistance_not_validated',
    identityCalibrationStatus: 'not_validated',
    customModelReadiness: 'not_validated',
    rationale: '33 unlabelled paired reports show one net advanced identity rescue; accuracy and calibration are unknown.',
});

export const ACOUSTIC_EMITTER = Object.freeze({
    PA_SYSTEM: 'pa_system',
    SMALL_SPEAKER: 'small_speaker',
    TELEVISION: 'television',
    LIVE_PERFORMER: 'live_performer',
    PERSONAL_DEVICE: 'personal_device',
    OTHER: 'other',
    INCONCLUSIVE: 'inconclusive',
});

export const CONTENT_ORIGIN = Object.freeze({
    RECORDED_MUSIC: 'recorded_music',
    TELEVISION_BROADCAST: 'television_broadcast',
    RADIO_BROADCAST: 'radio_broadcast',
    LIVE_PERFORMANCE: 'live_performance',
    OTHER: 'other',
    INCONCLUSIVE: 'inconclusive',
});

const identityKey = (song = {}) => {
    const isrc = String(song.external_ids?.isrc || song.isrc || '').trim().toUpperCase();
    if (isrc) return `isrc:${isrc}`;
    const title = String(song.title || '').trim().toLowerCase();
    const artist = String(song.artist || '').trim().toLowerCase();
    return title && artist ? `text:${title}\u0000${artist}` : null;
};

const candidatesMatchIdentity = (left, right) => {
    const leftIsrc = String(left?.externalIds?.isrc || '').trim().toUpperCase();
    const rightIsrc = String(right?.externalIds?.isrc || '').trim().toUpperCase();
    if (leftIsrc && rightIsrc) return leftIsrc === rightIsrc;
    return (
        String(left?.title || '').trim().toLowerCase() === String(right?.title || '').trim().toLowerCase()
        && String(left?.artist || '').trim().toLowerCase() === String(right?.artist || '').trim().toLowerCase()
    );
};

export const buildSeparatedScores = ({
    provider = null,
    providerScore = null,
    providerScale = null,
    dspRankingScore = null,
    calibratedProbability = null,
} = {}) => ({
    contractVersion: AUDIO_SCORE_CONTRACT_VERSION,
    providerScore: providerScore == null ? null : {
        provider,
        value: Number(providerScore),
        scale: providerScale || 'provider_defined',
        semantics: 'provider_match_score_not_probability',
    },
    dspRankingScore: dspRankingScore == null ? null : {
        value: Number(dspRankingScore),
        semantics: 'deterministic_candidate_ranking_not_probability',
    },
    calibratedProbability: calibratedProbability == null ? null : Number(calibratedProbability),
    calibrationStatus: calibratedProbability == null ? 'not_validated' : 'externally_validated_required',
});

export const buildIdentityCandidate = ({
    song,
    stage,
    runId = null,
    provider = 'acrcloud',
    modelRevision = null,
    inputSha256 = null,
    window = null,
    passLabel = null,
    dspRankingScore = null,
    providerAttemptIds = [],
    createdAt = new Date().toISOString(),
}) => {
    if (!song?.title) return null;
    const score = buildSeparatedScores({
        provider,
        providerScore: song.matchScore,
        providerScale: provider === 'acrcloud' ? '0-100' : null,
        dspRankingScore,
        calibratedProbability: null,
    });
    const stablePayload = JSON.stringify({
        stage,
        runId,
        provider,
        inputSha256,
        window,
        passLabel,
        identity: identityKey(song),
    });
    return {
        id: `audcand_${crypto.createHash('sha256').update(stablePayload).digest('hex').slice(0, 32)}`,
        contractVersion: AUDIO_SCORE_CONTRACT_VERSION,
        stage,
        runId,
        provider,
        modelRevision,
        inputSha256,
        window,
        passLabel,
        identityKey: identityKey(song),
        title: song.title,
        artist: song.artist || 'Unknown Artist',
        label: song.label || 'Unknown Label',
        externalIds: song.external_ids || {},
        scores: score,
        providerAttemptIds: [...new Set(providerAttemptIds.filter(Boolean))],
        selected: false,
        selectionReason: null,
        createdAt,
        legalSemantics: 'identity_candidate_only',
    };
};

const uniqueCandidates = (candidates) => {
    const byId = new Map();
    for (const candidate of candidates.filter(Boolean)) byId.set(candidate.id, candidate);
    return [...byId.values()];
};

export const preserveIdentityCandidates = ({
    existingCandidates = [],
    existingSelectedId = null,
    newCandidate = null,
}) => {
    const candidates = uniqueCandidates([...existingCandidates, newCandidate]);
    const existingSelected = candidates.find((entry) => entry.id === existingSelectedId)
        || candidates.find((entry) => entry.selected)
        || null;
    let selected = existingSelected;
    let conflict = false;

    if (!selected && newCandidate) {
        selected = newCandidate;
    } else if (
        selected
        && newCandidate
        && selected.id !== newCandidate.id
        && !candidatesMatchIdentity(selected, newCandidate)
    ) {
        conflict = true;
    }

    const normalized = candidates.map((candidate) => ({
        ...candidate,
        selected: candidate.id === selected?.id,
        selectionReason: candidate.id === selected?.id
            ? (existingSelected ? 'preserved_existing_selection' : 'first_resolved_candidate')
            : (conflict && candidate.id === newCandidate?.id ? 'conflict_requires_analyst_review' : candidate.selectionReason),
    }));

    return {
        candidates: normalized,
        selectedCandidate: normalized.find((candidate) => candidate.selected) || null,
        selectedCandidateId: selected?.id || null,
        conflict,
        reviewRequired: conflict,
    };
};

export const applyAnalystIdentityCandidateSelection = (report, {
    candidateId,
    reason,
    actorId,
    selectedAt = new Date().toISOString(),
}) => {
    const explanation = String(reason || '').trim();
    if (explanation.length < 5) throw new Error('Audio candidate selection reason is required');
    const candidates = report.audio_identity_candidates || [];
    const selected = candidates.find((candidate) => candidate.id === candidateId);
    if (!selected) throw new Error('Audio identity candidate not found');
    return {
        audio_identity_candidates: candidates.map((candidate) => ({
            ...candidate,
            selected: candidate.id === selected.id,
            selectionReason: candidate.id === selected.id
                ? 'selected_by_authorized_analyst'
                : candidate.selectionReason,
            analystSelection: candidate.id === selected.id ? {
                actorId,
                reason: explanation,
                selectedAt,
            } : candidate.analystSelection,
        })),
        selected_audio_candidate_id: selected.id,
        audio_candidate_conflict: false,
        matched_track_confidence: Number(selected.scores?.providerScore?.value || 0),
        matched_track_provider_score: selected.scores?.providerScore?.value ?? null,
        matched_track_dsp_ranking_score: selected.scores?.dspRankingScore?.value ?? null,
        matched_track_calibrated_probability: null,
        audio_score_contract_version: AUDIO_SCORE_CONTRACT_VERSION,
        title: selected.title || 'Unknown Track',
        artist: selected.artist || 'Unknown Artist',
        label: selected.label || 'Unknown Label',
        isrc: selected.externalIds?.isrc || null,
        upc: selected.externalIds?.upc || null,
        musicbrainz_id: selected.externalIds?.musicbrainz || null,
        updated_at: selectedAt,
        selectedCandidate: selected,
    };
};

export const shouldEscalateToAdvanced = ({
    identityResolved,
    technicallyUsable,
    autoAdvanced = false,
    authorizedAnalystRequest = false,
    policyOrCaseValuePermits = false,
    providerBudgetAvailable = false,
}) => {
    if (authorizedAnalystRequest) {
        if (!providerBudgetAvailable) {
            return { escalate: false, reason: 'provider_budget_unavailable' };
        }
        if (technicallyUsable === false) {
            return { escalate: false, reason: 'audio_not_technically_usable' };
        }
        return { escalate: true, reason: 'authorized_analyst_request' };
    }
    if (!technicallyUsable || !providerBudgetAvailable) {
        return { escalate: false, reason: technicallyUsable ? 'provider_budget_unavailable' : 'audio_not_technically_usable' };
    }
    if (identityResolved) {
        return { escalate: false, reason: 'quick_identity_resolved' };
    }
    if (!autoAdvanced) {
        return { escalate: false, reason: 'automatic_advanced_disabled' };
    }
    if (!policyOrCaseValuePermits) {
        return { escalate: false, reason: 'policy_or_case_value_not_approved' };
    }
    return { escalate: true, reason: 'unresolved_usable_policy_approved' };
};

export const normalizeMachineSourceAssessment = ({
    acousticEmitter,
    contentOrigin,
    visualEvidencePresent = false,
    labelEvidencePresent = false,
} = {}) => {
    const needsCorroboration = (
        acousticEmitter === ACOUSTIC_EMITTER.TELEVISION
        || acousticEmitter === ACOUSTIC_EMITTER.LIVE_PERFORMER
        || contentOrigin === CONTENT_ORIGIN.TELEVISION_BROADCAST
        || contentOrigin === CONTENT_ORIGIN.LIVE_PERFORMANCE
    );
    if (needsCorroboration && !visualEvidencePresent && !labelEvidencePresent) {
        return {
            acousticEmitter: ACOUSTIC_EMITTER.INCONCLUSIVE,
            contentOrigin: CONTENT_ORIGIN.INCONCLUSIVE,
            supportStatus: 'unsupported_missing_visual_or_label_evidence',
            abstained: true,
        };
    }
    return {
        acousticEmitter: acousticEmitter || ACOUSTIC_EMITTER.INCONCLUSIVE,
        contentOrigin: contentOrigin || CONTENT_ORIGIN.INCONCLUSIVE,
        supportStatus: 'analyst_assistance_not_validated',
        abstained: !acousticEmitter || !contentOrigin,
    };
};

export const audioContractInternals = { identityKey, candidatesMatchIdentity };
