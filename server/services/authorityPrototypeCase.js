import { normalizeBssid, canonicalVenueKey } from '../venueFingerprints.js';
import {
    toOperationalSourceLabel,
    sourceClassSupportsVenuePlayback,
    isNonMusicSourceClass,
} from '../sourceAnalysis.js';
import { stageToLabel } from '../schema.js';
import {
    cleanString,
    isUsableWifiCue,
    scoreVenueResolutionCandidates,
} from '../pipeline/index.js';
import { findCaseForReport } from './evidencePackage.js';

const PROTOTYPE_CASE_STAGES = ['New', 'Monitor / Enrich', 'Bad Case', 'Under Review', 'Agent Assignment', 'Ready For Legal', 'Recovery In Progress', 'Closed'];
export const PROTOTYPE_STAGE_TRANSITIONS = {
    'New': ['Monitor / Enrich', 'Bad Case', 'Under Review'],
    'Monitor / Enrich': ['New', 'Under Review', 'Closed'],
    'Bad Case': ['New', 'Closed'],
    'Under Review': ['Agent Assignment', 'Ready For Legal', 'Recovery In Progress', 'Closed'],
    'Agent Assignment': ['Under Review', 'Recovery In Progress', 'Agent Assignment'],
    'Ready For Legal': ['Under Review', 'Closed', 'Ready For Legal'],
    'Recovery In Progress': ['Under Review', 'Closed', 'Ready For Legal', 'Recovery In Progress'],
    'Closed': ['Under Review'],
};

export const isPrototypeCaseStage = (value) => PROTOTYPE_CASE_STAGES.includes(value);

export const normalizePrototypeAssetUrl = (value) => {
    if (!value || typeof value !== 'string') {
        return value || '';
    }

    try {
        const parsed = new URL(value);
        return `${parsed.pathname}${parsed.search || ''}`;
    } catch {
        return value;
    }
};

export const splitPrototypeArtists = (value) => {
    const raw = String(value || '').trim();
    if (!raw) {
        return ['Unknown Artist'];
    }

    const artists = raw
        .split(/\s*,\s*/)
        .map((entry) => entry.trim())
        .filter(Boolean);

    return artists.length ? artists : [raw];
};

export const getPrototypeCaseRecordByIdentifier = (data, identifier) => {
    const directMatch = data.caseLedger.find((entry) => (
        entry.reference === identifier || entry.id === identifier
    )) || null;

    if (directMatch) {
        return directMatch;
    }

    const report = data.reports.find((entry) => (
        entry.reference === identifier
        || entry.id === identifier
        || `CASE-${String(entry.reference || '').replace(/^REP-?/i, '')}` === identifier
    )) || null;

    return report ? findCaseForReport(data, report.id) : null;
};

export const getPrimaryReportForCaseRecord = (data, caseRecord) => {
    if (!caseRecord) {
        return null;
    }

    return (
        data.reports.find((report) => report.id === caseRecord.primaryReportId)
        || data.reports.find((report) => caseRecord.reportIds?.includes?.(report.id))
        || null
    );
};

export const buildPrototypeCaseRecords = (data) => {
    const records = [];

    for (const report of data.reports) {
        const ledgerCase = findCaseForReport(data, report.id);
        const submission = data.submissions.find((entry) => entry.id === report.submissionId) || null;
        const reference = `CASE-${String(report.reference || report.id).replace(/^REP-?/i, '')}`;

        if (ledgerCase) {
            records.push({
                ...ledgerCase,
                id: report.id === ledgerCase.primaryReportId ? ledgerCase.id : `${ledgerCase.id}:${report.id}`,
                reference: report.id === ledgerCase.primaryReportId ? ledgerCase.reference : reference,
                primaryReportId: report.id,
                primarySubmissionId: report.submissionId,
                createdAt: report.createdAt || ledgerCase.createdAt,
                updatedAt: report.updatedAt || ledgerCase.updatedAt,
                isVirtualReportCase: report.id !== ledgerCase.primaryReportId,
                sourceCaseId: ledgerCase.id,
                sourceCaseReference: ledgerCase.reference,
            });
            continue;
        }

        records.push({
            id: `virtual:${report.id}`,
            reference,
            venueId: report.venueId || null,
            rightsOwnerOrgId: report.rightsOwnerOrgId || null,
            rightsType: report.rightsType || null,
            primaryContributorId: submission?.contributorId || null,
            primaryInstallId: submission?.installId || null,
            primaryReportId: report.id,
            primarySubmissionId: report.submissionId,
            reportIds: [report.id],
            corroborationReportIds: [],
            evidenceCount: 1,
            merchantMasterId: report.merchantMasterId || null,
            licenseStatus: report.licenseAssessment?.status || 'pending',
            licenseSource: report.licenseAssessment?.source || null,
            rewardEligible: Boolean(report.rewardEligibility),
            caseStatus: 'pending_license_verification',
            planningBand: report.planningBand || null,
            estimatedRecoverableValueInr: Number(report.estimatedRecoverableValueInr || 75000),
            realizedValueInr: 0,
            settlementSignedAt: null,
            outcomeType: null,
            tariffIds: [],
            collectionProbability: 0,
            nonComplianceMultiplier: 1,
            createdAt: report.createdAt || submission?.createdAt || new Date().toISOString(),
            updatedAt: report.updatedAt || report.createdAt || submission?.updatedAt || new Date().toISOString(),
            isVirtualReportCase: true,
            sourceCaseId: null,
            sourceCaseReference: null,
        });
    }

    return records;
};

export const derivePrototypeStageFromCase = ({ caseRecord, primaryReport }) => {
    if (isPrototypeCaseStage(caseRecord?.authorityStage)) {
        return caseRecord.authorityStage;
    }

    const caseStatus = String(caseRecord?.caseStatus || '').toLowerCase();
    const analystStatus = String(primaryReport?.analystStatus || '').toLowerCase();

    if (
        caseStatus === 'realized'
        || caseStatus === 'licensed'
        || caseStatus === 'rejected'
        || Number(caseRecord?.realizedValueInr || 0) > 0
    ) {
        return 'Closed';
    }

    if (caseStatus === 'confirmed_actionable') {
        return 'Ready For Legal';
    }

    if (caseStatus === 'actionable' || analystStatus === 'confirmed') {
        return 'Under Review';
    }

    return 'New';
};

export const buildPrototypeDefaultAuditTrail = ({ caseRecord, primaryReport, stage }) => {
    const createdAt = caseRecord?.createdAt || primaryReport?.createdAt || new Date().toISOString();
    const updatedAt = caseRecord?.updatedAt || primaryReport?.updatedAt || createdAt;
    const trail = [
        {
            id: `AUD-INIT-${caseRecord.id}`,
            timestamp: createdAt,
            action: 'Case Created',
            actor: 'System',
            newStage: 'New',
            details: 'Imported from the capture evidence pipeline.',
        },
    ];

    if (stage !== 'New') {
        trail.push({
            id: `AUD-SYNC-${caseRecord.id}`,
            timestamp: updatedAt,
            action: 'Stage Synced',
            actor: 'System',
            previousStage: 'New',
            newStage: stage,
            details: `Derived from legacy case state ${caseRecord.caseStatus || primaryReport?.analystStatus || 'unknown'}.`,
        });
    }

    return trail;
};

export const getPrototypeAuditTrailForCase = ({ caseRecord, primaryReport, stage }) => {
    if (Array.isArray(caseRecord?.authorityAuditTrail) && caseRecord.authorityAuditTrail.length) {
        return caseRecord.authorityAuditTrail;
    }

    return buildPrototypeDefaultAuditTrail({ caseRecord, primaryReport, stage });
};

export const buildPrototypeChainOfCustody = ({ reportView, caseRecord }) => {
    const capture = reportView?.evidencePackage?.captureIntegrity || {};
    const audio = reportView?.evidencePackage?.audioIdentification || {};
    const timeline = [];
    const deviceId = capture?.captureSessionId || capture?.device?.model || caseRecord?.primarySubmissionId || 'UNKNOWN-DEVICE';
    const mediaHash = capture?.mediaSha256 || 'sha256:pending';

    if (capture?.timestamps?.localStartTime || capture?.geolocation?.start?.capturedAt) {
        timeline.push({
            timestamp: capture.timestamps?.localStartTime || capture.geolocation.start.capturedAt,
            event: 'Initial Capture',
            actor: capture?.originSurface || 'Field Recorder',
            hash: mediaHash,
            deviceId,
            status: capture?.mediaSha256 ? 'Verified' : 'Pending',
        });
    }

    if (capture?.timestamps?.finalizedAt) {
        timeline.push({
            timestamp: capture.timestamps.finalizedAt,
            event: 'Payload Finalized',
            actor: capture?.signatureStatus === 'signed_and_verified' ? 'Integrity Service' : 'Finalize Service',
            hash: capture?.signatureStatus || 'unsigned_or_unverified',
            deviceId,
            status: capture?.signatureStatus === 'signed_and_verified' ? 'Verified' : 'Pending',
        });
    }

    if (capture?.timestamps?.processingCompletedAt) {
        timeline.push({
            timestamp: capture.timestamps.processingCompletedAt,
            event: 'Evidence Processing Completed',
            actor: 'Media Pipeline',
            hash: audio?.matchedTrackId ? `track:${audio.matchedTrackId}` : mediaHash,
            deviceId: 'PIPELINE',
            status: audio?.matchedTrackConfidence ? 'Verified' : 'Pending',
        });
    }

    if (!timeline.length) {
        timeline.push({
            timestamp: caseRecord?.createdAt || new Date().toISOString(),
            event: 'Case Created',
            actor: 'System',
            hash: mediaHash,
            deviceId,
            status: 'Pending',
        });
    }

    return timeline.sort((left, right) => new Date(left.timestamp) - new Date(right.timestamp));
};

// Two decoupled case scores replace the old qualityScore composite:
//   evidenceValidity   - is the capture real, trustworthy, and attributable to
//                        a venue? Independent of whether the song was identified.
//   enforcementReadiness - can we actually act? Requires a valid capture AND a
//                        resolved protected track AND a confirmed venue AND
//                        venue-scale playback AND no legal block. An unknown-track
//                        capture can be high-validity / low-readiness on purpose.
const BLOCKED_VENUE_STATUSES = ['wrong_venue_or_unit', 'coordinate_only', 'blocked', 'rejected'];
const AMBIGUOUS_VENUE_STATUSES = ['adjacent_venue_ambiguous'];

const toScoreBand = (score) => (score >= 67 ? 'high' : score >= 34 ? 'moderate' : 'low');

const computeEvidenceValidity = (signals) => {
    const tg = signals.trustGates || {};
    let score = 0;

    if (tg.mediaHashKey) score += 14;
    if (tg.payloadSignature) score += 14;
    if (tg.clockSkewDetection) score += 8;
    if (tg.geofencingContinuity) score += 6;
    if (tg.deviceTrustBand) score += 4;

    if (signals.sourceSupportsVenuePlayback) {
        score += 12 + Math.round(Math.min(1, Number(signals.sourceConfidence || 0)) * 6);
    } else if (signals.sourceIsNonMusic) {
        score -= 25;
    } else if (signals.sourceClass === 'likely_personal_device' || signals.sourceClass === 'personal_device') {
        score -= 6;
    }

    if (BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)) {
        score -= 30;
    } else if (AMBIGUOUS_VENUE_STATUSES.includes(signals.venueStatus)) {
        score += 4;
    } else {
        score += 14;
    }

    if (signals.withinEnvelope) score += 6;
    if (signals.selectedMatchedAligned) score += 4;
    if (signals.hasVenueCues) score += 8;

    const bounded = Math.max(0, Math.min(100, score));
    return signals.isBadCase ? Math.min(20, bounded) : bounded;
};

const computeEnforcementReadiness = (signals, validity) => {
    if (signals.isBadCase) return 0;

    let score = Math.round(validity * 0.5);
    if (signals.hasResolvedSong) score += 25;
    if (signals.sourceSupportsVenuePlayback) score += 12;
    if (!BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)
        && !AMBIGUOUS_VENUE_STATUSES.includes(signals.venueStatus)) {
        score += 8;
    }
    if (signals.hasRights) score += 6;
    if (['unlicensed', 'expired'].includes(signals.licenseStatus)) score += 8;

    let bounded = Math.max(0, Math.min(100, score));

    // Hard ceilings: nothing is enforcement-ready without these, regardless of
    // how strong the rest of the evidence is.
    if (!signals.hasResolvedSong) bounded = Math.min(bounded, 25);
    if (signals.sourceIsNonMusic) bounded = Math.min(bounded, 15);
    if (BLOCKED_VENUE_STATUSES.includes(signals.venueStatus)) bounded = Math.min(bounded, 10);

    return bounded;
};

const buildCaseScores = (signals) => {
    const evidenceValidity = computeEvidenceValidity(signals);
    const enforcementReadiness = computeEnforcementReadiness(signals, evidenceValidity);
    return {
        evidenceValidity,
        evidenceValidityBand: toScoreBand(evidenceValidity),
        enforcementReadiness,
        enforcementReadinessBand: toScoreBand(enforcementReadiness),
    };
};

export const deriveLiveCaseScores = ({ reportView, caseRecord }) => {
    const pkg = reportView?.evidencePackage || {};
    const capture = pkg.captureIntegrity || {};
    const audio = pkg.audioIdentification || {};
    const visual = pkg.visualContext || {};
    const rights = pkg.rightsAndCaseContext || {};
    const source = pkg.sourceAssessment || {};
    const locationDelta = pkg.locationDelta || {};
    const sourceClass = String(source?.sourceClass || '').toLowerCase();
    const hasResolvedSong = Number(audio?.matchedTrackConfidence || 0) > 0
        && Boolean(audio?.title && !/^unknown/i.test(String(audio.title)));

    return buildCaseScores({
        trustGates: {
            mediaHashKey: Boolean(capture?.mediaSha256),
            payloadSignature: capture?.signatureStatus === 'signed_and_verified',
            clockSkewDetection: capture?.clockSkewStatus === 'clear',
            geofencingContinuity: locationDelta?.withinAccuracyEnvelope !== false,
            deviceTrustBand: String(capture?.device?.deviceTrustBand || '').toLowerCase() === 'high',
        },
        sourceClass,
        sourceConfidence: Number(source?.confidence || 0),
        sourceSupportsVenuePlayback: source?.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceIsNonMusic: isNonMusicSourceClass(sourceClass),
        venueStatus: String(pkg?.venueContext?.attribution?.status || '').toLowerCase(),
        withinEnvelope: locationDelta?.withinAccuracyEnvelope === true,
        selectedMatchedAligned: locationDelta?.selectedMatchedAligned === true,
        hasVenueCues: (visual?.venueIdentitySignals || []).length > 0,
        hasResolvedSong,
        hasRights: Boolean(rights?.org?.name),
        licenseStatus: String(rights?.licenseAssessment?.status || '').toLowerCase() || null,
        isBadCase: false,
    });
};

const hasResolvedPrototypeSong = (song = {}) => {
    const title = String(song?.title || '').trim().toLowerCase();
    const isrc = String(song?.isrc || '').trim().toLowerCase();
    const upc = String(song?.upc || '').trim().toLowerCase();
    const hasTitle = title && !['unknown track', 'unknown', 'unavailable', 'n/a'].includes(title);
    const hasIdentifier = [isrc, upc].some((value) => value && !['unavailable', 'unknown', 'n/a', 'none'].includes(value));
    return Boolean(hasTitle && hasIdentifier);
};

// Venue-cue scoring (VENUE_TOKEN_STOPLIST, scoreVenueCueMatch) now lives in
// ./venueFingerprints.js so the server and the backfill script share one
// implementation. scoreVenueCueMatch is imported above.

const getImportedCaseWifiSummary = (caseData) => (
    caseData?.radioContext?.wifi?.summary
    || caseData?.radioContext?.wifi?.ssid
    || caseData?.scoring?.venueIdentityScore?.factors?.find((factor) => factor?.signal === 'Radio venue hint' || factor?.signal === 'Radio context captured')?.evidence?.wifiSummary
    || ''
);

// IMPORTANT: the AI narrative fields (performanceContext, visualSource) are NOT
// independent venue-identity evidence. The vision model is handed the claimed
// venue name and echoes it back ("the interior of 'Bean Theory Coffee'"), and it
// even names the venue while *contradicting* it ("an office, negating Maratha
// Katta"). Token-matching against them is circular and was producing false
// confirmations, so they are deliberately excluded. Real visual corroboration
// needs structured signage OCR (text actually read off signs in the frames);
// until that field exists, there is no trustworthy visual signal here.
const getImportedCaseVisualSignageText = (caseData) => cleanString(
    caseData?.absoluteProof?.detectedSignageText || ''
);

// Review-only venue resolver for imported prototype cases. POLICY: never
// rewrite the snitcher's selected venue; recommend only. See
// scoreVenueResolutionCandidates for the shared scoring logic.
const buildVenueResolutionReview = (caseData, fingerprintRegistry = []) => {
    const attribution = caseData?.venueAttribution || null;
    const status = String(attribution?.status || '').toLowerCase();
    const selectedName = attribution?.targetVenue || caseData?.location?.name || '';
    const rawCandidates = attribution?.nearbyVenueCandidates
        || caseData?.locationDelta?.nearbyVenueCandidates
        || [];

    const wifiText = getImportedCaseWifiSummary(caseData);
    const usableWifi = isUsableWifiCue(wifiText) ? wifiText : '';
    const wifiBssid = caseData?.radioContext?.wifi?.bssid || null;
    const visualText = getImportedCaseVisualSignageText(caseData);
    const caseId = caseData?.id || caseData?.reference || null;

    const scored = scoreVenueResolutionCandidates({
        selectedName,
        rawCandidates,
        usableWifi,
        wifiBssid,
        visualText,
        fingerprintRegistry,
        caseId,
    });

    return {
        evaluatedAt: new Date().toISOString(),
        policy: 'recommend_only_never_autocorrect',
        userSelectedVenue: selectedName || null,
        systemRecommendedVenue: scored.systemRecommendedVenue,
        recommendation: scored.recommendation,
        agreement: scored.agreement,
        confidence: scored.confidence,
        gpsVerdict: status || null,
        signalsAvailable: {
            wifiSsid: usableWifi || null,
            wifiBssid,
            visualSignage: Boolean(visualText),
            bssidFingerprint: Boolean(wifiBssid) && Array.isArray(fingerprintRegistry) && fingerprintRegistry.length > 0,
        },
        limitations: [
            'Venue identity is scored from the connected Wi-Fi SSID and the BSSID hardware fingerprint history.',
            'AI visual narrative is excluded as circular (it echoes the claimed venue name); independent signage OCR is not yet captured.',
            'BSSID corroboration requires at least one independent prior trusted case; a first-seen access point contributes no fingerprint signal until the registry is built.',
        ],
        candidates: scored.candidates,
        discrepancy: scored.discrepancy,
    };
};

const getImportedBadCaseReasons = (caseData) => {
    const reasons = [];
    const venueStatus = String(caseData?.venueAttribution?.status || '').toLowerCase();
    const venueName = String(caseData?.location?.name || '');
    const sourceAssessment = caseData?.sourceAssessment || null;
    const sourceClass = String(sourceAssessment?.sourceClass || '').toLowerCase();
    const sourceSignals = sourceAssessment?.signals || {};
    const silenceRatio = Number(sourceSignals.silenceRatio || 0);
    const overallRms = Number(sourceSignals.overallRms || 0);

    if (venueStatus === 'coordinate_only' || /^Approx\. Venue/i.test(venueName)) {
        reasons.push('coordinate_only_venue');
    }

    // Source determination is driven by the structured classifier first. The
    // narrative aiExplanation is only consulted when no structured source class
    // is available, so a text description of "music in a reverberant room" can
    // no longer override a classifier that says there is no music.
    if (sourceClass === 'no_music' || silenceRatio >= 0.9 || overallRms <= 0.0001) {
        reasons.push('silent_or_no_music_audio');
    }
    if (sourceClass === 'speech_ambience') {
        reasons.push('speech_or_ambience_no_music');
    }
    if (sourceClass === 'tv_screen') {
        reasons.push('tv_or_screen_media_source');
    }

    if (!sourceClass) {
        const visualText = cleanString([
            caseData?.absoluteProof?.performanceContext,
            caseData?.absoluteProof?.obstructionFlags,
            caseData?.aiExplanation,
        ].filter(Boolean).join(' '));
        if (visualText.includes('residential') || visualText.includes('living room') || visualText.includes('home')) {
            reasons.push('private_or_home_visual_context');
        }
        if (visualText.includes('checkerboard') || visualText.includes('television displaying')) {
            reasons.push('screen_or_test_pattern_visual');
        }
        if (visualText.includes('no audio') || visualText.includes('completely silent')) {
            reasons.push('silent_or_no_music_audio');
        }
    }

    return [...new Set(reasons)];
};

const deriveImportedCaseScores = (caseData, { hasResolvedSong, isBadCase, venueStatus }) => {
    const source = caseData?.sourceAssessment || {};
    const sourceClass = String(source?.sourceClass || '').toLowerCase();
    const trustGates = caseData?.trustGates || {};
    const locationDelta = caseData?.locationDelta || {};
    const frames = Array.isArray(caseData?.absoluteProof?.venueImages) ? caseData.absoluteProof.venueImages : [];
    const rightsAssociation = String(caseData?.songAssessment?.rightsAssociation || '');

    return buildCaseScores({
        trustGates: {
            mediaHashKey: Boolean(trustGates.mediaHashKey),
            payloadSignature: Boolean(trustGates.payloadSignature),
            clockSkewDetection: Boolean(trustGates.clockSkewDetection),
            geofencingContinuity: Boolean(trustGates.geofencingContinuity),
            deviceTrustBand: Boolean(trustGates.deviceTrustBand),
        },
        sourceClass,
        sourceConfidence: Number(source?.confidence || 0),
        sourceSupportsVenuePlayback: source?.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceIsNonMusic: isNonMusicSourceClass(sourceClass),
        venueStatus: String(venueStatus || caseData?.venueAttribution?.status || '').toLowerCase(),
        withinEnvelope: locationDelta?.withinAccuracyEnvelope === true,
        selectedMatchedAligned: locationDelta?.selectedMatchedAligned === true,
        hasVenueCues: frames.length > 0,
        hasResolvedSong,
        hasRights: Boolean(rightsAssociation) && !/pending/i.test(rightsAssociation),
        licenseStatus: String(caseData?.licenseResolution?.status || '').toLowerCase() || null,
        isBadCase,
    });
};

export const buildSignalSummary = (sourceAssessment) => {
    if (!sourceAssessment) {
        return null;
    }
    const sourceClass = sourceAssessment.sourceClass || null;
    return {
        sourceClass,
        operationalLabel: sourceAssessment.operationalLabel || toOperationalSourceLabel(sourceClass),
        supportsVenuePlayback: sourceAssessment.supportsVenuePlayback ?? sourceClassSupportsVenuePlayback(sourceClass),
        sourceScore: sourceAssessment.score ?? null,
        sourceConfidence: sourceAssessment.confidence ?? null,
        classifierMode: sourceAssessment.classifierMode || sourceAssessment.requestedMode || null,
    };
};

export const normalizeImportedPrototypeCase = (caseData, fingerprintRegistry = []) => {
    // Drop the legacy score-sprawl fields so they cannot leak through the spread.
    // recoverableValue/expectedFine valuation is intentionally back-burnered (TBD)
    // until a real monetary model exists; we keep a single provisional value.
    const {
        qualityScore: _qualityScore,
        qualityScore10: _qualityScore10,
        scoreScale: _scoreScale,
        songEnforcementConfidence: _songEnforcementConfidence,
        venueSourceConfidence: _venueSourceConfidence,
        expectedFine: _expectedFine,
        readiness: _readiness,
        readiness_score: _readinessScore,
        readiness_band: _readinessBand,
        readiness_reasons: _readinessReasons,
        next_actions: _nextActions,
        prosecution_strength_score: _prosecutionScore,
        prosecution_strength_label: _prosecutionLabel,
        prosecution_strength_reasons: _prosecutionReasons,
        ...rest
    } = caseData;

    const sourceAssessment = caseData?.sourceAssessment || null;
    const hasResolvedSong = hasResolvedPrototypeSong(caseData?.songAssessment || {});
    const badCaseReasons = getImportedBadCaseReasons(caseData);
    const isBadCase = badCaseReasons.length >= 2;
    const stage = isBadCase ? 'Bad Case' : hasResolvedSong ? (caseData?.stage || 'New') : 'Monitor / Enrich';

    // Venue resolution is review-only: we never rewrite the snitcher's selected
    // venue or its GPS verdict. We attach what the system's identity signals
    // point to (and flag a mismatch for fraud review) and leave the original
    // selection intact for a human to confirm.
    const venueResolutionReview = buildVenueResolutionReview(caseData, fingerprintRegistry);

    const scores = deriveImportedCaseScores(caseData, {
        hasResolvedSong,
        isBadCase,
        venueStatus: caseData?.venueAttribution?.status,
    });

    return {
        ...rest,
        id: caseData?.id || caseData?.reference,
        venueResolutionReview,
        stage,
        isNew: stage === 'New',
        ...scores,
        recoverableValue: Number(caseData?.recoverableValue || 0),
        valuationStatus: 'tbd',
        badCaseReasons,
        enforcementBlockReason: isBadCase
            ? `Bad case: ${badCaseReasons.join(', ')}. Extract signals only; do not enrich for enforcement.`
            : hasResolvedSong ? null : 'Track identity is unresolved; keep monitoring/enriching before enforcement.',
        scoreRecomputedAt: caseData?.scoreRecomputedAt || new Date().toISOString(),
        signalSummary: buildSignalSummary(sourceAssessment),
    };
};

// Build the BSSID fingerprint registry from APPROVED venue identifiers only.
// This is what enforces the admin gate at resolution time: a proposed (not yet
// approved) identifier never influences venue resolution. Output shape matches
// what scoreBssidVenueMatch/lookupVenueByBssid expect (normalized bssid +
// venueKey + corroborating caseIds).
export const buildFingerprintRegistryFromIdentifiers = (venueIdentifiers, venues) => {
    const venueById = new Map((venues || []).map((v) => [v.id, v]));
    const registry = [];
    for (const vid of venueIdentifiers || []) {
        if (vid.type !== 'wifi_bssid' || vid.status !== 'approved') continue;
        const venue = venueById.get(vid.venueId);
        if (!venue) continue;
        const normBssid = normalizeBssid(vid.normalizedValue || vid.value);
        if (!normBssid) continue;
        registry.push({
            bssid: normBssid,
            venueKey: canonicalVenueKey({ placeProviderId: venue.placeProviderId, name: venue.name }),
            placeProviderId: venue.placeProviderId || null,
            venueName: venue.name || null,
            caseIds: Array.isArray(vid.corroboratingCaseIds) ? vid.corroboratingCaseIds : [],
        });
    }
    return registry;
};

// Render a canonical case (cases + its primary evidenceSubmission) into the
// authority/CRM view. POLICY (workflow vs. diagnostics split):
//   - Derived diagnostics (scores, badCaseReasons, venueResolutionReview,
//     signalSummary) are recomputed on read from the preserved capture data.
//   - Workflow state (stage, statusFlags) is NOT recomputed: cases.stage is
//     authoritative and is passed through (mapped enum -> CRM label). We reuse
//     normalizeImportedPrototypeCase for the diagnostics + passthrough, then
//     overwrite the workflow fields with the canonical values.
export const normalizeCanonicalCase = (caseRec, data, fingerprintRegistry) => {
    const primary = (data.evidenceSubmissions || []).find((s) => s.id === caseRec.primarySubmissionId);
    const legacyShape = primary?.raw?.legacyCase;
    if (!legacyShape) return null;

    const view = normalizeImportedPrototypeCase(legacyShape, fingerprintRegistry);

    // Canonical authority overrides (workflow state + cluster identity).
    view.id = caseRec.id;
    view.stage = stageToLabel(caseRec.stage);
    view.canonicalStage = caseRec.stage;
    view.isNew = caseRec.stage === 'new';
    view.statusFlags = Array.isArray(caseRec.statusFlags) ? caseRec.statusFlags : [];
    view.evidenceCount = caseRec.evidenceCount;
    view.submissionIds = caseRec.submissionIds;
    view.companyId = caseRec.companyId || null;
    view.resolvedVenueId = caseRec.resolvedVenueId || null;
    view.recoverableValue = Number(caseRec.recoverableValue || 0);
    view.timestamp = caseRec.openedAt || view.timestamp;
    return view;
};
