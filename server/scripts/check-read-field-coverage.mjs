// Read-path field-coverage gate.
//
// When SNITCH_STORE_DRIVER=pg, reads of the production.* tables come from
// Postgres (server/pgRead.js hydrates data.production from pg). Hydration can
// only return the columns pgProductionSpec.js knows about — any field that
// lives on a JSON production row but was never added to TABLES[t].columns
// silently becomes `undefined` on every pg-sourced read.
//
// This is invisible to pg-parity and the restore drill: both iterate
// TABLES[t].columns and are structurally blind to fields outside the spec.
// So this script is the dedicated guard. It compares, per table:
//   (a) every top-level key present on any REAL row in the live JSON store, and
//   (b) every top-level key on a fresh factory row (productionSchema.js),
// against the spec columns. Anything not covered is a read regression — the
// field would vanish the moment reads move to pg (and it's already silently
// dropped by the restore/DR path today).
//
// Exit 1 if any uncovered field is found, so this can gate CI and releases.
//
// Usage:
//   node server/scripts/check-read-field-coverage.mjs            # live store
//   SNITCH_DATA_DIR=/path node server/scripts/check-read-field-coverage.mjs

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';

import { TABLE_ORDER, TABLES } from '../pgProductionSpec.js';
import {
    makeMobileUser, makeDeviceInstall, makeDeviceKey, makeIdentityEvent,
    makeCaptureSession, makeAsset, makeVenue, makeSubmission, makeReport,
    makeProcessingJob,
} from '../productionSchema.js';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const DATA_DIR = process.env.SNITCH_DATA_DIR
    ? path.resolve(process.env.SNITCH_DATA_DIR)
    : path.join(serverDir, 'data');
const DB_FILE = path.join(DATA_DIR, 'platform-db.json');

// A fresh factory row per table — catches canonical fields that happen to be
// absent from every current row but would still be read off future rows.
const FACTORY = {
    mobile_users: () => makeMobileUser({}),
    device_installs: () => makeDeviceInstall({}),
    device_keys: () => makeDeviceKey({}),
    identity_events: () => makeIdentityEvent({}),
    capture_sessions: () => makeCaptureSession({}),
    assets: () => makeAsset({}),
    venues: () => makeVenue({}),
    submissions: () => makeSubmission({}),
    reports: () => makeReport({}),
    processing_jobs: () => makeProcessingJob({}),
};

async function main() {
    const db = JSON.parse(await fs.readFile(DB_FILE, 'utf8'));
    const production = db.production || {};

    let uncoveredTotal = 0;
    const summary = [];

    for (const table of TABLE_ORDER) {
        const specCols = new Set(Object.keys(TABLES[table].columns));
        const rows = Array.isArray(production[table]) ? production[table] : [];

        // Union of keys across all real rows + the factory shape.
        const seen = new Map(); // key -> { count, sample }
        const observe = (row) => {
            for (const key of Object.keys(row || {})) {
                const entry = seen.get(key) || { count: 0, sample: row[key] };
                entry.count += 1;
                seen.set(key, entry);
            }
        };
        for (const row of rows) observe(row);
        try { observe(FACTORY[table]()); } catch { /* factory needs no args here */ }

        const uncovered = [...seen.keys()].filter((k) => !specCols.has(k)).sort();
        // Spec columns that never appear on any observed row — informational
        // only (always-NULL/default columns are fine; not a read regression).
        const observedKeys = new Set(seen.keys());
        const unusedSpecCols = [...specCols].filter((c) => !observedKeys.has(c)).sort();

        uncoveredTotal += uncovered.length;
        summary.push({ table, rows: rows.length, uncovered, unusedSpecCols, seen });
    }

    for (const { table, rows, uncovered, unusedSpecCols, seen } of summary) {
        if (uncovered.length) {
            console.log(`\n✗ ${table} (${rows} rows): ${uncovered.length} UNCOVERED field(s) — would become undefined on pg reads:`);
            for (const key of uncovered) {
                const { count, sample } = seen.get(key);
                const shown = typeof sample === 'object' ? JSON.stringify(sample)?.slice(0, 80) : String(sample);
                console.log(`    - ${key}  (on ${count} row(s), e.g. ${shown})`);
            }
        } else {
            console.log(`✓ ${table} (${rows} rows): all fields covered by spec${unusedSpecCols.length ? `  [${unusedSpecCols.length} always-empty spec col(s)]` : ''}`);
        }
    }

    if (uncoveredTotal) {
        console.error(`\nFIELD-COVERAGE FAILED — ${uncoveredTotal} uncovered field(s). Add them to pgProductionSpec.js + a migration before enabling pg reads.`);
        process.exit(1);
    }
    console.log('\nField coverage OK — every production-row field maps to a spec column. Safe to source reads from Postgres.');
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
