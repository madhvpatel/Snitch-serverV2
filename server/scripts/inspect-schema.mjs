import path from 'node:path';
import { fileURLToPath } from 'node:url';

import dotenv from 'dotenv';
import pg from 'pg';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
await client.connect();

try {
    const connection = await client.query(`
        SELECT current_database() AS database,
               current_user AS role,
               current_schema() AS current_schema,
               current_setting('search_path') AS search_path,
               to_regclass('submissions')::text AS resolved_submissions
    `);
    const tables = await client.query(`
        SELECT schemaname, tablename
        FROM pg_catalog.pg_tables
        WHERE tablename = 'submissions'
        ORDER BY schemaname
    `);
    const columns = await client.query(`
        SELECT table_schema, column_name
        FROM information_schema.columns
        WHERE table_name = 'submissions'
          AND column_name IN (
              'capture_mode', 'capture_mode_signed_supported',
              'evidence_contract_version', 'signed_payload_canonical',
              'server_media_sha256', 'evidence_strength_grade', 'finalized_at'
          )
        ORDER BY table_schema, column_name
    `);
    const migrations = await client.query(`
        SELECT name, applied_at
        FROM schema_migrations
        ORDER BY name
    `);

    console.log(JSON.stringify({
        connection: connection.rows[0],
        submissions_tables: tables.rows,
        required_submission_columns: columns.rows,
        migrations: migrations.rows,
    }, null, 2));
} finally {
    await client.end();
}
