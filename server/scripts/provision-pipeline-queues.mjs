// One-shot pg-boss schema migration and queue provisioning.
// Run with the migration-owner credential before runtime grants are applied.
// Runtime API/worker processes deliberately set migrate/create to false.

import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import { PgBoss } from 'pg-boss';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) throw new Error('MIGRATION_DATABASE_URL is required');

const schema = process.env.PGBOSS_SCHEMA || 'pgboss';
const boss = new PgBoss({ connectionString, schema, migrate: true, max: 2 });
boss.on('error', (error) => console.error('[pipeline-provision] pg-boss error:', error.message));

try {
    await boss.start();
    await boss.createQueue('quick-id-dlq', { policy: 'standard' });
    await boss.createQueue('advanced-processing-dlq', { policy: 'standard' });
    await boss.createQueue('quick-id', { policy: 'stately', deadLetter: 'quick-id-dlq' });
    await boss.createQueue('advanced-processing', { policy: 'stately', deadLetter: 'advanced-processing-dlq' });
    console.log(`pg-boss schema '${schema}' and pipeline queues provisioned`);
} finally {
    await boss.stop({ graceful: true, timeout: 15000 }).catch(() => {});
}
