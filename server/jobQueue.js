// Durable pipeline queue (pg-boss on the same Neon Postgres, own schema).
//
// Replaces the in-memory setTimeout(0) + Set "queue": jobs live in Postgres,
// survive restarts, retry with backoff, and dead-letter after exhausting
// retries. The Phase 1 → Phase 2 chain is enqueued durably instead of the old
// in-process .then() (which a restart silently dropped).
//
// PIPELINE_MODE:
//   'queue'  — durable pg-boss pipeline (default when a runtime DB URL is set)
//   'inline' — the legacy in-process behavior for JSON/dev compatibility only;
//              production boot guards reject it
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
import { getDatabaseUrl, getStoreDriver, query, withTransaction } from './db.js';
import { ensurePipelineIntentPg, readPilotData } from './repositories/pilotPgRepository.js';
import crypto from 'node:crypto';

export const QUEUE_QUICK_ID = 'quick-id';
export const QUEUE_ADVANCED = 'advanced-processing';
export const DLQ_QUICK_ID = 'quick-id-dlq';
export const DLQ_ADVANCED = 'advanced-processing-dlq';

// Mirrors index.js's AUTO_ADVANCED (same env var, same default) — parsed here
// too because index.js imports this module and a reverse import would cycle.
const AUTO_ADVANCED = String(process.env.AUTO_ADVANCED ?? 'false').toLowerCase() === 'true';
const AUTO_ADVANCED_POLICY_APPROVED = String(process.env.AUTO_ADVANCED_POLICY_APPROVED ?? 'false').toLowerCase() === 'true';

const RECONCILE_INTERVAL_MS = Number(process.env.RECONCILE_INTERVAL_MS || 5 * 60 * 1000);
// How long a submission may sit in a transient status before the reconciler
// treats it as stranded (crashed process, lost enqueue) and re-enqueues it.
const STALLED_AFTER_MS = {
    stored: 5 * 60 * 1000,        // finalized but quick-id never started
    identifying: 10 * 60 * 1000,  // crashed mid-quick-id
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
        heartbeatSeconds: 30,
    },
    // Advanced runs cost real money (Demucs/Groq) and minutes of wall clock —
    // fewer retries, slower backoff, generous expiration.
    [QUEUE_ADVANCED]: {
        retryLimit: envInt('ADVANCED_RETRY_LIMIT', 2),
        retryDelay: envInt('ADVANCED_RETRY_DELAY_S', 120),
        retryBackoff: true,
        expireInSeconds: 30 * 60,
        heartbeatSeconds: 90,
    },
};

export const pipelineMode = () => {
    const explicit = (process.env.PIPELINE_MODE || '').toLowerCase();
    if (explicit === 'queue' || explicit === 'inline') return explicit;
    return getDatabaseUrl() ? 'queue' : 'inline';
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
        const serviceRole = String(process.env.SNITCH_SERVICE_ROLE || 'api').toLowerCase();
        const queueConsumer = serviceRole === 'worker'
            || (process.env.NODE_ENV !== 'production' && String(process.env.PIPELINE_WORKER || 'embedded').toLowerCase() !== 'off');
        const instance = new PgBoss({
            connectionString: getDatabaseUrl(),
            schema: process.env.PGBOSS_SCHEMA || 'pgboss',
            max: 3,
            // The API is a producer only. Scheduling, expiry/heartbeat
            // supervision and maintenance have one owner: the worker deploy.
            supervise: queueConsumer,
            schedule: queueConsumer,
            migrate: process.env.NODE_ENV !== 'production'
                && String(process.env.PGBOSS_MIGRATE || 'true').toLowerCase() !== 'false',
        });
        // Without a listener, a pg-boss 'error' event (e.g. a dropped
        // connection during maintenance) would crash the process.
        instance.on('error', (error) => console.error('[pipeline] pg-boss error:', error.message));
        await instance.start();
        const createQueuesAtRuntime = process.env.NODE_ENV !== 'production'
            && String(process.env.PGBOSS_CREATE_QUEUES || 'true').toLowerCase() !== 'false';
        if (createQueuesAtRuntime) {
            await instance.createQueue(DLQ_QUICK_ID, { policy: 'standard' });
            await instance.createQueue(DLQ_ADVANCED, { policy: 'standard' });
            await instance.createQueue(QUEUE_QUICK_ID, { policy: 'stately', deadLetter: DLQ_QUICK_ID });
            await instance.createQueue(QUEUE_ADVANCED, { policy: 'stately', deadLetter: DLQ_ADVANCED });
        }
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

const normalizePayload = (queue, input) => {
    if (typeof input === 'object' && input?.submissionId) return input;
    const stage = queue === QUEUE_QUICK_ID ? 'quick_id' : 'advanced';
    return {
        schemaVersion: 1,
        submissionId: input,
        stage,
        stageVersion: 1,
        runId: null,
        inputSha256: null,
        idempotencyKey: `${input}:${stage}:v1`,
    };
};

const enqueue = async (queue, input) => {
    const instance = await ensureBoss();
    const payload = normalizePayload(queue, input);
    const jobId = await instance.send(queue, payload, {
        singletonKey: payload.idempotencyKey || `${payload.submissionId}:${payload.stage}:v${payload.stageVersion || 1}`,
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

const queueForStage = (stage) => stage === 'quick_id' ? QUEUE_QUICK_ID : QUEUE_ADVANCED;

export const publishPendingOutboxOnce = async ({ limit = 25 } = {}) => {
    if (getStoreDriver() !== 'pg' || pipelineMode() !== 'queue') return { claimed: 0, published: 0, failed: 0 };
    const claimed = await withTransaction(async (client) => {
        const result = await client.query(
            `SELECT * FROM pipeline_outbox
             WHERE (status = 'pending' AND available_at <= now())
                OR (status = 'publishing' AND locked_at < now() - interval '5 minutes')
             ORDER BY id
             LIMIT $1
             FOR UPDATE SKIP LOCKED`,
            [limit],
        );
        if (result.rows.length) {
            await client.query(
                `UPDATE pipeline_outbox
                 SET status = 'publishing', locked_at = now(), attempt_count = attempt_count + 1, updated_at = now()
                 WHERE id = ANY($1::bigint[])`,
                [result.rows.map((row) => row.id)],
            );
        }
        return result.rows;
    });
    let published = 0;
    let failed = 0;
    for (const row of claimed) {
        try {
            const payload = typeof row.payload === 'string' ? JSON.parse(row.payload) : row.payload;
            const queueJobId = await enqueue(queueForStage(row.stage), payload);
            await withTransaction(async (client) => {
                await client.query(
                    `UPDATE pipeline_outbox SET status = 'published', published_at = now(), locked_at = NULL,
                        last_error = NULL, updated_at = now() WHERE id = $1`,
                    [row.id],
                );
                await client.query(
                    `UPDATE processing_jobs SET queue_job_id = coalesce($2, queue_job_id),
                        status = CASE WHEN status = 'done' THEN status ELSE 'queued' END,
                        updated_at = now()
                     WHERE id = $1`,
                    [row.processing_job_id, queueJobId],
                );
            });
            published += 1;
        } catch (error) {
            failed += 1;
            noteEnqueueFailure();
            const delaySeconds = Math.min(300, 5 * (2 ** Math.min(Number(row.attempt_count || 0), 6)));
            await query(
                `UPDATE pipeline_outbox SET status = 'pending', locked_at = NULL,
                    available_at = now() + ($2 * interval '1 second'), last_error = $3, updated_at = now()
                 WHERE id = $1`,
                [row.id, delaySeconds, String(error.message || error).slice(0, 1000)],
            ).catch(() => {});
        }
    }
    return { claimed: claimed.length, published, failed };
};

export const publishPendingOutboxSoon = () => {
    if (getStoreDriver() !== 'pg') return;
    setTimeout(() => publishPendingOutboxOnce().catch((error) => {
        noteEnqueueFailure();
        console.error('[pipeline] outbox publish failed:', error.message);
    }), 0);
};

// ─── Reconciler ───
// Replaces "manually POST /api/admin/v2/process-advanced/batch after a crash":
// any submission stuck in a transient status past its threshold is re-enqueued.
// Safe to run as often as desired — the stately policy dedupes.
export const runReconcilerOnce = async () => {
    await publishPendingOutboxOnce();
    const data = getStoreDriver() === 'pg'
        ? await readPilotData({ reconcileStatuses: Object.keys(STALLED_AFTER_MS), limit: 250 })
        : await readPlatformData();
    const submissions = data.production?.submissions || [];
    const now = Date.now();
    const requeued = { quick_id: 0, advanced: 0 };

    for (const submission of submissions) {
        const stalledMs = STALLED_AFTER_MS[submission.status];
        if (!stalledMs) continue;
        const age = now - Date.parse(submission.updated_at || submission.created_at || 0);
        if (!(age > stalledMs)) continue;

        if (submission.status === 'stored' || submission.status === 'identifying') {
            if (getStoreDriver() === 'pg') {
                await ensurePipelineIntentPg({ submissionId: submission.id, stage: 'quick_id', forceNewVersion: false, requeue: true });
            } else {
                await enqueueQuickId(submission.id);
            }
            requeued.quick_id += 1;
        } else if (
            submission.status === 'processing'
            || (submission.status === 'needs_advanced' && AUTO_ADVANCED && AUTO_ADVANCED_POLICY_APPROVED)
        ) {
            // Recover an already-authorized in-progress run regardless of the
            // current feature flag. New automatic escalation requires both
            // explicit flags and never targets a successfully identified row.
            if (getStoreDriver() === 'pg') {
                await ensurePipelineIntentPg({ submissionId: submission.id, stage: 'advanced', forceNewVersion: false, requeue: true });
            } else {
                await enqueueAdvanced(submission.id);
            }
            requeued.advanced += 1;
        }
    }

    status.lastReconcile = {
        at: new Date().toISOString(),
        scanned: submissions.length,
        requeued,
    };
    if (getStoreDriver() === 'pg' && (requeued.quick_id || requeued.advanced)) {
        await publishPendingOutboxOnce();
    }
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
        await runQuickIdJob(job.data.submissionId, job.data);
    });
    await instance.work(QUEUE_ADVANCED, async ([job]) => {
        await runAdvancedJob(job.data.submissionId, job.data);
    });

    // Recover anything stranded by the previous process death, then sweep on
    // an interval. unref() so the timer never blocks a clean shutdown.
    await runReconcilerOnce().catch((error) => console.error('[pipeline] reconciler failed:', error.message));
    const timer = setInterval(() => {
        runReconcilerOnce().catch((error) => console.error('[pipeline] reconciler failed:', error.message));
    }, RECONCILE_INTERVAL_MS);
    timer.unref();

    const instanceId = process.env.WORKER_INSTANCE_ID || `worker-${process.pid}`;
    const bootId = crypto.randomUUID();
    const heartbeat = () => query(
        `INSERT INTO service_heartbeats (service_name, instance_id, boot_id, release_sha, metadata, last_seen_at)
         VALUES ('pipeline-worker',$1,$2,$3,$4::jsonb,now())
         ON CONFLICT (service_name, instance_id) DO UPDATE SET
            boot_id = EXCLUDED.boot_id, release_sha = EXCLUDED.release_sha,
            metadata = EXCLUDED.metadata, last_seen_at = now()`,
        [instanceId, bootId, process.env.RELEASE_SHA || null, JSON.stringify({ pid: process.pid })],
    );
    if (getStoreDriver() === 'pg') {
        await heartbeat();
        const heartbeatTimer = setInterval(() => heartbeat().catch((error) => console.error('[pipeline] worker heartbeat failed:', error.message)), 30000);
        heartbeatTimer.unref();
    }

    status.workerStarted = true;
    console.log(`[pipeline] worker consuming '${QUEUE_QUICK_ID}' + '${QUEUE_ADVANCED}' (reconciler every ${Math.round(RECONCILE_INTERVAL_MS / 1000)}s)`);
    return instance;
};

export const getPipelineStatus = async () => {
    let durable = null;
    if (getStoreDriver() === 'pg') {
        const result = await query(`
            SELECT
              (SELECT max(last_seen_at) FROM service_heartbeats WHERE service_name = 'pipeline-worker') AS worker_last_seen_at,
              (SELECT count(*)::int FROM pipeline_outbox WHERE status IN ('pending','publishing')) AS pending_outbox,
              (SELECT count(*)::int FROM processing_jobs WHERE status = 'running' AND heartbeat_at < now() - interval '3 minutes') AS stale_runs,
              (SELECT count(*)::int FROM processing_jobs WHERE status = 'failed') AS failed_runs
        `).catch(() => ({ rows: [] }));
        const row = result.rows[0] || {};
        durable = {
            worker_last_seen_at: row.worker_last_seen_at || null,
            worker_heartbeat_age_seconds: row.worker_last_seen_at
                ? Math.max(0, Math.round((Date.now() - new Date(row.worker_last_seen_at).getTime()) / 1000))
                : null,
            pending_outbox: Number(row.pending_outbox || 0),
            stale_runs: Number(row.stale_runs || 0),
            failed_runs: Number(row.failed_runs || 0),
        };
    }
    const base = { mode: pipelineMode(), ...status, durable };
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
