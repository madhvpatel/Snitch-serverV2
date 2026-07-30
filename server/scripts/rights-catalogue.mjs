import fs from 'node:fs/promises';
import path from 'node:path';

import { withTransaction } from '../db.js';
import {
    diffCatalogueVersionsWithClient,
    importRightsFileWithClient,
    publishCatalogueVersionWithClient,
    rollbackCatalogueVersionWithClient,
    validateRightsImport,
} from '../rights/importService.js';
import { reevaluateUnresolvedReportsWithClient } from '../rights/resolutionRepository.js';

const [command, ...tokens] = process.argv.slice(2);
const options = {};
for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (!token.startsWith('--')) throw new Error(`Unexpected argument: ${token}`);
    const key = token.slice(2);
    const next = tokens[index + 1];
    if (!next || next.startsWith('--')) options[key] = true;
    else {
        options[key] = next;
        index += 1;
    }
}

const required = (key) => {
    const value = options[key];
    if (!value || value === true) throw new Error(`--${key} is required`);
    return value;
};
const readJson = async (file) => JSON.parse(await fs.readFile(path.resolve(file), 'utf8'));
const actor = () => ({
    type: 'authority_user',
    id: required('actor-id'),
    orgId: options['owner-org-id'] || null,
    role: 'admin',
    isPlatformAdmin: true,
});
const humanApproved = () => options['human-approved'] === true;

const assertPlatformAdmin = async (client, actorId) => {
    const user = (await client.query(
        `SELECT id, org_id, role, is_platform_admin, status
         FROM pilot_authority_users WHERE id = $1`,
        [actorId],
    )).rows[0];
    if (!user || user.status !== 'active' || !user.is_platform_admin) {
        throw new Error('An active platform-admin actor is required');
    }
    return user;
};

const validateFile = async () => {
    const profile = await readJson(required('profile'));
    const file = path.resolve(required('file'));
    const buffer = await fs.readFile(file);
    const format = options.format || profile.inputFormat || path.extname(file).slice(1);
    const result = await validateRightsImport({
        buffer,
        format,
        profile,
        sheetName: options.sheet || null,
    });
    return {
        dryRun: true,
        file,
        fileSha256: result.fileSha256,
        entityType: result.entityType,
        summary: result.summary,
        rows: result.rows.map((row) => ({
            rowNumber: row.rowNumber,
            disposition: row.disposition,
            reasonCodes: row.reasonCodes,
            warnings: row.warnings,
        })),
    };
};

const createSource = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    if (!humanApproved()) throw new Error('--human-approved is required');
    const definition = await readJson(required('definition'));
    const sourceClass = String(definition.sourceClass || '');
    const authorityScopes = Array.isArray(definition.authorityScopes) ? definition.authorityScopes : [];
    const policyConfirmation = definition.policyConfirmation || {};
    if (!['authoritative', 'analyst_supplied', 'external_provider', 'test_fixture'].includes(sourceClass)) {
        throw new Error('definition.sourceClass is invalid');
    }
    if (sourceClass !== 'authoritative' && authorityScopes.length) {
        throw new Error('Only a human-confirmed authoritative source may have authority scopes');
    }
    if (sourceClass === 'authoritative' && !Object.keys(policyConfirmation).length) {
        throw new Error('Authoritative source requires an explicit policyConfirmation object');
    }
    const result = await client.query(
        `INSERT INTO rights_data_sources
         (owner_org_id, source_key, display_name, source_class, authority_scopes,
          jurisdiction_codes, status, policy_confirmation, authority_confirmed_by,
          authority_confirmed_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,'active',$7::jsonb,$8,$9,$10)
         RETURNING *`,
        [definition.ownerOrgId || null, definition.sourceKey, definition.displayName,
            sourceClass, authorityScopes, definition.jurisdictionCodes || [],
            JSON.stringify(policyConfirmation),
            sourceClass === 'authoritative' ? currentActor.id : null,
            sourceClass === 'authoritative' ? new Date().toISOString() : null,
            currentActor.id],
    );
    return result.rows[0];
});

const createProfile = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    const definition = await readJson(required('definition'));
    const dataSourceId = required('source-id');
    const result = await client.query(
        `INSERT INTO rights_mapping_profiles
         (data_source_id, name, profile_version, entity_type, input_format,
          mapping_definition, status, created_by)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,'draft',$7)
         RETURNING *`,
        [dataSourceId, definition.name || path.basename(options.definition),
            Number(definition.profileVersion || 1), definition.entityType,
            definition.inputFormat, JSON.stringify({
                fields: definition.fields,
                sheetName: definition.sheetName || null,
            }), currentActor.id],
    );
    return result.rows[0];
});

const approveProfile = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    if (!humanApproved()) throw new Error('--human-approved is required');
    const result = await client.query(
        `UPDATE rights_mapping_profiles
         SET status = 'approved', approved_by = $2, approved_at = now()
         WHERE id = $1 AND status = 'draft'
         RETURNING *`,
        [required('profile-id'), currentActor.id],
    );
    if (!result.rows[0]) throw new Error('Draft mapping profile not found');
    return result.rows[0];
});

const importFile = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    const file = path.resolve(required('file'));
    const profileId = required('profile-id');
    const profile = (await client.query(
        'SELECT input_format FROM rights_mapping_profiles WHERE id = $1',
        [profileId],
    )).rows[0];
    if (!profile) throw new Error('Mapping profile not found');
    const source = (await client.query(
        'SELECT source_class FROM rights_data_sources WHERE id = $1',
        [required('source-id')],
    )).rows[0];
    if (!source) throw new Error('Rights data source not found');
    if (process.env.NODE_ENV === 'production'
        && (source.source_class === 'test_fixture' || path.basename(file).startsWith('fictional-'))) {
        throw new Error('Fictional fixture imports are disabled in production');
    }
    return importRightsFileWithClient(client, {
        dataSourceId: options['source-id'],
        mappingProfileId: profileId,
        ownerOrgId: options['owner-org-id'] || null,
        fileName: path.basename(file),
        mediaType: options['media-type'] || 'application/octet-stream',
        format: options.format || profile.input_format,
        buffer: await fs.readFile(file),
        versionLabel: options['version-label'] || null,
        importedBy: currentActor.id,
        sheetName: options.sheet || null,
    });
});

const publish = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    const publication = await publishCatalogueVersionWithClient(client, {
        catalogueVersionId: required('version-id'),
        actorId: currentActor.id,
        actorType: currentActor.type,
        requestId: options['request-id'] || null,
        reason: options.reason || 'human_approved_catalogue_publication',
        humanApproved: humanApproved(),
    });
    const reevaluation = await reevaluateUnresolvedReportsWithClient(client, {
        actor: currentActor,
        requestId: options['request-id'] || null,
        limit: Number(options.limit || 500),
    });
    return { publication, reevaluation: { evaluatedCount: reevaluation.evaluatedCount } };
});

const rollback = () => withTransaction(async (client) => {
    const currentActor = actor();
    await assertPlatformAdmin(client, currentActor.id);
    const publication = await rollbackCatalogueVersionWithClient(client, {
        targetVersionId: required('target-version-id'),
        actorId: currentActor.id,
        actorType: currentActor.type,
        requestId: options['request-id'] || null,
        reason: required('reason'),
        humanApproved: humanApproved(),
    });
    const reevaluation = await reevaluateUnresolvedReportsWithClient(client, {
        actor: currentActor,
        requestId: options['request-id'] || null,
        limit: Number(options.limit || 500),
    });
    return { publication, reevaluation: { evaluatedCount: reevaluation.evaluatedCount } };
});

const diff = () => withTransaction((client) => diffCatalogueVersionsWithClient(client, {
    beforeVersionId: required('before-version-id'),
    afterVersionId: required('after-version-id'),
}));

const handlers = {
    validate: validateFile,
    'create-source': createSource,
    'create-profile': createProfile,
    'approve-profile': approveProfile,
    import: importFile,
    publish,
    rollback,
    diff,
};

if (!handlers[command]) {
    throw new Error(
        'Command must be one of: validate, create-source, create-profile, approve-profile, import, publish, rollback, diff',
    );
}

const output = await handlers[command]();
console.log(JSON.stringify(output, null, 2));
