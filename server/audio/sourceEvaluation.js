import {
    ACOUSTIC_EMITTER,
    CONTENT_ORIGIN,
} from './contracts.js';

const ABSTAIN = 'abstain';

const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const roundRate = (value) => value == null ? null : Number((value * 100).toFixed(1));

const normalizedLabel = (value) => String(value || '').trim().toLowerCase();
const isEmitterAbstention = (value) => !value || value === ACOUSTIC_EMITTER.INCONCLUSIVE;
const isOriginAbstention = (value) => !value || value === CONTENT_ORIGIN.INCONCLUSIVE;

export const coarseSourceClass = (emitter) => {
    const normalized = normalizedLabel(emitter);
    if (normalized === ACOUSTIC_EMITTER.PA_SYSTEM || normalized === ACOUSTIC_EMITTER.SMALL_SPEAKER) {
        return 'venue_playback';
    }
    if (normalized === ACOUSTIC_EMITTER.PERSONAL_DEVICE) return 'personal_device';
    if (normalized === ACOUSTIC_EMITTER.TELEVISION) return 'television';
    if (normalized === ACOUSTIC_EMITTER.LIVE_PERFORMER) return 'live_performance';
    if (normalized === ACOUSTIC_EMITTER.OTHER) return 'other';
    return ABSTAIN;
};

export const durationBand = (durationSeconds) => {
    const duration = Number(durationSeconds);
    if (!Number.isFinite(duration) || duration < 0) return 'unknown';
    if (duration < 10) return 'under_10s';
    if (duration < 20) return '10_to_19s';
    if (duration < 40) return '20_to_39s';
    return '40s_and_over';
};

const confusionMatrix = (cases, truthKey, predictionKey, truthAbstains) => {
    const matrix = {};
    for (const sample of cases) {
        const rawTruth = normalizedLabel(truthKey(sample));
        const rawPrediction = normalizedLabel(predictionKey(sample));
        const truth = truthAbstains(rawTruth) ? ABSTAIN : rawTruth;
        const prediction = truthAbstains(rawPrediction) ? ABSTAIN : rawPrediction;
        matrix[truth] ||= {};
        matrix[truth][prediction] = (matrix[truth][prediction] || 0) + 1;
    }
    return matrix;
};

const classificationMetrics = (cases, truthKey, predictionKey, truthAbstains) => {
    const knownTruth = cases.filter((sample) => !truthAbstains(normalizedLabel(truthKey(sample))));
    const predictions = knownTruth.filter((sample) => !truthAbstains(normalizedLabel(predictionKey(sample))));
    const correct = predictions.filter((sample) => (
        normalizedLabel(truthKey(sample)) === normalizedLabel(predictionKey(sample))
    ));
    const truthClasses = [...new Set(knownTruth.map((sample) => normalizedLabel(truthKey(sample))))].sort();
    const recallByClass = Object.fromEntries(truthClasses.map((truthClass) => {
        const members = knownTruth.filter((sample) => normalizedLabel(truthKey(sample)) === truthClass);
        const hits = members.filter((sample) => normalizedLabel(predictionKey(sample)) === truthClass).length;
        return [truthClass, {
            correct: hits,
            denominator: members.length,
            recallPercent: roundRate(ratio(hits, members.length)),
        }];
    }));

    return {
        caseCount: cases.length,
        knownTruthCount: knownTruth.length,
        truthAbstentionCount: cases.length - knownTruth.length,
        predictionCount: predictions.length,
        predictionAbstentionCount: knownTruth.length - predictions.length,
        correctCount: correct.length,
        coveragePercent: roundRate(ratio(predictions.length, knownTruth.length)),
        accuracyPercent: roundRate(ratio(correct.length, knownTruth.length)),
        conditionalAccuracyPercent: roundRate(ratio(correct.length, predictions.length)),
        recallByClass,
        confusion: confusionMatrix(cases, truthKey, predictionKey, truthAbstains),
    };
};

const emitterMetrics = (cases) => classificationMetrics(
    cases,
    (sample) => sample.truth?.acousticEmitter,
    (sample) => sample.prediction?.acousticEmitter,
    isEmitterAbstention,
);

const coarseMetrics = (cases) => classificationMetrics(
    cases,
    (sample) => coarseSourceClass(sample.truth?.acousticEmitter),
    (sample) => coarseSourceClass(sample.prediction?.acousticEmitter),
    (value) => value === ABSTAIN,
);

const originMetrics = (cases) => classificationMetrics(
    cases,
    (sample) => sample.truth?.contentOrigin,
    (sample) => sample.prediction?.contentOrigin,
    isOriginAbstention,
);

const metricsForCases = (cases) => ({
    strictAcousticEmitter: emitterMetrics(cases),
    coarseSource: coarseMetrics(cases),
    contentOrigin: originMetrics(cases),
});

const groupCases = (cases, keyForCase) => {
    const groups = {};
    for (const sample of cases) {
        const key = keyForCase(sample) || 'unknown';
        groups[key] ||= [];
        groups[key].push(sample);
    }
    return Object.fromEntries(Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)));
};

const labelDistribution = (cases, keyForCase, abstains) => {
    const counts = {};
    for (const sample of cases) {
        const raw = normalizedLabel(keyForCase(sample));
        const label = abstains(raw) ? ABSTAIN : raw;
        counts[label] = (counts[label] || 0) + 1;
    }
    return Object.fromEntries(Object.entries(counts).sort(([left], [right]) => left.localeCompare(right)));
};

export const evaluateSourcePredictions = (cases) => {
    if (!Array.isArray(cases) || !cases.length) {
        throw new Error('Source evaluation requires at least one labelled case');
    }
    const byConfidence = groupCases(cases, (sample) => normalizedLabel(sample.labelConfidence));
    const byDuration = groupCases(cases, (sample) => durationBand(sample.durationSeconds));

    return {
        schemaVersion: 'source-evaluation-v1',
        caseCount: cases.length,
        classBalance: {
            truthAcousticEmitter: labelDistribution(
                cases,
                (sample) => sample.truth?.acousticEmitter,
                isEmitterAbstention,
            ),
            predictedAcousticEmitter: labelDistribution(
                cases,
                (sample) => sample.prediction?.acousticEmitter,
                isEmitterAbstention,
            ),
            truthContentOrigin: labelDistribution(
                cases,
                (sample) => sample.truth?.contentOrigin,
                isOriginAbstention,
            ),
            predictedContentOrigin: labelDistribution(
                cases,
                (sample) => sample.prediction?.contentOrigin,
                isOriginAbstention,
            ),
        },
        metrics: metricsForCases(cases),
        slices: {
            byLabelConfidence: Object.fromEntries(
                Object.entries(byConfidence).map(([key, samples]) => [key, metricsForCases(samples)]),
            ),
            byDuration: Object.fromEntries(
                Object.entries(byDuration).map(([key, samples]) => [key, metricsForCases(samples)]),
            ),
        },
    };
};

export const sourceEvaluationInternals = {
    ABSTAIN,
    classificationMetrics,
    isEmitterAbstention,
    isOriginAbstention,
};
