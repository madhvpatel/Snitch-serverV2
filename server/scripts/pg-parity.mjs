// Row-level parity check between the JSON store's data.production.* and
// Postgres — plus the disaster-recovery restore path (pg → JSON).
//
// Parity semantics: for every JSON row, the Postgres row must equal exactly
// what pgProductionSpec would write for it (i.e. buildValue per column, the
// same transform the live mirror and the backfill use). Rows that exist ONLY
// in Postgres are reported as info, not failure — they are expected: the
// backfill's legacy-collection reconciliation (60 recovered assets, 1
// recovered user) and, in pg mode, rows where pg committed but a JSON write
// failed (pg deliberately runs ahead — see pgMirror.js failure-bias notes).
//
// Restore (--restore <dir>): rebuilds data.production.* in <dir>/platform-db.json
// from Postgres. This is the DR path that makes pg the system of record: lose
// the disk, rebuild the JSON read model from the database. Known, documented
// losses on restore: jsonb key order is not preserved (semantically identical),
// and capture_sessions.geolocation_start.capturedAt is not round-tripped when
// geolocation_start_raw is absent (the value duplicates issued_server_time).
//
// Usage:
//   node server/scripts/pg-parity.mjs                  # parity report, exit 1 on mismatch
//   node server/scripts/pg-parity.mjs --restore <dir>  # write restored platform-db.json into <dir>

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import pg from 'pg';

import {
    TABLE_ORDER, TABLES, NOT_NULL_DEFAULTS, buildValue, buildSelect, pgRowToJsonShape,
} from '../pgProductionSpec.js';
// The signing contract's canonicalizer is exactly a stable (sorted-key)
// stringify — reused here for order-insensitive jsonb comparison.
import { canonicalizePayload as stableStringify } from '../signedPayloadContract.js';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

const DATA_DIR = process.env.SNITCH_DATA_DIR
    ? path.resolve(process.env.SNITCH_DATA_DIR)
    : path.join(serverDir, 'data');
const DB_FILE = path.join(DATA_DIR, 'platform-db.json');

const restoreIdx = process.argv.indexOf('--restore');
const restoreDir = restoreIdx !== -1 ? process.argv[restoreIdx + 1] : null;
if (restoreIdx !== -1 && !restoreDir) {
    console.error('--restore requires a target directory');
    process.exit(1);
}

const parseWktPoint = (wkt) => {
    const match = /POINT\((-?[\d.]+) (-?[\d.]+)\)/.exec(wkt || '');
    return match ? { lng: Number(match[1]), lat: Number(match[2]) } : null;
};

// Compare one column: what the spec WOULD write for the JSON row (expected)
// vs what Postgres actually holds (actual, already restored to JSON shape).
const columnMatches = (type, expected, actualJsonShaped) => {
    if (type === 'geo') {
        const exp = parseWktPoint(expected);
        const act = actualJsonShaped;
        if (!exp && !act) return true;
        if (!exp || !act) return false;
        return Math.abs(exp.lat - act.lat) < 1e-9 && Math.abs(exp.lng - act.lng) < 1e-9;
    }
    if (type === 'jsonb') {
        const expParsed = expected == null ? null : JSON.parse(expected);
        return stableStringify(expParsed) === stableStringify(actualJsonShaped ?? null);
    }
    if (type === 'array') {
        return JSON.stringify(expected || []) === JSON.stringify(actualJsonShaped || []);
    }
    // scalar
    if (expected == null && actualJsonShaped == null) return true;
    if (typeof expected === 'number') return Number(actualJsonShaped) === expected;
    if (typeof expected === 'boolean') return actualJsonShaped === expected;
    return String(expected) === String(actualJsonShaped);
};

async function main() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');
    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();

    try {
        if (restoreDir) {
            // ── Restore mode: pg → JSON ──
            const target = path.resolve(restoreDir);
            await fs.mkdir(target, { recursive: true });
            const targetFile = path.join(target, 'platform-db.json');
            let shell = { version: 6 };
            try {
                shell = JSON.parse(await fs.readFile(targetFile, 'utf8'));
            } catch { /* fresh restore shell; readPlatformData normalizes the rest */ }

            shell.production = {};
            for (const table of TABLE_ORDER) {
                const { rows } = await client.query(buildSelect(table));
                shell.production[table] = rows.map((row) => pgRowToJsonShape(table, row));
                console.log(`restored ${table}: ${rows.length} row(s)`);
            }
            await fs.writeFile(targetFile, JSON.stringify(shell, null, 2), 'utf8');
            console.log(`\nRestore written to ${targetFile}`);
            return;
        }

        // ── Parity mode: JSON vs pg, column by column ──
        const db = JSON.parse(await fs.readFile(DB_FILE, 'utf8'));
        const production = db.production || {};
        const mismatches = [];
        let comparedRows = 0;
        let pgOnlyTotal = 0;

        for (const table of TABLE_ORDER) {
            const spec = TABLES[table];
            const defaults = NOT_NULL_DEFAULTS[table] || {};
            const jsonRows = production[table] || [];
            const { rows: pgRows } = await client.query(buildSelect(table));
            const pgById = new Map(pgRows.map((row) => [row[spec.pk], pgRowToJsonShape(table, row)]));

            let pgOnly = pgRows.length - jsonRows.length;
            for (const jsonRow of jsonRows) {
                const actual = pgById.get(jsonRow[spec.pk]);
                if (!actual) {
                    mismatches.push({ table, id: jsonRow[spec.pk], column: '(row missing in pg)' });
                    pgOnly += 1; // keep the arithmetic honest when a row is missing
                    continue;
                }
                comparedRows += 1;
                for (const [col, type] of Object.entries(spec.columns)) {
                    const expected = buildValue(jsonRow, col, type, defaults);
                    if (!columnMatches(type, expected, actual[col])) {
                        mismatches.push({ table, id: jsonRow[spec.pk], column: col });
                    }
                }
            }
            pgOnlyTotal += Math.max(0, pgOnly);
            console.log(`${table}: json=${jsonRows.length} pg=${pgRows.length}${pgOnly > 0 ? ` (${pgOnly} pg-only — expected: reconciled/ahead rows)` : ''}`);
        }

        if (mismatches.length) {
            console.error(`\nPARITY FAILED — ${mismatches.length} mismatch(es):`);
            for (const m of mismatches.slice(0, 40)) console.error(`  ${m.table} ${m.id} :: ${m.column}`);
            process.exit(1);
        }
        console.log(`\nParity passed: ${comparedRows} JSON rows match Postgres column-for-column (${pgOnlyTotal} pg-only rows, expected).`);
    } finally {
        await client.end();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
