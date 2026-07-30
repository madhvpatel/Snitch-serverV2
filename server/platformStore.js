import crypto, { scryptSync, timingSafeEqual } from 'crypto';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { mergeSeedRecords, seedContributors, seedTariffTable } from './platformRewards.js';
import { canonicalCollectionDefaults } from './schema.js';
import { productionTableDefaults } from './productionSchema.js';
import { mirrorMode, snapshotProductionTables, flushProductionMirror } from './pgMirror.js';
import { hydrateProductionFromPg } from './pgRead.js';
import { createMediaGrant, normalizeMediaPath } from './mediaGrant.js';

const moduleDir = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = process.env.SNITCH_DATA_DIR
    ? path.resolve(process.env.SNITCH_DATA_DIR)
    : path.join(moduleDir, 'data');
const DB_FILE = path.join(DATA_DIR, 'platform-db.json');
const DB_BAK_FILE = path.join(DATA_DIR, 'platform-db.bak.json');
const DB_TMP_FILE = path.join(DATA_DIR, 'platform-db.tmp.json');
const ASSET_DIR = path.join(DATA_DIR, 'assets');
const DEFAULT_PASSWORD = process.env.SNITCH_DEMO_PASSWORD || 'snitch-demo-2026';
const DEFAULT_USERS = [
    {
        id: 'user_admin_demo',
        orgId: 'org_platform_admin',
        email: 'admin@snitch.local',
        displayName: 'Platform Admin',
        role: 'admin',
        isPlatformAdmin: true,
        totpSecret: 'JBSWY3DPEHPK3PXP',
    },
    {
        id: 'user_label_demo',
        orgId: 'org_label_saregama',
        email: 'label@saregama.demo',
        displayName: 'Saregama Analyst',
        role: 'manager',
        isPlatformAdmin: false,
        totpSecret: 'KRSXG5DSNFXGOIDB',
    },
    {
        id: 'user_collective_demo',
        orgId: 'org_collective_iprs',
        email: 'iprs@snitch.demo',
        displayName: 'IPRS Analyst',
        role: 'manager',
        isPlatformAdmin: false,
        totpSecret: 'MFZXK4TFOI======',
    }
];

export const hashPassword = (password, salt) => scryptSync(password, salt, 64).toString('hex');

export const createPasswordRecord = (password, saltPrefix = 'snitch-user') => {
    const salt = `${saltPrefix}-${crypto.randomUUID()}`;
    return {
        passwordSalt: salt,
        passwordHash: hashPassword(password, salt)
    };
};

const createSeededUsers = () => (
    process.env.NODE_ENV !== 'production'
    && String(process.env.SNITCH_ENABLE_DEMO_ACCOUNTS || '').toLowerCase() === 'true'
        ? DEFAULT_USERS
        : []
).map((user, index) => {
    const salt = `snitch-demo-salt-${index}`;
    return {
        ...user,
        passwordSalt: salt,
        passwordHash: hashPassword(DEFAULT_PASSWORD, salt),
        status: 'active',
        createdAt: new Date().toISOString(),
    };
});

const ensureArray = (value) => (Array.isArray(value) ? value : []);

const normalizePlatformData = (data) => {
    let changed = false;

    if (!data.version || data.version < 6) {
        data.version = 6;
        changed = true;
    }

    const defaultArrays = {
        // Canonical schema collections (see schema.js). Empty by default;
        // populated by the evidence-ingestion pipeline. Legacy collections below
        // remain during the migration off the prototypeCases blob.
        ...canonicalCollectionDefaults(),
        orgs: defaultDb().orgs,
        orgUsers: createSeededUsers(),
        mobileUsers: [],
        anonymousInstalls: [],
        captureSessions: [],
        submissions: [],
        reports: [],
        venues: [],
        catalogTracks: defaultDb().catalogTracks,
        venueCoverage: [],
        analystReviews: [],
        sourceReviews: [],
        prototypeCases: [],
        casePackets: [],
        assets: [],
        contributors: seedContributors(),
        merchantMaster: [],
        licenseStatus: [],
        tariffTable: seedTariffTable(),
        caseLedger: [],
        rewardLedger: [],
        venueFingerprints: []
    };

    for (const [key, fallback] of Object.entries(defaultArrays)) {
        if (!Array.isArray(data[key])) {
            data[key] = ensureArray(fallback);
            changed = true;
        }
    }

    // Production-shaped capture store (see productionSchema.js). An object of
    // table->array, distinct from the legacy top-level collections so it maps
    // 1:1 onto Postgres tables later.
    if (!data.production || typeof data.production !== 'object' || Array.isArray(data.production)) {
        data.production = productionTableDefaults();
        changed = true;
    }
    for (const [table, fallback] of Object.entries(productionTableDefaults())) {
        if (!Array.isArray(data.production[table])) {
            data.production[table] = fallback;
            changed = true;
        }
    }

    const mergedContributors = mergeSeedRecords(data.contributors, seedContributors());
    if (mergedContributors.length !== data.contributors.length) {
        data.contributors = mergedContributors;
        changed = true;
    }

    const mergedTariffs = mergeSeedRecords(data.tariffTable, seedTariffTable());
    if (mergedTariffs.length !== data.tariffTable.length) {
        data.tariffTable = mergedTariffs;
        changed = true;
    }

    return changed;
};

const defaultDb = () => ({
    version: 6,
    ...canonicalCollectionDefaults(),
    orgs: [
        {
            id: 'org_platform_admin',
            slug: 'platform-admin',
            type: 'platform',
            jurisdiction: 'IN',
            name: 'Snitch Platform',
            status: 'active',
            portalSettings: { color: 'slate', proCode: null }
        },
        {
            id: 'org_label_saregama',
            slug: 'saregama-demo',
            type: 'label',
            jurisdiction: 'IN',
            name: 'Saregama Demo',
            status: 'active',
            portalSettings: { color: 'amber', proCode: null }
        },
        {
            id: 'org_collective_iprs',
            slug: 'iprs-demo',
            type: 'collective',
            jurisdiction: 'IN',
            name: 'IPRS Demo',
            status: 'active',
            portalSettings: { color: 'emerald', proCode: 'IPRS' }
        }
    ],
    orgUsers: createSeededUsers(),
    mobileUsers: [],
    anonymousInstalls: [],
    captureSessions: [],
    submissions: [],
    reports: [],
    venues: [],
    catalogTracks: [
        {
            id: 'track_demo_1',
            orgId: 'org_label_saregama',
            title: 'Test Song',
            artist: 'The Fixtures',
            isrc: 'IN-SN1-24-00001',
            externalIds: [],
            activeFrom: '2024-01-01',
            activeTo: null,
            createdAt: new Date().toISOString()
        }
    ],
    venueCoverage: [],
    analystReviews: [],
    sourceReviews: [],
    prototypeCases: [],
    casePackets: [],
    assets: [],
    contributors: seedContributors(),
    merchantMaster: [],
    licenseStatus: [],
    tariffTable: seedTariffTable(),
    caseLedger: [],
    rewardLedger: [],
    venueFingerprints: [],
    production: productionTableDefaults()
});

const clone = (value) => JSON.parse(JSON.stringify(value));

let mutationQueue = Promise.resolve();

export const MEDIA_DIR = ASSET_DIR;

export const createReference = (prefix) => {
    const suffix = crypto.randomBytes(3).toString('hex').toUpperCase();
    return `${prefix}-${suffix}`;
};

export const stableHash = (value) => crypto
    .createHash('sha256')
    .update(typeof value === 'string' ? value : JSON.stringify(value))
    .digest('hex');

export const hashIp = (ip) => stableHash(`${process.env.IP_HASH_SALT || 'snitch-ip'}:${ip || 'unknown'}`);

const ensureStore = async () => {
    await fs.mkdir(DATA_DIR, { recursive: true });
    await fs.mkdir(ASSET_DIR, { recursive: true });

    try {
        await fs.access(DB_FILE);
    } catch {
        await fs.writeFile(DB_FILE, JSON.stringify(defaultDb(), null, 2), 'utf8');
    }
};

const writePlatformDataAtomically = async (serializedData, options = {}) => {
    await ensureStore();
    const { updateBackup = true } = options;

    await fs.writeFile(DB_TMP_FILE, serializedData, 'utf8');

    if (updateBackup) {
        try {
            const existing = await fs.readFile(DB_FILE, 'utf8');
            if (existing.trim()) {
                await fs.writeFile(DB_BAK_FILE, existing, 'utf8');
            }
        } catch {
            // No existing DB yet, nothing to back up.
        }
    }

    await fs.rename(DB_TMP_FILE, DB_FILE);
};

const persistCorruptSnapshot = async (rawContent) => {
    if (!rawContent) {
        return;
    }

    const timestamp = new Date().toISOString().replaceAll(':', '-');
    const corruptFile = path.join(DATA_DIR, `platform-db.corrupt.${timestamp}.json`);
    await fs.writeFile(corruptFile, rawContent, 'utf8').catch(() => {});
};

const parsePlatformData = (content) => {
    const data = JSON.parse(content);
    if (normalizePlatformData(data)) {
        return {
            data,
            changed: true
        };
    }

    return {
        data,
        changed: false
    };
};

// Reads the JSON store with corruption recovery (primary → backup → fresh).
// This is the whole store: legacy top-level collections AND the production.*
// subtree as held on disk.
const readJsonPlatformData = async () => {
    await ensureStore();

    const tryRead = async (filename) => {
        const content = await fs.readFile(filename, 'utf8');
        if (!content.trim()) {
            throw new Error('Platform DB file is empty');
        }

        return {
            content,
            ...parsePlatformData(content)
        };
    };

    try {
        const result = await tryRead(DB_FILE);
        if (result.changed) {
            await writePlatformData(result.data);
        }
        return result.data;
    } catch (primaryError) {
        const badContent = await fs.readFile(DB_FILE, 'utf8').catch(() => '');
        await persistCorruptSnapshot(badContent);
        console.warn('Primary platform DB could not be parsed, attempting recovery:', primaryError.message);

        try {
            const backup = await tryRead(DB_BAK_FILE);
            await writePlatformData(backup.data, { updateBackup: false });
            console.warn('Recovered platform DB from backup:', DB_BAK_FILE);
            return backup.data;
        } catch {
            const fresh = defaultDb();
            await writePlatformData(fresh, { updateBackup: false });
            console.warn('No valid platform DB backup was available, reinitialized store.');
            return fresh;
        }
    }
};

// In SNITCH_STORE_DRIVER=pg, Postgres is the system of record for the
// production.* subtree, so we overlay it with rows hydrated from pg; the legacy
// top-level collections (caseLedger, reports, cases, orgs, …) are not in pg and
// stay JSON-sourced. The overlay sits OUTSIDE readJsonPlatformData's recovery
// path on purpose: a pg failure must propagate (fail-closed) and never be
// mistaken for file corruption, so we don't silently serve a stale JSON copy
// when pg — the authority — is unreachable. dual/json modes read JSON unchanged.
export const readPlatformData = async () => {
    const data = await readJsonPlatformData();
    if (mirrorMode() === 'pg') {
        data.production = await hydrateProductionFromPg();
    }
    return data;
};

// Compatibility/reference read for the direct PostgreSQL pilot repositories.
// Unlike readPlatformData(), this never hydrates production tables from pg.
// Pilot-critical rows are supplied by scoped SQL queries; only non-pilot JSON
// reference collections (for example venue fingerprints and rewards) remain.
export const readLegacyPlatformData = async () => readJsonPlatformData();

export const writePlatformData = async (data, options = {}) => {
    await writePlatformDataAtomically(JSON.stringify(data, null, 2), options);
};

export const mutatePlatformData = async (mutator) => {
    const nextMutation = mutationQueue.then(async () => {
        const data = await readPlatformData();
        // Postgres write-through (SNITCH_STORE_DRIVER=dual|pg): snapshot the
        // production tables before the mutator, diff after, upsert changed rows.
        // See pgMirror.js for the mode semantics and failure-bias rationale.
        const mode = mirrorMode();
        const before = mode === 'off' ? null : snapshotProductionTables(data);
        const result = await mutator(data);

        if (mode === 'pg') {
            // Postgres is the system of record: it commits BEFORE the JSON
            // read-model write, and a pg failure fails the whole mutation.
            await flushProductionMirror({ before, data, fatal: true });
            await writePlatformData(data);
        } else {
            await writePlatformData(data);
            if (mode === 'dual') {
                await flushProductionMirror({ before, data, fatal: false });
            }
        }
        return result;
    });

    mutationQueue = nextMutation.then(() => undefined, () => undefined);
    return nextMutation;
};

const inferExtension = (filename, mimeType) => {
    const fromName = path.extname(filename || '');
    if (fromName) {
        return fromName;
    }

    if (mimeType?.includes('webm')) {
        return '.webm';
    }
    if (mimeType?.includes('wav')) {
        return '.wav';
    }
    if (mimeType?.includes('json')) {
        return '.json';
    }
    if (mimeType?.includes('zip')) {
        return '.zip';
    }
    return '.bin';
};

const buildAssetRecord = ({ assetId, kind, fileName, mimeType, relativePath, sizeBytes, metadata = {}, createdAt }) => ({
    id: assetId,
    kind,
    fileName,
    mimeType,
    relativePath: relativePath.replaceAll('\\', '/'),
    sizeBytes,
    metadata,
    createdAt
});

const writeAssetBuffer = async ({ assetId = crypto.randomUUID(), buffer, fileName, mimeType, kind }) => {
    await ensureStore();

    const extension = inferExtension(fileName, mimeType);
    const relativePath = path.join(kind, `${assetId}${extension}`);
    const absolutePath = path.join(ASSET_DIR, relativePath);

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, buffer);

    return {
        assetId,
        fileName: fileName || `${assetId}${extension}`,
        mimeType: mimeType || 'application/octet-stream',
        relativePath,
        sizeBytes: buffer.length,
        createdAt: new Date().toISOString()
    };
};

// Moves an already-on-disk file (e.g. a multer temp file) into the asset
// store without ever holding the bytes in memory — the fix for buffering
// whole 30MB videos in RAM per upload (multer.memoryStorage). Rename when
// same-device; copy+unlink across devices (tmpdir is often a different mount).
export const saveAssetFromFile = async ({ sourcePath, fileName, mimeType, kind, metadata = {} }) => {
    await ensureStore();
    const assetId = crypto.randomUUID();
    const extension = inferExtension(fileName, mimeType);
    const relativePath = path.join(kind, `${assetId}${extension}`);
    const absolutePath = path.join(ASSET_DIR, relativePath);

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    try {
        await fs.rename(sourcePath, absolutePath);
    } catch (error) {
        if (error.code !== 'EXDEV') throw error;
        await fs.copyFile(sourcePath, absolutePath);
        await fs.unlink(sourcePath).catch(() => {});
    }
    const stats = await fs.stat(absolutePath);

    const assetRecord = buildAssetRecord({
        assetId,
        kind,
        fileName: fileName || `${assetId}${extension}`,
        mimeType: mimeType || 'application/octet-stream',
        relativePath,
        sizeBytes: stats.size,
        metadata,
        createdAt: new Date().toISOString(),
    });
    await registerAssetRecord(assetRecord);
    return assetRecord;
};

export const registerAssetRecord = async (assetRecord) => mutatePlatformData((data) => {
    const existing = data.assets.find((asset) => asset.id === assetRecord.id) || null;
    if (existing) {
        return existing;
    }

    data.assets.push(assetRecord);
    return assetRecord;
});

export const saveAsset = async ({ buffer, fileName, mimeType, kind, metadata = {} }) => {
    const file = await writeAssetBuffer({ buffer, fileName, mimeType, kind });
    const assetRecord = buildAssetRecord({
        assetId: file.assetId,
        kind,
        fileName: file.fileName,
        mimeType: file.mimeType,
        relativePath: file.relativePath,
        sizeBytes: file.sizeBytes,
        metadata,
        createdAt: file.createdAt
    });

    await registerAssetRecord(assetRecord);
    return assetRecord;
};

export const removeAsset = async (assetId) => {
    await mutatePlatformData(async (data) => {
        const index = data.assets.findIndex((asset) => asset.id === assetId);
        if (index === -1) {
            return;
        }

        const [asset] = data.assets.splice(index, 1);
        await fs.rm(path.join(ASSET_DIR, asset.relativePath), { force: true });
    });
};

export const getAssetRecord = async (assetId) => {
    const data = await readPlatformData();
    return data.assets.find((asset) => asset.id === assetId) || null;
};

export const getAssetAbsolutePath = async (assetId) => {
    const asset = await getAssetRecord(assetId);
    if (!asset) {
        return null;
    }

    return path.join(ASSET_DIR, asset.relativePath);
};

export const ensureAssetRecord = async ({ assetId, kind, fileName, mimeType, metadata = {} }) => {
    if (!assetId || !kind) {
        return null;
    }

    const existing = await getAssetRecord(assetId);
    if (existing) {
        return existing;
    }

    const kindDir = path.join(ASSET_DIR, kind);
    const entries = await fs.readdir(kindDir).catch(() => []);
    const match = entries.find((entry) => entry === assetId || entry.startsWith(`${assetId}.`));
    if (!match) {
        return null;
    }

    const absolutePath = path.join(kindDir, match);
    const stats = await fs.stat(absolutePath);
    const assetRecord = buildAssetRecord({
        assetId,
        kind,
        fileName: fileName || match,
        mimeType: mimeType || 'application/octet-stream',
        relativePath: path.join(kind, match),
        sizeBytes: stats.size,
        metadata,
        createdAt: new Date(stats.birthtimeMs || stats.mtimeMs).toISOString()
    });

    await registerAssetRecord(assetRecord);
    return assetRecord;
};

export const buildAssetUrl = (req, asset) => {
    const relativePath = normalizeMediaPath(asset?.relativePath || asset?.object_key);
    const grant = createMediaGrant(req, relativePath);
    const query = grant ? `?grant=${encodeURIComponent(grant)}` : '';
    return `${req.protocol}://${req.get('host')}/media/${relativePath}${query}`;
};

export const findUserByEmail = async (email) => {
    const needle = String(email || '').trim().toLowerCase();
    if (!needle) return null;
    const data = await readPlatformData();
    return data.orgUsers.find((user) => String(user.email || '').toLowerCase() === needle) || null;
};

// Email is OPTIONAL on mobile accounts (phone is the primary identifier since
// 2026-07-15) — guard the null before lowercasing.
export const findMobileUserByEmail = async (email) => {
    const needle = String(email || '').trim().toLowerCase();
    if (!needle) return null;
    const data = await readPlatformData();
    return data.mobileUsers.find((user) => (user.email || '').toLowerCase() === needle) || null;
};

// Primary identifier lookup: the E.164 phone the account was created with.
export const findMobileUserByPhone = async (phoneE164) => {
    const needle = String(phoneE164 || '').trim();
    if (!needle) return null;
    const data = await readPlatformData();
    return data.mobileUsers.find((user) => user.phoneE164 === needle) || null;
};

export const findMobileUserById = async (userId) => {
    const data = await readPlatformData();
    return data.mobileUsers.find((user) => user.id === userId) || null;
};

export const verifyPassword = (user, password) => {
    const expected = Buffer.from(user.passwordHash, 'hex');
    const provided = Buffer.from(hashPassword(password, user.passwordSalt), 'hex');
    return expected.length === provided.length && timingSafeEqual(expected, provided);
};

export const listDemoUsers = async () => {
    const data = await readPlatformData();
    return data.orgUsers.map((user) => {
        const org = data.orgs.find((item) => item.id === user.orgId);
        return {
            email: user.email,
            role: user.role,
            org: org?.name || user.orgId,
            totpSecret: user.totpSecret
        };
    });
};

export const toPublicReport = (req, data, report) => {
    const org = report.rightsOwnerOrgId
        ? data.orgs.find((item) => item.id === report.rightsOwnerOrgId) || null
        : null;
    const submission = data.submissions.find((item) => item.id === report.submissionId) || null;
    const venue = report.venueId ? data.venues?.find?.((item) => item.id === report.venueId) ?? null : null;
    const asset = submission?.rawVideoAssetId
        ? data.assets.find((item) => item.id === submission.rawVideoAssetId) || null
        : null;

    return {
        ...clone(report),
        org,
        submission: submission ? {
            ...clone(submission),
            rawVideoUrl: asset ? buildAssetUrl(req, asset) : null,
        } : null,
        venue
    };
};
