// Repository seam for the production-shaped capture store (data.production.*).
//
// This is the ONLY module that knows the production tables are backed by the
// JSON document store. When we move to Neon/Postgres, these functions become
// `pg` queries and nothing else in the routes changes shape. For now the write
// functions operate on the in-memory `data` draft so a route can do all its
// writes inside a single mutatePlatformData() transaction; read helpers wrap
// readPlatformData() themselves.

import { readPlatformData } from './platformStore.js';
import {
    makeMobileUser,
    makeDeviceInstall,
    makeCaptureSession,
    makeSubmission,
    makeAsset,
    makeVenue,
    makeReport,
    makeProcessingJob,
    productionTableDefaults,
} from './productionSchema.js';

const ensureProduction = (data) => {
    if (!data.production || typeof data.production !== 'object' || Array.isArray(data.production)) {
        data.production = productionTableDefaults();
    }
    for (const table of Object.keys(productionTableDefaults())) {
        if (!Array.isArray(data.production[table])) {
            data.production[table] = [];
        }
    }
    return data.production;
};

const nowIso = () => new Date().toISOString();

// ─── Writes (operate on the draft inside a mutatePlatformData transaction) ───

// Project the legacy mobileUser into production.mobile_users (idempotent by id).
// Auth still owns the canonical user row in data.mobileUsers; this keeps the
// production FK target in sync. Refreshes the mutable fields on every call so
// trust/status/counts don't silently drift once they change post-signup.
export const mirrorMobileUser = (data, legacyUser) => {
    const prod = ensureProduction(data);
    let row = prod.mobile_users.find((item) => item.id === legacyUser.id);
    if (!row) {
        row = makeMobileUser({
            id: legacyUser.id,
            email: legacyUser.email ?? null,
            display_name: legacyUser.displayName ?? null,
            referral_code: legacyUser.referralCode ?? null,
            trust_tier: legacyUser.trustTier ?? 'new',
            status: legacyUser.status ?? 'active',
            restrictions: Array.isArray(legacyUser.restrictions) ? legacyUser.restrictions : [],
            submission_count: legacyUser.submissionCount ?? 0,
            confirmed_count: legacyUser.confirmedCount ?? 0,
            total_rewards_inr: legacyUser.totalRewardsInr ?? 0,
            password_hash: legacyUser.passwordHash ?? null,
            password_salt: legacyUser.passwordSalt ?? null,
            created_at: legacyUser.createdAt || undefined,
            updated_at: nowIso(),
        });
        prod.mobile_users.push(row);
    } else {
        row.email = legacyUser.email ?? row.email;
        row.display_name = legacyUser.displayName ?? row.display_name;
        row.referral_code = legacyUser.referralCode ?? row.referral_code;
        row.trust_tier = legacyUser.trustTier ?? row.trust_tier;
        row.status = legacyUser.status ?? row.status;
        if (Array.isArray(legacyUser.restrictions)) row.restrictions = legacyUser.restrictions;
        row.submission_count = legacyUser.submissionCount ?? row.submission_count;
        row.confirmed_count = legacyUser.confirmedCount ?? row.confirmed_count;
        row.total_rewards_inr = legacyUser.totalRewardsInr ?? row.total_rewards_inr;
        row.updated_at = nowIso();
    }
    return row;
};

// Upsert a production.device_installs row keyed by install_id. This is now the
// single source of truth for installs — the install endpoint writes here
// directly (no legacy data.anonymousInstalls mirror). Refreshes public key /
// device key / device traits / last_seen on an existing row.
export const upsertDeviceInstall = (data, input) => {
    const prod = ensureProduction(data);
    const existing = prod.device_installs.find((item) => item.install_id === input.install_id);
    if (!existing) {
        const row = makeDeviceInstall(input);
        prod.device_installs.push(row);
        return row;
    }
    existing.mobile_user_id = input.mobile_user_id ?? existing.mobile_user_id;
    existing.public_key = input.public_key ?? existing.public_key;
    existing.device_key_id = existing.device_key_id || input.device_key_id || null;
    existing.device_profile_hash = input.device_profile_hash ?? existing.device_profile_hash;
    existing.user_agent_hash = input.user_agent_hash ?? existing.user_agent_hash;
    existing.ip_hash = input.ip_hash ?? existing.ip_hash;
    if (input.device_traits) existing.device_traits = input.device_traits;
    existing.device_model = input.device_model ?? existing.device_model;
    existing.os_version = input.os_version ?? existing.os_version;
    existing.app_version = input.app_version ?? existing.app_version;
    existing.last_seen_at = nowIso();
    return existing;
};

// Upsert a production capture_sessions row keyed by id (the app's session id).
export const upsertCaptureSession = (data, input) => {
    const prod = ensureProduction(data);
    const existing = prod.capture_sessions.find((item) => item.id === input.id);
    if (!existing) {
        const row = makeCaptureSession(input);
        prod.capture_sessions.push(row);
        return row;
    }
    // Merge new context (e.g. device_snapshot, geolocation) over the existing row.
    const merged = makeCaptureSession({ ...existing, ...input });
    Object.assign(existing, merged);
    return existing;
};

// Upsert a production venue by place_provider_id (canonical) or fallback_key.
export const upsertVenue = (data, input) => {
    const prod = ensureProduction(data);
    const existing = prod.venues.find((item) => (
        input.place_provider_id
            ? item.place_provider_id === input.place_provider_id
            : (input.fallback_key && item.fallback_key === input.fallback_key)
    ));
    if (!existing) {
        const row = makeVenue(input);
        prod.venues.push(row);
        return row;
    }
    existing.name = input.name ?? existing.name;
    existing.address = input.address ?? existing.address;
    existing.city = input.city ?? existing.city;
    existing.location = input.location ?? existing.location;
    existing.place_provider = existing.place_provider || input.place_provider || null;
    existing.last_seen_at = nowIso();
    return existing;
};

export const insertSubmission = (data, input) => {
    const prod = ensureProduction(data);
    const row = makeSubmission(input);
    prod.submissions.push(row);
    return row;
};

export const insertAsset = (data, input) => {
    const prod = ensureProduction(data);
    const row = makeAsset(input);
    prod.assets.push(row);
    return row;
};

export const insertReport = (data, input) => {
    const prod = ensureProduction(data);
    const row = makeReport(input);
    prod.reports.push(row);
    return row;
};

export const insertProcessingJob = (data, input) => {
    const prod = ensureProduction(data);
    const row = makeProcessingJob(input);
    prod.processing_jobs.push(row);
    return row;
};

export const updateProcessingJob = (data, jobId, fields) => {
    const prod = ensureProduction(data);
    const row = prod.processing_jobs.find((item) => item.id === jobId);
    if (row) Object.assign(row, fields);
    return row || null;
};

// Merges `fields` onto an existing report row (used by Phase 2 to enrich the
// Phase 1 quick-ID report in place rather than inserting a duplicate).
export const updateReportFields = (data, reportId, fields) => {
    const prod = ensureProduction(data);
    const row = prod.reports.find((item) => item.id === reportId);
    if (row) {
        Object.assign(row, fields);
        row.updated_at = nowIso();
    }
    return row || null;
};

// Merges `fields` onto an existing production submission row (used by the
// processing pipeline to record derived_audio_asset_id, report_ids, status, etc.)
export const updateSubmissionFields = (data, submissionId, fields) => {
    const prod = ensureProduction(data);
    const row = prod.submissions.find((item) => item.id === submissionId);
    if (row) {
        Object.assign(row, fields);
        row.updated_at = nowIso();
    }
    return row || null;
};

// ─── Lookups (operate on a draft; sync) ───

export const findSubmission = (data, id, mobileUserId = null) => {
    const prod = ensureProduction(data);
    return prod.submissions.find((item) => (
        item.id === id && (mobileUserId == null || item.mobile_user_id === mobileUserId)
    )) || null;
};

export const findCaptureSession = (data, id) => (
    ensureProduction(data).capture_sessions.find((item) => item.id === id) || null
);

export const findDeviceInstall = (data, installId) => (
    ensureProduction(data).device_installs.find((item) => item.install_id === installId) || null
);

export const findReportsBySubmissionId = (data, submissionId) => (
    ensureProduction(data).reports.filter((item) => item.submission_id === submissionId)
);

// ─── Async read wrappers (own their readPlatformData) ───

export const getSubmissionById = async (id, mobileUserId = null) => {
    const data = await readPlatformData();
    return findSubmission(data, id, mobileUserId);
};

export const getReportsBySubmissionId = async (submissionId) => {
    const data = await readPlatformData();
    return findReportsBySubmissionId(data, submissionId);
};
