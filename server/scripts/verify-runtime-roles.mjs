#!/usr/bin/env node
import assert from 'node:assert/strict';

import pg from 'pg';

const connectionString = process.env.ROLE_ADMIN_DATABASE_URL;
if (!connectionString) {
    throw new Error('ROLE_ADMIN_DATABASE_URL must identify a provisioned disposable local database');
}

const target = new URL(connectionString);
if (!['127.0.0.1', 'localhost', '::1'].includes(target.hostname)
    || !/(test|local|disposable)/i.test(target.pathname)) {
    throw new Error('Refusing role verification against a non-local or non-test database');
}

const client = new pg.Client({ connectionString });
await client.connect();

const expectDenied = async (role, sql, pattern = /permission denied|must be owner/i) => {
    await client.query('BEGIN');
    try {
        await client.query(`SET LOCAL ROLE ${role}`);
        let error = null;
        try {
            await client.query(sql);
        } catch (caught) {
            error = caught;
        }
        assert.ok(error, `${role} unexpectedly succeeded: ${sql}`);
        assert.match(error.message, pattern);
    } finally {
        await client.query('ROLLBACK');
    }
};

try {
    const roles = await client.query(
        `SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
         FROM pg_roles
         WHERE rolname = ANY($1::text[])
         ORDER BY rolname`,
        [[
            'snitch_migration_owner',
            'snitch_migration_runtime',
            'snitch_api_runtime',
            'snitch_worker_runtime',
        ]],
    );
    assert.equal(roles.rowCount, 4);
    for (const role of roles.rows) {
        assert.equal(role.rolsuper, false, `${role.rolname} must not be superuser`);
        assert.equal(role.rolcreatedb, false, `${role.rolname} must not create databases`);
        assert.equal(role.rolcreaterole, false, `${role.rolname} must not create roles`);
        assert.equal(role.rolreplication, false, `${role.rolname} must not replicate`);
        assert.equal(role.rolbypassrls, false, `${role.rolname} must not bypass RLS`);
    }

    const ownership = await client.query(
        `SELECT r.rolname, count(c.oid)::int AS owned_relations
         FROM pg_roles r
         LEFT JOIN pg_class c ON c.relowner = r.oid
         LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
             AND n.nspname IN ('public', 'pgboss')
         WHERE r.rolname = ANY($1::text[])
         GROUP BY r.rolname
         ORDER BY r.rolname`,
        [['snitch_migration_owner', 'snitch_api_runtime', 'snitch_worker_runtime']],
    );
    const ownerCounts = Object.fromEntries(
        ownership.rows.map((row) => [row.rolname, Number(row.owned_relations)]),
    );
    assert.ok(ownerCounts.snitch_migration_owner > 0);
    assert.equal(ownerCounts.snitch_api_runtime, 0);
    assert.equal(ownerCounts.snitch_worker_runtime, 0);

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE snitch_api_runtime');
    await client.query('SELECT id FROM submissions LIMIT 1');
    await client.query('ROLLBACK');

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE snitch_worker_runtime');
    await client.query('SELECT id FROM processing_jobs LIMIT 1');
    await client.query('ROLLBACK');

    await expectDenied(
        'snitch_api_runtime',
        'ALTER TABLE reports ADD COLUMN role_probe_api integer',
    );
    await expectDenied(
        'snitch_worker_runtime',
        `INSERT INTO rights_data_sources
         (source_key, display_name, source_class, authority_scopes, jurisdiction_codes,
          policy_confirmation, created_by)
         VALUES ('forbidden','Forbidden','authoritative','{}','{}','{}','test')`,
    );

    await client.query('BEGIN');
    await client.query('SET LOCAL ROLE snitch_migration_runtime');
    await client.query('ALTER TABLE reports ADD COLUMN role_probe_migration integer');
    await client.query('ROLLBACK');

    console.log('least-privilege ownership and runtime denial checks: PASS');
} finally {
    await client.end();
}
