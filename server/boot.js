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

export async function runBootGuards() {
    // Fail closed in production: without real JWT secrets the auth modules fall
    // back to hardcoded dev strings (tokens forgeable by anyone who reads the
    // source), and DEMO_FORCE_SIGNATURE_VERIFIED silently voids the chain-of-
    // custody gate. Refuse to boot rather than run open.
    if (process.env.NODE_ENV === 'production') {
        const missingSecrets = ['PORTAL_JWT_SECRET', 'MOBILE_JWT_SECRET'].filter((name) => !process.env[name]);
        if (missingSecrets.length) {
            throw new Error(`Refusing to start in production without real secrets: set ${missingSecrets.join(', ')}`);
        }
        const demoForceSignatureVerified = String(process.env.DEMO_FORCE_SIGNATURE_VERIFIED || '').toLowerCase() === 'true';
        if (demoForceSignatureVerified) {
            throw new Error('Refusing to start: DEMO_FORCE_SIGNATURE_VERIFIED must not be enabled in production — it fakes the signature trust gate on forensic evidence.');
        }
    }

    // Store-driver boot guard. In 'pg' mode Postgres is the system of record and
    // this fails closed: no DATABASE_URL / unreachable DB / unmigrated schema all
    // refuse to boot rather than run with evidence writes going nowhere durable.
    // In 'dual' mode the JSON store is still primary, so a dead mirror only warns
    // (each write retries; failures are counted on /health).
    const storeDriver = getStoreDriver();
    if (storeDriver === 'pg' || storeDriver === 'dual') {
        if (!process.env.DATABASE_URL) {
            const message = `SNITCH_STORE_DRIVER=${storeDriver} requires DATABASE_URL`;
            if (storeDriver === 'pg') throw new Error(`Refusing to start: ${message}`);
            console.warn(`[pg-mirror] ${message} — mirroring disabled, running as 'json'.`);
        } else {
            try {
                const migrated = await pgQuery('SELECT count(*)::int AS n FROM schema_migrations');
                if (!migrated.rows[0].n) {
                    throw new Error('schema_migrations is empty — run: node server/scripts/migrate.mjs');
                }
                const missingColumns = await findMissingRequiredSubmissionColumns();
                if (missingColumns.length) {
                    throw new Error(`database schema is behind (missing: ${missingColumns.join(', ')}) — run: npm run migrate`);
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
