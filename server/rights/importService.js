import {
    canonicalJson,
    CLAIM_STATE,
    normalizeIdentifier,
    sha256Hex,
} from './domain.js';
import {
    diffMappedVersions,
    mapAndValidateRightsRows,
    parseRightsInput,
} from './mapping.js';

const profileFromRow = (row) => ({
    entityType: row.entity_type,
    inputFormat: row.input_format,
    ...row.mapping_definition,
});

const publicationStateForValidation = (summary) => {
    if (summary.quarantined_count > 0) return 'quarantined';
    if (summary.accepted_count === 0 && summary.rejected_count > 0) return 'rejected';
    return 'imported';
};

export const validateRightsImport = async ({ buffer, format, profile, sheetName = null }) => {
    const rows = await parseRightsInput({ buffer, format, sheetName });
    return {
        fileSha256: sha256Hex(buffer),
        ...mapAndValidateRightsRows({ rows, profile }),
    };
};

const loadSourceAndProfile = async (client, { dataSourceId, mappingProfileId }) => {
    const sourceResult = await client.query(
        'SELECT * FROM rights_data_sources WHERE id = $1',
        [dataSourceId],
    );
    const profileResult = await client.query(
        'SELECT * FROM rights_mapping_profiles WHERE id = $1',
        [mappingProfileId],
    );
    const source = sourceResult.rows[0];
    const profile = profileResult.rows[0];
    if (!source || source.status !== 'active') throw new Error('Rights data source is unavailable');
    if (!profile || profile.data_source_id !== source.id) throw new Error('Mapping profile does not belong to the data source');
    if (profile.status !== 'approved' || !profile.approved_by || !profile.approved_at) {
        throw new Error('Mapping profile requires explicit human approval');
    }
    return { source, profile };
};

const stableEntity = async (client, {
    table,
    source,
    keyColumn,
    key,
    ownerOrgId,
}) => {
    const idColumn = keyColumn.replace(/^source_/, '').replace(/_key$/, '_id');
    const inserted = await client.query(
        `INSERT INTO ${table} (data_source_id, ${keyColumn}, owner_org_id)
         VALUES ($1,$2,$3)
         ON CONFLICT (data_source_id, ${keyColumn}) DO NOTHING
         RETURNING id`,
        [source.id, key, ownerOrgId],
    );
    if (inserted.rows[0]) return inserted.rows[0].id;
    const existing = await client.query(
        `SELECT id AS ${idColumn} FROM ${table} WHERE data_source_id = $1 AND ${keyColumn} = $2`,
        [source.id, key],
    );
    return existing.rows[0]?.[idColumn] || existing.rows[0]?.id;
};

const insertPartyAndCredit = async (client, {
    source,
    versionId,
    rawRowId,
    ownerOrgId,
    recordingId,
    party,
    partyType,
    creditRole = null,
    claimState,
}) => {
    if (!party?.source_party_id || !party?.display_name) return null;
    const partyId = await stableEntity(client, {
        table: 'rights_parties',
        source,
        keyColumn: 'source_party_key',
        key: party.source_party_id,
        ownerOrgId,
    });
    await client.query(
        `INSERT INTO rights_party_versions
         (catalogue_version_id, party_id, source_party_id, display_name, party_type, claim_state, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (catalogue_version_id, source_party_id) DO NOTHING`,
        [versionId, partyId, party.source_party_id, party.display_name, partyType, claimState, rawRowId],
    );
    if (creditRole && recordingId) {
        await client.query(
            `INSERT INTO rights_recording_credits
             (catalogue_version_id, recording_id, party_id, credit_role, credited_name, sequence_no, claim_state, source_row_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (catalogue_version_id, recording_id, party_id, credit_role) DO NOTHING`,
            [versionId, recordingId, partyId, creditRole, party.credited_name || party.display_name,
                party.sequence_no || null, claimState, rawRowId],
        );
    }
    return partyId;
};

const insertRecordingRightsRow = async (client, context) => {
    const {
        source, versionId, rawRowId, ownerOrgId, mapped, claimState,
    } = context;
    const recording = mapped.recording;
    const recordingId = await stableEntity(client, {
        table: 'rights_recordings',
        source,
        keyColumn: 'source_recording_key',
        key: recording.source_recording_id,
        ownerOrgId,
    });
    const insertedRecordingVersion = await client.query(
        `INSERT INTO rights_recording_versions
         (catalogue_version_id, recording_id, source_recording_id, title, version_title,
          primary_artist_text, duration_ms, release_title, release_date, label_display_text,
          claim_state, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
         ON CONFLICT (catalogue_version_id, source_recording_id) DO NOTHING
         RETURNING id`,
        [versionId, recordingId, recording.source_recording_id, recording.title,
            recording.version_title || null, recording.primary_artist || null,
            recording.duration_ms || null, recording.release_title || null,
            recording.release_date || null, recording.label || null, claimState, rawRowId],
    );
    const recordingVersionId = insertedRecordingVersion.rows[0]?.id || (await client.query(
        `SELECT id FROM rights_recording_versions
         WHERE catalogue_version_id = $1 AND source_recording_id = $2`,
        [versionId, recording.source_recording_id],
    )).rows[0].id;
    const identifiers = [
        ['SOURCE_RECORDING_ID', recording.source_recording_id],
        ['ISRC', recording.isrc],
        ['FUTURE_AUTHORITY_ID', recording.authority_recording_id],
    ].filter(([, value]) => value);
    for (const [scheme, value] of identifiers) {
        await client.query(
            `INSERT INTO rights_recording_identifiers
             (catalogue_version_id, recording_id, recording_version_id, identifier_scheme,
              identifier_value, normalized_value, issuer, claim_state, source_row_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
             ON CONFLICT (recording_version_id, identifier_scheme, normalized_value) DO NOTHING`,
            [versionId, recordingId, recordingVersionId, scheme, String(value),
                normalizeIdentifier(scheme, value), recording.identifier_issuer || null, claimState, rawRowId],
        );
    }

    await insertPartyAndCredit(client, {
        ...context,
        recordingId,
        party: mapped.performer,
        partyType: 'performer',
        creditRole: mapped.performer?.credit_role || 'primary_artist',
    });
    await insertPartyAndCredit(client, {
        ...context,
        recordingId,
        party: mapped.label,
        partyType: 'label',
        creditRole: 'label',
    });

    let workId = null;
    if (mapped.work?.source_work_id && mapped.work?.title) {
        workId = await stableEntity(client, {
            table: 'rights_works',
            source,
            keyColumn: 'source_work_key',
            key: mapped.work.source_work_id,
            ownerOrgId,
        });
        const insertedWorkVersion = await client.query(
            `INSERT INTO rights_work_versions
             (catalogue_version_id, work_id, source_work_id, title, claim_state, source_row_id)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (catalogue_version_id, source_work_id) DO NOTHING
             RETURNING id`,
            [versionId, workId, mapped.work.source_work_id, mapped.work.title, claimState, rawRowId],
        );
        const workVersionId = insertedWorkVersion.rows[0]?.id || (await client.query(
            `SELECT id FROM rights_work_versions
             WHERE catalogue_version_id = $1 AND source_work_id = $2`,
            [versionId, mapped.work.source_work_id],
        )).rows[0].id;
        if (mapped.work.iswc) {
            await client.query(
                `INSERT INTO rights_work_identifiers
                 (work_version_id, identifier_scheme, identifier_value, normalized_value, source_row_id)
                 VALUES ($1,'ISWC',$2,$3,$4)
                 ON CONFLICT (work_version_id, identifier_scheme, normalized_value) DO NOTHING`,
                [workVersionId, mapped.work.iswc, normalizeIdentifier('ISWC', mapped.work.iswc), rawRowId],
            );
        }
        await client.query(
            `INSERT INTO rights_recording_work_links
             (catalogue_version_id, recording_id, work_id, link_state, source_row_id)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT DO NOTHING`,
            [versionId, recordingId, workId, claimState, rawRowId],
        );
    }

    if (mapped.party?.source_party_id && mapped.mandate?.source_mandate_id) {
        const rightsPartyId = await insertPartyAndCredit(client, {
            ...context,
            recordingId,
            party: mapped.party,
            partyType: mapped.party.party_type || 'rights_owner',
            creditRole: null,
        });
        const rightsLayer = mapped.mandate.rights_layer || 'sound_recording';
        const supersededMandate = mapped.mandate.supersedes_source_mandate_id
            ? (await client.query(
                `SELECT m.id
                 FROM rights_mandates m
                 JOIN rights_catalogue_versions v ON v.id = m.catalogue_version_id
                 WHERE v.data_source_id = $1 AND m.source_mandate_id = $2
                 ORDER BY m.created_at DESC LIMIT 1`,
                [source.id, mapped.mandate.supersedes_source_mandate_id],
            )).rows[0]?.id || null
            : null;
        const mandate = await client.query(
            `INSERT INTO rights_mandates
             (catalogue_version_id, source_mandate_id, recording_id, work_id, rights_party_id,
              rights_layer, mandate_role, use_type, share_percent, effective_from, effective_through,
              mandate_status, claim_state, supersedes_mandate_id, source_row_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
             ON CONFLICT (catalogue_version_id, source_mandate_id) DO NOTHING
             RETURNING id`,
            [versionId, mapped.mandate.source_mandate_id,
                rightsLayer === 'sound_recording' ? recordingId : null,
                rightsLayer === 'composition' ? workId : null,
                rightsPartyId, rightsLayer, mapped.mandate.role,
                mapped.mandate.use_type || 'unspecified', mapped.mandate.share_percent ?? null,
                mapped.mandate.effective_from || null, mapped.mandate.effective_through || null,
                mapped.mandate.status || 'active', claimState, supersededMandate, rawRowId],
        );
        if (mandate.rows[0]) {
            for (const territoryCode of mapped.mandate.territories || []) {
                await client.query(
                    `INSERT INTO rights_territories (code, code_standard)
                     VALUES ($1,$2) ON CONFLICT (code) DO NOTHING`,
                    [territoryCode, territoryCode.length === 2 ? 'iso_3166_1_alpha2' : territoryCode === 'WORLD' ? 'world' : 'source_defined'],
                );
                await client.query(
                    `INSERT INTO rights_mandate_territories (mandate_id, territory_code, coverage)
                     VALUES ($1,$2,'include') ON CONFLICT DO NOTHING`,
                    [mandate.rows[0].id, territoryCode],
                );
            }
            for (const territoryCode of mapped.mandate.excluded_territories || []) {
                await client.query(
                    `INSERT INTO rights_territories (code, code_standard)
                     VALUES ($1,$2) ON CONFLICT (code) DO NOTHING`,
                    [territoryCode, territoryCode.length === 2 ? 'iso_3166_1_alpha2' : territoryCode === 'WORLD' ? 'world' : 'source_defined'],
                );
                await client.query(
                    `INSERT INTO rights_mandate_territories (mandate_id, territory_code, coverage)
                     VALUES ($1,$2,'exclude') ON CONFLICT DO NOTHING`,
                    [mandate.rows[0].id, territoryCode],
                );
            }
        }
    }
};

const insertWorkRow = async (client, context) => {
    const {
        source, versionId, rawRowId, ownerOrgId, mapped, claimState,
    } = context;
    const workId = await stableEntity(client, {
        table: 'rights_works',
        source,
        keyColumn: 'source_work_key',
        key: mapped.work.source_work_id,
        ownerOrgId,
    });
    const insertedWorkVersion = await client.query(
        `INSERT INTO rights_work_versions
         (catalogue_version_id, work_id, source_work_id, title, claim_state, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (catalogue_version_id, source_work_id) DO NOTHING
         RETURNING id`,
        [versionId, workId, mapped.work.source_work_id, mapped.work.title, claimState, rawRowId],
    );
    const workVersionId = insertedWorkVersion.rows[0]?.id || (await client.query(
        `SELECT id FROM rights_work_versions
         WHERE catalogue_version_id = $1 AND source_work_id = $2`,
        [versionId, mapped.work.source_work_id],
    )).rows[0].id;
    if (mapped.work.iswc) {
        await client.query(
            `INSERT INTO rights_work_identifiers
             (work_version_id, identifier_scheme, identifier_value, normalized_value, source_row_id)
             VALUES ($1,'ISWC',$2,$3,$4) ON CONFLICT DO NOTHING`,
            [workVersionId, mapped.work.iswc, normalizeIdentifier('ISWC', mapped.work.iswc), rawRowId],
        );
    }
};

const insertVenueLicenceRow = async (client, context) => {
    const {
        source, versionId, rawRowId, ownerOrgId, mapped, claimState,
    } = context;
    const licenseeId = await stableEntity(client, {
        table: 'rights_licensees',
        source,
        keyColumn: 'source_licensee_key',
        key: mapped.licensee.source_licensee_id,
        ownerOrgId,
    });
    await client.query(
        `INSERT INTO rights_licensee_versions
         (catalogue_version_id, licensee_id, source_licensee_id, legal_name, trading_name, claim_state, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7)
         ON CONFLICT (catalogue_version_id, source_licensee_id) DO NOTHING`,
        [versionId, licenseeId, mapped.licensee.source_licensee_id, mapped.licensee.legal_name,
            mapped.licensee.trading_name || null, claimState, rawRowId],
    );
    const rightsVenueId = await stableEntity(client, {
        table: 'rights_venue_records',
        source,
        keyColumn: 'source_venue_key',
        key: mapped.venue.source_venue_id,
        ownerOrgId,
    });
    await client.query(
        `INSERT INTO rights_venue_versions
         (catalogue_version_id, rights_venue_id, source_venue_id, venue_name, address_line,
          city, postal_code, country_code, zone_reference, claim_state, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
         ON CONFLICT (catalogue_version_id, source_venue_id) DO NOTHING`,
        [versionId, rightsVenueId, mapped.venue.source_venue_id, mapped.venue.name,
            mapped.venue.address || null, mapped.venue.city || null, mapped.venue.postal_code || null,
            mapped.venue.country_code || null, mapped.venue.zone_reference || null, claimState, rawRowId],
    );
    const licenceId = await stableEntity(client, {
        table: 'rights_licences',
        source,
        keyColumn: 'source_licence_key',
        key: mapped.licence.source_licence_id,
        ownerOrgId,
    });
    const supersededLicence = mapped.licence.supersedes_source_licence_id
        ? (await client.query(
            `SELECT l.id
             FROM rights_licences l
             WHERE l.data_source_id = $1 AND l.source_licence_key = $2
             LIMIT 1`,
            [source.id, mapped.licence.supersedes_source_licence_id],
        )).rows[0]?.id || null
        : null;
    const licenceVersion = await client.query(
        `INSERT INTO rights_licence_versions
         (catalogue_version_id, licence_id, source_licence_id, licensee_id, licence_status,
          product_code, use_type, effective_from, effective_through, scope_notes, claim_state,
          supersedes_licence_id, source_row_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
         ON CONFLICT (catalogue_version_id, source_licence_id) DO NOTHING
         RETURNING id`,
        [versionId, licenceId, mapped.licence.source_licence_id, licenseeId, mapped.licence.status,
            mapped.licence.product_code || null, mapped.licence.use_type || 'unspecified',
            mapped.licence.effective_from || null, mapped.licence.effective_through || null,
            mapped.licence.scope_notes || null, claimState, supersededLicence, rawRowId],
    );
    if (!licenceVersion.rows[0]) return;
    await client.query(
        `INSERT INTO rights_licence_venues
         (licence_version_id, rights_venue_id, zone_reference)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
        [licenceVersion.rows[0].id, rightsVenueId, mapped.venue.zone_reference || null],
    );
    for (const territoryCode of mapped.licence.territories || []) {
        await client.query(
            `INSERT INTO rights_territories (code, code_standard)
             VALUES ($1,$2) ON CONFLICT (code) DO NOTHING`,
            [territoryCode, territoryCode.length === 2 ? 'iso_3166_1_alpha2' : territoryCode === 'WORLD' ? 'world' : 'source_defined'],
        );
        await client.query(
            `INSERT INTO rights_licence_territories (licence_version_id, territory_code, coverage)
             VALUES ($1,$2,'include') ON CONFLICT DO NOTHING`,
            [licenceVersion.rows[0].id, territoryCode],
        );
    }
};

export const importRightsFileWithClient = async (client, {
    dataSourceId,
    mappingProfileId,
    ownerOrgId = null,
    fileName,
    mediaType,
    format,
    buffer,
    versionLabel,
    importedBy,
    sheetName = null,
    dryRun = false,
}) => {
    const { source, profile: profileRow } = await loadSourceAndProfile(client, { dataSourceId, mappingProfileId });
    if (!importedBy) throw new Error('importedBy is required');
    if (ownerOrgId && source.owner_org_id && ownerOrgId !== source.owner_org_id) {
        throw new Error('Import organization does not match the data source organization');
    }
    const profile = profileFromRow(profileRow);
    if (profile.inputFormat !== format) throw new Error(`Mapping profile expects ${profile.inputFormat}, received ${format}`);
    const validation = await validateRightsImport({ buffer, format, profile, sheetName });
    const idempotencyKey = sha256Hex(canonicalJson({
        frameworkVersion: 1,
        dataSourceId,
        mappingProfileId,
        profileVersion: profileRow.profile_version,
        fileSha256: validation.fileSha256,
    }));
    if (dryRun) return { dryRun: true, idempotencyKey, validation };

    const existing = await client.query(
        `SELECT b.*, v.id AS catalogue_version_id
         FROM rights_import_batches b
         LEFT JOIN rights_catalogue_versions v ON v.import_batch_id = b.id
         WHERE b.idempotency_key = $1`,
        [idempotencyKey],
    );
    if (existing.rows[0]) {
        return { duplicate: true, batch: existing.rows[0], validation };
    }

    const status = publicationStateForValidation(validation.summary);
    const batchResult = await client.query(
        `INSERT INTO rights_import_batches
         (data_source_id, mapping_profile_id, owner_org_id, file_name, media_type, file_sha256,
          idempotency_key, import_mode, status, row_count, accepted_count, rejected_count,
          quarantined_count, validation_summary, imported_by, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'commit',$8,$9,$10,$11,$12,$13::jsonb,$14,now())
         RETURNING *`,
        [dataSourceId, mappingProfileId, ownerOrgId || source.owner_org_id || null, fileName, mediaType,
            validation.fileSha256, idempotencyKey, status, validation.summary.row_count,
            validation.summary.accepted_count, validation.summary.rejected_count,
            validation.summary.quarantined_count, JSON.stringify(validation.summary), importedBy],
    );
    const batch = batchResult.rows[0];
    const rawRowsByNumber = new Map();
    for (const row of validation.rows) {
        const inserted = await client.query(
            `INSERT INTO rights_import_raw_rows
             (batch_id, row_number, raw_sha256, raw_payload, mapped_payload, disposition, reason_codes, warnings)
             VALUES ($1,$2,$3,$4::jsonb,$5::jsonb,$6,$7,$8)
             RETURNING id`,
            [batch.id, row.rowNumber, row.rawSha256, JSON.stringify(row.raw), JSON.stringify(row.mapped),
                row.disposition, row.reasonCodes, row.warnings],
        );
        rawRowsByNumber.set(row.rowNumber, inserted.rows[0].id);
    }
    if (!validation.summary.accepted_count) {
        return { duplicate: false, batch, catalogueVersion: null, validation };
    }

    const contentSha256 = sha256Hex(canonicalJson(
        validation.rows.filter((row) => row.disposition === 'accepted').map((row) => row.mapped),
    ));
    const versionResult = await client.query(
        `INSERT INTO rights_catalogue_versions
         (data_source_id, import_batch_id, version_label, content_sha256, publication_state)
         VALUES ($1,$2,$3,$4,'draft')
         RETURNING *`,
        [dataSourceId, batch.id, versionLabel || `${new Date().toISOString()}-${contentSha256.slice(0, 8)}`, contentSha256],
    );
    const catalogueVersion = versionResult.rows[0];
    await client.query(
        `INSERT INTO rights_catalogue_publication_events
         (catalogue_version_id, data_source_id, event_type, actor_id, reason)
         VALUES ($1,$2,'created',$3,'import_completed')`,
        [catalogueVersion.id, dataSourceId, importedBy],
    );

    const claimState = source.source_class === 'authoritative' ? CLAIM_STATE.AUTHORITATIVE : CLAIM_STATE.CANDIDATE;
    for (const row of validation.rows.filter((entry) => entry.disposition === 'accepted')) {
        const context = {
            source,
            versionId: catalogueVersion.id,
            rawRowId: rawRowsByNumber.get(row.rowNumber),
            ownerOrgId: ownerOrgId || source.owner_org_id || null,
            mapped: row.mapped,
            claimState,
        };
        if (profile.entityType === 'recording_rights') await insertRecordingRightsRow(client, context);
        else if (profile.entityType === 'venue_licence') await insertVenueLicenceRow(client, context);
        else if (profile.entityType === 'work_metadata') await insertWorkRow(client, context);
    }

    return { duplicate: false, batch, catalogueVersion, validation };
};

export const publishCatalogueVersionWithClient = async (client, {
    catalogueVersionId,
    actorId,
    actorType,
    requestId = null,
    reason,
    humanApproved = false,
}) => {
    if (actorType !== 'authority_user' || !actorId || humanApproved !== true) {
        throw new Error('Catalogue publication requires an explicit authenticated human approval');
    }
    const targetResult = await client.query(
        `SELECT v.*, b.rejected_count, b.quarantined_count, b.accepted_count,
                s.status AS source_status
         FROM rights_catalogue_versions v
         JOIN rights_import_batches b ON b.id = v.import_batch_id
         JOIN rights_data_sources s ON s.id = v.data_source_id
         WHERE v.id = $1
         FOR UPDATE`,
        [catalogueVersionId],
    );
    const target = targetResult.rows[0];
    if (!target) throw new Error('Catalogue version not found');
    if (target.source_status !== 'active') throw new Error('Catalogue data source is inactive');
    if (target.publication_state === 'active') return { duplicate: true, catalogueVersion: target };
    if (Number(target.accepted_count) < 1 || Number(target.rejected_count) > 0 || Number(target.quarantined_count) > 0) {
        throw new Error('Catalogue version has rejected or quarantined rows and cannot be published');
    }
    const currentResult = await client.query(
        `SELECT * FROM rights_catalogue_versions
         WHERE data_source_id = $1 AND publication_state = 'active'
         FOR UPDATE`,
        [target.data_source_id],
    );
    const current = currentResult.rows[0] || null;
    if (current) {
        await client.query(
            `UPDATE rights_catalogue_versions
             SET publication_state = 'superseded', deactivated_at = now()
             WHERE id = $1`,
            [current.id],
        );
        await client.query(
            `INSERT INTO rights_catalogue_publication_events
             (catalogue_version_id, data_source_id, event_type, previous_active_version_id,
              actor_id, request_id, reason)
             VALUES ($1,$2,'superseded',$1,$3,$4,$5)`,
            [current.id, target.data_source_id, actorId, requestId, reason || 'new_version_activated'],
        );
    }
    const activated = await client.query(
        `UPDATE rights_catalogue_versions
         SET publication_state = 'active', previous_version_id = $2, rollback_target_id = NULL,
             published_by = $3, published_at = now(), deactivated_at = NULL
         WHERE id = $1
         RETURNING *`,
        [target.id, current?.id || null, actorId],
    );
    await client.query(
        `INSERT INTO rights_catalogue_publication_events
         (catalogue_version_id, data_source_id, event_type, previous_active_version_id,
          actor_id, request_id, reason)
         VALUES ($1,$2,'activated',$3,$4,$5,$6)`,
        [target.id, target.data_source_id, current?.id || null, actorId, requestId, reason || 'human_approved'],
    );
    return { duplicate: false, catalogueVersion: activated.rows[0], previousActiveVersion: current };
};

export const rollbackCatalogueVersionWithClient = async (client, {
    targetVersionId,
    actorId,
    actorType,
    requestId = null,
    reason,
    humanApproved = false,
}) => {
    if (actorType !== 'authority_user' || !actorId || humanApproved !== true || !reason) {
        throw new Error('Catalogue rollback requires an explicit authenticated human approval and reason');
    }
    const targetResult = await client.query(
        'SELECT * FROM rights_catalogue_versions WHERE id = $1 FOR UPDATE',
        [targetVersionId],
    );
    const target = targetResult.rows[0];
    if (!target || !['superseded', 'rolled_back'].includes(target.publication_state)) {
        throw new Error('Rollback target must be a previously published version');
    }
    const currentResult = await client.query(
        `SELECT * FROM rights_catalogue_versions
         WHERE data_source_id = $1 AND publication_state = 'active'
         FOR UPDATE`,
        [target.data_source_id],
    );
    const current = currentResult.rows[0];
    if (!current) throw new Error('No active catalogue version to roll back');
    await client.query(
        `UPDATE rights_catalogue_versions
         SET publication_state = 'rolled_back', rollback_target_id = $2, deactivated_at = now()
         WHERE id = $1`,
        [current.id, target.id],
    );
    const reactivated = await client.query(
        `UPDATE rights_catalogue_versions
         SET publication_state = 'active', published_by = $2, published_at = now(),
             deactivated_at = NULL
         WHERE id = $1
         RETURNING *`,
        [target.id, actorId],
    );
    await client.query(
        `INSERT INTO rights_catalogue_publication_events
         (catalogue_version_id, data_source_id, event_type, previous_active_version_id,
          actor_id, request_id, reason)
         VALUES ($1,$2,'rolled_back',$3,$4,$5,$6)`,
        [current.id, target.data_source_id, current.id, actorId, requestId, reason],
    );
    await client.query(
        `INSERT INTO rights_catalogue_publication_events
         (catalogue_version_id, data_source_id, event_type, previous_active_version_id,
          actor_id, request_id, reason)
         VALUES ($1,$2,'reactivated',$3,$4,$5,$6)`,
        [target.id, target.data_source_id, current.id, actorId, requestId, reason],
    );
    return { catalogueVersion: reactivated.rows[0], rolledBackVersion: current };
};

export const diffCatalogueVersionsWithClient = async (client, { beforeVersionId, afterVersionId }) => {
    const versions = await client.query(
        `SELECT v.id, p.entity_type
         FROM rights_catalogue_versions v
         JOIN rights_import_batches b ON b.id = v.import_batch_id
         JOIN rights_mapping_profiles p ON p.id = b.mapping_profile_id
         WHERE v.id = ANY($1::uuid[])`,
        [[beforeVersionId, afterVersionId]],
    );
    if (versions.rows.length !== 2) throw new Error('Both catalogue versions are required');
    const entityTypes = new Set(versions.rows.map((row) => row.entity_type));
    if (entityTypes.size !== 1) throw new Error('Catalogue versions use different entity types');
    const loadRows = async (versionId) => {
        const result = await client.query(
            `SELECT rr.mapped_payload
             FROM rights_catalogue_versions v
             JOIN rights_import_raw_rows rr ON rr.batch_id = v.import_batch_id
             WHERE v.id = $1 AND rr.disposition = 'accepted'
             ORDER BY rr.row_number`,
            [versionId],
        );
        return result.rows.map((row) => row.mapped_payload);
    };
    return diffMappedVersions(
        await loadRows(beforeVersionId),
        await loadRows(afterVersionId),
        [...entityTypes][0],
    );
};
