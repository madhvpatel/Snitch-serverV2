// Durable pipeline queue (pg-boss on the same Neon Postgres, own schema).
//
// Replaces the in-memory setTimeout(0) + Set "queue": jobs live in Postgres,
// survive restarts, retry with backoff, and dead-letter after exhausting
// retries. The Phase 1 → Phase 2 chain is enqueued durably instead of the old
// in-process .then() (which a restart silently dropped).
//
// PIPELINE_MODE:
//   'queue'  — durable pg-boss pipeline (default when DATABASE_URL is set)
//   'inline' — the legacy in-process behavior (default without DATABASE_URL;
//              also the rollback flag: flipping back requires no data work)
//
// PIPELINE_WORKER (only meaningful in queue mode):
//   'embedded' — this process also consumes jobs (default: a single-service
//                deploy keeps working, now durably)
//   'off'      — this process only enqueues; a separate `node worker.js`
//                consumes. Set 'off' on the web service when the worker is
//                split out, so exactly one consumer role exists per env.
//
// Queue policy is 'stately' with singletonKey = submissionId: at most one
// queued + one active job per submission per queue — dedupes re-enqueues from
// the reconciler AND prevents cross-process double-processing of the same
// submission when web + worker both consume.

import { PgBoss } from 'pg-boss';
import { readPlatformData } from './platformStore.js';

export const QUEUE_QUICK_ID = 'quick-id';
export const QUEUE_ADVANCED = 'advanced-processing';
export const DLQ_QUICK_ID = 'quick-id-dlq';
export const DLQ_ADVANCED = 'advanced-processing-dlq';

// Mirrors index.js's AUTO_ADVANCED (same env var, same default) — parsed here
// too because index.js imports this module and a reverse import would cycle.
const AUTO_ADVANCED = String(process.env.AUTO_ADVANCED ?? 'true').toLowerCase() !== 'false';

const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS || 5 * 60 * 1000);
// How long a submission may sit in a transient status before the reconciler
// treats it as stranded (crashed process, lost enqueue) and re-enqueues it.
const STALLED_AFTER_MS = {
    stored: 5 * 60 * 1000,        // finalized but quick-id never started
    identifying: 10 * 60 * 1000,  // crashed mid-quick-id
    identified: 10 * 60 * 1000,   // quick-id done but the advanced chain was lost
    needs_advanced: 10 * 60 * 1000,
    processing: 45 * 60 * 1000,   // crashed mid-advanced (Demucs runs are minutes)
};

// Env knobs exist for tests/incident tuning; the defaults are the policy.
const envInt = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
};
const RETRY_OPTIONS = {
    [QUEUE_QUICK_ID]: {
        retryLimit: envInt('QUICKID_RETRY_LIMIT', 3),
        retryDelay: envInt('QUICKID_RETRY_DELAY_S', 15),
        retryBackoff: true,
        expireInSeconds: 5 * 60,
    },
    // Advanced runs cost real money (Demucs/Groq) and minutes of wall clock —
    // fewer retries, slower backoff, generous expiration.
    [QUEUE_ADVANCED]: {
        retryLimit: envInt('ADVANCED_RETRY_LIMIT', 2),
        retryDelay: envInt('ADVANCED_RETRY_DELAY_S', 120),
        retryBackoff: true,
        expireInSeconds: 30 * 60,
    },
};

export const pipelineMode = () => {
    const explicit = (process.env.PIPELINE_MODE || '').toLowerCase();
    if (explicit === 'queue' || explicit === 'inline') return explicit;
    return process.env.DATABASE_URL ? 'queue' : 'inline';
};

let boss = null;
let bossStarting = null;
const status = {
    workerStarted: false,
    enqueued: 0,
    enqueueFailures: 0,
    lastReconcile: null,
};

const ensureBoss = async () => {
    if (boss) return boss;
    if (bossStarting) return bossStarting;
    bossStarting = (async () => {
        const instance = new PgBoss({
            connectionString: process.env.DATABASE_URL,
            schema: process.env.PGBOSS_SCHEMA || 'pgboss',
            max: 3,
        });
        // Without a listener, a pg-boss 'error' event (e.g. a dropped
        // connection during maintenance) would crash the process.
        instance.on('error', (error) => console.error('[pipeline] pg-boss error:', error.message));
        await instance.start();
        await instance.createQueue(DLQ_QUICK_ID, { policy: 'standard' });
        await instance.createQueue(DLQ_ADVANCED, { policy: 'standard' });
        await instance.createQueue(QUEUE_QUICK_ID, { policy: 'stately', deadLetter: DLQ_QUICK_ID });
        await instance.createQueue(QUEUE_ADVANCED, { policy: 'stately', deadLetter: DLQ_ADVANCED });
        boss = instance;
        return instance;
    })();
    try {
        return await bossStarting;
    } catch (error) {
        bossStarting = null; // allow a later retry instead of caching the failure
        throw error;
    }
};

const enqueue = async (queue, submissionId) => {
    const instance = await ensureBoss();
    const jobId = await instance.send(queue, { submissionId }, {
        singletonKey: submissionId,
        ...RETRY_OPTIONS[queue],
    });
    status.enqueued += 1;
    // jobId is null when the stately policy deduped against an existing
    // queued/active job for this submission — the desired behavior, not an error.
    return jobId;
};

export const enqueueQuickId = (submissionId) => enqueue(QUEUE_QUICK_ID, submissionId);
export const enqueueAdvanced = (submissionId) => enqueue(QUEUE_ADVANCED, submissionId);
export const noteEnqueueFailure = () => { status.enqueueFailures += 1; };

// ─── Reconciler ───
// Replaces "manually POST /api/admin/v2/process-advanced/batch after a crash":
// any submission stuck in a transient status past its threshold is re-enqueued.
// Safe to run as often as desired — the stately policy dedupes.
export const runReconcilerOnce = async () => {
    const data = await readPlatformData();
    const submissions = data.production?.submissions || [];
    const now = Date.now();
    const requeued = { quick_id: 0, advanced: 0 };

    for (const submission of submissions) {
        const stalledMs = STALLED_AFTER_MS[submission.status];
        if (!stalledMs) continue;
        const age = now - Date.parse(submission.updated_at || submission.created_at || 0);
        if (!(age > stalledMs)) continue;

        if (submission.status === 'stored' || submission.status === 'identifying') {
            await enqueueQuickId(submission.id);
            requeued.quick_id += 1;
        } else if (AUTO_ADVANCED) {
            // identified / needs_advanced / processing → the advanced pass
            // either never ran or died mid-run. Skipped when AUTO_ADVANCED=false:
            // that flag means Phase 2 is a deliberate manual/cost decision.
            await enqueueAdvanced(submission.id);
            requeued.advanced += 1;
        }
    }

    status.lastReconcile = {
        at: new Date().toISOString(),
        scanned: submissions.length,
        requeued,
    };
    if (requeued.quick_id || requeued.advanced) {
        console.log(`[pipeline] reconciler re-enqueued quick_id=${requeued.quick_id} advanced=${requeued.advanced}`);
    }
    return status.lastReconcile;
};

// ─── Worker ───
// Handlers are injected by the caller (index.js exports runQuickIdJob /
// runAdvancedJob) — the pipeline implementation lives there; importing it
// from here would be a cycle.
export const startPipelineWorker = async ({ runQuickIdJob, runAdvancedJob }) => {
    const instance = await ensureBoss();

    await instance.work(QUEUE_QUICK_ID, async ([job]) => {
        await runQuickIdJob(job.data.submissionId);
    });
    await instance.work(QUEUE_ADVANCED, async ([job]) => {
        await runAdvancedJob(job.data.submissionId);
    });

    // Recover anything stranded by the previous process death, then sweep on
    // an interval. unref() so the timer never blocks a clean shutdown.
    await runReconcilerOnce().catch((error) => console.error('[pipeline] reconciler failed:', error.message));
    const timer = setInterval(() => {
        runReconcilerOnce().catch((error) => console.error('[pipeline] reconciler failed:', error.message));
    }, RECONCILE_INTERVAL_MS);
    timer.unref();

    status.workerStarted = true;
    console.log(`[pipeline] worker consuming '${QUEUE_QUICK_ID}' + '${QUEUE_ADVANCED}' (reconciler every ${Math.round(RECONCILE_INTERVAL_MS / 1000)}s)`);
    return instance;
};

export const getPipelineStatus = async () => {
    const base = { mode: pipelineMode(), ...status };
    if (base.mode !== 'queue' || !boss) {
        return { ...base, queues: null };
    }
    try {
        const queues = await boss.getQueues([QUEUE_QUICK_ID, QUEUE_ADVANCED, DLQ_QUICK_ID, DLQ_ADVANCED]);
        return {
            ...base,
            queues: queues.map((q) => ({
                name: q.name,
                ready: q.readyCount,
                active: q.activeCount,
                deferred: q.deferredCount,
                failed_retained: q.failedCount,
                total: q.totalCount,
            })),
        };
    } catch (error) {
        return { ...base, queues: null, queueError: error.message };
    }
};

export const stopPipeline = async () => {
    if (boss) {
        await boss.stop({ graceful: true, timeout: 15000 }).catch(() => {});
        boss = null;
        bossStarting = null;
    }
};
