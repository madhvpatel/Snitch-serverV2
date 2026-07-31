// Shared fail-closed boot guards, run by BOTH the web process and the
// dedicated worker before serving any request or job. Extracted from index.js
// so worker.js can run them without importing the multi-thousand-line entrypoint.
//
// Scope is deliberately narrow: ONLY the production-secret guard and the
// pg store-driver guard (index.js's old top-level guard block). Keep-warm and
// assertOtpVerifierSafe() are NOT here — they stay in index.js's isMainModule
// listen block, preserving today's behavior (importing index.js runs these
// guards but does not start keep-warm or the OTP-safe check).

import { getStoreDriver, query as pgQuery } from './db.js';
import { findMissingRequiredSubmissionColumns } from './lib/health.js';

const parseDurationSeconds = (value) => {
    const match = String(value || '').trim().match(/^(\d+)(s|m|h|d)?$/i);
    if (!match) return null;
    const multipliers = { s: 1, m: 60, h: 3600, d: 86400 };
    return Number(match[1]) * multipliers[(match[2] || 's').toLowerCase()];
};

export function validateProductionSecurityConfig(env = process.env) {
    if (env.NODE_ENV !== 'production') return;

    const requiredSecrets = ['PORTAL_JWT_SECRET', 'MOBILE_JWT_SECRET'];
    const missingSecrets = requiredSecrets.filter((name) => !env[name]);
    if (missingSecrets.length) {
        throw new Error(`Refusing to start in production without real secrets: set ${missingSecrets.join(', ')}`);
    }
    if (requiredSecrets.some((name) => String(env[name]).length < 32)) {
        throw new Error('Refusing to start in production: authentication secrets must each be at least 32 characters.');
    }
    if (env.PORTAL_JWT_SECRET === env.MOBILE_JWT_SECRET) {
        throw new Error('Refusing to start in production: portal and mobile authentication secrets must be distinct.');
    }

    const origins = String(env.ALLOWED_ORIGIN || '').split(',').map((entry) => entry.trim()).filter(Boolean);
    if (!origins.length) {
        throw new Error('Refusing to start in production without an explicit ALLOWED_ORIGIN allow-list.');
    }
    const unsafeOrigin = origins.some((origin) => {
        try {
            const parsed = new URL(origin);
            return parsed.protocol !== 'https:'
                || origin !== parsed.origin
                || parsed.username
                || parsed.password
                || parsed.pathname !== '/'
                || parsed.search
                || parsed.hash
                || ['localhost', '127.0.0.1', '::1'].includes(parsed.hostname)
                || /\.(?:ngrok-free\.dev|ngrok\.app|trycloudflare\.com)$/i.test(parsed.hostname);
        } catch {
            return true;
        }
    });
    if (origins.includes('*') || unsafeOrigin) {
        throw new Error('Refusing to start in production: ALLOWED_ORIGIN must contain only exact HTTPS application origins (no wildcard, local host, tunnel, path, or credentials).');
    }

    if (String(env.SNITCH_STORE_DRIVER || '').toLowerCase() !== 'pg') {
        throw new Error('Refusing to start in production unless SNITCH_STORE_DRIVER=pg.');
    }
    const configuredPipelineMode = String(env.PIPELINE_MODE || (env.DATABASE_URL ? 'queue' : 'inline')).toLowerCase();
    if (configuredPipelineMode !== 'queue') {
        throw new Error('Refusing to start in production unless PIPELINE_MODE=queue.');
    }
    const serviceRole = String(env.SNITCH_SERVICE_ROLE || 'api').toLowerCase();
    if (!['api', 'worker'].includes(serviceRole)) {
        throw new Error('Refusing to start in production: SNITCH_SERVICE_ROLE must be api or worker.');
    }
    if (serviceRole === 'api' && String(env.PIPELINE_WORKER || '').toLowerCase() !== 'off') {
        throw new Error('Refusing to start the production API unless PIPELINE_WORKER=off.');
    }
    if (serviceRole === 'api' && !env.API_DATABASE_URL) {
        throw new Error('Refusing to start the production API without API_DATABASE_URL.');
    }
    if (serviceRole === 'worker' && !env.WORKER_DATABASE_URL) {
        throw new Error('Refusing to start the production worker without WORKER_DATABASE_URL.');
    }
    if (String(env.OBJECT_STORAGE_DRIVER || '').toLowerCase() !== 's3') {
        throw new Error('Refusing to start in production unless OBJECT_STORAGE_DRIVER=s3.');
    }
    for (const name of ['S3_ENDPOINT', 'S3_BUCKET', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY']) {
        if (!env[name]) throw new Error(`Refusing to start in production without ${name}.`);
    }
    if (String(env.PGBOSS_MIGRATE || 'false').toLowerCase() !== 'false'
        || String(env.PGBOSS_CREATE_QUEUES || 'false').toLowerCase() !== 'false') {
        throw new Error('Refusing runtime pg-boss DDL in production; migrate/create queues with the migration owner.');
    }
    if (Number(env.PILOT_API_INSTANCES || 1) !== 1) {
        throw new Error('The pilot permits exactly one API instance until rate limits use a durable backend.');
    }
    const trustProxyHops = Number(env.TRUST_PROXY_HOPS);
    if (!Number.isInteger(trustProxyHops) || trustProxyHops < 1 || trustProxyHops > 3) {
        throw new Error('Refusing to start in production without TRUST_PROXY_HOPS set to the known proxy-hop count (1-3).');
    }
    if (String(env.CLIENT_ACTIVITY_LOGGING || 'true').toLowerCase() === 'false') {
        throw new Error('Refusing to start in production with security request logging disabled.');
    }
    if (String(env.SNITCH_ENABLE_DEMO_ACCOUNTS || '').toLowerCase() === 'true') {
        throw new Error('Refusing to start in production with demo accounts enabled.');
    }
    if (String(env.DEMO_FORCE_SIGNATURE_VERIFIED || '').toLowerCase() === 'true') {
        throw new Error('Refusing to start: DEMO_FORCE_SIGNATURE_VERIFIED must not be enabled in production.');
    }
    if (String(env.SNITCH_OTP_VERIFIER || 'none').toLowerCase() === 'mock') {
        throw new Error('Refusing to start in production with the mock OTP verifier.');
    }
    if (!['local', 'replicate'].includes(String(env.DEMUCS_BACKEND || 'local').toLowerCase())) {
        throw new Error('Refusing to start in production with an unsupported DEMUCS_BACKEND.');
    }
    const autoAdvanced = String(env.AUTO_ADVANCED || 'false').toLowerCase() === 'true';
    const autoAdvancedApproved = String(env.AUTO_ADVANCED_POLICY_APPROVED || 'false').toLowerCase() === 'true';
    if (autoAdvanced && !autoAdvancedApproved) {
        throw new Error('Refusing automatic advanced audio processing without AUTO_ADVANCED_POLICY_APPROVED=true.');
    }
    const boundedPositive = (name, max) => {
        const value = Number(env[name]);
        if (!Number.isInteger(value) || value < 1 || value > max) {
            throw new Error(`Refusing to start in production without a bounded ${name} (1-${max}).`);
        }
    };
    boundedPositive('AUDIO_QUICK_ACR_MAX_CALLS', 2);
    boundedPositive('AUDIO_LIGHTWEIGHT_ACR_MAX_CALLS', 2);
    boundedPositive('AUDIO_ADVANCED_ACR_MAX_CALLS', 4);
    boundedPositive('AUDIO_ACR_MAX_CALLS_PER_DAY', 100000);
    boundedPositive('DEMUCS_MAX_CALLS_PER_SUBMISSION_PER_DAY', 1);
    boundedPositive('DEMUCS_MAX_CALLS_PER_DAY', 10000);
    if (String(env.DEMUCS_BACKEND || 'local').toLowerCase() === 'replicate') {
        if (!env.REPLICATE_API_TOKEN) {
            throw new Error('Refusing Replicate Demucs without REPLICATE_API_TOKEN.');
        }
        if (Number(env.REPLICATE_DEMUCS_ESTIMATED_COST_MICROUSD_PER_CALL) <= 0) {
            throw new Error('Refusing paid Replicate calls without a positive configured estimated cost.');
        }
        if (Number(env.DEMUCS_MAX_COST_MICROUSD_PER_DAY) <= 0) {
            throw new Error('Refusing paid Replicate calls without a positive daily spend budget.');
        }
    }
    if (!['local', 'replicate'].includes(String(env.FACE_BLUR_BACKEND || 'local').toLowerCase())) {
        throw new Error('Refusing to start in production with an unsupported FACE_BLUR_BACKEND.');
    }
    if (!String(env.RELEASE_SHA || '').trim()) {
        throw new Error('Refusing to start in production without RELEASE_SHA for evidence/software version attribution.');
    }
    if (!['evidence-contract-v1', 'evidence-contract-v2'].includes(String(env.MIN_EVIDENCE_CONTRACT_VERSION || ''))) {
        throw new Error('Refusing to start in production without an explicit supported MIN_EVIDENCE_CONTRACT_VERSION.');
    }

    const portalTtl = parseDurationSeconds(env.PORTAL_JWT_TTL || '30m');
    const mobileTtl = parseDurationSeconds(env.MOBILE_JWT_TTL || '12h');
    if (!portalTtl || portalTtl > 3600) {
        throw new Error('Refusing to start in production: PORTAL_JWT_TTL must be valid and no more than 1 hour.');
    }
    if (!mobileTtl || mobileTtl > 86400) {
        throw new Error('Refusing to start in production: MOBILE_JWT_TTL must be valid and no more than 24 hours.');
    }
}

export function validateDatabaseRuntimeRole(role, ownedTables = 0) {
    if (!role || role.rolsuper || role.rolcreaterole || role.rolcreatedb || role.rolreplication || role.rolbypassrls) {
        throw new Error('database runtime role has administrative attributes; use a least-privilege application role');
    }
    if (Number(ownedTables || 0) > 0) {
        throw new Error('database runtime role owns application tables; use separate migration-owner and runtime roles');
    }
}

export async function runBootGuards() {
    // Fail closed in production: without real JWT secrets the auth modules fall
    // back to hardcoded dev strings (tokens forgeable by anyone who reads the
    // source), and DEMO_FORCE_SIGNATURE_VERIFIED silently voids the chain-of-
    // custody gate. Refuse to boot rather than run open.
    validateProductionSecurityConfig();

    // Store-driver boot guard. In 'pg' mode Postgres is the system of record and
    // this fails closed: no DATABASE_URL / unreachable DB / unmigrated schema all
    // refuse to boot rather than run with evidence writes going nowhere durable.
    // In 'dual' mode the JSON store is still primary, so a dead mirror only warns
    // (each write retries; failures are counted on /health).
    const storeDriver = getStoreDriver();
    if (storeDriver === 'pg' || storeDriver === 'dual') {
        const runtimeDatabaseUrl = process.env.SNITCH_SERVICE_ROLE === 'worker'
            ? (process.env.WORKER_DATABASE_URL || process.env.DATABASE_URL)
            : (process.env.API_DATABASE_URL || process.env.DATABASE_URL);
        if (!runtimeDatabaseUrl) {
            const message = `SNITCH_STORE_DRIVER=${storeDriver} requires a runtime database URL`;
            if (storeDriver === 'pg') throw new Error(`Refusing to start: ${message}`);
            console.warn(`[pg-mirror] ${message} — mirroring disabled, running as 'json'.`);
        } else {
            try {
                const migrated = await pgQuery('SELECT count(*)::int AS n FROM schema_migrations');
                if (!migrated.rows[0].n) {
                    throw new Error('schema_migrations is empty — run: node server/scripts/migrate.mjs');
                }
                const audioMigration = await pgQuery(
                    `SELECT EXISTS (
                        SELECT 1 FROM schema_migrations
                        WHERE name = '011_audio_dsp_ml_optimization.sql'
                    ) AS applied`,
                );
                if (!audioMigration.rows[0]?.applied) {
                    throw new Error('database schema is behind (missing audio DSP/ML migration 011) — run: npm run migrate');
                }
                const missingColumns = await findMissingRequiredSubmissionColumns();
                if (missingColumns.length) {
                    throw new Error(`database schema is behind (missing: ${missingColumns.join(', ')}) — run: npm run migrate`);
                }
                if (process.env.NODE_ENV === 'production') {
                    const roleResult = await pgQuery(`
                        SELECT r.rolsuper, r.rolcreaterole, r.rolcreatedb, r.rolreplication, r.rolbypassrls
                        FROM pg_roles r
                        WHERE r.rolname = current_user
                    `);
                    const role = roleResult.rows[0];
                    const ownershipResult = await pgQuery(`
                        SELECT count(*)::int AS owned_tables
                        FROM pg_class c
                        JOIN pg_namespace n ON n.oid = c.relnamespace
                        WHERE c.relkind IN ('r', 'p')
                          AND n.nspname = 'public'
                          AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = current_user)
                    `);
                    validateDatabaseRuntimeRole(role, ownershipResult.rows[0]?.owned_tables);
                }
                console.log(`[pg-mirror] Postgres reachable, ${migrated.rows[0].n} migration(s) applied (driver: ${storeDriver}).`);
            } catch (error) {
                if (storeDriver === 'pg') {
                    throw new Error(`Refusing to start with SNITCH_STORE_DRIVER=pg: Postgres check failed — ${error.message}`);
                }
                console.warn(`[pg-mirror] Postgres unreachable at boot (driver dual, non-fatal): ${error.message}`);
            }
        }
    }
}
