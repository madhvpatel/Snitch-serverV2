import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import pg from 'pg';

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
    throw new Error('MIGRATION_DATABASE_URL must identify an already-migrated disposable local database');
}
const target = new URL(connectionString);
if (!['127.0.0.1', 'localhost', '::1'].includes(target.hostname)) {
    throw new Error('Refusing evidence migration verification against a non-local database');
}

const pool = new pg.Pool({ connectionString, max: 1 });
const client = await pool.connect();
const suffix = crypto.randomUUID();
const ids = {
    user: `evidence-test-user-${suffix}`,
    install: `evidence-test-install-${suffix}`,
    key: `evidence-test-key-${suffix}`,
    session: `evidence-test-session-${suffix}`,
    asset: `evidence-test-asset-${suffix}`,
    submission: `evidence-test-submission-${suffix}`,
};

let savepoint = 0;
const expectDatabaseRejection = async (sql, params, pattern) => {
    savepoint += 1;
    const name = `evidence_guard_${savepoint}`;
    await client.query(`SAVEPOINT ${name}`);
    let error = null;
    try {
        await client.query(sql, params);
    } catch (caught) {
        error = caught;
    }
    await client.query(`ROLLBACK TO SAVEPOINT ${name}`);
    assert.ok(error, `Expected database rejection for: ${sql}`);
    assert.match(error.message, pattern);
};

try {
    await client.query('BEGIN');
    await client.query('INSERT INTO mobile_users (id) VALUES ($1)', [ids.user]);
    await client.query(
        'INSERT INTO device_installs (id, install_id, mobile_user_id) VALUES ($1,$2,$3)',
        [ids.install, ids.install, ids.user],
    );
    await client.query(
        'INSERT INTO device_keys (id, install_id, public_key) VALUES ($1,$2,$3)',
        [ids.key, ids.install, 'fixture-public-key'],
    );
    await client.query(
        `INSERT INTO capture_sessions
         (id, install_id, mobile_user_id, session_nonce, issued_server_time, expires_at, status)
         VALUES ($1,$2,$3,$4,now(),now() + interval '10 minutes','finalized')`,
        [ids.session, ids.install, ids.user, `nonce-${suffix}`],
    );
    await client.query(
        `INSERT INTO assets
         (id, kind, object_key, size_bytes, sha256, state, retention_state,
          retention_until, legal_hold_status, deletion_status)
         VALUES ($1,'raw-video',$2,7,$3,'ready','retained',now() + interval '1 year','none','not_requested')`,
        [ids.asset, `raw/${suffix}.mp4`, 'a'.repeat(64)],
    );
    await client.query(
        `INSERT INTO submissions
         (id, reference, capture_session_id, install_id, mobile_user_id, raw_video_asset_id,
          media_sha256, server_media_sha256, evidence_contract_version,
          signing_device_key_id, finalized_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$7,'evidence-contract-v2',$8,now())`,
        [ids.submission, `EVIDENCE-${suffix}`, ids.session, ids.install, ids.user,
            ids.asset, 'a'.repeat(64), ids.key],
    );
    await client.query(
        `INSERT INTO evidence_custody_events
         (submission_id, sequence_no, event_type, actor_type, occurred_at,
          event_hash, service_identity, idempotency_key)
         VALUES ($1,1,'ingestion.submission_sealed','system',now(),$2,'test:release',$3)`,
        [ids.submission, 'b'.repeat(64), `sealed-${suffix}`],
    );

    const deferredAsset = `evidence-deferred-asset-${suffix}`;
    const deferredReport = `evidence-deferred-report-${suffix}`;
    await client.query(
        `INSERT INTO asset_derivations
         (submission_id, parent_asset_ids, child_asset_id, stage_name, stage_version,
          service_identity, tool_name, input_hashes, output_sha256, parameters, completed_at)
         VALUES ($1,$2,$3,'test_derivation',1,'test:release','test-tool','[]'::jsonb,$4,'{}'::jsonb,now())`,
        [ids.submission, [ids.asset], deferredAsset, 'd'.repeat(64)],
    );
    await client.query(
        `INSERT INTO evidence_report_versions
         (report_id, submission_id, version_no, report_sha256, canonical_report,
          assertion_provenance, service_identity, reason)
         VALUES ($1,$2,1,$3,'{}','{}'::jsonb,'test:release','deferred-fk-test')`,
        [deferredReport, ids.submission, 'e'.repeat(64)],
    );
    await client.query(
        `INSERT INTO assets (id, kind, object_key, sha256, state)
         VALUES ($1,'derived-audio',$2,$3,'ready')`,
        [deferredAsset, `derived/${suffix}.wav`, 'd'.repeat(64)],
    );
    await client.query(
        `INSERT INTO reports (id, reference, submission_id)
         VALUES ($1,$2,$3)`,
        [deferredReport, `REPORT-${suffix}`, ids.submission],
    );
    await client.query('SET CONSTRAINTS ALL IMMEDIATE');

    await expectDatabaseRejection(
        'UPDATE device_keys SET public_key = $2 WHERE id = $1',
        [ids.key, 'changed-public-key'],
        /write-once/,
    );
    await expectDatabaseRejection(
        'UPDATE capture_sessions SET session_nonce = $2 WHERE id = $1',
        [ids.session, `changed-${suffix}`],
        /write-once/,
    );
    await expectDatabaseRejection(
        'UPDATE submissions SET media_sha256 = $2 WHERE id = $1',
        [ids.submission, 'c'.repeat(64)],
        /sealed submission/,
    );
    await expectDatabaseRejection(
        'UPDATE assets SET sha256 = $2 WHERE id = $1',
        [ids.asset, 'c'.repeat(64)],
        /write-once/,
    );
    await expectDatabaseRejection(
        'UPDATE assets SET state = $2 WHERE id = $1',
        [ids.asset, 'pending'],
        /mutable state/,
    );
    await expectDatabaseRejection(
        'UPDATE evidence_custody_events SET purpose = $2 WHERE idempotency_key = $1',
        [`sealed-${suffix}`, 'changed'],
        /append-only/,
    );
    await expectDatabaseRejection(
        `INSERT INTO submissions
         (id, reference, capture_session_id, evidence_contract_version)
         VALUES ($1,$2,$3,'evidence-contract-v2')`,
        [`duplicate-${suffix}`, `DUPLICATE-${suffix}`, ids.session],
        /submissions_evidence_v2_session_unique/,
    );

    const deletionFixture = async (name, hold, status, retentionSql) => {
        const id = `evidence-delete-${name}-${suffix}`;
        await client.query(
            `INSERT INTO assets
             (id, kind, object_key, state, retention_until, legal_hold_status, deletion_status)
             VALUES ($1,'derived-audio',$2,'ready',${retentionSql},$3,$4)`,
            [id, `derived/${name}-${suffix}.wav`, hold, status],
        );
        return id;
    };
    const held = await deletionFixture('held', 'held', 'approved', "now() - interval '1 day'");
    const unapproved = await deletionFixture('unapproved', 'none', 'not_requested', "now() - interval '1 day'");
    const unexpired = await deletionFixture('unexpired', 'none', 'approved', "now() + interval '1 day'");
    const undefinedRetention = await deletionFixture('undefined', 'none', 'approved', 'NULL');
    const approved = await deletionFixture('approved', 'none', 'approved', "now() - interval '1 day'");
    const markDeleted = 'UPDATE assets SET state = $2, deleted_at = now(), deletion_reason = $3 WHERE id = $1';
    await expectDatabaseRejection(markDeleted, [held, 'deleted', 'test'], /legal hold/);
    await expectDatabaseRejection(markDeleted, [unapproved, 'deleted', 'test'], /not approved/);
    await expectDatabaseRejection(markDeleted, [unexpired, 'deleted', 'test'], /retention period/);
    await expectDatabaseRejection(markDeleted, [undefinedRetention, 'deleted', 'test'], /retention period/);
    await client.query(markDeleted, [approved, 'deleted', 'verified synthetic deletion transition']);
    await expectDatabaseRejection(
        'UPDATE assets SET state = $2 WHERE id = $1',
        [approved, 'ready'],
        /cannot return/,
    );

    await client.query('ROLLBACK');
    console.log('migration 009 additive schema and evidence database guards: PASS');
} catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
} finally {
    client.release();
    await pool.end();
}
