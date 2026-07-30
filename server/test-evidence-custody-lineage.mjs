import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import {
    buildCustodyEventRecord,
    CUSTODY_EVENT,
    recordAssetDerivation,
    recordReportVersion,
    verifyCustodyChain,
} from './evidence/custody.js';

const events = [];
let previous = null;
for (const [index, eventType] of [
    CUSTODY_EVENT.SUBMISSION_CREATED,
    CUSTODY_EVENT.UPLOAD_HASH_VERIFIED,
    CUSTODY_EVENT.SUBMISSION_SEALED,
].entries()) {
    const event = buildCustodyEventRecord({
        previous,
        event: {
            submissionId: 'submission-1',
            eventType,
            actorType: 'system',
            objectType: 'submission',
            objectId: 'submission-1',
            objectSha256: 'a'.repeat(64),
            occurredAt: `2026-07-30T10:00:0${index}.000Z`,
            serviceIdentity: 'test:release',
            idempotencyKey: `event-${index}`,
            payload: { index },
        },
    });
    events.push(event);
    previous = event;
}
assert.equal(verifyCustodyChain(events), true);
assert.equal(verifyCustodyChain(events.map((event, index) => index === 1 ? { ...event, payload: { index: 99 } } : event)), false);

const statements = [];
const fakeClient = {
    async query(sql, params) {
        statements.push({ sql: String(sql), params });
        return { rows: [{ id: 7, child_asset_id: 'child-1' }] };
    },
};
await recordAssetDerivation(fakeClient, {
    submissionId: 'submission-1', parentAssetIds: ['parent-1'], childAssetId: 'child-1',
    stageName: 'ffmpeg_audio_extract', stageVersion: 2, toolName: 'ffmpeg', toolVersion: 'ffmpeg test',
    inputHashes: [{ asset_id: 'parent-1', sha256: 'a'.repeat(64) }], outputSha256: 'b'.repeat(64),
    parameters: { channels: 1 }, completedAt: '2026-07-30T10:00:03.000Z',
});
assert.match(statements[0].sql, /INSERT INTO asset_derivations/);
assert.equal(statements[0].params[1][0], 'parent-1');
assert.equal(statements[0].params[11], 'b'.repeat(64));

const reportVersions = [];
const reportClient = {
    async query(sql, params = []) {
        const statement = String(sql);
        if (statement.includes('pg_advisory_xact_lock')) return { rows: [] };
        if (statement.includes('WHERE report_id = $1 AND report_sha256 = $2')) {
            return { rows: reportVersions.filter((row) => row.report_id === params[0] && row.report_sha256 === params[1]) };
        }
        if (statement.includes('coalesce(max(version_no)')) {
            return { rows: [{ version_no: Math.max(0, ...reportVersions.map((row) => row.version_no)) }] };
        }
        if (statement.includes('INSERT INTO evidence_report_versions')) {
            const row = { report_id: params[0], submission_id: params[1], version_no: params[2], report_sha256: params[3] };
            reportVersions.push(row);
            return { rows: [row] };
        }
        throw new Error(`Unexpected statement: ${statement}`);
    },
};
const report = { id: 'report-1', title: 'Potential match', assertion_provenance: {} };
const firstReportVersion = await recordReportVersion(reportClient, {
    report, submissionId: 'submission-1', reason: 'test', service: 'test:release',
});
const duplicateReportVersion = await recordReportVersion(reportClient, {
    report: structuredClone(report), submissionId: 'submission-1', reason: 'test', service: 'test:release',
});
assert.equal(firstReportVersion.version_no, 1);
assert.equal(duplicateReportVersion.version_no, 1);
assert.equal(duplicateReportVersion.duplicate, true);
assert.equal(reportVersions.length, 1);

const migration = await fs.readFile(new URL('./migrations/009_evidence_legal_readiness.sql', import.meta.url), 'utf8');
for (const required of [
    'CREATE TABLE IF NOT EXISTS asset_derivations',
    'CREATE TABLE IF NOT EXISTS evidence_custody_events',
    'REFERENCES assets(id) DEFERRABLE INITIALLY DEFERRED',
    'REFERENCES reports(id) DEFERRABLE INITIALLY DEFERRED',
    'previous_event_hash text',
    'UNIQUE (submission_id, sequence_no)',
    'deny_evidence_fact_mutation',
    'BEFORE UPDATE OR DELETE',
    'guard_device_key_material_update',
    'guard_capture_session_binding_update',
    'guard_sealed_submission_evidence_update',
    'guard_ready_asset_identity_update',
]) assert.ok(migration.includes(required), required);
assert.doesNotMatch(migration, /\b(?:DROP|TRUNCATE)\b/i);

const roles = await fs.readFile(new URL('./sql/runtime-roles.sql', import.meta.url), 'utf8');
assert.match(roles, /REVOKE UPDATE, DELETE ON[\s\S]*evidence_custody_events/);

const evidencePipeline = await fs.readFile(new URL('./pipeline/evidence.js', import.meta.url), 'utf8');
assert.match(evidencePipeline, /parentAsset: audioAsset/);
assert.match(evidencePipeline, /toolVersion: deconstructionResult\.toolVersion/);
assert.match(evidencePipeline, /stored\.sha256 !== digest/);
const pythonBackend = await fs.readFile(new URL('../python-backend/app.py', import.meta.url), 'utf8');
assert.match(pythonBackend, /'tool_version': demucs_package_version/);
assert.match(pythonBackend, /'runtime_versions':/);

console.log('custody hash chain, append-only DDL and derivation lineage: PASS');
