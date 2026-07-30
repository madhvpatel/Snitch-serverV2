// Postgres connection pool (Neon). See production-migration-plan.md §5 for the
// migration strategy — this module is intentionally the ONLY place that opens
// a pg connection. Nothing else should `import pg` directly.
//
// SNITCH_STORE_DRIVER controls whether routes actually use this: 'json'
// (default, unaffected live path), 'pg' (Postgres is the source of truth), or
// 'dual' (write both, JSON stays primary) — see pgStore.js / productionStore.js.

import pg from 'pg';

let pool = null;

export const getDatabaseUrl = () => {
    const role = String(process.env.SNITCH_SERVICE_ROLE || 'api').toLowerCase();
    if (role === 'worker') return process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL;
    return process.env.API_DATABASE_URL || process.env.DATABASE_URL;
};

export const getStoreDriver = () => (process.env.SNITCH_STORE_DRIVER || 'json').toLowerCase();

export const isPgEnabled = () => {
    const driver = getStoreDriver();
    return (driver === 'pg' || driver === 'dual') && Boolean(getDatabaseUrl());
};

export const getPool = () => {
    if (pool) return pool;
    if (!getDatabaseUrl()) {
        throw new Error('Runtime database URL is not set — cannot open a Postgres connection');
    }
    pool = new pg.Pool({
        connectionString: getDatabaseUrl(),
        max: 5,
        idleTimeoutMillis: 30000,
        // TCP keepalive stops silently-dropped idle connections to Neon from
        // surfacing later as an "Authentication timed out" mid-request.
        keepAlive: true,
        // Bound a stalled connect so a Neon blip fails fast + clean (a 500 on
        // wrapped routes) instead of hanging; the read path is fail-closed.
        connectionTimeoutMillis: Number(process.env.PG_CONNECT_TIMEOUT_MS ?? 10000),
    });
    pool.on('error', (err) => {
        // A dropped idle connection must not crash the process — the pool
        // reconnects the next time a client is checked out.
        console.error('Postgres pool error (idle client):', err.message);
    });
    return pool;
};

// Keep-warm: Neon serverless scales its compute to zero after ~5 min idle, so
// the first request after a lull eats a multi-second cold-start on the (now
// fail-closed) read path. A cheap periodic SELECT 1 keeps the compute alive.
// Env-tunable: PG_KEEPWARM_MS (default 240s; set 0 to disable — e.g. to let
// Neon sleep and save compute on a truly idle environment).
let keepWarmTimer = null;

export const startPgKeepWarm = () => {
    if (keepWarmTimer || !isPgEnabled()) return;
    const ms = Number(process.env.PG_KEEPWARM_MS ?? 240000);
    if (!Number.isFinite(ms) || ms <= 0) return;
    keepWarmTimer = setInterval(() => {
        query('SELECT 1').catch((err) => console.warn('[pg-keepwarm] ping failed:', err.message));
    }, ms);
    keepWarmTimer.unref?.();
    console.log(`[pg-keepwarm] pinging Postgres every ${Math.round(ms / 1000)}s to avoid serverless cold-starts`);
};

export const stopPgKeepWarm = () => {
    if (keepWarmTimer) { clearInterval(keepWarmTimer); keepWarmTimer = null; }
};

export const query = (text, params) => getPool().query(text, params);

// Runs `fn` inside a single client with a transaction (BEGIN/COMMIT/ROLLBACK).
// Use this for anything that today happens inside one mutatePlatformData()
// call, so the Postgres write has the same atomicity the JSON store's
// serialized mutation queue gave it for free.
export const withTransaction = async (fn) => {
    const client = await getPool().connect();
    try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(() => {});
        throw error;
    } finally {
        client.release();
    }
};

export const closePool = async () => {
    if (pool) {
        await pool.end();
        pool = null;
    }
};
