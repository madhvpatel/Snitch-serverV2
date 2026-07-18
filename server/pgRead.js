// Read side of the Postgres migration: hydrate data.production.* from pg.
//
// When SNITCH_STORE_DRIVER=pg, readPlatformData() overlays the production
// subtree with rows sourced from Postgres (the system of record) instead of
// the JSON file. Everything downstream — the productionStore seam helpers, the
// async read wrappers, and the direct data.production.* navigations in the
// routes — then transparently reads pg without any call-site change, because
// they all funnel through readPlatformData(). The legacy top-level collections
// (caseLedger, reports, cases, orgs, …) are NOT in pg and stay JSON-sourced.
//
// This is the exact inverse of pgMirror.js's write path, and reuses the same
// shared transform (pgProductionSpec.buildSelect + pgRowToJsonShape) that the
// parity check and DR restore use, so read/write/restore can never drift.
//
// Fail-closed by design: in pg mode a hydration failure must propagate (the
// caller 500s) rather than silently fall back to the stale JSON file — pg is
// authoritative, and serving divergent JSON would defeat the migration. The
// caller (platformStore.readPlatformData) places this OUTSIDE its JSON-recovery
// try/catch precisely so a pg error is not mistaken for file corruption.
//
// Cost: one bulk SELECT per table (run in parallel). Correct and cheap at pilot
// scale (hundreds–low-thousands of rows); at large scale the per-query seam in
// productionStore.js is the successor — the read helpers are already isolated
// so that swap stays surgical. See production-migration-plan.md read-path phase.

import { query } from './db.js';
import { TABLE_ORDER, buildSelect, pgRowToJsonShape } from './pgProductionSpec.js';

// Returns a { table: rows[] } object shaped exactly like data.production.
export const hydrateProductionFromPg = async () => {
    const results = await Promise.all(
        TABLE_ORDER.map(async (table) => {
            const { rows } = await query(buildSelect(table));
            return [table, rows.map((row) => pgRowToJsonShape(table, row))];
        }),
    );
    return Object.fromEntries(results);
};
