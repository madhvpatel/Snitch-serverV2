// Backfills data.production.* from platform-db.json into Postgres (Neon).
// Non-destructive, idempotent: every table is upserted by its primary key, so
// this can be re-run safely (e.g. nightly during the dual-write window
// described in production-migration-plan.md §5.5). It does not touch the JSON
// store or delete anything.
//
// Column lists are explicit per table (not "insert whatever keys exist") so
// that older rows missing a field the schema later grew (see analyst_stage /
// isrc on early report rows — a real example hit during this backfill) fill
// in as SQL NULL rather than erroring or silently dropping the row.
//
// Usage: node server/scripts/backfill-postgres.mjs [--verify-only]

import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';
import pg from 'pg';

// Column specs + upsert live in the shared pgProductionSpec so this backfill,
// the live pgMirror, and the parity/restore script can never drift apart.
import { TABLE_ORDER, upsertRowWithClient } from '../pgProductionSpec.js';

const serverDir = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

const DATA_DIR = process.env.SNITCH_DATA_DIR
    ? path.resolve(process.env.SNITCH_DATA_DIR)
    : path.join(serverDir, 'data');
const DB_FILE = path.join(DATA_DIR, 'platform-db.json');
const verifyOnly = process.argv.includes('--verify-only');

// Reconciliation (production-db-design.md step 10): device_installs/submissions
// can reference a mobile_user_id that production.mobile_users never mirrored
// (mirrorMobileUser only runs on some code paths — a real gap this backfill
// surfaced on the live pilot store: 2 installs pointed at a user that only
// ever existed in the legacy `mobileUsers` collection). Rather than fail the
// FK or fabricate a user, pull the missing rows from the legacy collection in
// the same shape mirrorMobileUser produces, so the referenced identity is
// real, not synthesized. Any id that resolves in NEITHER place is left to
// fail loudly — that would be a genuinely dangling reference worth fixing by
// hand, not backfilling over.
const reconcileMobileUsers = (db) => {
    const production = db.production || {};
    const prodUsers = production.mobile_users || [];
    const prodIds = new Set(prodUsers.map((u) => u.id));
    const legacyUsers = db.mobileUsers || [];
    const legacyById = new Map(legacyUsers.map((u) => [u.id, u]));

    const referenced = new Set();
    for (const install of production.device_installs || []) {
        if (install.mobile_user_id) referenced.add(install.mobile_user_id);
    }
    for (const submission of production.submissions || []) {
        if (submission.mobile_user_id) referenced.add(submission.mobile_user_id);
    }

    const recovered = [];
    for (const id of referenced) {
        if (prodIds.has(id)) continue;
        const legacy = legacyById.get(id);
        if (!legacy) continue; // genuinely dangling — surfaced by the FK error, not silenced here
        recovered.push({
            id: legacy.id,
            email: legacy.email ?? null,
            display_name: legacy.displayName ?? null,
            referral_code: legacy.referralCode ?? null,
            trust_tier: legacy.trustTier ?? 'new',
            status: legacy.status ?? 'active',
            restrictions: Array.isArray(legacy.restrictions) ? legacy.restrictions : [],
            submission_count: legacy.submissionCount ?? 0,
            confirmed_count: legacy.confirmedCount ?? 0,
            total_rewards_inr: legacy.totalRewardsInr ?? 0,
            password_hash: legacy.passwordHash ?? null,
            password_salt: legacy.passwordSalt ?? null,
            created_at: legacy.createdAt || new Date().toISOString(),
            updated_at: legacy.updatedAt || new Date().toISOString(),
        });
    }
    if (recovered.length) {
        console.log(`Reconciled ${recovered.length} mobile_user(s) from the legacy collection (referenced by installs/submissions but never mirrored):`);
        for (const u of recovered) console.log(`  ${u.id} (${u.email || 'no email'})`);
    }
    return [...prodUsers, ...recovered];
};

// Same pattern for assets: derived-audio/stem/frame assets are written by the
// pipeline's legacy `saveAsset()` path into top-level data.assets (camelCase),
// never mirrored into production.assets (snake_case) — only raw-video assets
// go there today (via the v2 upload endpoint). DATA-MODEL.md calls this out as
// the asset-store duplication; this backfill surfaced 3 concrete dangling
// derived_audio_asset_id refs on the live pilot store. Recover from the legacy
// collection rather than fabricate or drop the reference.
const reconcileAssets = (db) => {
    const production = db.production || {};
    const prodAssets = production.assets || [];
    const prodIds = new Set(prodAssets.map((a) => a.id));
    const legacyAssets = db.assets || [];
    const legacyById = new Map(legacyAssets.map((a) => [a.id, a]));

    const referenced = new Set();
    for (const s of production.submissions || []) {
        if (s.raw_video_asset_id) referenced.add(s.raw_video_asset_id);
        if (s.derived_audio_asset_id) referenced.add(s.derived_audio_asset_id);
    }
    for (const r of production.reports || []) {
        for (const id of r.frame_asset_ids || []) referenced.add(id);
    }
    for (const j of production.processing_jobs || []) {
        if (j.input_asset_id) referenced.add(j.input_asset_id);
        for (const id of j.output_asset_ids || []) referenced.add(id);
    }

    const recovered = [];
    for (const id of referenced) {
        if (prodIds.has(id)) continue;
        const legacy = legacyById.get(id);
        if (!legacy) continue; // genuinely dangling — left to fail loudly, not silenced
        recovered.push({
            id: legacy.id,
            kind: legacy.kind ?? 'unknown',
            storage_provider: 'local',
            bucket: null,
            object_key: legacy.relativePath ?? null,
            public_url: null,
            file_name: legacy.fileName ?? null,
            mime_type: legacy.mimeType ?? null,
            size_bytes: legacy.sizeBytes ?? null,
            sha256: null,
            metadata: legacy.metadata ?? {},
            created_at: legacy.createdAt || new Date().toISOString(),
        });
    }
    if (recovered.length) {
        console.log(`Reconciled ${recovered.length} asset(s) from the legacy data.assets collection (referenced by submissions/reports/jobs but never mirrored to production.assets):`);
        for (const a of recovered) console.log(`  ${a.id} (${a.kind})`);
    }
    return [...prodAssets, ...recovered];
};

async function main() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set');

    const db = JSON.parse(await fs.readFile(DB_FILE, 'utf8'));
    const production = db.production || {};
    production.mobile_users = reconcileMobileUsers(db);
    production.assets = reconcileAssets(db);

    const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();

    try {
        const summary = [];
        for (const table of TABLE_ORDER) {
            const rows = production[table] || [];
            if (!verifyOnly) {
                for (const row of rows) {
                    await upsertRowWithClient(client, table, row);
                }
            }
            const { rows: countRows } = await client.query(`SELECT count(*)::int AS n FROM ${table}`);
            summary.push({ table, jsonCount: rows.length, pgCount: countRows[0].n });
        }

        console.log((verifyOnly ? 'Verify-only — ' : 'Backfill complete — ') + 'row counts:');
        let allMatch = true;
        for (const row of summary) {
            const match = row.jsonCount === row.pgCount;
            if (!match) allMatch = false;
            console.log(`  ${match ? 'ok  ' : 'FAIL'} ${row.table}: json=${row.jsonCount} pg=${row.pgCount}`);
        }
        if (!allMatch) {
            console.error('\nParity check FAILED — pg counts do not match the JSON store.');
            process.exit(1);
        }
        console.log('\nParity check passed — Postgres matches the JSON store for all production tables.');
    } finally {
        await client.end();
    }
}

main().catch((error) => {
    console.error(error.message);
    process.exit(1);
});
