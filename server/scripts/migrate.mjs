// Minimal, dependency-light SQL migration runner.
//
// Deliberately simpler than node-pg-migrate (which production-migration-plan.md
// suggested): plain, ordered .sql files in server/migrations/, tracked in a
// schema_migrations table, applied inside a transaction. This gives the two
// properties that matter (versioned, committed migration files; never re-run
// twice) without an extra framework's config surface. Swappable for
// node-pg-migrate later without losing anything — the files are just SQL.
//
// Usage: node server/scripts/migrate.mjs [--dry-run]

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import pg from 'pg';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

const MIGRATIONS_DIR = path.join(serverDir, 'migrations');
const dryRun = process.argv.includes('--dry-run');

async function main() {
    const connectionString = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
    if (!connectionString) {
        throw new Error('MIGRATION_DATABASE_URL is not set');
    }

    const files = (await fs.readdir(MIGRATIONS_DIR))
        .filter((name) => name.endsWith('.sql'))
        .sort();

    const client = new pg.Client({ connectionString });
    await client.connect();

    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name text PRIMARY KEY,
                applied_at timestamptz NOT NULL DEFAULT now()
            )
        `);

        const { rows: applied } = await client.query('SELECT name FROM schema_migrations');
        const appliedNames = new Set(applied.map((r) => r.name));
        const pending = files.filter((name) => !appliedNames.has(name));

        if (!pending.length) {
            console.log('No pending migrations.');
            return;
        }

        for (const name of pending) {
            const sql = await fs.readFile(path.join(MIGRATIONS_DIR, name), 'utf8');
            console.log(`${dryRun ? '[dry-run] would apply' : 'Applying'}: ${name}`);
            if (dryRun) continue;

            try {
                await client.query('BEGIN');
                await client.query(sql);
                await client.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
                await client.query('COMMIT');
                console.log(`  ok  ${name}`);
            } catch (error) {
                await client.query('ROLLBACK').catch(() => {});
                throw new Error(`Migration ${name} failed: ${error.message}`);
            }
        }

        console.log(dryRun ? '\nDry run complete.' : '\nAll migrations applied.');
    } finally {
        await client.end();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
