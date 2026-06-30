// Backfill the CRM evidence contract onto reports created before contract-v1.
//
// Derives resolution objects from each report's CURRENT field values (no
// reprocessing — Phase 2 re-runs ACR/Demucs and would mutate evidence as a
// side effect). Idempotent: reports that already carry crm_readiness are left
// untouched. Run with the server stopped to avoid racing the JSON store.
//
//   node scripts/backfill-report-contract.mjs        # dry run (default)
//   node scripts/backfill-report-contract.mjs --write # apply

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
    deriveResolutionsFromFks,
    recomputeCrmReadiness,
    defaultLicenseVerdict,
} from '../reportContract.js';

const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dbPath = path.join(serverDir, 'data', 'platform-db.json');
const apply = process.argv.includes('--write');

const db = JSON.parse(fs.readFileSync(dbPath, 'utf8'));
const reports = db.production?.reports || [];

let touched = 0;
for (const report of reports) {
    if (report.crm_readiness) continue; // already under contract — idempotent

    const resolutions = deriveResolutionsFromFks(report);
    report.matched_track_resolution = resolutions.matched_track_resolution;
    report.venue_resolution = resolutions.venue_resolution;
    report.rights_owner_resolution = resolutions.rights_owner_resolution;
    report.merchant_resolution = resolutions.merchant_resolution;
    report.license_verdict = report.license_verdict || defaultLicenseVerdict();
    report.case_grouping_key = report.case_grouping_key || report.submission_id;
    report.crm_readiness = recomputeCrmReadiness(report);

    touched += 1;
    console.log(`  ${report.reference} (${report.processing_stage}) -> venue ${report.venue_resolution.status}, missing [${report.crm_readiness.missing_resolution_fields.join(', ')}]`);
}

console.log(`\n${touched} of ${reports.length} reports backfilled${apply ? '' : ' (dry run)'}.`);
if (apply && touched) {
    fs.writeFileSync(dbPath, JSON.stringify(db, null, 2));
    console.log(`Wrote ${dbPath}`);
} else if (!apply && touched) {
    console.log('Re-run with --write to apply.');
}
