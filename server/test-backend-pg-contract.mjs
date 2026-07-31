import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createPipelineIntent } from './repositories/pilotPgRepository.js';
import { makeProcessingJob } from './productionSchema.js';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const read = (relativePath) => fsp.readFile(path.join(serverDir, relativePath), 'utf8');

const migratedRuntimeFiles = [
    'routes/mobileIdentity.js',
    'routes/mobileCapture.js',
    'routes/mobileAuth.js',
    'routes/user.js',
    'routes/authorityPrototype.js',
    'pipeline/index.js',
];

for (const relativePath of migratedRuntimeFiles) {
    const source = await read(relativePath);
    assert.doesNotMatch(source, /\breadPlatformData\s*\(/, `${relativePath} must not hydrate the platform store`);
    assert.doesNotMatch(source, /\bmutatePlatformData\s*\(/, `${relativePath} must not diff the platform store`);
    assert.match(source, /(?:readPilotData|mutatePilotData|findMobileUserPg|findAuthorityUserPg|authorizeMediaAssetPg)/,
        `${relativePath} must use the scoped pilot repository`);
}

const migration = await read('migrations/008_pilot_direct_sql_and_jobs.sql');
for (const required of [
    'CREATE TABLE IF NOT EXISTS pipeline_outbox',
    'stage_version integer NOT NULL DEFAULT 1',
    'input_fingerprint text',
    'idempotency_key text',
    'heartbeat_at timestamptz',
    'worker_instance_id text',
    'CREATE TABLE IF NOT EXISTS structured_events',
    'structured_events_idempotency_unique',
    'NOT VALID',
]) {
    assert.ok(migration.includes(required), `migration is missing: ${required}`);
}
assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE)\b/i, 'pilot migration must remain additive');

const roles = await read('sql/runtime-roles.sql');
assert.match(roles, /snitch_api_runtime[\s\S]*NOSUPERUSER[\s\S]*NOBYPASSRLS/);
assert.match(roles, /snitch_worker_runtime[\s\S]*NOSUPERUSER[\s\S]*NOBYPASSRLS/);
assert.match(roles, /REVOKE CREATE ON SCHEMA public FROM PUBLIC/);
assert.match(roles, /GRANT SELECT ON schema_migrations TO snitch_api_runtime, snitch_worker_runtime/);
assert.match(roles, /GRANT DELETE ON wifi_observations, bluetooth_observations TO snitch_api_runtime/);
assert.doesNotMatch(roles, /GRANT\s+ALL/i, 'runtime roles must receive explicit grants');

const repository = await read('repositories/pilotPgRepository.js');
assert.match(repository, /mutator\(data,\s*client,\s*flushDraft\)/,
    'direct PostgreSQL mutations must expose an in-transaction draft flush');
assert.match(repository, /export const listDemoAuthorityUsersPg/,
    'direct PostgreSQL development login must enumerate the canonical authority users');
const captureRoute = await read('routes/mobileCapture.js');
assert.match(
    captureRoute,
    /prodInsertRadioObservations[\s\S]*await flushDraft\(\);[\s\S]*await appendCustodyEvent/,
    'submission rows must be persisted before their FK-backed custody events',
);
const portalRoute = await read('routes/portal.js');
assert.match(portalRoute, /isDirectPilotPg\(\)\s*\?\s*await listDemoAuthorityUsersPg\(\)/,
    'demo-account discovery must use the same direct PostgreSQL source as login');

const queueProvisioner = await read('scripts/provision-pipeline-queues.mjs');
assert.match(queueProvisioner, /MIGRATION_DATABASE_URL/);
assert.match(queueProvisioner, /migrate: true/);
assert.match(queueProvisioner, /policy: 'stately'/);

const statements = [];
const fakeClient = {
    async query(sql, params = []) {
        statements.push({ sql: String(sql), params });
        if (String(sql).includes('RETURNING id, status')) return { rows: [{ id: 17, status: 'pending' }] };
        return { rows: [] };
    },
};
const job = makeProcessingJob({
    id: 'job-contract-1',
    submission_id: 'submission-contract-1',
    job_type: 'quick_id',
    stage_version: 3,
    input_fingerprint: 'sha256-contract',
    idempotency_key: 'submission-contract-1:quick_id:v3:sha256-contract',
});
const payload = {
    schemaVersion: 1,
    submissionId: job.submission_id,
    stage: 'quick_id',
    stageVersion: job.stage_version,
    runId: job.id,
    inputSha256: job.input_fingerprint,
    idempotencyKey: job.idempotency_key,
};
const outbox = await createPipelineIntent(fakeClient, job, payload);
assert.deepEqual(outbox, { id: 17, status: 'pending' });
assert.equal(statements.length, 3, 'job, outbox and durable event must share the caller transaction');
assert.match(statements[0].sql, /INSERT INTO processing_jobs/);
assert.match(statements[1].sql, /INSERT INTO pipeline_outbox/);
assert.match(statements[1].sql, /ON CONFLICT \(idempotency_key\)/);
assert.match(statements[2].sql, /INSERT INTO submission_events/);
assert.equal(JSON.parse(statements[1].params.at(-1)).stageVersion, 3);

console.log('direct PostgreSQL pilot contract: PASS');
