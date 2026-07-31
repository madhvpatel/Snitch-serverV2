import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import pg from 'pg';

import {
    diffCatalogueVersionsWithClient,
    importRightsFileWithClient,
    publishCatalogueVersionWithClient,
    rollbackCatalogueVersionWithClient,
} from './rights/importService.js';
import {
    evaluateReportRightsWithClient,
    recordRightsAnalystDecisionWithClient,
} from './rights/resolutionRepository.js';

const connectionString = process.env.MIGRATION_DATABASE_URL;
if (!connectionString) {
    throw new Error('MIGRATION_DATABASE_URL must identify an already-migrated disposable local PostGIS database');
}
const target = new URL(connectionString);
if (!['127.0.0.1', 'localhost', '::1'].includes(target.hostname)
    || !/(test|uat|disposable)/i.test(target.pathname)) {
    throw new Error('Refusing rights integration verification against a non-local or non-test/UAT database');
}

const fixture = (name) => new URL(`./rights/fixtures/${name}`, import.meta.url);
const recordingProfile = JSON.parse(await fs.readFile(fixture('recording-rights.csv.mapping.json'), 'utf8'));
const venueProfile = JSON.parse(await fs.readFile(fixture('venue-licence.csv.mapping.json'), 'utf8'));
const recordingHeader = (await fs.readFile(fixture('fictional-recording-rights-v1.csv'), 'utf8')).split('\n')[0];
const venueHeader = (await fs.readFile(fixture('fictional-venue-licences.csv'), 'utf8')).split('\n')[0];
const recordingRow = (title) => [
    'REC-INT-001', title, '', 'Fictional Integration Artist',
    'PER-INT-001', 'Fictional Integration Artist', 'primary_artist',
    'LBL-INT-001', 'Fictional Integration Label', 'ZZFIC2699999',
    '', '', '', '', '', 'Fictional Integration Release', '2026-01-01', '180000',
    'PTY-INT-001', 'Fictional Integration Rights Party', 'rights_owner',
    'MAN-INT-001', 'sound_recording', 'controller', 'background_music',
    '100', 'IN', '', '2026-01-01', '2026-12-31', 'active', '',
].join(',');
const venueRow = [
    'LSEE-INT-001', 'Fictional Integration Licensee', 'Fictional Integration Venue',
    'VEN-INT-001', 'Fictional Integration Venue', '1 Test Road', 'Test City',
    '000001', 'IN', 'whole_site', 'LIC-INT-001', 'active', 'TEST-PRODUCT',
    'background_music', '2026-01-01', '2026-12-31', 'IN',
    'Fictional integration scope', '',
].join(',');
const csvBuffer = (header, row) => Buffer.from(`${header}\n${row}\n`, 'utf8');

const actor = {
    type: 'authority_user',
    id: 'rights-test-admin',
    orgId: 'rights-test-org-a',
    role: 'admin',
    isPlatformAdmin: true,
};
const pool = new pg.Pool({ connectionString, max: 1 });
const client = await pool.connect();

const createSourceAndProfile = async ({ sourceKey, scopes, profile }) => {
    const source = (await client.query(
        `INSERT INTO rights_data_sources
         (owner_org_id, source_key, display_name, source_class, authority_scopes,
          jurisdiction_codes, policy_confirmation, authority_confirmed_by,
          authority_confirmed_at, created_by)
         VALUES ($1,$2,$3,'authoritative',$4,$5,$6::jsonb,$7,now(),$7)
         RETURNING *`,
        [actor.orgId, sourceKey, `Fictional ${sourceKey}`, scopes, ['TEST'],
            JSON.stringify({ fixture_only: true, no_ppl_data: true, approved_for_disposable_test: true }), actor.id],
    )).rows[0];
    const mapping = (await client.query(
        `INSERT INTO rights_mapping_profiles
         (data_source_id, name, profile_version, entity_type, input_format,
          mapping_definition, status, approved_by, approved_at, created_by)
         VALUES ($1,$2,1,$3,$4,$5::jsonb,'approved',$6,now(),$6)
         RETURNING *`,
        [source.id, `${sourceKey}-mapping`, profile.entityType, profile.inputFormat,
            JSON.stringify({ fields: profile.fields }), actor.id],
    )).rows[0];
    return { source, mapping };
};

const savepointRejects = async (sql, params, pattern) => {
    await client.query('SAVEPOINT expected_rejection');
    let error = null;
    try {
        await client.query(sql, params);
    } catch (caught) {
        error = caught;
    }
    await client.query('ROLLBACK TO SAVEPOINT expected_rejection');
    assert.ok(error);
    assert.match(error.message, pattern);
};

try {
    await client.query('BEGIN');
    await client.query(
        `INSERT INTO pilot_organizations (id, name) VALUES
         ('rights-test-org-a','Fictional Rights Test Org A'),
         ('rights-test-org-b','Fictional Rights Test Org B')`,
    );
    await client.query(
        `INSERT INTO submissions (id, reference, status, created_at)
         VALUES ('rights-test-submission','RIGHTS-TEST-SUBMISSION','processed','2026-07-15T10:00:00Z')`,
    );
    await client.query(
        `INSERT INTO venues (id, name, address, city)
         VALUES ('rights-test-observed-venue','Fictional Integration Venue','1 Test Road','Test City')`,
    );
    await client.query(
        `INSERT INTO reports
         (id, reference, submission_id, venue_id, isrc, title, artist, label,
          rights_owner_org_id, created_at)
         VALUES
         ('rights-test-report','RIGHTS-TEST-REPORT','rights-test-submission',
          'rights-test-observed-venue','ZZFIC2699999','Fictional Integration Song',
          'Fictional Integration Artist','Fictional Integration Label',
          'rights-test-org-a','2026-07-15T10:00:00Z')`,
    );

    const recording = await createSourceAndProfile({
        sourceKey: 'fictional-recording-authority',
        scopes: ['recording_identity', 'sound_recording_rights'],
        profile: recordingProfile,
    });
    const venue = await createSourceAndProfile({
        sourceKey: 'fictional-licence-authority',
        scopes: ['venue_licence'],
        profile: venueProfile,
    });

    const importRecording = (buffer, label) => importRightsFileWithClient(client, {
        dataSourceId: recording.source.id,
        mappingProfileId: recording.mapping.id,
        ownerOrgId: actor.orgId,
        fileName: `${label}.csv`,
        mediaType: 'text/csv',
        format: 'csv',
        buffer,
        versionLabel: label,
        importedBy: actor.id,
    });
    const recordingV1 = await importRecording(
        csvBuffer(recordingHeader, recordingRow('Fictional Integration Song')),
        'fictional-recording-v1',
    );
    assert.equal(recordingV1.validation.summary.accepted_count, 1);
    const duplicate = await importRecording(
        csvBuffer(recordingHeader, recordingRow('Fictional Integration Song')),
        'fictional-recording-v1-duplicate-name-is-ignored',
    );
    assert.equal(duplicate.duplicate, true);
    assert.equal(duplicate.batch.catalogue_version_id, recordingV1.catalogueVersion.id);
    await assert.rejects(
        publishCatalogueVersionWithClient(client, {
            catalogueVersionId: recordingV1.catalogueVersion.id,
            actorId: actor.id,
            actorType: actor.type,
            reason: 'test_without_human_approval',
            humanApproved: false,
        }),
        /explicit authenticated human approval/,
    );
    await publishCatalogueVersionWithClient(client, {
        catalogueVersionId: recordingV1.catalogueVersion.id,
        actorId: actor.id,
        actorType: actor.type,
        requestId: 'recording-v1-publish',
        reason: 'fictional_test_publication',
        humanApproved: true,
    });

    const venueImport = await importRightsFileWithClient(client, {
        dataSourceId: venue.source.id,
        mappingProfileId: venue.mapping.id,
        ownerOrgId: actor.orgId,
        fileName: 'fictional-venue-v1.csv',
        mediaType: 'text/csv',
        format: 'csv',
        buffer: csvBuffer(venueHeader, venueRow),
        versionLabel: 'fictional-venue-v1',
        importedBy: actor.id,
    });
    await publishCatalogueVersionWithClient(client, {
        catalogueVersionId: venueImport.catalogueVersion.id,
        actorId: actor.id,
        actorType: actor.type,
        requestId: 'venue-v1-publish',
        reason: 'fictional_test_publication',
        humanApproved: true,
    });

    await assert.rejects(
        evaluateReportRightsWithClient(client, {
            reportId: 'rights-test-report',
            actor: { ...actor, id: 'org-b-analyst', orgId: 'rights-test-org-b', isPlatformAdmin: false },
        }),
        (error) => error.status === 404,
    );

    let evaluation = await evaluateReportRightsWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'initial-evaluation',
    });
    assert.equal(evaluation.evaluation.operations_actionable, false);
    assert.ok(evaluation.evaluation.blocking_reason_codes.includes('human_review_required'));

    const candidate = async (type) => (await client.query(
        `SELECT c.* FROM rights_resolution_candidates c
         JOIN rights_catalogue_versions v ON v.id = c.catalogue_version_id
         WHERE c.report_id = 'rights-test-report' AND c.candidate_type = $1
           AND v.publication_state = 'active'
         ORDER BY c.created_at DESC, c.id DESC LIMIT 1`,
        [type],
    )).rows[0];
    const decide = async (subjectType, candidateType, reasonCode, scope = {}, requestSuffix = '') => {
        const selected = await candidate(candidateType);
        assert.ok(selected, `Missing ${candidateType} candidate`);
        return recordRightsAnalystDecisionWithClient(client, {
            reportId: 'rights-test-report',
            actor,
            requestId: `decision-${subjectType}${requestSuffix}`,
            decisionType: 'confirm',
            subjectType,
            candidateId: selected.id,
            reasonCode,
            effectiveAt: '2026-07-15T10:00:00Z',
            ...scope,
        });
    };
    const recordingDecision = await decide('recording_identity', 'recording', 'exact_identifier_verified');
    const duplicateDecision = await recordRightsAnalystDecisionWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'decision-recording_identity',
        decisionType: 'confirm',
        subjectType: 'recording_identity',
        candidateId: recordingDecision.decision.candidate_id,
        reasonCode: 'exact_identifier_verified',
    });
    assert.equal(duplicateDecision.duplicate, true);
    assert.equal(
        Number((await client.query(`SELECT count(*) FROM rights_analyst_decisions WHERE subject_type = 'recording_identity'`)).rows[0].count),
        1,
    );

    await decide('venue_identity', 'venue', 'venue_link_verified');
    await decide('sound_recording_rights', 'rights_mandate', 'territory_confirmed', {
        territoryCode: 'IN',
        useType: 'background_music',
    });
    evaluation = await decide('venue_licence', 'licence', 'licence_scope_verified', {
        territoryCode: 'IN',
        useType: 'background_music',
    });
    assert.equal(evaluation.evaluation.operations_actionable, true);
    assert.deepEqual(evaluation.evaluation.blocking_reason_codes, []);

    const report = (await client.query(
        `SELECT rights_actionability, report_evidence_version, report_evidence_hash
         FROM reports WHERE id = 'rights-test-report'`,
    )).rows[0];
    assert.equal(report.rights_actionability.operations_actionable, true);
    assert.ok(Number(report.report_evidence_version) >= 5);
    assert.match(report.report_evidence_hash, /^[0-9a-f]{64}$/);
    assert.ok(Number((await client.query(
         `SELECT count(*) FROM evidence_custody_events
         WHERE submission_id = 'rights-test-submission' AND event_type = 'report.rights_evaluated'`,
    )).rows[0].count) >= 5);

    const rawRowId = (await client.query('SELECT id FROM rights_import_raw_rows ORDER BY id LIMIT 1')).rows[0].id;
    await savepointRejects(
        'UPDATE rights_import_batches SET file_name = $2 WHERE id = $1',
        [recordingV1.batch.id, 'changed.csv'],
        /append-only/,
    );
    await savepointRejects(
        'UPDATE rights_import_raw_rows SET disposition = $2 WHERE id = $1',
        [rawRowId, 'rejected'],
        /append-only/,
    );

    const recordingV2 = await importRecording(
        csvBuffer(recordingHeader, recordingRow('Fictional Integration Song Corrected')),
        'fictional-recording-v2',
    );
    const versionDiff = await diffCatalogueVersionsWithClient(client, {
        beforeVersionId: recordingV1.catalogueVersion.id,
        afterVersionId: recordingV2.catalogueVersion.id,
    });
    assert.equal(versionDiff.changed.length, 1);
    await publishCatalogueVersionWithClient(client, {
        catalogueVersionId: recordingV2.catalogueVersion.id,
        actorId: actor.id,
        actorType: actor.type,
        requestId: 'recording-v2-publish',
        reason: 'fictional_test_correction',
        humanApproved: true,
    });
    evaluation = await evaluateReportRightsWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'after-v2-publication',
        triggerType: 'catalogue_publication',
    });
    assert.equal(evaluation.evaluation.operations_actionable, false);
    assert.ok(evaluation.evaluation.blocking_reason_codes.includes('rights_mandate_unresolved'));

    await rollbackCatalogueVersionWithClient(client, {
        targetVersionId: recordingV1.catalogueVersion.id,
        actorId: actor.id,
        actorType: actor.type,
        requestId: 'recording-v1-rollback',
        reason: 'fictional_test_rollback',
        humanApproved: true,
    });
    evaluation = await evaluateReportRightsWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'after-v1-rollback',
        triggerType: 'catalogue_publication',
    });
    assert.equal(evaluation.evaluation.operations_actionable, true);

    const activeRecordingCandidate = await candidate('recording');
    const rejected = await recordRightsAnalystDecisionWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'reject-recording-after-rollback',
        decisionType: 'reject',
        subjectType: 'recording_identity',
        candidateId: activeRecordingCandidate.id,
        reasonCode: 'metadata_conflict',
        effectiveAt: '2026-07-15T10:00:00Z',
    });
    assert.equal(rejected.evaluation.operations_actionable, false);
    assert.ok(rejected.evaluation.blocking_reason_codes.includes('recording_unresolved'));
    const overridden = await recordRightsAnalystDecisionWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'override-recording-after-rejection',
        decisionType: 'override',
        subjectType: 'recording_identity',
        selectedId: activeRecordingCandidate.recording_id,
        reasonCode: 'source_record_corrected',
        reasonDetail: 'Synthetic active catalogue correction',
        effectiveAt: '2026-07-15T10:00:00Z',
    });
    assert.equal(
        overridden.evaluation.operations_actionable,
        true,
        JSON.stringify(overridden.evaluation.blocking_reason_codes),
    );
    const unresolvedVenue = await recordRightsAnalystDecisionWithClient(client, {
        reportId: 'rights-test-report',
        actor,
        requestId: 'mark-venue-unresolved',
        decisionType: 'mark_unresolved',
        subjectType: 'venue_identity',
        reasonCode: 'insufficient_authoritative_data',
        effectiveAt: '2026-07-15T10:00:00Z',
    });
    assert.equal(unresolvedVenue.evaluation.operations_actionable, false);
    await decide('venue_identity', 'venue', 'venue_link_verified', {}, '-after-unresolved');

    const decisionOrgIds = (await client.query(
        `SELECT DISTINCT org_id FROM rights_analyst_decisions
         WHERE report_id = 'rights-test-report'`,
    )).rows.map((row) => row.org_id);
    assert.deepEqual(decisionOrgIds, ['rights-test-org-a']);
    const states = (await client.query(
        `SELECT version_label, publication_state FROM rights_catalogue_versions
         WHERE data_source_id = $1 ORDER BY version_label`,
        [recording.source.id],
    )).rows;
    assert.deepEqual(states, [
        { version_label: 'fictional-recording-v1', publication_state: 'active' },
        { version_label: 'fictional-recording-v2', publication_state: 'rolled_back' },
    ]);

    await client.query('ROLLBACK');
    console.log('music rights PostgreSQL import, publication, rollback, resolution, isolation and custody: PASS');
} catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
} finally {
    client.release();
    await pool.end();
}
