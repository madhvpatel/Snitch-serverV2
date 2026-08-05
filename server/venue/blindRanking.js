import { haversineDistanceMeters } from '../lib/geo.js';
import { scoreBssidVenueMatch, scoreVenueCueMatch } from '../venueFingerprints.js';

export const BLIND_VENUE_POLICY = 'recommend_only_never_autocorrect';

const FORBIDDEN_BLIND_KEY = /(?:selected|expected|ground.?truth|reported.?location|\btruth\b)/i;
const normalizeName = (value) => String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const finite = (value) => Number.isFinite(Number(value)) ? Number(value) : null;

const toPoint = (value) => {
    const lat = finite(value?.lat ?? value?.latitude);
    const lon = finite(value?.lon ?? value?.lng ?? value?.longitude);
    return lat == null || lon == null ? null : { lat, lon };
};

const assertBlindInput = (input) => {
    for (const key of Object.keys(input || {})) {
        if (FORBIDDEN_BLIND_KEY.test(key)) {
            throw new Error(`Blind venue ranking rejects circular input field: ${key}`);
        }
    }
    for (const candidate of input?.candidates || []) {
        for (const key of Object.keys(candidate || {})) {
            if (FORBIDDEN_BLIND_KEY.test(key)) {
                throw new Error(`Blind venue candidate rejects circular input field: ${key}`);
            }
        }
    }
};

const blindAbstention = ({ reason, candidates = [], capture = null, accuracyEnvelopeMeters = null, limitations = [] }) => ({
    schemaVersion: 'blind-venue-ranking-v1',
    mode: 'blind',
    policy: BLIND_VENUE_POLICY,
    recommendation: 'abstain',
    recommendedCandidate: null,
    confidence: 0,
    abstentionReason: reason,
    adjacentAmbiguity: false,
    capture,
    accuracyEnvelopeMeters,
    rankedCandidates: candidates,
    limitations,
});

const geoContribution = (distanceMeters, accuracyEnvelopeMeters) => {
    if (!Number.isFinite(distanceMeters) || !Number.isFinite(accuracyEnvelopeMeters)) {
        return { score: 0, penalty: 0, bucket: 'unmeasured' };
    }
    if (distanceMeters <= accuracyEnvelopeMeters) {
        return {
            score: Number((2 - Math.min(1, distanceMeters / accuracyEnvelopeMeters)).toFixed(2)),
            penalty: 0,
            bucket: 'inside_accuracy_envelope',
        };
    }
    if (distanceMeters <= accuracyEnvelopeMeters * 2) {
        return { score: 0.35, penalty: 0, bucket: 'near_accuracy_envelope' };
    }
    return {
        score: 0,
        penalty: -Number(Math.min(4, distanceMeters / Math.max(accuracyEnvelopeMeters * 2, 1)).toFixed(2)),
        bucket: 'outside_accuracy_envelope',
    };
};

const cueContribution = (venueName, cueText, signal) => {
    const match = scoreVenueCueMatch(venueName, cueText);
    const distinctive = match.score >= 1;
    const multiplier = signal === 'blind_signage' ? 1.5 : 1;
    return {
        signal,
        score: Number((match.score * multiplier).toFixed(2)),
        rawScore: match.score,
        distinctive,
        matchedTokens: match.matchedTokens,
    };
};

const candidateIdentity = (candidate) => candidate.placeProviderId || candidate.id;

export const rankBlindVenueCandidates = (input = {}) => {
    assertBlindInput(input);
    const capturePoint = toPoint(input.capture);
    const accuracyMeters = finite(input.capture?.accuracyMeters ?? input.capture?.accuracy_m ?? input.capture?.accuracy);
    if (!capturePoint) {
        return blindAbstention({ reason: 'capture_location_missing', limitations: ['GPS coordinates are required for blind ranking.'] });
    }
    if (accuracyMeters == null || accuracyMeters <= 0) {
        return blindAbstention({
            reason: 'capture_accuracy_missing',
            capture: capturePoint,
            limitations: ['Horizontal GPS accuracy is required to distinguish nearby venues safely.'],
        });
    }
    if (!Array.isArray(input.candidates) || !input.candidates.length) {
        return blindAbstention({ reason: 'candidate_universe_missing', capture: capturePoint });
    }

    const seenIds = new Set();
    const normalizedCandidates = [];
    const invalidCandidateIds = [];
    for (const raw of input.candidates) {
        const id = candidateIdentity(raw);
        const point = toPoint(raw);
        if (!id || !raw?.name || !point || seenIds.has(String(id))) {
            invalidCandidateIds.push(id || null);
            continue;
        }
        seenIds.add(String(id));
        normalizedCandidates.push({
            id: String(id),
            placeProviderId: raw.placeProviderId || null,
            name: String(raw.name),
            normalizedName: normalizeName(raw.name),
            address: raw.address || null,
            neighborhood: raw.neighborhood || null,
            point,
        });
    }
    if (!normalizedCandidates.length || invalidCandidateIds.length) {
        return blindAbstention({
            reason: 'candidate_data_invalid',
            capture: capturePoint,
            limitations: ['Every blind candidate requires a unique ID, name, latitude and longitude.'],
        });
    }

    const accuracyEnvelopeMeters = Math.max(25, Math.round(accuracyMeters * 1.25));
    const signageText = String(input.blindSignageText || '');
    const wifiSsid = String(input.wifi?.ssid || '');
    const wifiBssid = input.wifi?.bssid || null;
    const sameNameCounts = normalizedCandidates.reduce((counts, candidate) => {
        counts[candidate.normalizedName] = (counts[candidate.normalizedName] || 0) + 1;
        return counts;
    }, {});

    const rankedCandidates = normalizedCandidates.map((candidate) => {
        const distanceMeters = haversineDistanceMeters(capturePoint, candidate.point);
        const geo = geoContribution(distanceMeters, accuracyEnvelopeMeters);
        const signage = cueContribution(candidate.name, signageText, 'blind_signage');
        const ssid = cueContribution(candidate.name, wifiSsid, 'wifi_ssid');
        const bssid = wifiBssid
            ? scoreBssidVenueMatch(input.fingerprintRegistry || [], wifiBssid, {
                placeProviderId: candidate.placeProviderId,
                name: candidate.name,
            }, {
                excludeCaseId: input.caseId || null,
                excludeInstallId: input.installId || null,
            })
            : { score: 0, corroboratingCount: 0, matchedVenue: null };
        const signals = [signage, ssid].filter((signal) => signal.score > 0);
        if (bssid.score > 0) {
            signals.push({
                signal: 'trusted_bssid_history',
                score: bssid.score,
                distinctive: true,
                corroboratingIndependentInstalls: bssid.corroboratingCount,
            });
        }
        const identitySupport = Number((signage.score + ssid.score + bssid.score).toFixed(2));
        const independentSignalCount = signals.filter((signal) => signal.distinctive).length;
        const sameNameWrongNeighborhoodConflict = sameNameCounts[candidate.normalizedName] > 1
            && geo.bucket === 'outside_accuracy_envelope';
        const conflictPenalty = sameNameWrongNeighborhoodConflict ? -2 : 0;
        const totalScore = Number((identitySupport + geo.score + geo.penalty + conflictPenalty).toFixed(2));
        return {
            id: candidate.id,
            placeProviderId: candidate.placeProviderId,
            name: candidate.name,
            address: candidate.address,
            neighborhood: candidate.neighborhood,
            distanceMeters,
            geoBucket: geo.bucket,
            geoScore: geo.score,
            geoPenalty: geo.penalty,
            identitySupport,
            independentSignalCount,
            signals,
            conflicts: sameNameWrongNeighborhoodConflict ? ['same_name_wrong_neighborhood'] : [],
            totalScore,
        };
    }).sort((left, right) => (
        right.totalScore - left.totalScore
        || right.identitySupport - left.identitySupport
        || left.distanceMeters - right.distanceMeters
        || left.id.localeCompare(right.id)
    ));

    const plausible = rankedCandidates.filter((candidate) => candidate.distanceMeters <= accuracyEnvelopeMeters);
    if (!plausible.length) {
        const identityLead = rankedCandidates.find((candidate) => candidate.independentSignalCount > 0);
        return blindAbstention({
            reason: identityLead ? 'identity_location_conflict' : 'all_candidates_outside_accuracy_envelope',
            candidates: rankedCandidates,
            capture: capturePoint,
            accuracyEnvelopeMeters,
        });
    }

    const best = rankedCandidates[0];
    if (best.distanceMeters > accuracyEnvelopeMeters) {
        return blindAbstention({
            reason: 'identity_location_conflict',
            candidates: rankedCandidates,
            capture: capturePoint,
            accuracyEnvelopeMeters,
            limitations: ['The strongest identity cue points outside the GPS accuracy envelope.'],
        });
    }

    const plausibleRanked = rankedCandidates.filter((candidate) => candidate.distanceMeters <= accuracyEnvelopeMeters);
    const secondPlausible = plausibleRanked[1] || null;
    const adjacentAmbiguity = plausibleRanked.length > 1;
    if (adjacentAmbiguity) {
        const scoreMargin = Number((best.totalScore - secondPlausible.totalScore).toFixed(2));
        const identityMargin = Number((best.identitySupport - secondPlausible.identitySupport).toFixed(2));
        if (best.independentSignalCount === 0) {
            return {
                ...blindAbstention({
                    reason: 'adjacent_venue_ambiguity',
                    candidates: rankedCandidates,
                    capture: capturePoint,
                    accuracyEnvelopeMeters,
                    limitations: ['GPS proximity alone cannot distinguish multiple candidates inside the same accuracy envelope.'],
                }),
                adjacentAmbiguity: true,
            };
        }
        if (scoreMargin < 1 || identityMargin < 0.75) {
            return {
                ...blindAbstention({
                    reason: 'insufficient_identity_margin',
                    candidates: rankedCandidates,
                    capture: capturePoint,
                    accuracyEnvelopeMeters,
                }),
                adjacentAmbiguity: true,
            };
        }
    }

    const second = rankedCandidates[1] || null;
    const strongBssid = best.signals.some((signal) => signal.signal === 'trusted_bssid_history');
    const multiIdentity = best.independentSignalCount >= 2;
    const confidence = strongBssid && !adjacentAmbiguity ? 0.93
        : multiIdentity && !adjacentAmbiguity ? 0.9
            : best.independentSignalCount > 0 ? (adjacentAmbiguity ? 0.76 : 0.84)
                : second && second.distanceMeters <= accuracyEnvelopeMeters * 2 ? 0.58 : 0.7;
    return {
        schemaVersion: 'blind-venue-ranking-v1',
        mode: 'blind',
        policy: BLIND_VENUE_POLICY,
        recommendation: 'recommend_candidate',
        recommendedCandidate: {
            id: best.id,
            placeProviderId: best.placeProviderId,
            name: best.name,
        },
        confidence,
        abstentionReason: null,
        adjacentAmbiguity,
        capture: capturePoint,
        accuracyEnvelopeMeters,
        rankedCandidates,
        limitations: [
            'Recommendation only; the resolver never changes the submitted venue.',
            'Candidate generation quality is measured separately from candidate ranking.',
        ],
    };
};

export const inspectIndependentVenueTruth = (truth = {}) => {
    const value = truth?.value;
    const provenance = truth?.provenance;
    const withheld = new Set((truth?.withheld_inputs || []).map((entry) => String(entry).toLowerCase()));
    const hasIdentity = Boolean(value?.venue_id && value?.venue_name);
    if (!hasIdentity) return { eligible: false, reason: 'canonical_venue_truth_missing' };
    if (
        truth.status !== 'verified'
        || truth.eligible_for_scoring !== true
        || truth.evaluation_mode !== 'blind'
        || provenance?.confidence !== 'high'
        || provenance?.independent_from_system_under_test !== true
        || !Array.isArray(provenance?.evidence_refs)
        || !provenance.evidence_refs.length
        || !['venue_name', 'venue_address', 'place_provider_id'].every((entry) => withheld.has(entry))
    ) {
        return { eligible: false, reason: 'canonical_independent_blind_venue_truth_required' };
    }
    return { eligible: true, reason: 'independent_exact_venue_truth' };
};

const truthMatchesCandidate = (truth, candidate) => {
    if (!candidate) return false;
    const expectedId = truth?.value?.venue_id || null;
    if (expectedId && [candidate.placeProviderId, candidate.id].includes(expectedId)) return true;
    return normalizeName(truth?.value?.venue_name) === normalizeName(candidate.name);
};

export const evaluateBlindVenueCohort = (cases = []) => {
    const results = [];
    for (const entry of cases) {
        const truthStatus = inspectIndependentVenueTruth(entry.truth);
        if (!truthStatus.eligible) {
            results.push({ id: entry.id, status: 'unmeasured', reason: truthStatus.reason });
            continue;
        }
        if (
            entry.candidateSourceIndependent !== true
            || entry.cueCollectionBlind !== true
            || !entry.resolverInput
            || !Array.isArray(entry.resolverInput.candidates)
            || !entry.resolverInput.candidates.length
        ) {
            results.push({ id: entry.id, status: 'unmeasured', reason: 'blind_candidate_or_cue_data_missing' });
            continue;
        }
        if (!entry.resolverInput.candidates.some((candidate) => truthMatchesCandidate(entry.truth, candidate))) {
            results.push({ id: entry.id, status: 'unmeasured', reason: 'expected_candidate_missing_from_blind_candidate_set' });
            continue;
        }
        let ranking;
        try {
            ranking = rankBlindVenueCandidates(entry.resolverInput);
        } catch (error) {
            results.push({ id: entry.id, status: 'unmeasured', reason: 'invalid_blind_input', error: error.message });
            continue;
        }
        if (ranking.recommendation === 'abstain') {
            results.push({
                id: entry.id,
                status: 'abstained',
                reason: ranking.abstentionReason,
                ranking,
            });
        } else {
            results.push({
                id: entry.id,
                status: truthMatchesCandidate(entry.truth, ranking.recommendedCandidate) ? 'correct' : 'wrong',
                ranking,
            });
        }
    }

    const measured = results.filter((result) => result.status !== 'unmeasured');
    const recommendations = measured.filter((result) => ['correct', 'wrong'].includes(result.status));
    const correct = recommendations.filter((result) => result.status === 'correct').length;
    const wrong = recommendations.filter((result) => result.status === 'wrong').length;
    const abstained = measured.filter((result) => result.status === 'abstained').length;
    const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
    return {
        schemaVersion: 'blind-venue-evaluation-v1',
        policy: BLIND_VENUE_POLICY,
        caseCount: cases.length,
        measuredCount: measured.length,
        unmeasuredCount: results.length - measured.length,
        correct,
        wrong,
        abstained,
        recommendationPrecision: ratio(correct, correct + wrong),
        recommendationCoverage: ratio(correct + wrong, measured.length),
        measuredTop1Accuracy: ratio(correct, measured.length),
        results,
    };
};
