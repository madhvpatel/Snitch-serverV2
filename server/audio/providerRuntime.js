import crypto from 'node:crypto';

export const PROVIDER_ERROR_CLASS = Object.freeze({
    TIMEOUT: 'timeout',
    AUTHENTICATION: 'authentication',
    RATE_LIMIT: 'rate_limit',
    INVALID_REQUEST: 'invalid_request',
    INVALID_RESPONSE: 'invalid_response',
    NOT_RECOGNIZED: 'not_recognized',
    UNAVAILABLE: 'provider_unavailable',
    NETWORK: 'network',
    BUDGET_EXHAUSTED: 'budget_exhausted',
    CIRCUIT_OPEN: 'circuit_open',
    UNKNOWN: 'unknown',
});

export class ProviderCallError extends Error {
    constructor(message, {
        errorClass = PROVIDER_ERROR_CLASS.UNKNOWN,
        transient = false,
        statusCode = null,
        providerCode = null,
        cause = null,
    } = {}) {
        super(message, cause ? { cause } : undefined);
        this.name = 'ProviderCallError';
        this.errorClass = errorClass;
        this.transient = transient;
        this.statusCode = statusCode;
        this.providerCode = providerCode;
    }
}

export const classifyProviderError = (error) => {
    if (error instanceof ProviderCallError) return error;
    const statusCode = Number(error?.statusCode || error?.status || error?.response?.status || 0) || null;
    const code = String(error?.code || '').toUpperCase();
    const message = String(error?.message || 'Provider call failed');

    if (error?.name === 'AbortError' || code === 'ABORT_ERR' || /timed? ?out|timeout/i.test(message)) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.TIMEOUT,
            transient: true,
            statusCode,
            cause: error,
        });
    }
    if (statusCode === 401 || statusCode === 403) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.AUTHENTICATION,
            transient: false,
            statusCode,
            cause: error,
        });
    }
    if (statusCode === 429) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.RATE_LIMIT,
            transient: true,
            statusCode,
            cause: error,
        });
    }
    if (statusCode && statusCode >= 500) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.UNAVAILABLE,
            transient: true,
            statusCode,
            cause: error,
        });
    }
    if (statusCode && statusCode >= 400) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.INVALID_REQUEST,
            transient: false,
            statusCode,
            cause: error,
        });
    }
    if (['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) {
        return new ProviderCallError(message, {
            errorClass: PROVIDER_ERROR_CLASS.NETWORK,
            transient: true,
            statusCode,
            cause: error,
        });
    }
    return new ProviderCallError(message, {
        errorClass: PROVIDER_ERROR_CLASS.UNKNOWN,
        transient: false,
        statusCode,
        cause: error,
    });
};

const wait = (ms) => new Promise((resolve) => {
    setTimeout(resolve, ms);
});

const memoryUsage = new Map();
const pendingUsage = new Map();
const circuits = new Map();

// Submission limits are stage-local: a quick identity attempt must not consume
// the lightweight or advanced allowance for the same capture. The provider's
// daily limit intentionally remains shared across every stage.
const usageKey = ({ provider, stage, submissionId, day }) => (
    `${provider}:${stage || '-'}:${submissionId || '-'}:${day}`
);
const dailyKey = ({ provider, day }) => `${provider}:*:${day}`;

const getMemoryUsage = ({ provider, stage, submissionId, day }) => {
    const submission = memoryUsage.get(usageKey({ provider, stage, submissionId, day })) || { calls: 0, costMicrousd: 0 };
    const daily = memoryUsage.get(dailyKey({ provider, day })) || { calls: 0, costMicrousd: 0 };
    return { submission, daily };
};

const getPendingUsage = ({ provider, stage, submissionId, day }) => {
    const submission = pendingUsage.get(usageKey({ provider, stage, submissionId, day }))
        || { calls: 0, costMicrousd: 0 };
    const daily = pendingUsage.get(dailyKey({ provider, day })) || { calls: 0, costMicrousd: 0 };
    return { submission, daily };
};

const addMemoryUsage = ({ provider, stage, submissionId, day, costMicrousd }) => {
    for (const key of [usageKey({ provider, stage, submissionId, day }), dailyKey({ provider, day })]) {
        const previous = memoryUsage.get(key) || { calls: 0, costMicrousd: 0 };
        memoryUsage.set(key, {
            calls: previous.calls + 1,
            costMicrousd: previous.costMicrousd + Number(costMicrousd || 0),
        });
    }
};

const adjustPendingUsage = ({ provider, stage, submissionId, day, costMicrousd, direction }) => {
    for (const key of [usageKey({ provider, stage, submissionId, day }), dailyKey({ provider, day })]) {
        const previous = pendingUsage.get(key) || { calls: 0, costMicrousd: 0 };
        const next = {
            calls: Math.max(0, previous.calls + direction),
            costMicrousd: Math.max(
                0,
                previous.costMicrousd + (direction * Number(costMicrousd || 0)),
            ),
        };
        if (next.calls === 0 && next.costMicrousd === 0) pendingUsage.delete(key);
        else pendingUsage.set(key, next);
    }
};

const assertBudget = ({ usage, budget, estimatedCostMicrousd }) => {
    const estimated = Number(estimatedCostMicrousd || 0);
    if (Number.isFinite(budget.maxCallsPerSubmission) && usage.submission.calls >= budget.maxCallsPerSubmission) {
        throw new ProviderCallError('Per-submission provider call budget exhausted', {
            errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
            transient: false,
        });
    }
    if (Number.isFinite(budget.maxCallsPerDay) && usage.daily.calls >= budget.maxCallsPerDay) {
        throw new ProviderCallError('Daily provider call budget exhausted', {
            errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
            transient: false,
        });
    }
    if (
        Number.isFinite(budget.maxCostMicrousdPerSubmission)
        && usage.submission.costMicrousd + estimated > budget.maxCostMicrousdPerSubmission
    ) {
        throw new ProviderCallError('Per-submission provider spend budget exhausted', {
            errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
            transient: false,
        });
    }
    if (
        Number.isFinite(budget.maxCostMicrousdPerDay)
        && usage.daily.costMicrousd + estimated > budget.maxCostMicrousdPerDay
    ) {
        throw new ProviderCallError('Daily provider spend budget exhausted', {
            errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
            transient: false,
        });
    }
};

const defaultBudget = Object.freeze({
    maxCallsPerSubmission: 1,
    maxCallsPerDay: 100,
    maxCostMicrousdPerSubmission: 1_000_000,
    maxCostMicrousdPerDay: 10_000_000,
});

export const executeProviderCall = async ({
    provider,
    operation,
    modelRevision = null,
    stage,
    stageVersion,
    runId = null,
    submissionId = null,
    reportId = null,
    inputAssetId = null,
    inputSha256 = null,
    inputBytes = null,
    windowStartMs = null,
    windowEndMs = null,
    passLabel = null,
    dspRankingScore = null,
    estimatedCostMicrousd = 0,
    currency = 'USD',
    timeoutMs = 15_000,
    retryLimit = 1,
    retryBaseMs = 150,
    budget = defaultBudget,
    readUsage = null,
    recordStart = async () => {},
    recordFinish = async () => {},
    circuitFailureThreshold = 3,
    circuitOpenMs = 60_000,
    call,
}) => {
    const circuitKey = `${provider}:${operation}`;
    const attemptIds = [];
    const recordPolicyRejection = async ({ outcome, errorClass, message, attemptIndex = 1 }) => {
        const id = crypto.randomUUID();
        const startedAt = new Date().toISOString();
        const common = {
            id,
            runId,
            submissionId,
            reportId,
            stage,
            stageVersion,
            provider,
            operation,
            modelRevision,
            inputAssetId,
            inputSha256,
            inputBytes,
            windowStartMs,
            windowEndMs,
            passLabel,
            attemptIndex,
            dspRankingScore,
            estimatedCostMicrousd: 0,
            currency,
            startedAt,
        };
        await recordStart(common);
        await recordFinish({
            ...common,
            finishedAt: startedAt,
            outcome,
            errorClass,
        });
        const error = new ProviderCallError(message, {
            errorClass,
            transient: errorClass === PROVIDER_ERROR_CLASS.CIRCUIT_OPEN,
        });
        error.providerAttemptIds = [...attemptIds, id];
        return error;
    };
    const now = Date.now();
    const circuit = circuits.get(circuitKey) || { failures: 0, openUntil: 0 };
    if (circuit.openUntil > now) {
        throw await recordPolicyRejection({
            outcome: 'circuit_open',
            errorClass: PROVIDER_ERROR_CLASS.CIRCUIT_OPEN,
            message: 'Provider circuit is open',
        });
    }

    let lastError = null;
    for (let attemptIndex = 0; attemptIndex <= retryLimit; attemptIndex += 1) {
        const day = new Date().toISOString().slice(0, 10);
        const persistedUsage = readUsage
            ? await readUsage({ provider, stage, submissionId, day })
            : getMemoryUsage({ provider, stage, submissionId, day });
        const reservations = readUsage
            ? getPendingUsage({ provider, stage, submissionId, day })
            : { submission: { calls: 0, costMicrousd: 0 }, daily: { calls: 0, costMicrousd: 0 } };
        const usage = readUsage ? {
            submission: {
                calls: persistedUsage.submission.calls + reservations.submission.calls,
                costMicrousd: persistedUsage.submission.costMicrousd
                    + reservations.submission.costMicrousd,
            },
            daily: {
                calls: persistedUsage.daily.calls + reservations.daily.calls,
                costMicrousd: persistedUsage.daily.costMicrousd + reservations.daily.costMicrousd,
            },
        } : persistedUsage;
        try {
            assertBudget({ usage, budget: { ...defaultBudget, ...budget }, estimatedCostMicrousd });
        } catch (error) {
            throw await recordPolicyRejection({
                outcome: 'budget_blocked',
                errorClass: PROVIDER_ERROR_CLASS.BUDGET_EXHAUSTED,
                message: error.message,
                attemptIndex: attemptIndex + 1,
            });
        }
        // Reserve before the first await after the budget check. This closes
        // same-worker races between concurrent captures; PostgreSQL remains the
        // durable usage source across restarts.
        if (readUsage) {
            adjustPendingUsage({
                provider,
                stage,
                submissionId,
                day,
                costMicrousd: estimatedCostMicrousd,
                direction: 1,
            });
        } else {
            addMemoryUsage({ provider, stage, submissionId, day, costMicrousd: estimatedCostMicrousd });
        }

        const attemptId = crypto.randomUUID();
        attemptIds.push(attemptId);
        const startedAt = new Date();
        const common = {
            id: attemptId,
            runId,
            submissionId,
            reportId,
            stage,
            stageVersion,
            provider,
            operation,
            modelRevision,
            inputAssetId,
            inputSha256,
            inputBytes,
            windowStartMs,
            windowEndMs,
            passLabel,
            attemptIndex: attemptIndex + 1,
            dspRankingScore,
            estimatedCostMicrousd,
            currency,
            startedAt: startedAt.toISOString(),
        };
        try {
            await recordStart(common);
        } finally {
            if (readUsage) {
                adjustPendingUsage({
                    provider,
                    stage,
                    submissionId,
                    day,
                    costMicrousd: estimatedCostMicrousd,
                    direction: -1,
                });
            }
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(new Error(`Provider timeout after ${timeoutMs}ms`)), timeoutMs);
        try {
            const result = await Promise.race([
                Promise.resolve(call({ signal: controller.signal, attemptIndex: attemptIndex + 1 })),
                new Promise((_, reject) => {
                    controller.signal.addEventListener('abort', () => reject(new ProviderCallError(
                        `Provider timeout after ${timeoutMs}ms`,
                        { errorClass: PROVIDER_ERROR_CLASS.TIMEOUT, transient: true },
                    )), { once: true });
                }),
            ]);
            clearTimeout(timer);
            circuits.set(circuitKey, { failures: 0, openUntil: 0 });
            await recordFinish({
                ...common,
                finishedAt: new Date().toISOString(),
                outcome: result?.ok === false ? 'no_match' : 'succeeded',
                providerScore: result?.data?.matchScore ?? result?.providerScore ?? null,
                providerScoreScale: provider === 'acrcloud' ? '0-100' : null,
                outputBytes: result?.outputBytes ?? (result?.stems
                    ? Object.values(result.stems).reduce(
                        (sum, artifact) => sum + Number(artifact?.buffer?.length || 0),
                        0,
                    )
                    : null),
                resolvedModelRevision: result?.model || modelRevision,
                billedCostMicrousd: result?.billedCostMicrousd ?? null,
            });
            return { result, attemptIds };
        } catch (rawError) {
            clearTimeout(timer);
            const error = classifyProviderError(rawError);
            lastError = error;
            const currentCircuit = circuits.get(circuitKey) || { failures: 0, openUntil: 0 };
            const nextFailures = currentCircuit.failures + 1;
            const openUntil = error.transient && nextFailures >= circuitFailureThreshold
                ? Date.now() + circuitOpenMs
                : 0;
            circuits.set(circuitKey, { failures: nextFailures, openUntil });
            await recordFinish({
                ...common,
                finishedAt: new Date().toISOString(),
                outcome: 'failed',
                errorClass: error.errorClass,
                statusCode: error.statusCode,
                providerCode: error.providerCode,
            });
            if (!error.transient || attemptIndex >= retryLimit || openUntil) throw error;
            await wait(retryBaseMs * (2 ** attemptIndex));
        }
    }
    throw lastError;
};

export const providerRuntimeInternals = {
    reset() {
        memoryUsage.clear();
        pendingUsage.clear();
        circuits.clear();
    },
    getMemoryUsage,
    assertBudget,
    circuits,
};
