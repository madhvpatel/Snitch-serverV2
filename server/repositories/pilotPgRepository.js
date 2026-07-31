import crypto from 'node:crypto';

import { getStoreDriver, query, withTransaction } from '../db.js';
import { readLegacyPlatformData, readPlatformData, mutatePlatformData } from '../platformStore.js';
import { makeProcessingJob, productionTableDefaults } from '../productionSchema.js';
import {
    NUMERIC_COLUMNS,
    NOT_NULL_DEFAULTS,
    TABLES,
    buildValue,
    upsertRowWithClient,
} from '../pgProductionSpec.js';
import { appendCustodyEvent, CUSTODY_EVENT } from '../evidence/custody.js';

export const isDirectPilotPg = () => getStoreDriver() === 'pg';

const asIso = (value) => value instanceof Date ? value.toISOString() : value;
const normalizePgRow = (table, row) => {
    const spec = TABLES[table];
    const normalized = {};
    for (const [column, type] of Object.entries(spec.columns)) {
        if (type === 'geo') {
            const lat = row[`${column}__lat`];
            const lng = row[`${column}__lng`];
            normalized[column] = lat == null || lng == null ? null : { lat: Number(lat), lng: Number(lng) };
            continue;
        }
        let value = asIso(row[column]);
        if (type === 'array') value = Array.isArray(value) ? value : [];
        if (type === 'jsonb' && value == null) value = null;
        if (typeof value === 'string' && NUMERIC_COLUMNS.has(column) && value.trim() && Number.isFinite(Number(value))) {
            value = Number(value);
        }
        normalized[column] = value ?? null;
    }
    return normalized;
};

const selectParts = (table) => Object.entries(TABLES[table].columns).flatMap(([column, type]) => (
    type === 'geo'
        ? [`ST_Y(${column}::geometry) AS "${column}__lat"`, `ST_X(${column}::geometry) AS "${column}__lng"`]
        : [`"${column}"`]
));

const selectScoped = async (client, table, where = 'TRUE', params = [], { lock = false, order = null, limit = null } = {}) => {
    const runtimeRole = String(process.env.SNITCH_SERVICE_ROLE || 'api').toLowerCase();
    // The worker serializes each stage on its processing_jobs row. Reference
    // identity/capture rows are read-only context and must not require broad
    // UPDATE grants merely because PostgreSQL FOR UPDATE checks that privilege.
    const effectiveLock = lock && (runtimeRole !== 'worker' || table === 'processing_jobs');
    const suffix = [
        order ? `ORDER BY ${order}` : '',
        Number.isInteger(limit) ? `LIMIT ${limit}` : '',
        effectiveLock ? 'FOR UPDATE' : '',
    ].filter(Boolean).join(' ');
    const result = await client.query(
        `SELECT ${selectParts(table).join(', ')} FROM ${table} WHERE ${where} ${suffix}`,
        params,
    );
    return result.rows.map((row) => normalizePgRow(table, row));
};

const unique = (values) => [...new Set(values.filter(Boolean))];
const legacyMobileShape = (row) => ({
    id: row.id,
    phoneE164: row.phone_e164,
    email: row.email,
    displayName: row.display_name,
    referralCode: row.referral_code,
    trustTier: row.trust_tier,
    status: row.status,
    restrictions: row.restrictions || [],
    submissionCount: Number(row.submission_count || 0),
    confirmedCount: Number(row.confirmed_count || 0),
    totalRewardsInr: Number(row.total_rewards_inr || 0),
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
});

const productionMobileShape = (row) => ({
    id: row.id,
    phone_e164: row.phoneE164 ?? null,
    email: row.email ?? null,
    display_name: row.displayName ?? null,
    referral_code: row.referralCode ?? null,
    trust_tier: row.trustTier ?? 'new',
    status: row.status ?? 'active',
    restrictions: Array.isArray(row.restrictions) ? row.restrictions : [],
    submission_count: Number(row.submissionCount || 0),
    confirmed_count: Number(row.confirmedCount || 0),
    total_rewards_inr: Number(row.totalRewardsInr || 0),
    password_hash: row.passwordHash ?? null,
    password_salt: row.passwordSalt ?? null,
    created_at: row.createdAt || new Date().toISOString(),
    updated_at: row.updatedAt || new Date().toISOString(),
});

const anyRows = async (client, table, ids, { lock = false } = {}) => (
    ids.length ? selectScoped(client, table, 'id = ANY($1::text[])', [ids], { lock }) : []
);

const buildDirectData = async (client, scope = {}, { lock = false } = {}) => {
    const legacy = await readLegacyPlatformData();
    const production = productionTableDefaults();

    if (scope.authorityAdmin || scope.authorityOrgId) {
        production.reports = await selectScoped(
            client,
            'reports',
            scope.authorityAdmin ? 'TRUE' : 'rights_owner_org_id = $1',
            scope.authorityAdmin ? [] : [scope.authorityOrgId],
            { lock, order: 'created_at DESC, id', limit: scope.limit || 500 },
        );
    } else if (scope.reportId) {
        production.reports = await selectScoped(client, 'reports', 'id = $1', [scope.reportId], { lock });
    }

    if (scope.submissionId) {
        production.submissions = await selectScoped(client, 'submissions', 'id = $1', [scope.submissionId], { lock });
    } else if (scope.sessionId) {
        production.submissions = await selectScoped(client, 'submissions', 'capture_session_id = $1', [scope.sessionId], { lock });
    } else if (Array.isArray(scope.reconcileStatuses) && scope.reconcileStatuses.length) {
        production.submissions = await selectScoped(
            client,
            'submissions',
            'status = ANY($1::text[])',
            [scope.reconcileStatuses],
            { lock, order: 'updated_at ASC, id', limit: scope.limit || 250 },
        );
    } else if (Array.isArray(scope.submissionStatuses) && scope.submissionStatuses.length) {
        production.submissions = await selectScoped(
            client,
            'submissions',
            'status = ANY($1::text[])',
            [scope.submissionStatuses],
            { lock, order: 'created_at DESC, id', limit: scope.limit || 500 },
        );
    } else if (scope.includeUserSubmissions && scope.userId) {
        production.submissions = await selectScoped(
            client,
            'submissions',
            'mobile_user_id = $1',
            [scope.userId],
            { lock, order: 'created_at DESC, id', limit: scope.limit || 500 },
        );
    }

    if (production.reports.length) {
        const submissionIds = unique(production.reports.map((row) => row.submission_id));
        const missing = submissionIds.filter((id) => !production.submissions.some((row) => row.id === id));
        production.submissions.push(...await anyRows(client, 'submissions', missing, { lock }));
    }

    if (scope.includeInstallHistory && production.submissions[0]?.install_id) {
        const history = await selectScoped(
            client,
            'submissions',
            'install_id = $1 AND created_at >= now() - interval \'30 days\'',
            [production.submissions[0].install_id],
            { lock: false, order: 'created_at DESC', limit: 200 },
        );
        for (const row of history) {
            if (!production.submissions.some((entry) => entry.id === row.id)) production.submissions.push(row);
        }
        const reportIds = unique(history.flatMap((row) => row.report_ids || []));
        const reports = await anyRows(client, 'reports', reportIds, { lock: false });
        for (const row of reports) {
            if (!production.reports.some((entry) => entry.id === row.id)) production.reports.push(row);
        }
    }

    const userIds = unique([
        scope.userId,
        ...production.submissions.map((row) => row.mobile_user_id),
    ]);
    production.mobile_users = await anyRows(client, 'mobile_users', userIds, { lock });

    const sessionIds = unique([scope.sessionId, ...production.submissions.map((row) => row.capture_session_id)]);
    production.capture_sessions = await anyRows(client, 'capture_sessions', sessionIds, { lock });

    const installIds = unique([
        scope.installId,
        ...production.submissions.map((row) => row.install_id),
        ...production.capture_sessions.map((row) => row.install_id),
    ]);
    if (scope.userId) {
        const ownedInstalls = await selectScoped(client, 'device_installs', 'mobile_user_id = $1', [scope.userId], { lock });
        for (const row of ownedInstalls) {
            if (!production.device_installs.some((entry) => entry.id === row.id)) production.device_installs.push(row);
            if (!installIds.includes(row.install_id)) installIds.push(row.install_id);
        }
    }
    if (installIds.length) {
        const installs = await selectScoped(client, 'device_installs', 'install_id = ANY($1::text[])', [installIds], { lock });
        for (const row of installs) if (!production.device_installs.some((entry) => entry.id === row.id)) production.device_installs.push(row);
        production.device_keys = await selectScoped(client, 'device_keys', 'install_id = ANY($1::text[])', [installIds], { lock });
        production.enrollment_challenges = await selectScoped(client, 'enrollment_challenges', 'install_id = ANY($1::text[])', [installIds], { lock });
    }
    if (userIds.length) {
        production.user_sims = await selectScoped(client, 'user_sims', 'mobile_user_id = ANY($1::text[])', [userIds], { lock });
    }

    const submissionIds = unique(production.submissions.map((row) => row.id));
    if (submissionIds.length) {
        const relatedReports = await selectScoped(client, 'reports', 'submission_id = ANY($1::text[])', [submissionIds], { lock });
        for (const row of relatedReports) {
            if (!production.reports.some((entry) => entry.id === row.id)) production.reports.push(row);
        }
        production.processing_jobs = await selectScoped(client, 'processing_jobs', 'submission_id = ANY($1::text[])', [submissionIds], { lock });
        production.wifi_observations = await selectScoped(client, 'wifi_observations', 'submission_id = ANY($1::text[])', [submissionIds], { lock });
        production.bluetooth_observations = await selectScoped(client, 'bluetooth_observations', 'submission_id = ANY($1::text[])', [submissionIds], { lock });
    }

    const venueIds = unique([
        ...production.reports.map((row) => row.venue_id),
        ...production.submissions.map((row) => row.selected_venue_context?.venue_id),
    ]);
    production.venues = await anyRows(client, 'venues', venueIds, { lock });
    if (scope.placeProviderId) {
        const venues = await selectScoped(client, 'venues', 'place_provider_id = $1', [scope.placeProviderId], { lock });
        for (const row of venues) if (!production.venues.some((entry) => entry.id === row.id)) production.venues.push(row);
    }
    if (scope.fallbackVenueKey) {
        const venues = await selectScoped(client, 'venues', 'fallback_key = $1', [scope.fallbackVenueKey], { lock });
        for (const row of venues) if (!production.venues.some((entry) => entry.id === row.id)) production.venues.push(row);
    }

    const assetIds = unique([
        ...production.submissions.flatMap((row) => [row.raw_video_asset_id, row.derived_audio_asset_id, row.venue_photo_asset_id]),
        ...production.reports.flatMap((row) => [
            ...(row.frame_asset_ids || []),
            row.audio_deconstruction?.audioAssetId,
            ...(row.audio_deconstruction?.stems || []).map((entry) => entry.assetId || entry.asset_id),
        ]),
    ]);
    production.assets = await anyRows(client, 'assets', assetIds, { lock });
    if (submissionIds.length) {
        const metadataAssets = await selectScoped(
            client,
            'assets',
            "coalesce(metadata->>'submission_id', metadata->>'submissionId') = ANY($1::text[])",
            [submissionIds],
            { lock },
        );
        for (const row of metadataAssets) if (!production.assets.some((entry) => entry.id === row.id)) production.assets.push(row);
    }

    return {
        ...legacy,
        mobileUsers: production.mobile_users.map(legacyMobileShape),
        production,
    };
};

const updateChangedRow = async (client, table, previous, row) => {
    const spec = TABLES[table];
    const defaults = NOT_NULL_DEFAULTS[table] || {};
    const changed = Object.keys(spec.columns).filter((column) => (
        column !== spec.pk && JSON.stringify(previous?.[column] ?? null) !== JSON.stringify(row?.[column] ?? null)
    ));
    if (!changed.length) return;
    const values = changed.map((column) => buildValue(row, column, spec.columns[column], defaults));
    values.push(row[spec.pk]);
    const assignments = changed.map((column, index) => {
        const placeholder = `$${index + 1}`;
        if (spec.columns[column] === 'geo') return `${column} = ST_GeogFromText(${placeholder})`;
        if (spec.columns[column] === 'jsonb') return `${column} = ${placeholder}::jsonb`;
        return `${column} = ${placeholder}`;
    });
    await client.query(
        `UPDATE ${table} SET ${assignments.join(', ')} WHERE ${spec.pk} = $${values.length}`,
        values,
    );
};

const insertRowWithClient = async (client, table, row) => {
    const spec = TABLES[table];
    const defaults = NOT_NULL_DEFAULTS[table] || {};
    const columns = Object.keys(spec.columns);
    const values = columns.map((column) => buildValue(row, column, spec.columns[column], defaults));
    const placeholders = columns.map((column, index) => {
        const placeholder = `$${index + 1}`;
        if (spec.columns[column] === 'geo') return `ST_GeogFromText(${placeholder})`;
        if (spec.columns[column] === 'jsonb') return `${placeholder}::jsonb`;
        return placeholder;
    });
    await client.query(
        `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')})`,
        values,
    );
};

const persistDirectData = async (client, data, before = {}) => {
    for (const user of data.mobileUsers || []) {
        const row = productionMobileShape(user);
        const previous = before.mobile_users?.get(row.id);
        if (previous) await updateChangedRow(client, 'mobile_users', previous, row);
        else await insertRowWithClient(client, 'mobile_users', row);
    }

    const orderedTables = [
        'device_installs', 'device_keys', 'identity_events',
        'capture_sessions', 'assets', 'venues', 'submissions', 'reports',
        'processing_jobs', 'wifi_observations', 'bluetooth_observations',
        'user_sims', 'enrollment_challenges',
    ];
    for (const table of orderedTables) {
        for (const row of data.production?.[table] || []) {
            const previous = before[table]?.get(row[TABLES[table].pk]);
            if (previous) await updateChangedRow(client, table, previous, row);
            // Finalization inserts the stage row before its outbox row so the
            // FK is satisfied inside the same transaction. The later draft
            // persistence pass therefore sees a DB row that was absent from
            // the original snapshot; the idempotent stage key makes this
            // narrow upsert safe and worker grants cover the job table only.
            else if (table === 'processing_jobs') await upsertRowWithClient(client, table, row);
            else await insertRowWithClient(client, table, row);
        }
    }

    for (const table of ['wifi_observations', 'bluetooth_observations']) {
        const current = new Set((data.production?.[table] || []).map((row) => row.id));
        const removed = [...(before[table]?.keys?.() || [])].filter((id) => !current.has(id));
        if (removed.length) await client.query(`DELETE FROM ${table} WHERE id = ANY($1::text[])`, [removed]);
    }
};

export const readPilotData = async (scope = {}) => {
    if (!isDirectPilotPg()) return readPlatformData();
    return withTransaction((client) => buildDirectData(client, scope));
};

export const mutatePilotData = async (scope, mutator) => {
    if (!isDirectPilotPg()) return mutatePlatformData(mutator);
    return withTransaction(async (client) => {
        const data = await buildDirectData(client, scope, { lock: true });
        const snapshotProduction = () => Object.fromEntries(Object.entries(data.production).map(([table, rows]) => [
            table,
            new Map((rows || []).map((row) => [row[TABLES[table]?.pk || 'id'], structuredClone(row)])),
        ]));
        let before = snapshotProduction();
        // Some append-only facts have FKs to rows created by the same logical
        // mutation. Let the mutator flush its draft inside this transaction
        // before appending those facts, then continue tracking later changes.
        const flushDraft = async () => {
            await persistDirectData(client, data, before);
            before = snapshotProduction();
        };
        const result = await mutator(data, client, flushDraft);
        await flushDraft();
        return result;
    });
};

export const findMobileUserPg = async ({ id = null, email = null, phone = null } = {}) => {
    const clauses = [];
    const values = [];
    if (id) { values.push(id); clauses.push(`id = $${values.length}`); }
    if (email) { values.push(email.toLowerCase()); clauses.push(`lower(email) = $${values.length}`); }
    if (phone) { values.push(phone); clauses.push(`phone_e164 = $${values.length}`); }
    if (!clauses.length) return null;
    const result = await query(`SELECT * FROM mobile_users WHERE ${clauses.join(' OR ')} LIMIT 1`, values);
    return result.rows[0] ? legacyMobileShape(result.rows[0]) : null;
};

export const insertMobileUserPg = async (user) => withTransaction(async (client) => {
    await upsertRowWithClient(client, 'mobile_users', productionMobileShape(user));
    return user;
});

export const updateMobileUserPg = async (userId, fields) => withTransaction(async (client) => {
    const rows = await selectScoped(client, 'mobile_users', 'id = $1', [userId], { lock: true });
    if (!rows[0]) throw new Error('Account not found');
    const user = { ...legacyMobileShape(rows[0]), ...fields, updatedAt: new Date().toISOString() };
    await upsertRowWithClient(client, 'mobile_users', productionMobileShape(user));
    return user;
});

const authorityUserShape = (row, org = null) => ({
    id: row.id,
    orgId: row.org_id,
    email: row.email,
    displayName: row.display_name,
    role: row.role,
    isPlatformAdmin: row.is_platform_admin,
    totpSecret: row.totp_secret,
    passwordHash: row.password_hash,
    passwordSalt: row.password_salt,
    status: row.status,
    org: org ? { id: org.id, name: org.name, status: org.status } : null,
});

export const findAuthorityUserPg = async ({ id = null, email = null } = {}) => {
    const result = await query(
        `SELECT u.*, o.name AS org_name, o.status AS org_status
         FROM pilot_authority_users u
         LEFT JOIN pilot_organizations o ON o.id = u.org_id
         WHERE ${id ? 'u.id = $1' : 'lower(u.email) = $1'}
         LIMIT 1`,
        [id || String(email || '').toLowerCase()],
    );
    const row = result.rows[0];
    if (!row) return null;
    return authorityUserShape(row, row.org_id ? { id: row.org_id, name: row.org_name, status: row.org_status } : null);
};

export const listDemoAuthorityUsersPg = async () => {
    const result = await query(
        `SELECT u.email, u.role, u.totp_secret, u.org_id, o.name AS org_name
         FROM pilot_authority_users u
         LEFT JOIN pilot_organizations o ON o.id = u.org_id
         WHERE u.status = 'active'
         ORDER BY lower(u.email)`,
    );
    return result.rows.map((row) => ({
        email: row.email,
        role: row.role,
        org: row.org_name || row.org_id || null,
        totpSecret: row.totp_secret,
    }));
};

export const authorizeMediaObjectPg = async ({ objectKey, viewerType, subjectId }) => withTransaction(async (client) => {
    const assetResult = await client.query(
        `SELECT id, object_key, storage_provider, bucket, mime_type, size_bytes, sha256, state, metadata
         FROM assets WHERE object_key = $1 LIMIT 1`,
        [objectKey],
    );
    const asset = assetResult.rows[0];
    if (!asset || asset.state !== 'ready') return { allowed: false, status: 404, asset: null };
    const submissionResult = await client.query(
        `SELECT id, mobile_user_id
         FROM submissions
         WHERE raw_video_asset_id = $1 OR derived_audio_asset_id = $1 OR venue_photo_asset_id = $1
            OR id = coalesce($2, '')`,
        [asset.id, asset.metadata?.submission_id || asset.metadata?.submissionId || null],
    );
    const submissionIds = submissionResult.rows.map((row) => row.id);

    if (viewerType === 'mobile') {
        const user = await client.query('SELECT status FROM mobile_users WHERE id = $1', [subjectId]);
        if (user.rows[0]?.status !== 'active') return { allowed: false, status: 401, asset: null };
        const allowed = submissionResult.rows.some((row) => row.mobile_user_id === subjectId);
        return { allowed, status: allowed ? 200 : 404, asset: allowed ? asset : null, submissionIds, orgId: null };
    }

    const user = await client.query(
        'SELECT org_id, status, is_platform_admin FROM pilot_authority_users WHERE id = $1',
        [subjectId],
    );
    const portalUser = user.rows[0];
    if (portalUser?.status !== 'active') return { allowed: false, status: 401, asset: null };
    if (portalUser.is_platform_admin) return { allowed: true, status: 200, asset, submissionIds, orgId: portalUser.org_id };
    const reports = await client.query(
        `SELECT rights_owner_org_id FROM reports
         WHERE submission_id = ANY($1::text[]) OR $2 = ANY(frame_asset_ids)`,
        [submissionIds, asset.id],
    );
    const allowed = reports.rows.some((row) => row.rights_owner_org_id === portalUser.org_id);
    return { allowed, status: allowed ? 200 : 404, asset: allowed ? asset : null, submissionIds, orgId: portalUser.org_id };
});

export const issueEvidenceAccessGrantPg = async ({
    assetId, actorId, requestId = null, purpose, grantId, issuedAt, expiresAt,
}) => withTransaction(async (client) => {
    const userResult = await client.query(
        'SELECT id, org_id, status, is_platform_admin FROM pilot_authority_users WHERE id = $1',
        [actorId],
    );
    const user = userResult.rows[0];
    if (user?.status !== 'active') return { allowed: false, status: 401 };
    const assetResult = await client.query(
        `SELECT id, object_key, sha256, state, metadata FROM assets WHERE id = $1 LIMIT 1`,
        [assetId],
    );
    const asset = assetResult.rows[0];
    if (!asset || asset.state !== 'ready') return { allowed: false, status: 404 };
    const submissionResult = await client.query(
        `SELECT id FROM submissions
         WHERE raw_video_asset_id = $1 OR derived_audio_asset_id = $1 OR venue_photo_asset_id = $1
            OR id = coalesce($2, '') LIMIT 1`,
        [asset.id, asset.metadata?.submission_id || asset.metadata?.submissionId || null],
    );
    const submission = submissionResult.rows[0];
    if (!submission) return { allowed: false, status: 404 };
    if (!user.is_platform_admin) {
        const reportResult = await client.query(
            `SELECT 1 FROM reports WHERE submission_id = $1 AND rights_owner_org_id = $2 LIMIT 1`,
            [submission.id, user.org_id],
        );
        if (!reportResult.rows[0]) return { allowed: false, status: 404 };
    }
    await client.query(
        `INSERT INTO evidence_access_grants
         (id, submission_id, asset_id, actor_type, actor_id, org_id, request_id, purpose, issued_at, expires_at)
         VALUES ($1,$2,$3,'authority_user',$4,$5,$6,$7,$8,$9)`,
        [grantId, submission.id, asset.id, actorId, user.org_id || null, requestId, purpose, issuedAt, expiresAt],
    );
    await appendCustodyEvent(client, {
        submissionId: submission.id,
        eventType: CUSTODY_EVENT.GRANT_ISSUED,
        actorType: 'authority_user',
        actorId,
        orgId: user.org_id || null,
        requestId,
        purpose,
        objectType: 'asset',
        objectId: asset.id,
        objectSha256: asset.sha256,
        occurredAt: issuedAt,
        idempotencyKey: `${submission.id}:grant:${grantId}`,
        payload: { grant_id: grantId, expires_at: expiresAt },
    });
    return { allowed: true, status: 200, asset, submissionId: submission.id, orgId: user.org_id || null };
});

export const recordEvidenceAccessResultPg = async ({
    grantId = null, submissionId = null, assetId = null, actorType = null, actorId = null,
    orgId = null, requestId = null, purpose = null, action = 'download', result, reason = null,
    occurredAt = new Date().toISOString(), objectSha256 = null,
}) => withTransaction(async (client) => {
    await client.query(
        `INSERT INTO evidence_access_events
         (grant_id, submission_id, asset_id, actor_type, actor_id, org_id, request_id, purpose,
          action, result, reason, occurred_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [grantId, submissionId, assetId, actorType, actorId, orgId, requestId, purpose,
            action, result, reason, occurredAt],
    );
    if (submissionId) {
        await appendCustodyEvent(client, {
            submissionId,
            eventType: CUSTODY_EVENT.ACCESS_COMPLETED,
            actorType: actorType || 'unknown',
            actorId,
            orgId,
            requestId,
            purpose,
            objectType: assetId ? 'asset' : null,
            objectId: assetId,
            objectSha256,
            occurredAt,
            idempotencyKey: requestId ? `${submissionId}:access:${requestId}:${result}` : null,
            payload: { grant_id: grantId, action, result, reason },
        });
    }
});

export const loadEvidenceExportBundlePg = async ({ reportId, actorId }) => withTransaction(async (client) => {
    const userResult = await client.query(
        'SELECT id, org_id, status, is_platform_admin FROM pilot_authority_users WHERE id = $1',
        [actorId],
    );
    const user = userResult.rows[0];
    if (user?.status !== 'active') return { allowed: false, status: 401 };
    const reportResult = await client.query('SELECT * FROM reports WHERE id = $1 LIMIT 1', [reportId]);
    const report = reportResult.rows[0];
    if (!report || (!user.is_platform_admin && report.rights_owner_org_id !== user.org_id)) {
        return { allowed: false, status: 404 };
    }
    const submission = (await client.query('SELECT * FROM submissions WHERE id = $1', [report.submission_id])).rows[0];
    if (!submission) return { allowed: false, status: 404 };
    const captureSession = (await client.query('SELECT * FROM capture_sessions WHERE id = $1', [submission.capture_session_id])).rows[0] || null;
    const deviceInstall = (await client.query('SELECT * FROM device_installs WHERE install_id = $1', [submission.install_id])).rows[0] || null;
    const keyHistory = (await client.query(
        'SELECT * FROM device_keys WHERE install_id = $1 ORDER BY created_at, id', [submission.install_id],
    )).rows;
    const assets = (await client.query(
        `SELECT * FROM assets WHERE id = ANY($1::text[]) OR metadata->>'submission_id' = $2 OR metadata->>'submissionId' = $2 ORDER BY id`,
        [[submission.raw_video_asset_id, submission.derived_audio_asset_id, submission.venue_photo_asset_id].filter(Boolean), submission.id],
    )).rows;
    const derivations = (await client.query('SELECT * FROM asset_derivations WHERE submission_id = $1 ORDER BY id', [submission.id])).rows;
    const custodyEvents = (await client.query('SELECT * FROM evidence_custody_events WHERE submission_id = $1 ORDER BY sequence_no', [submission.id])).rows;
    const reports = (await client.query('SELECT * FROM reports WHERE submission_id = $1 ORDER BY created_at, id', [submission.id])).rows;
    const reportVersions = (await client.query('SELECT * FROM evidence_report_versions WHERE submission_id = $1 ORDER BY report_id, version_no', [submission.id])).rows;
    const analystActions = (await client.query('SELECT * FROM analyst_actions WHERE submission_id = $1 ORDER BY created_at, id', [submission.id])).rows;
    const accessGrants = (await client.query('SELECT * FROM evidence_access_grants WHERE submission_id = $1 ORDER BY issued_at, id', [submission.id])).rows;
    const accessEvents = (await client.query('SELECT * FROM evidence_access_events WHERE submission_id = $1 ORDER BY occurred_at, id', [submission.id])).rows;
    const legalHoldEvents = (await client.query('SELECT * FROM evidence_legal_hold_events WHERE submission_id = $1 ORDER BY occurred_at, id', [submission.id])).rows;
    const timestampReceipts = (await client.query('SELECT * FROM trusted_timestamp_receipts WHERE submission_id = $1 ORDER BY created_at, id', [submission.id])).rows;
    return {
        allowed: true,
        status: 200,
        orgId: user.org_id || null,
        bundle: { submission, captureSession, deviceInstall, keyHistory, assets, derivations, custodyEvents,
            reports, reportVersions, analystActions, accessGrants, accessEvents, legalHoldEvents, timestampReceipts },
    };
});

export const recordEvidenceExportPg = async ({ envelope, reportId, submissionId, orgId, actorId, requestId }) => withTransaction(async (client) => {
    const exportId = envelope.manifest.export.exportId;
    await client.query(
        `INSERT INTO evidence_exports
         (id, submission_id, report_id, org_id, exported_by, manifest_version, canonicalization_version,
          manifest_sha256, canonical_manifest, signature_algorithm, signature_base64, signing_key_id,
          signing_public_key, request_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [exportId, submissionId, reportId, orgId, actorId, envelope.manifest.manifestVersion,
            envelope.canonicalizationVersion, envelope.manifestSha256, envelope.canonicalManifest,
            envelope.signatureAlgorithm, envelope.signatureBase64, envelope.signingKeyId,
            envelope.signingPublicKey, requestId],
    );
    await appendCustodyEvent(client, {
        submissionId,
        eventType: CUSTODY_EVENT.EXPORT_CREATED,
        actorType: 'authority_user',
        actorId,
        orgId,
        requestId,
        purpose: 'evidence_export',
        objectType: 'evidence_manifest',
        objectId: exportId,
        objectSha256: envelope.manifestSha256,
        idempotencyKey: `${submissionId}:export:${exportId}`,
        payload: { report_id: reportId, signing_key_id: envelope.signingKeyId },
    });
    return exportId;
});

export const recordEvidenceLegalHoldPg = async ({ reportId, actorId, requestId = null, action, reason }) => withTransaction(async (client) => {
    const userResult = await client.query(
        'SELECT id, org_id, status, is_platform_admin FROM pilot_authority_users WHERE id = $1', [actorId],
    );
    const user = userResult.rows[0];
    if (user?.status !== 'active') return { allowed: false, status: 401 };
    const report = (await client.query('SELECT id, submission_id, rights_owner_org_id FROM reports WHERE id = $1', [reportId])).rows[0];
    if (!report || (!user.is_platform_admin && report.rights_owner_org_id !== user.org_id)) {
        return { allowed: false, status: 404 };
    }
    const occurredAt = new Date().toISOString();
    await client.query(
        `INSERT INTO evidence_legal_hold_events
         (submission_id, asset_id, action, reason, actor_id, org_id, request_id, occurred_at)
         VALUES ($1,NULL,$2,$3,$4,$5,$6,$7)`,
        [report.submission_id, action, reason, actorId, user.org_id || null, requestId, occurredAt],
    );
    await client.query(
        `UPDATE assets SET legal_hold_status = $1, updated_at = now()
         WHERE id IN (
            SELECT raw_video_asset_id FROM submissions WHERE id = $2
            UNION SELECT derived_audio_asset_id FROM submissions WHERE id = $2
            UNION SELECT venue_photo_asset_id FROM submissions WHERE id = $2
         ) OR metadata->>'submission_id' = $2 OR metadata->>'submissionId' = $2`,
        [action === 'placed' ? 'held' : 'none', report.submission_id],
    );
    await appendCustodyEvent(client, {
        submissionId: report.submission_id,
        eventType: action === 'placed' ? CUSTODY_EVENT.HOLD_PLACED : CUSTODY_EVENT.HOLD_RELEASED,
        actorType: 'authority_user',
        actorId,
        orgId: user.org_id || null,
        requestId,
        purpose: 'evidence_preservation',
        objectType: 'submission',
        objectId: report.submission_id,
        occurredAt,
        idempotencyKey: requestId ? `${report.submission_id}:hold:${action}:${requestId}` : null,
        payload: { action, reason },
    });
    return { allowed: true, status: 200, submissionId: report.submission_id, action, occurredAt };
});

export const appendStructuredEvent = async (client, event) => {
    const runner = client || { query };
    await runner.query(
        `INSERT INTO structured_events
         (event_type, aggregate_type, aggregate_id, actor_type, actor_id, org_id, request_id, idempotency_key, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)
         ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING`,
        [event.eventType, event.aggregateType, event.aggregateId, event.actorType || 'system', event.actorId || null,
            event.orgId || null, event.requestId || null, event.idempotencyKey || null, JSON.stringify(event.payload || {})],
    );
};

export const createPipelineIntent = async (client, job, payload) => {
    if (!client) return null;
    await upsertRowWithClient(client, 'processing_jobs', job);
    const result = await client.query(
        `INSERT INTO pipeline_outbox
         (idempotency_key, submission_id, processing_job_id, stage, stage_version, input_fingerprint, payload)
         VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)
         ON CONFLICT (idempotency_key) DO UPDATE SET updated_at = now()
         RETURNING id, status`,
        [job.idempotency_key, job.submission_id, job.id, payload.stage, payload.stageVersion,
            job.input_fingerprint || null, JSON.stringify(payload)],
    );
    await client.query(
        `INSERT INTO submission_events (submission_id, event_type, actor_type, actor_id, payload)
         SELECT $1, 'pipeline_stage_queued', 'system', NULL, $2::jsonb
         WHERE NOT EXISTS (
            SELECT 1 FROM submission_events
            WHERE submission_id = $1 AND event_type = 'pipeline_stage_queued'
              AND payload->>'idempotency_key' = $3
         )`,
        [job.submission_id, JSON.stringify({
            stage: payload.stage,
            stage_version: payload.stageVersion,
            idempotency_key: job.idempotency_key,
            input_fingerprint: job.input_fingerprint,
        }), job.idempotency_key],
    );
    return result.rows[0];
};

export const ensurePipelineIntentPg = async ({
    submissionId,
    stage,
    forceNewVersion = false,
    requeue = false,
    authorizedAnalystRequest = false,
}) => withTransaction(async (client) => {
    await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`pipeline:${submissionId}:${stage}`]);
    const submissionResult = await client.query(
        'SELECT id, raw_video_asset_id, media_sha256 FROM submissions WHERE id = $1 FOR UPDATE',
        [submissionId],
    );
    const submission = submissionResult.rows[0];
    if (!submission) throw new Error('Submission not found');
    const jobType = stage === 'quick_id' ? 'quick_id' : 'full_pipeline';
    const versionResult = await client.query(
        'SELECT coalesce(max(stage_version), 0)::int AS max_version FROM processing_jobs WHERE submission_id = $1 AND job_type = $2',
        [submissionId, jobType],
    );
    const maxVersion = Number(versionResult.rows[0]?.max_version || 0);
    const stageVersion = forceNewVersion ? maxVersion + 1 : Math.max(1, maxVersion || 1);
    const inputFingerprint = submission.media_sha256 || null;
    const idempotencyKey = `${submissionId}:${stage}:v${stageVersion}:${inputFingerprint || 'no-hash'}`;
    const existing = await client.query('SELECT * FROM processing_jobs WHERE idempotency_key = $1 FOR UPDATE', [idempotencyKey]);
    const effectiveAnalystRequest = Boolean(
        authorizedAnalystRequest
        || forceNewVersion
        || existing.rows[0]?.request_payload?.authorized_analyst_request
    );
    const job = existing.rows[0] || makeProcessingJob({
        submission_id: submissionId,
        job_type: jobType,
        provider: stage === 'quick_id' ? 'acrcloud' : 'internal',
        status: 'pending',
        attempt: 0,
        attempt_count: 0,
        input_asset_id: submission.raw_video_asset_id,
        stage_version: stageVersion,
        input_fingerprint: inputFingerprint,
        idempotency_key: idempotencyKey,
        request_payload: {
            source: effectiveAnalystRequest ? 'analyst_reprocess' : 'pipeline_chain',
            schema_version: 1,
            authorized_analyst_request: effectiveAnalystRequest,
        },
    });
    const payload = {
        schemaVersion: 1,
        submissionId,
        stage,
        stageVersion,
        runId: job.id,
        inputSha256: inputFingerprint,
        idempotencyKey,
        authorizedAnalystRequest: effectiveAnalystRequest,
    };
    await createPipelineIntent(client, job, payload);
    if (requeue && job.status !== 'done') {
        await client.query(
            `UPDATE pipeline_outbox SET status = 'pending', available_at = now(), locked_at = NULL, updated_at = now()
             WHERE idempotency_key = $1`,
            [idempotencyKey],
        );
    }
    return payload;
});

export const touchProcessingJobPg = async (jobId, workerInstanceId = null) => {
    if (!isDirectPilotPg() || !jobId) return;
    await query(
        `UPDATE processing_jobs SET heartbeat_at = now(), worker_instance_id = coalesce($2, worker_instance_id), updated_at = now()
         WHERE id = $1 AND status = 'running'`,
        [jobId, workerInstanceId],
    );
};

export const createReferenceId = (prefix) => `${prefix}-${Date.now().toString(36).toUpperCase()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

export const repositoryInternals = { buildDirectData, persistDirectData, normalizePgRow, legacyMobileShape, productionMobileShape };
