import assert from 'node:assert/strict';

// Force a deterministic database outage without touching the configured Neon
// database. dotenv does not override values already present in process.env.
process.env.SNITCH_STORE_DRIVER = 'json';
process.env.DATABASE_URL = 'postgresql://invalid:invalid@127.0.0.1:1/invalid';
process.env.PG_CONNECT_TIMEOUT_MS = '100';
process.env.PIPELINE_MODE = 'inline';

const { app } = await import('./index.js');
const { closePool } = await import('./db.js');

// The server passed its boot guard in JSON mode. Flip the runtime read path to
// pg so requests exercise a database failure that occurs after startup.
process.env.SNITCH_STORE_DRIVER = 'pg';

const server = await new Promise((resolve) => {
    const instance = app.listen(0, '127.0.0.1', () => resolve(instance));
});

try {
    const address = server.address();
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const loginResponse = await fetch(`${baseUrl}/api/mobile/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            email: 'migration-probe@example.invalid',
            password: 'not-a-real-password',
        }),
    });
    const loginBody = await loginResponse.json();
    assert.equal(loginResponse.status, 503);
    assert.equal(loginBody.code, 'auth_service_unavailable');
    assert.equal(loginBody.error, 'Authentication service is temporarily unavailable. Please retry shortly.');
    assert.ok(!JSON.stringify(loginBody).includes('ECONNREFUSED'));

    const healthResponse = await fetch(`${baseUrl}/api/health`);
    const healthBody = await healthResponse.json();
    assert.equal(healthResponse.status, 503);
    assert.equal(healthBody.status, 'error');
    assert.equal(healthBody.store.database.available, false);

    console.log('Mobile auth database-failure mapping and health readiness checks passed.');
} finally {
    await new Promise((resolve) => server.close(resolve));
    await closePool();
}
