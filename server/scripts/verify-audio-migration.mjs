#!/usr/bin/env node
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const migrationSql = await fs.readFile(
    path.join(serverDir, 'migrations/011_audio_dsp_ml_optimization.sql'),
    'utf8',
);
const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-audio-migration-'));
const dataDir = path.join(tempRoot, 'pgdata');
const socketDir = path.join(tempRoot, 'socket');
const port = 54_000 + (process.pid % 1_000);
let started = false;

try {
    await fs.mkdir(socketDir);
    await run('initdb', ['-D', dataDir, '--auth=trust', '--encoding=UTF8', '--no-locale']);
    await run('pg_ctl', [
        '-D', dataDir,
        '-l', path.join(tempRoot, 'postgres.log'),
        '-o', `-F -k ${socketDir} -h '' -p ${port}`,
        '-w',
        'start',
    ]);
    started = true;
    const baseSqlPath = path.join(tempRoot, 'base.sql');
    const migrationPath = path.join(tempRoot, '011.sql');
    await fs.writeFile(baseSqlPath, `
        CREATE TABLE submissions (id text PRIMARY KEY);
        CREATE TABLE assets (
            id text PRIMARY KEY,
            kind text,
            metadata jsonb NOT NULL DEFAULT '{}',
            size_bytes bigint
        );
        CREATE TABLE reports (
            id text PRIMARY KEY,
            created_at timestamptz NOT NULL DEFAULT now()
        );
        CREATE TABLE processing_jobs (id text PRIMARY KEY);
        CREATE OR REPLACE FUNCTION deny_evidence_fact_mutation()
        RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
        END $$;
    `);
    await fs.writeFile(migrationPath, migrationSql);
    const psql = (args) => run('psql', [
        '-X',
        '-v', 'ON_ERROR_STOP=1',
        '-h', socketDir,
        '-p', String(port),
        '-d', 'postgres',
        '-U', os.userInfo().username,
        ...args,
    ], { timeout: 30_000 });
    await psql(['-f', baseSqlPath]);
    await psql(['--single-transaction', '-f', migrationPath]);
    await psql(['--single-transaction', '-f', migrationPath]);
    const relations = await psql([
        '-At',
        '-c',
        `SELECT concat_ws(',',
            to_regclass('audio_provider_attempts')::text,
            to_regclass('audio_source_reviews')::text,
            to_regclass('audio_capture_cost_summary')::text
        )`,
    ]);
    if (relations.stdout.trim() !== 'audio_provider_attempts,audio_source_reviews,audio_capture_cost_summary') {
        throw new Error('Audio migration did not create the required relations');
    }
    const invalidProbabilityRejected = await psql([
        '-c',
        `INSERT INTO reports (id, matched_track_calibrated_probability)
         VALUES ('invalid-probability', 1.2)`,
    ]).then(() => false, () => true);
    if (!invalidProbabilityRejected) {
        throw new Error('Calibrated probability range constraint did not reject invalid data');
    }
    console.log('audio migration repeatability and constraints: PASS');
} finally {
    if (started) {
        await run('pg_ctl', ['-D', dataDir, '-m', 'fast', '-w', 'stop']).catch(() => {});
    }
    await fs.rm(tempRoot, { recursive: true, force: true });
}
