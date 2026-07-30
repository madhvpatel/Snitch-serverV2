// Live synthetic regression: replay the latest completed quick-id outbox
// payload and prove at-least-once delivery does not create or advance anything.

import assert from 'node:assert/strict';
import pg from 'pg';

import { publishPendingOutboxOnce, stopPipeline } from '../jobQueue.js';

const connectionString = process.env.API_DATABASE_URL || process.env.DATABASE_URL;
if (!connectionString) throw new Error('API_DATABASE_URL or DATABASE_URL is required');
if (String(process.env.SNITCH_STORE_DRIVER || '').toLowerCase() !== 'pg') {
    throw new Error('SNITCH_STORE_DRIVER=pg is required');
}

const client = new pg.Client({ connectionString });
await client.connect();

const snapshot = async (submissionId) => {
    const result = await client.query(
        `SELECT
            (SELECT count(*)::int FROM reports WHERE submission_id = $1) AS reports,
            (SELECT count(*)::int FROM assets
             WHERE coalesce(metadata->>'submission_id', metadata->>'submissionId') = $1) AS assets,
            (SELECT count(*)::int FROM structured_events
             WHERE aggregate_id = $1 AND event_type = 'pipeline_stage_completed') AS completions,
            (SELECT attempt_count::int FROM processing_jobs
             WHERE submission_id = $1 AND job_type = 'quick_id' ORDER BY stage_version DESC LIMIT 1) AS stage_attempts`,
        [submissionId],
    );
    return result.rows[0];
};

try {
    const latest = await client.query(
        `SELECT aggregate_id AS submission_id
         FROM structured_events
         WHERE event_type = 'pipeline_stage_completed' AND payload->>'stage' = 'quick_id'
         ORDER BY created_at DESC, id DESC LIMIT 1`,
    );
    const submissionId = latest.rows[0]?.submission_id;
    assert.ok(submissionId, 'a completed synthetic quick-id stage is required');
    const before = await snapshot(submissionId);

    const reset = await client.query(
        `UPDATE pipeline_outbox SET status = 'pending', available_at = now(), locked_at = NULL,
            published_at = NULL, updated_at = now()
         WHERE submission_id = $1 AND stage = 'quick_id'
         RETURNING id`,
        [submissionId],
    );
    assert.equal(reset.rowCount, 1, 'expected one quick-id outbox row');
    const published = await publishPendingOutboxOnce();
    assert.deepEqual(published, { claimed: 1, published: 1, failed: 0 });

    const queued = await client.query(
        `SELECT queue_job_id FROM processing_jobs
         WHERE submission_id = $1 AND job_type = 'quick_id' ORDER BY stage_version DESC LIMIT 1`,
        [submissionId],
    );
    const queueJobId = queued.rows[0]?.queue_job_id;
    assert.ok(queueJobId, 'duplicate delivery must receive a queue job id');

    let queueState = null;
    for (let attempt = 0; attempt < 40; attempt += 1) {
        const state = await client.query('SELECT state FROM pgboss.job WHERE id = $1', [queueJobId]);
        queueState = state.rows[0]?.state || null;
        if (['completed', 'failed', 'cancelled'].includes(queueState)) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
    }
    assert.equal(queueState, 'completed', 'duplicate queue delivery must settle cleanly');

    const after = await snapshot(submissionId);
    assert.deepEqual(after, before, 'duplicate delivery must not create reports/assets/events or increment the stage attempt');
    console.log('pg worker at-least-once idempotency: PASS');
} finally {
    await stopPipeline();
    await client.end();
}
