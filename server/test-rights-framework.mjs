import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import { strToU8, zipSync } from 'fflate';

import {
    AUTHORITY_SCOPE,
    buildUnavailableRightsActionability,
    CLAIM_STATE,
    deterministicRecordingCandidateKeys,
    evaluateRightsActionability,
} from './rights/domain.js';
import { diffMappedVersions } from './rights/mapping.js';
import { validateRightsImport } from './rights/importService.js';

const fixture = (name) => new URL(`./rights/fixtures/${name}`, import.meta.url);
const loadJson = async (name) => JSON.parse(await fs.readFile(fixture(name), 'utf8'));

const csvProfile = await loadJson('recording-rights.csv.mapping.json');
const csvValidation = await validateRightsImport({
    buffer: await fs.readFile(fixture('fictional-recording-rights-v1.csv')),
    format: 'csv',
    profile: csvProfile,
});
assert.equal(csvValidation.summary.row_count, 8);
assert.equal(csvValidation.summary.accepted_count, 8);
assert.equal(csvValidation.summary.rejected_count, 0);
assert.equal(csvValidation.summary.quarantined_count, 0);
assert.equal(csvValidation.summary.is_publishable, true);
assert.equal(csvValidation.rows.find((row) => row.mapped.recording.source_recording_id === 'REC-FIC-002')?.warnings[0], 'missing_isrc');

const conflictValidation = await validateRightsImport({
    buffer: await fs.readFile(fixture('fictional-recording-conflicts.csv')),
    format: 'csv',
    profile: csvProfile,
});
assert.equal(conflictValidation.summary.quarantined_count, 4);
assert.equal(conflictValidation.rows.filter((row) => row.reasonCodes.includes('duplicate_identifier_conflict')).length, 2);
assert.equal(conflictValidation.rows.filter((row) => row.reasonCodes.includes('mandate_share_conflict')).length, 2);

const jsonValidation = await validateRightsImport({
    buffer: await fs.readFile(fixture('fictional-recording-rights.json')),
    format: 'json',
    profile: await loadJson('recording-rights.json.mapping.json'),
});
assert.equal(jsonValidation.summary.accepted_count, 2);

const xmlEscape = (value) => String(value).replace(/[&<>"']/g, (character) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&apos;',
})[character]);
const column = (index) => {
    let value = index + 1;
    let result = '';
    while (value > 0) {
        const remainder = (value - 1) % 26;
        result = String.fromCharCode(65 + remainder) + result;
        value = Math.floor((value - 1) / 26);
    }
    return result;
};
const xlsxRows = [
    ['source_recording_id', 'recording_title', 'isrc', 'rights_party_id', 'rights_party_name', 'source_mandate_id', 'mandate_role', 'territories'],
    ['FIC-XLSX-001', 'Fictional Workbook Song', 'ZZFIC2600001', 'FIC-XLSX-PARTY', 'Fictional Workbook Party', 'FIC-XLSX-MANDATE', 'controller', 'IN'],
];
const worksheetRows = xlsxRows.map((row, rowIndex) => (
    `<row r="${rowIndex + 1}">${row.map((value, columnIndex) => (
        `<c r="${column(columnIndex)}${rowIndex + 1}" t="inlineStr"><is><t>${xmlEscape(value)}</t></is></c>`
    )).join('')}</row>`
)).join('');
const xlsxBuffer = Buffer.from(zipSync({
    '[Content_Types].xml': strToU8('<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>'),
    '_rels/.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>'),
    'xl/workbook.xml': strToU8('<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="Rights" sheetId="1" r:id="rId1"/></sheets></workbook>'),
    'xl/_rels/workbook.xml.rels': strToU8('<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/></Relationships>'),
    'xl/worksheets/sheet1.xml': strToU8(`<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${worksheetRows}</sheetData></worksheet>`),
}));
const xlsxValidation = await validateRightsImport({
    buffer: xlsxBuffer,
    format: 'xlsx',
    sheetName: 'Rights',
    profile: await loadJson('recording-rights.xlsx.mapping.json'),
});
assert.equal(xlsxValidation.summary.accepted_count, 1);

const unavailable = buildUnavailableRightsActionability({ evidenceReviewable: true });
assert.equal(unavailable.operations_actionable, false);
assert.ok(unavailable.blocking_reason_codes.includes('authoritative_rights_source_unavailable'));
assert.ok(unavailable.blocking_reason_codes.includes('licence_not_assessed'));

const source = {
    id: 'source-authoritative',
    source_class: 'authoritative',
    status: 'active',
    publication_state: 'active',
    authority_scopes: Object.values(AUTHORITY_SCOPE),
};
const decisions = [
    { subject_type: 'recording_identity', decision_type: 'confirm', decision_state: CLAIM_STATE.ANALYST_SOURCED, recording_id: 'recording-1', created_at: '2026-01-01T00:00:00Z' },
    { subject_type: 'sound_recording_rights', decision_type: 'confirm', decision_state: CLAIM_STATE.ANALYST_SOURCED, rights_mandate_id: 'mandate-1', territory_code: 'IN', use_type: 'public_performance', created_at: '2026-01-01T00:00:01Z' },
    { subject_type: 'venue_identity', decision_type: 'confirm', decision_state: CLAIM_STATE.ANALYST_SOURCED, rights_venue_id: 'venue-1', created_at: '2026-01-01T00:00:02Z' },
    { subject_type: 'venue_licence', decision_type: 'confirm', decision_state: CLAIM_STATE.ANALYST_SOURCED, licence_id: 'licence-1', territory_code: 'IN', use_type: 'public_performance', created_at: '2026-01-01T00:00:03Z' },
];
const actionableInput = {
    report: { id: 'report-1', created_at: '2026-01-15T00:00:00Z' },
    submission: { id: 'submission-1' },
    sources: [source],
    candidates: [{
        candidate_type: 'recording',
        recording_id: 'recording-1',
        source_class: 'authoritative',
        authority_scopes: [AUTHORITY_SCOPE.RECORDING_IDENTITY],
        publication_state: 'active',
        state: CLAIM_STATE.CANDIDATE,
    }],
    decisions,
    mandates: [{
        id: 'mandate-1',
        source_class: 'authoritative',
        authority_scopes: [AUTHORITY_SCOPE.SOUND_RECORDING_RIGHTS],
        publication_state: 'active',
        effective_from: '2026-01-01',
        effective_through: '2026-12-31',
        mandate_status: 'active',
        use_type: 'public_performance',
        included_territories: ['IN'],
        excluded_territories: [],
    }],
    licences: [{
        id: 'licence-1',
        source_class: 'authoritative',
        authority_scopes: [AUTHORITY_SCOPE.VENUE_LICENSE],
        publication_state: 'active',
        effective_from: '2026-01-01',
        effective_through: '2026-12-31',
        licence_status: 'active',
        use_type: 'public_performance',
        included_territories: ['IN'],
        excluded_territories: [],
        rights_venue_ids: ['venue-1'],
    }],
    evaluationTerritory: 'IN',
    evaluationUseType: 'public_performance',
    evaluationTime: '2026-01-15T00:00:00Z',
    evidenceReviewable: true,
};
const actionable = evaluateRightsActionability(actionableInput);
assert.equal(actionable.operations_actionable, true);
assert.deepEqual(actionable.blocking_reason_codes, []);
assert.equal(actionable.dimensions.recording_identity, CLAIM_STATE.AUTHORITATIVE);
assert.equal(actionable.dimensions.sound_recording_rights, CLAIM_STATE.AUTHORITATIVE);
assert.equal(actionable.dimensions.venue_licence, CLAIM_STATE.AUTHORITATIVE);

const expired = evaluateRightsActionability({
    ...actionableInput,
    evaluationTime: '2027-01-15T00:00:00Z',
});
assert.equal(expired.operations_actionable, false);
assert.ok(expired.blocking_reason_codes.includes('rights_mandate_not_effective'));
assert.ok(expired.blocking_reason_codes.includes('licence_not_effective'));

const territoryMismatch = evaluateRightsActionability({
    ...actionableInput,
    evaluationTerritory: 'GB',
});
assert.equal(territoryMismatch.operations_actionable, false);
assert.ok(territoryMismatch.blocking_reason_codes.includes('territory_not_confirmed'));
assert.ok(territoryMismatch.blocking_reason_codes.includes('licence_scope_not_confirmed'));

const mandateConflict = evaluateRightsActionability({
    ...actionableInput,
    candidates: [
        ...actionableInput.candidates,
        { candidate_type: 'rights_mandate', rights_mandate_id: 'mandate-1', state: CLAIM_STATE.CONFLICTING },
    ],
});
assert.equal(mandateConflict.operations_actionable, false);
assert.equal(mandateConflict.dimensions.sound_recording_rights, CLAIM_STATE.CONFLICTING);
assert.ok(mandateConflict.blocking_reason_codes.includes('rights_mandate_conflict'));

const licenceConflict = evaluateRightsActionability({
    ...actionableInput,
    candidates: [
        ...actionableInput.candidates,
        { candidate_type: 'licence', licence_id: 'licence-1', state: CLAIM_STATE.CONFLICTING },
    ],
});
assert.equal(licenceConflict.operations_actionable, false);
assert.equal(licenceConflict.dimensions.venue_licence, CLAIM_STATE.CONFLICTING);
assert.ok(licenceConflict.blocking_reason_codes.includes('licence_conflict'));

const externalKeys = deterministicRecordingCandidateKeys({
    isrc: 'zz-fic-26-00001',
    musicbrainz_id: 'ABCDEF',
    matched_track_id: 'provider-match-1',
});
assert.deepEqual(externalKeys[0], {
    candidateType: 'catalogue_lookup',
    identifierScheme: 'ISRC',
    identifierValue: 'ZZFIC2600001',
    matchRule: 'exact_normalized_isrc',
});
assert.equal(externalKeys.filter((candidate) => candidate.candidateType === 'external_provider').length, 2);
assert.ok(externalKeys.filter((candidate) => candidate.candidateType === 'external_provider')
    .every((candidate) => candidate.matchRule.endsWith('claim_only')));

const mappedDiff = diffMappedVersions(
    [{ recording: { source_recording_id: 'one', title: 'Before' } }],
    [
        { recording: { source_recording_id: 'one', title: 'After' } },
        { recording: { source_recording_id: 'two', title: 'Added' } },
    ],
    'recording_rights',
);
assert.equal(mappedDiff.added.length, 1);
assert.equal(mappedDiff.changed.length, 1);
assert.equal(mappedDiff.removed.length, 0);

const migration = await fs.readFile(new URL('./migrations/010_music_rights_framework.sql', import.meta.url), 'utf8');
assert.doesNotMatch(migration, /\b(DROP|TRUNCATE)\b/i);
assert.match(migration, /rights_import_raw_rows/);
assert.match(migration, /rights_analyst_decisions/);
assert.match(migration, /rights_report_evaluations/);
assert.match(migration, /append-only/i);
assert.match(migration, /publication_state/);

const route = await fs.readFile(new URL('./routes/authorityPrototype.js', import.meta.url), 'utf8');
assert.match(route, /operations_actionable/);
assert.match(route, /rights_framework_unavailable/);
assert.match(route, /Legacy rights-owner assignment cannot establish ownership/);

console.log('music rights source-neutral mapping, resolution and readiness contract: PASS');
