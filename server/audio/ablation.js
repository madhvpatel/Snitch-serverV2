export const ABLATION_ARMS = Object.freeze([
    'acr_only',
    'lightweight',
    'advanced',
]);

const ratio = (numerator, denominator) => denominator ? numerator / denominator : null;
const percentile = (values, p) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor((sorted.length - 1) * p)];
};

const isPrediction = (result) => Boolean(result?.identityCandidateId) && result?.abstained !== true;
const isCorrect = (sample, result) => (
    isPrediction(result)
    && Boolean(sample.identityTruthId)
    && result.identityCandidateId === sample.identityTruthId
);

const calibrationMetrics = (pairs) => {
    const calibrated = pairs.filter(({ result }) => Number.isFinite(result?.calibratedProbability));
    if (!calibrated.length) {
        return { status: 'not_validated', count: 0, brierScore: null, expectedCalibrationError: null };
    }
    const brierScore = calibrated.reduce((sum, { sample, result }) => (
        sum + ((result.calibratedProbability - (isCorrect(sample, result) ? 1 : 0)) ** 2)
    ), 0) / calibrated.length;
    const bins = Array.from({ length: 10 }, () => []);
    for (const pair of calibrated) {
        bins[Math.min(9, Math.floor(pair.result.calibratedProbability * 10))].push(pair);
    }
    const expectedCalibrationError = bins.reduce((sum, bin) => {
        if (!bin.length) return sum;
        const confidence = bin.reduce((value, pair) => value + pair.result.calibratedProbability, 0) / bin.length;
        const accuracy = bin.filter(({ sample, result }) => isCorrect(sample, result)).length / bin.length;
        return sum + (bin.length / calibrated.length) * Math.abs(accuracy - confidence);
    }, 0);
    return {
        status: 'computed_from_supplied_labelled_probabilities',
        count: calibrated.length,
        brierScore,
        expectedCalibrationError,
    };
};

const sourceConfusion = (pairs, axis) => {
    const matrix = {};
    for (const { sample, result } of pairs) {
        const truth = sample.sourceTruth?.[axis] || 'unlabelled';
        const predicted = result?.sourcePrediction?.[axis] || 'abstain';
        matrix[truth] ||= {};
        matrix[truth][predicted] = (matrix[truth][predicted] || 0) + 1;
    }
    return matrix;
};

export const evaluateAblation = (fixture, {
    falsePositiveCost = 10,
    falseNegativeCost = 1,
} = {}) => {
    if (!fixture?.approved || fixture.containsRealEvidence !== false) {
        throw new Error('Ablation requires an approved fixture explicitly marked containsRealEvidence=false');
    }
    if (!Array.isArray(fixture.samples) || !fixture.samples.length) {
        throw new Error('Ablation fixture must contain labelled samples');
    }

    const arms = {};
    for (const arm of ABLATION_ARMS) {
        const pairs = fixture.samples.map((sample) => ({ sample, result: sample.arms?.[arm] || { abstained: true } }));
        const predicted = pairs.filter(({ result }) => isPrediction(result));
        const truePositive = pairs.filter(({ sample, result }) => isCorrect(sample, result)).length;
        const falsePositive = predicted.length - truePositive;
        const falseNegative = pairs.filter(({ sample, result }) => (
            Boolean(sample.identityTruthId) && !isCorrect(sample, result)
        )).length;
        const truthPositive = pairs.filter(({ sample }) => Boolean(sample.identityTruthId)).length;
        const latencies = pairs.map(({ result }) => Number(result.latencyMs || 0));
        const providerCostMicrousd = pairs.reduce((sum, { result }) => sum + Number(result.providerCostMicrousd || 0), 0);
        const storageBytes = pairs.reduce((sum, { result }) => sum + Number(result.storageBytes || 0), 0);
        const corrections = pairs.filter(({ sample, result }) => (
            sample.sourceTruth?.acousticEmitter
            && result.sourcePrediction?.acousticEmitter
            && sample.sourceTruth.acousticEmitter !== result.sourcePrediction.acousticEmitter
        )).length;

        arms[arm] = {
            sampleCount: pairs.length,
            truePositive,
            falsePositive,
            falseNegative,
            precision: ratio(truePositive, truePositive + falsePositive),
            recall: ratio(truePositive, truthPositive),
            coverage: ratio(predicted.length, pairs.length),
            abstentionRate: ratio(pairs.length - predicted.length, pairs.length),
            weightedErrorCost: (falsePositive * falsePositiveCost) + (falseNegative * falseNegativeCost),
            identityOutcomeConfusion: {
                correct: truePositive,
                wrong: falsePositive,
                abstain: pairs.length - predicted.length,
            },
            calibration: calibrationMetrics(pairs),
            latencyMs: {
                p50: percentile(latencies, 0.5),
                p95: percentile(latencies, 0.95),
                max: Math.max(...latencies),
            },
            providerCostMicrousd,
            storageBytes,
            providerCostPerCorrectMicrousd: truePositive ? providerCostMicrousd / truePositive : null,
            storageBytesPerCorrect: truePositive ? storageBytes / truePositive : null,
            analystCorrectionCount: corrections,
            analystCorrectionRate: ratio(corrections, pairs.length),
            acousticEmitterConfusion: sourceConfusion(pairs, 'acousticEmitter'),
            contentOriginConfusion: sourceConfusion(pairs, 'contentOrigin'),
        };
    }

    const incremental = {};
    const comparisons = [
        ['lightweight', 'acr_only'],
        ['advanced', 'lightweight'],
        ['advanced', 'acr_only'],
    ];
    for (const [next, previous] of comparisons) {
        const rescues = fixture.samples.filter((sample) => (
            isCorrect(sample, sample.arms?.[next])
            && !isCorrect(sample, sample.arms?.[previous])
        )).length;
        const incrementalCost = arms[next].providerCostMicrousd - arms[previous].providerCostMicrousd;
        const incrementalStorage = arms[next].storageBytes - arms[previous].storageBytes;
        incremental[`${next}_vs_${previous}`] = {
            correctRescues: rescues,
            incrementalProviderCostMicrousd: incrementalCost,
            incrementalStorageBytes: incrementalStorage,
            providerCostPerIncrementalCorrectRescueMicrousd: rescues ? incrementalCost / rescues : null,
            storagePerIncrementalCorrectRescueBytes: rescues ? incrementalStorage / rescues : null,
        };
    }

    return {
        schemaVersion: 'audio-ablation-result-v1',
        fixtureId: fixture.fixtureId,
        labelStatus: 'fixture_labels_only',
        arms,
        incremental,
    };
};
