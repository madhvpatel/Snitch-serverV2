// Live write-through mirror: data.production.* → Postgres (Neon).
//
// How it works: mutatePlatformData() snapshots the production tables before
// the mutator runs, diffs them after, and flushes every changed/new row to
// Postgres as an idempotent upsert-by-pk (via the shared pgProductionSpec).
// Diffing — rather than instrumenting each store function — is deliberate:
// several route handlers mutate production rows directly on the draft
// (finalize sets submission fields inline, quick-ID flips sub.status, the
// upload endpoint attaches assets), so change capture at the write points
// would miss real writes. The diff catches every mutation style.
//
// Mode semantics (SNITCH_STORE_DRIVER):
//   'json' — mirror off; nothing here runs.
//   'dual' — JSON is primary. The JSON write commits first; the pg flush is
//            best-effort — a failure is logged + counted, never fails the
//            request. Bias on failure: JSON ahead (correct — JSON is primary);
//            upserts are idempotent so the next touch or a backfill re-run
//            heals the gap.
//   'pg'   — Postgres is the system of record. The pg flush commits FIRST
//            (fail closed: a pg failure fails the whole mutation and the JSON
//            file is not written). If the JSON write fails after pg committed,
//            pg is ahead — the correct bias: evidence is never lost, and the
//            JSON read model resyncs on the next touch / restore script.
//
// Cost: two extra JSON.stringify passes over the production rows per mutation
// (snapshot + diff). The store already stringifies the ENTIRE db to write the
// file each mutation, so this is a bounded constant factor, acceptable at
// pilot scale. Rows are never deleted from production tables today; a
// shrinking table logs a loud warning (erasure lands with the Phase 6 GDPR
// deletion flow, which will extend this).

import { getStoreDriver, withTransaction } from './db.js';
import { TABLE_ORDER, TABLES, upsertRowWithClient } from './pgProductionSpec.js';

// 'off' | 'dual' | 'pg'
export const mirrorMode = () => {
    const driver = getStoreDriver();
    if ((driver === 'pg' || driver === 'dual') && process.env.DATABASE_URL) return driver;
    return 'off';
};

const status = {
    flushes: 0,
    mirroredRows: 0,
    failedFlushes: 0,
    lastFlushAt: null,
    lastError: null,
};

export const getMirrorStatus = () => ({ mode: mirrorMode(), ...status });

export const snapshotProductionTables = (data) => {
    const snapshot = {};
    for (const table of TABLE_ORDER) {
        const rows = data.production?.[table] || [];
        const byPk = new Map();
        const pk = TABLES[table].pk;
        for (const row of rows) byPk.set(row[pk], JSON.stringify(row));
        snapshot[table] = byPk;
    }
    return snapshot;
};

const diffProductionTables = (before, data) => {
    const changes = [];
    for (const table of TABLE_ORDER) {
        const rows = data.production?.[table] || [];
        const prev = before[table] || new Map();
        const pk = TABLES[table].pk;
        const tableChanges = [];
        for (const row of rows) {
            if (prev.get(row[pk]) !== JSON.stringify(row)) {
                tableChanges.push({ table, row });
            }
        }
        // Key-rotation approval flips one row active→retired and another
        // pending→active in the same mutation. The device_keys_one_active
        // partial unique index (001_core_and_identity.sql) is checked per
        // statement, so the row LEAVING 'active' must be upserted before the
        // row BECOMING 'active' — otherwise the flush transiently holds two
        // active keys for the install and aborts. Stable partition: non-active
        // rows first; array order within each partition is preserved.
        if (table === 'device_keys' && tableChanges.length > 1) {
            tableChanges.sort((a, b) => Number(a.row.status === 'active') - Number(b.row.status === 'active'));
        }
        changes.push(...tableChanges);
        if (rows.length < prev.size) {
            console.warn(`[pg-mirror] ${table} shrank (${prev.size} → ${rows.length}) — deletes are not mirrored yet (Phase 6 erasure flow)`);
        }
    }
    return changes;
};

// Flushes the diff to Postgres in one transaction, in FK-safe table order.
// `fatal: true` (pg mode) rethrows on failure; `fatal: false` (dual mode)
// logs + counts and returns.
export const flushProductionMirror = async ({ before, data, fatal }) => {
    const changes = diffProductionTables(before, data);
    if (!changes.length) return { mirrored: 0 };

    try {
        await withTransaction(async (client) => {
            for (const { table, row } of changes) {
                await upsertRowWithClient(client, table, row);
            }
        });
        status.flushes += 1;
        status.mirroredRows += changes.length;
        status.lastFlushAt = new Date().toISOString();
        return { mirrored: changes.length };
    } catch (error) {
        status.failedFlushes += 1;
        status.lastError = { message: error.message, at: new Date().toISOString() };
        console.error(`[pg-mirror] flush of ${changes.length} row(s) failed: ${error.message}`);
        if (fatal) {
            throw new Error(`Postgres write failed (SNITCH_STORE_DRIVER=pg is fail-closed): ${error.message}`);
        }
        return { mirrored: 0, failed: changes.length };
    }
};
