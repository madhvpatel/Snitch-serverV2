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
    makeDeviceKey,
    makeIdentityEvent,
    makeCaptureSession,
    makeSubmission,
    makeWifiObservation,
    makeBluetoothObservation,
    makeAsset,
    makeVenue,
    makeReport,
    makeProcessingJob,
    makeUserSim,
    makeEnrollmentChallenge,
    productionTableDefaults,
} from './productionSchema.js';
import crypto from 'crypto';

// Key fingerprint = sha256(SPKI public-key bytes), first 16 hex, 'fp:' prefixed
// (spec §4). public_key is stored SPKI base64; hash the decoded bytes so the
// fingerprint is over the key material, not its base64 transport encoding.
export const keyFingerprint = (publicKey) => {
    if (!publicKey) return null;
    let bytes;
    try {
        bytes = Buffer.from(String(publicKey), 'base64');
    } catch {
        bytes = Buffer.from(String(publicKey), 'utf8');
    }
    return `fp:${crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 16)}`;
};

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
            phone_e164: legacyUser.phoneE164 ?? null,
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
        row.phone_e164 = legacyUser.phoneE164 ?? row.phone_e164 ?? null;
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
// directly (no legacy data.anonymousInstalls mirror). Refreshes device traits /
// last_seen on an existing row.
//
// SECURITY: public_key is WRITE-ONCE here. It is set on first enrollment only;
// a different key presented later must go through the pending-key rotation flow
// (recordDeviceKeyEnrollment + the admin approval endpoint), never a silent
// overwrite — otherwise any bearer of a stolen mobile JWT could rebind the
// install to their own key and forge "signed_and_verified" captures.
export const upsertDeviceInstall = (data, input) => {
    const prod = ensureProduction(data);
    const existing = prod.device_installs.find((item) => item.install_id === input.install_id);
    if (!existing) {
        const row = makeDeviceInstall(input);
        prod.device_installs.push(row);
        return row;
    }
    existing.mobile_user_id = input.mobile_user_id ?? existing.mobile_user_id;
    if (!existing.public_key && input.public_key) {
        existing.public_key = input.public_key;
    }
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

// ─── Device-key lifecycle (write-once keys + audited rotation) ───

export const insertIdentityEvent = (data, input) => {
    const prod = ensureProduction(data);
    const row = makeIdentityEvent(input);
    prod.identity_events.push(row);
    return row;
};

export const findDeviceKeys = (data, installId) => (
    ensureProduction(data).device_keys.filter((item) => item.install_id === installId)
);

export const findActiveDeviceKey = (data, installId) => (
    ensureProduction(data).device_keys.find(
        (item) => item.install_id === installId && item.status === 'active',
    ) || null
);

// Reconciles a presented public key against the install's key history.
// Returns { outcome } where outcome is one of:
//   'enrolled'          — first key for this install; bound + active.
//   'unchanged'         — same key as the active one (or none presented).
//   'rotation_pending'  — a DIFFERENT key was presented; recorded as pending,
//                         active key untouched. Needs admin approval.
// Old key rows are never deleted (historical signatures must stay verifiable).
export const recordDeviceKeyEnrollment = (data, { install, publicKey, actorId = null }) => {
    const prod = ensureProduction(data);
    const installId = install.install_id;

    // Backfill: installs enrolled before the device_keys ledger existed get an
    // active row for their current key the first time they touch this path.
    if (install.public_key && !findActiveDeviceKey(data, installId)) {
        prod.device_keys.push(makeDeviceKey({
            install_id: installId,
            public_key: install.public_key,
            status: 'active',
            activated_at: install.first_seen_at || new Date().toISOString(),
        }));
    }

    if (!publicKey) {
        return { outcome: 'unchanged', activeKey: findActiveDeviceKey(data, installId) };
    }

    const activeKey = findActiveDeviceKey(data, installId);
    if (!activeKey) {
        const row = makeDeviceKey({
            install_id: installId,
            public_key: publicKey,
            status: 'active',
            activated_at: new Date().toISOString(),
        });
        prod.device_keys.push(row);
        install.public_key = publicKey;
        insertIdentityEvent(data, {
            mobile_user_id: install.mobile_user_id,
            install_id: installId,
            event_type: 'key_enrolled',
            actor_type: 'snitcher',
            actor_id: actorId,
            payload: { device_key_row_id: row.id },
        });
        return { outcome: 'enrolled', activeKey: row };
    }

    if (activeKey.public_key === publicKey) {
        return { outcome: 'unchanged', activeKey };
    }

    // Different key → pending rotation (idempotent: reuse an existing pending
    // row for the same key rather than stacking duplicates).
    let pending = prod.device_keys.find(
        (item) => item.install_id === installId && item.status === 'pending' && item.public_key === publicKey,
    );
    if (!pending) {
        pending = makeDeviceKey({ install_id: installId, public_key: publicKey, status: 'pending' });
        prod.device_keys.push(pending);
        insertIdentityEvent(data, {
            mobile_user_id: install.mobile_user_id,
            install_id: installId,
            event_type: 'key_rotation_requested',
            actor_type: 'snitcher',
            actor_id: actorId,
            payload: { pending_key_row_id: pending.id },
        });
    }
    return { outcome: 'rotation_pending', activeKey, pendingKey: pending };
};

// Admin approval: activates a pending key, retires the previously active one.
export const approveDeviceKeyRotation = (data, { installId, keyRowId, approvedBy }) => {
    const prod = ensureProduction(data);
    const pending = prod.device_keys.find(
        (item) => item.id === keyRowId && item.install_id === installId && item.status === 'pending',
    );
    if (!pending) {
        return null;
    }
    const nowIsoStr = new Date().toISOString();
    for (const row of prod.device_keys) {
        if (row.install_id === installId && row.status === 'active') {
            row.status = 'retired';
            row.retired_at = nowIsoStr;
        }
    }
    pending.status = 'active';
    pending.activated_at = nowIsoStr;
    pending.approved_by = approvedBy || null;

    const install = prod.device_installs.find((item) => item.install_id === installId);
    if (install) {
        install.public_key = pending.public_key;
    }
    insertIdentityEvent(data, {
        mobile_user_id: install?.mobile_user_id || null,
        install_id: installId,
        event_type: 'key_rotation_approved',
        actor_type: 'staff',
        actor_id: approvedBy || null,
        payload: { device_key_row_id: pending.id },
    });
    return pending;
};

// ─── Device Identity & Key Lifecycle v1 ──────────────────────────────────────

// Historical verification (spec §6): the device_keys row that should verify a
// capture is the one whose active window [activated_at, retired_at) CONTAINS the
// capture session's issued time — never "whatever is active now". This keeps a
// retired key verifying its own historical captures while preventing it from
// becoming a permanent signing oracle for captures issued after it was retired.
// Falls back to the current active key only when the session time is unknown
// (older rows) so pre-rotation behaviour is preserved for legacy captures.
export const findSigningKeyForSession = (data, installId, sessionIssuedTime) => {
    const prod = ensureProduction(data);
    const keys = prod.device_keys.filter((k) => k.install_id === installId && k.status !== 'revoked');
    if (!keys.length) return null;

    if (!sessionIssuedTime) {
        return keys.find((k) => k.status === 'active') || null;
    }
    const t = new Date(sessionIssuedTime).getTime();
    if (!Number.isFinite(t)) {
        return keys.find((k) => k.status === 'active') || null;
    }
    return keys.find((k) => {
        const from = k.activated_at ? new Date(k.activated_at).getTime() : null;
        const to = k.retired_at ? new Date(k.retired_at).getTime() : null;
        if (from == null) return false;              // never-activated (pending) can't sign
        if (t < from) return false;                  // capture predates this key
        if (to != null && t >= to) return false;     // capture after this key retired
        return true;
    }) || null;
};

// The user's current verified phone, if any (one active row per user).
export const findActiveUserSim = (data, mobileUserId) => {
    const prod = ensureProduction(data);
    return prod.user_sims.find((s) => s.mobile_user_id === mobileUserId && s.status === 'active') || null;
};

// Record/refresh the verified phone for a user (spec §D1). One active sim per
// user: a newly verified number retires prior active rows to 'replaced'.
export const upsertUserSim = (data, { mobileUserId, phoneE164, carrierName = null, mccMnc = null, verifiedAt = null }) => {
    const prod = ensureProduction(data);
    const now = verifiedAt || new Date().toISOString();
    let row = prod.user_sims.find(
        (s) => s.mobile_user_id === mobileUserId && s.phone_e164 === phoneE164,
    );
    if (row) {
        row.status = 'active';
        row.last_seen_at = now;
    } else {
        row = makeUserSim({ mobile_user_id: mobileUserId, phone_e164: phoneE164, carrier_name: carrierName, mcc_mnc: mccMnc, verified_at: now, last_seen_at: now });
        prod.user_sims.push(row);
    }
    for (const other of prod.user_sims) {
        if (other.mobile_user_id === mobileUserId && other.id !== row.id && other.status === 'active') {
            other.status = 'replaced';
        }
    }
    return row;
};

// Create (or reuse) the single-use enrollment challenge for a pending
// re-enrollment (spec §7). Idempotent by (install, new-key fingerprint): a
// replayed /install with the same new key resolves to the same pending
// challenge rather than stacking. Expired pending challenges are refreshed.
export const createEnrollmentChallenge = (data, { install, newPublicKey, mobileUserId, ttlMs = 10 * 60 * 1000 }) => {
    const prod = ensureProduction(data);
    const fp = keyFingerprint(newPublicKey);
    const nowMs = Date.now();
    let challenge = prod.enrollment_challenges.find(
        (c) => c.install_id === install.install_id && c.new_public_key_fp === fp && c.status === 'pending',
    );
    if (challenge && new Date(challenge.expires_at).getTime() <= nowMs) {
        challenge.status = 'expired';
        challenge = null;
    }
    if (!challenge) {
        challenge = makeEnrollmentChallenge({
            install_id: install.install_id,
            mobile_user_id: mobileUserId,
            new_public_key: newPublicKey,
            new_public_key_fp: fp,
            expires_at: new Date(nowMs + ttlMs).toISOString(),
        });
        prod.enrollment_challenges.push(challenge);
        insertIdentityEvent(data, {
            mobile_user_id: mobileUserId,
            install_id: install.install_id,
            event_type: 'enrollment_challenge_issued',
            actor_type: 'snitcher',
            actor_id: mobileUserId,
            payload: { challenge_id: challenge.id, new_public_key_fp: fp, expires_at: challenge.expires_at },
        });
    }
    return challenge;
};

// Look up a live (pending, unexpired) challenge, verifying it binds to this
// {install, user}. Expiry is enforced (and recorded) here. Returns null when
// absent/expired/mismatched — callers translate to the right client error.
export const getLiveEnrollmentChallenge = (data, { challengeId, installId, mobileUserId }) => {
    const prod = ensureProduction(data);
    const challenge = prod.enrollment_challenges.find((c) => c.id === challengeId);
    if (!challenge) return { challenge: null, reason: 'not_found' };
    if (challenge.install_id !== installId || challenge.mobile_user_id !== mobileUserId) {
        return { challenge: null, reason: 'binding_mismatch' };
    }
    if (challenge.status === 'consumed') return { challenge, reason: 'already_consumed' };
    if (challenge.status !== 'pending') return { challenge: null, reason: challenge.status };
    if (new Date(challenge.expires_at).getTime() <= Date.now()) {
        challenge.status = 'expired';
        return { challenge: null, reason: 'expired' };
    }
    return { challenge, reason: 'ok' };
};

// Activate a re-enrolled key after OTP verification (spec §5/§7). Reuses the
// retire-then-activate ordering approveDeviceKeyRotation relies on (and that the
// pgMirror device_keys non-active-first flush needs). IDEMPOTENT: if the new key
// is already active (client retried after missing the response), it is a no-op
// success — never a second activation that would trip device_keys_one_active.
export const activateReenrolledKey = (data, { installId, challenge, reason = 'reinstall', authorizationMethod = 'otp' }) => {
    const prod = ensureProduction(data);
    const install = prod.device_installs.find((i) => i.install_id === installId);
    const fp = challenge.new_public_key_fp;

    // Idempotency: already-active target key → consume challenge (if needed), no-op.
    const alreadyActive = prod.device_keys.find(
        (k) => k.install_id === installId && k.status === 'active' && keyFingerprint(k.public_key) === fp,
    );
    if (alreadyActive) {
        if (challenge.status === 'pending') {
            challenge.status = 'consumed';
            challenge.consumed_at = new Date().toISOString();
        }
        return { outcome: 'already_active', activeKey: alreadyActive };
    }

    const pending = prod.device_keys.find(
        (k) => k.install_id === installId && k.status === 'pending' && keyFingerprint(k.public_key) === fp,
    );
    if (!pending) return { outcome: 'no_pending_key', activeKey: null };

    const nowIsoStr = new Date().toISOString();
    let oldKey = null;
    for (const row of prod.device_keys) {
        if (row.install_id === installId && row.status === 'active') {
            row.status = 'retired';
            row.retired_at = nowIsoStr;
            oldKey = row;
        }
    }
    pending.status = 'active';
    pending.activated_at = nowIsoStr;

    if (install) install.public_key = pending.public_key;

    challenge.status = 'consumed';
    challenge.consumed_at = nowIsoStr;

    insertIdentityEvent(data, {
        mobile_user_id: install?.mobile_user_id || challenge.mobile_user_id || null,
        install_id: installId,
        event_type: 'device_reenrolled',
        actor_type: 'snitcher',
        actor_id: install?.mobile_user_id || challenge.mobile_user_id || null,
        payload: {
            old_key_row_id: oldKey?.id || null,
            old_public_key_fp: oldKey ? keyFingerprint(oldKey.public_key) : null,
            new_key_row_id: pending.id,
            new_public_key_fp: fp,
            reason,
            authorization_method: authorizationMethod,
            challenge_id: challenge.id,
        },
    });
    return { outcome: 'reenrolled', activeKey: pending, oldKey };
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

// ── Radio observations ──
// Flattens the lossless radio_context bundle (start/end snapshots) into
// relational wifi_observations / bluetooth_observations rows so constellation
// matching can query by BSSID/device instead of digging through jsonb.
// Idempotent per submission: re-running for the same submission replaces its
// rows (covers reprocess paths).

const normalizeObservationBssid = (value) => {
    if (typeof value !== 'string') return null;
    const hex = value.toLowerCase().replace(/[^0-9a-f]/g, '');
    if (hex.length !== 12) return null;
    return hex.match(/.{2}/g).join(':');
};

// inferredType values that indicate audio playback hardware — mirrors the
// client-side AUDIO_ACCESSORY_TYPES set in radioEvidence.ts.
const AUDIO_ACCESSORY_TYPES = new Set([
    'Fast Pair Audio Accessory', 'Headset', 'BT Audio Source', 'BT Speaker',
    'Headset Gateway', 'Hands-Free', 'AV Remote',
]);

const finiteOrNull = (value) => (Number.isFinite(Number(value)) ? Number(value) : null);

export const insertRadioObservations = (data, { submissionId, radioContext }) => {
    const prod = ensureProduction(data);
    prod.wifi_observations = prod.wifi_observations.filter((row) => row.submission_id !== submissionId);
    prod.bluetooth_observations = prod.bluetooth_observations.filter((row) => row.submission_id !== submissionId);
    if (!radioContext || typeof radioContext !== 'object') {
        return { wifi: [], bluetooth: [] };
    }

    const wifiRows = [];
    const bluetoothRows = [];
    for (const phase of ['start', 'end']) {
        const snapshot = radioContext[phase];
        if (!snapshot || typeof snapshot !== 'object') continue;

        const wifi = snapshot.wifi || {};
        const connectedBssid = normalizeObservationBssid(wifi.bssid);
        const capturedAt = wifi.capturedAt || snapshot.capturedAt || null;
        const seen = new Set();
        const networks = Array.isArray(wifi.networks) ? wifi.networks : [];
        for (const network of networks) {
            const bssid = normalizeObservationBssid(network?.bssid);
            if (!bssid || seen.has(bssid)) continue;
            seen.add(bssid);
            wifiRows.push(makeWifiObservation({
                submission_id: submissionId,
                phase,
                bssid,
                ssid: typeof network.ssid === 'string' && network.ssid.trim() ? network.ssid : null,
                rssi: finiteOrNull(network.rssi),
                frequency_mhz: finiteOrNull(network.frequency),
                capabilities: typeof network.capabilities === 'string' ? network.capabilities : null,
                is_connected: bssid === connectedBssid,
                captured_at: capturedAt,
            }));
        }
        // The joined AP is evidence even when the scan list misses it
        // (iOS, scan throttling): synthesize its row from the connection info.
        if (connectedBssid && !seen.has(connectedBssid)) {
            wifiRows.push(makeWifiObservation({
                submission_id: submissionId,
                phase,
                bssid: connectedBssid,
                ssid: typeof wifi.ssid === 'string' && wifi.ssid.trim() ? wifi.ssid : null,
                rssi: finiteOrNull(wifi.strength),
                frequency_mhz: finiteOrNull(wifi.frequency),
                capabilities: null,
                is_connected: true,
                captured_at: capturedAt,
            }));
        }

        const bluetooth = snapshot.bluetooth || {};
        const btCapturedAt = bluetooth.capturedAt || snapshot.capturedAt || null;
        const devices = Array.isArray(bluetooth.devices) ? bluetooth.devices : [];
        const seenDevices = new Set();
        for (const device of devices) {
            const deviceId = typeof device?.id === 'string' && device.id ? device.id : null;
            if (!deviceId || seenDevices.has(deviceId)) continue;
            seenDevices.add(deviceId);
            const inferredType = typeof device.inferredType === 'string' ? device.inferredType : null;
            bluetoothRows.push(makeBluetoothObservation({
                submission_id: submissionId,
                phase,
                device_id: deviceId,
                display_name: typeof device.displayName === 'string' && device.displayName ? device.displayName : null,
                inferred_type: inferredType,
                manufacturer_id: finiteOrNull(device.manufacturerId),
                manufacturer_name: typeof device.manufacturerName === 'string' ? device.manufacturerName : null,
                rssi: finiteOrNull(device.rssi),
                tx_power_level: finiteOrNull(device.txPowerLevel),
                service_uuids: Array.isArray(device.serviceUUIDs) ? device.serviceUUIDs.filter((u) => typeof u === 'string') : [],
                is_audio_accessory: Boolean(inferredType && AUDIO_ACCESSORY_TYPES.has(inferredType)),
                captured_at: btCapturedAt,
            }));
        }
    }

    prod.wifi_observations.push(...wifiRows);
    prod.bluetooth_observations.push(...bluetoothRows);
    return { wifi: wifiRows, bluetooth: bluetoothRows };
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
