import assert from 'node:assert/strict';
import crypto, { scryptSync } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import jwt from 'jsonwebtoken';

import { getCurrentTotpCode } from './platformAuth.js';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'snitch-security-gate-'));
const password = 'security-gate-password';
const portalSecret = 'security-gate-portal-secret-at-least-32-characters';
const mobileSecret = 'security-gate-mobile-secret-at-least-32-characters';
const port = 32000 + crypto.randomInt(1000);
const baseUrl = `http://127.0.0.1:${port}`;

const createTestMediaGrant = (subject, relativePath) => {
    const payload = Buffer.from(JSON.stringify({
        v: 1,
        t: 'portal',
        s: subject,
        p: relativePath,
        e: Math.floor(Date.now() / 1000) + 600,
    })).toString('base64url');
    const derivedSecret = crypto.createHash('sha256').update(`snitch-media-grant:${portalSecret}`).digest();
    const signature = crypto.createHmac('sha256', derivedSecret).update(payload).digest('base64url');
    return `${payload}.${signature}`;
};

const orgs = [
    { id: 'org_platform_admin', name: 'Platform', status: 'active' },
    { id: 'org_label', name: 'Label', status: 'active' },
    { id: 'org_collective', name: 'Collective', status: 'active' },
];

const makeUser = ({ id, orgId, email, displayName, role, isPlatformAdmin = false, totpSecret }) => {
    const passwordSalt = `security-gate-${id}`;
    return {
        id,
        orgId,
        email,
        displayName,
        role,
        isPlatformAdmin,
        totpSecret,
        passwordSalt,
        passwordHash: scryptSync(password, passwordSalt, 64).toString('hex'),
        status: 'active',
        createdAt: new Date().toISOString(),
    };
};

const users = [
    makeUser({
        id: 'user_admin',
        orgId: 'org_platform_admin',
        email: 'admin@test.invalid',
        displayName: 'Security Admin',
        role: 'admin',
        isPlatformAdmin: true,
        totpSecret: 'JBSWY3DPEHPK3PXP',
    }),
    makeUser({
        id: 'user_label',
        orgId: 'org_label',
        email: 'label@test.invalid',
        displayName: 'Label Analyst',
        role: 'manager',
        totpSecret: 'KRSXG5DSNFXGOIDB',
    }),
    makeUser({
        id: 'user_collective',
        orgId: 'org_collective',
        email: 'collective@test.invalid',
        displayName: 'Collective Analyst',
        role: 'manager',
        totpSecret: 'MFZXK4TFOI======',
    }),
    makeUser({
        id: 'user_viewer',
        orgId: 'org_label',
        email: 'viewer@test.invalid',
        displayName: 'Readless Viewer',
        role: 'viewer',
        totpSecret: 'GEZDGNBVGY3TQOJQ',
    }),
    makeUser({
        id: 'user_agent',
        orgId: 'org_label',
        email: 'agent@test.invalid',
        displayName: 'Label Agent',
        role: 'agent',
        totpSecret: 'MFRGGZDFMZTWQ2LK',
    }),
];

const makeReport = (id, rightsOwnerOrgId) => ({
    id,
    submission_id: null,
    rights_owner_org_id: rightsOwnerOrgId,
    analyst_status: 'unreviewed',
    processing_stage: 'quick_id',
    title: 'Known Track',
    artist: 'Known Artist',
    isrc: `TEST-${id}`,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
});

await fs.mkdir(path.join(dataDir, 'assets', 'raw-video'), { recursive: true });
await fs.writeFile(path.join(dataDir, 'assets', 'raw-video', 'media-test.mp4'), 'security-gate-media');

const labelReport = makeReport('report-label', 'org_label');
labelReport.submission_id = 'submission-label';

await fs.writeFile(path.join(dataDir, 'platform-db.json'), JSON.stringify({
    version: 6,
    orgs,
    orgUsers: users,
    venues: [{ id: 'venue-global', name: 'Global Venue', city: 'Test City' }],
    mobileUsers: [{
        id: 'mobile-security-user',
        email: 'mobile@test.invalid',
        displayName: 'Mobile Security User',
        trustTier: 'new',
        status: 'active',
    }],
    production: {
        reports: [
            labelReport,
            makeReport('report-collective', 'org_collective'),
            makeReport('report-unassigned', null),
        ],
        submissions: [{
            id: 'submission-label',
            mobile_user_id: null,
            raw_video_asset_id: 'asset-label-video',
            created_at: '2026-01-01T00:00:00.000Z',
            updated_at: '2026-01-01T00:00:00.000Z',
        }],
        assets: [{
            id: 'asset-label-video',
            kind: 'raw-video',
            storage_provider: 'local',
            object_key: 'raw-video/media-test.mp4',
            file_name: 'media-test.mp4',
            mime_type: 'video/mp4',
            size_bytes: 19,
            metadata: { submission_id: 'submission-label' },
            created_at: '2026-01-01T00:00:00.000Z',
        }],
    },
}, null, 2));

const child = spawn(process.execPath, ['index.js'], {
    cwd: serverDir,
    env: {
        ...process.env,
        NODE_ENV: 'test',
        PORT: String(port),
        SNITCH_DATA_DIR: dataDir,
        SNITCH_STORE_DRIVER: 'json',
        PIPELINE_MODE: 'inline',
        PORTAL_JWT_SECRET: portalSecret,
        MOBILE_JWT_SECRET: mobileSecret,
        PG_KEEPWARM_MS: '0',
        RATE_LIMIT_LOGIN_IP_MAX: '100',
        RATE_LIMIT_LOGIN_IDENTITY_MAX: '2',
        RATE_LIMIT_REPROCESS_MAX: '2',
        RATE_LIMIT_CAPTURE_FINALIZE_MAX: '2',
        RATE_LIMIT_OTP_VERIFY_MAX: '2',
        RATE_LIMIT_ADMIN_MAX: '2',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
});

let childOutput = '';
child.stdout.on('data', (chunk) => { childOutput += chunk; });
child.stderr.on('data', (chunk) => { childOutput += chunk; });

const request = async (pathname, options = {}) => {
    const response = await fetch(`${baseUrl}${pathname}`, options);
    const payload = await response.json().catch(() => ({}));
    return { response, payload };
};

const waitForServer = async () => {
    for (let attempt = 0; attempt < 80; attempt += 1) {
        if (child.exitCode !== null) throw new Error(`Server exited early.\n${childOutput}`);
        try {
            const response = await fetch(`${baseUrl}/health`);
            if (response.ok) return;
        } catch {
            // The listener may not be ready yet.
        }
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Server did not become ready.\n${childOutput}`);
};

const login = async (user) => {
    const { response, payload } = await request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            email: user.email,
            password,
            totpCode: getCurrentTotpCode(user.totpSecret),
        }),
    });
    assert.equal(response.status, 200, JSON.stringify(payload));
    return payload.token;
};

const bearer = (token) => ({ Authorization: `Bearer ${token}` });

try {
    await waitForServer();

    assert.equal((await request('/api/authority-prototype/cases')).response.status, 401);
    assert.equal((await request('/api/admin/v2/backfill-isrc', { method: 'POST' })).response.status, 401);
    assert.equal((await request('/media/raw-video/media-test.mp4')).response.status, 401);
    assert.equal((await request('/python/separated/job/file.wav')).response.status, 401);
    assert.equal((await request('/api/identify-lyrics', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ lyrics: 'test lyrics' }),
    })).response.status, 401);
    assert.equal((await request('/api/auth/demo-accounts')).response.status, 404);
    const emptyLogin = await request('/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(emptyLogin.response.status, 401);
    assert.equal(emptyLogin.payload.error, 'Invalid credentials');
    const wrongTotp = await request('/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: users[0].email, password, totpCode: 'not-a-code' }),
    });
    assert.equal(wrongTotp.response.status, 401);
    assert.equal(wrongTotp.payload.error, 'Invalid credentials');

    const adminToken = await login(users[0]);
    const labelToken = await login(users[1]);
    const collectiveToken = await login(users[2]);
    const viewerToken = await login(users[3]);
    const agentToken = await login(users[4]);

    const labelCases = await request('/api/authority-prototype/cases', { headers: bearer(labelToken) });
    assert.equal(labelCases.response.status, 200);
    assert.deepEqual(labelCases.payload.cases.map((entry) => entry.id), ['report-label']);
    const signedMediaUrl = labelCases.payload.cases[0].videoProofUrl;
    assert.match(signedMediaUrl, /\/media\/raw-video\/media-test\.mp4\?grant=/);
    const signedMediaResponse = await fetch(signedMediaUrl);
    assert.equal(signedMediaResponse.status, 200);
    assert.equal(await signedMediaResponse.text(), 'security-gate-media');

    const parsedMediaUrl = new URL(signedMediaUrl);
    const tamperedMediaResponse = await fetch(`${baseUrl}/media/raw-video/other.mp4${parsedMediaUrl.search}`);
    assert.equal(tamperedMediaResponse.status, 401);
    const crossOrgGrant = createTestMediaGrant('user_collective', 'raw-video/media-test.mp4');
    assert.equal((await fetch(`${baseUrl}/media/raw-video/media-test.mp4?grant=${encodeURIComponent(crossOrgGrant)}`)).status, 404);

    const collectiveCases = await request('/api/authority-prototype/cases', { headers: bearer(collectiveToken) });
    assert.equal(collectiveCases.response.status, 200);
    assert.deepEqual(collectiveCases.payload.cases.map((entry) => entry.id), ['report-collective']);

    const adminCases = await request('/api/authority-prototype/cases', { headers: bearer(adminToken) });
    assert.equal(adminCases.response.status, 200);
    assert.deepEqual(new Set(adminCases.payload.cases.map((entry) => entry.id)), new Set(['report-label', 'report-collective', 'report-unassigned']));

    assert.equal((await request('/api/authority-prototype/cases', { headers: bearer(viewerToken) })).response.status, 403);
    assert.equal((await request('/api/authority-prototype/cases', { headers: bearer(agentToken) })).response.status, 200);
    assert.equal((await request('/api/portal/dashboard', { headers: bearer(viewerToken) })).response.status, 403);
    assert.equal((await request('/api/portal/dashboard', { headers: bearer(agentToken) })).response.status, 200);
    assert.equal((await request('/api/portal/reports/missing/review', {
        method: 'POST',
        headers: { ...bearer(agentToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ verdict: 'confirmed' }),
    })).response.status, 403);
    assert.equal((await request('/api/portal/venues/venue-global', { headers: bearer(labelToken) })).response.status, 404);
    assert.equal((await request('/api/portal/venues/venue-global', { headers: bearer(adminToken) })).response.status, 200);
    assert.equal((await request('/api/authority-prototype/cases/report-label/process-advanced', {
        method: 'POST',
        headers: bearer(agentToken),
    })).response.status, 403);
    assert.equal((await request('/api/authority-prototype/cases/report-label/resolve-field', {
        method: 'POST',
        headers: { ...bearer(agentToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ field: 'merchant', value: 'merchant-test' }),
    })).response.status, 403);

    const ownMutation = await request('/api/authority-prototype/cases/report-label/stage', {
        method: 'POST',
        headers: { ...bearer(labelToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: 'Under Review', actorRole: 'Forged Platform Admin' }),
    });
    assert.equal(ownMutation.response.status, 200, JSON.stringify(ownMutation.payload));

    const crossOrgMutation = await request('/api/authority-prototype/cases/report-collective/stage', {
        method: 'POST',
        headers: { ...bearer(labelToken), 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: 'Under Review' }),
    });
    assert.equal(crossOrgMutation.response.status, 404);

    const stored = JSON.parse(await fs.readFile(path.join(dataDir, 'platform-db.json'), 'utf8'));
    const labelAudit = stored.production.reports.find((entry) => entry.id === 'report-label').analyst_audit;
    assert.equal(labelAudit.at(-1).actor, 'Label Analyst');

    assert.equal((await request('/api/admin/v2/backfill-isrc', {
        method: 'POST',
        headers: bearer(labelToken),
    })).response.status, 403);
    assert.equal((await request('/api/admin/v2/backfill-isrc', {
        method: 'POST',
        headers: bearer(adminToken),
    })).response.status, 200);

    const invalidLoginStatuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
        invalidLoginStatuses.push((await request('/api/auth/login', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email: 'blocked@test.invalid', password: 'wrong', totpCode: '000000' }),
        })).response.status);
    }
    assert.deepEqual(invalidLoginStatuses, [401, 401, 429]);

    const reprocessStatuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
        reprocessStatuses.push((await request('/api/authority-prototype/cases/missing/process-advanced', {
            method: 'POST',
            headers: bearer(labelToken),
        })).response.status);
    }
    assert.deepEqual(reprocessStatuses, [404, 404, 429]);

    const mobileToken = jwt.sign(
        { sub: 'mobile-security-user', email: 'mobile@test.invalid', trustTier: 'new' },
        mobileSecret,
        { expiresIn: '1h', issuer: 'snitch-api', audience: 'mobile' },
    );
    const finalizeStatuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
        finalizeStatuses.push((await request('/api/mobile/v2/capture/submissions/missing/finalize', {
            method: 'POST',
            headers: { ...bearer(mobileToken), 'Content-Type': 'application/json' },
            body: '{}',
        })).response.status);
    }
    assert.deepEqual(finalizeStatuses, [404, 404, 429]);

    const otpStatuses = [];
    for (let attempt = 0; attempt < 3; attempt += 1) {
        otpStatuses.push((await request('/api/mobile/identity/otp/verify', {
            method: 'POST',
            headers: { ...bearer(mobileToken), 'Content-Type': 'application/json' },
            body: '{}',
        })).response.status);
    }
    assert.deepEqual(otpStatuses, [400, 400, 429]);

    const activity = await request('/api/admin/client-activity', { headers: bearer(adminToken) });
    assert.equal(activity.response.status, 200);
    assert.equal(activity.payload.loggingEnabled, true);
    assert.equal((await request('/api/admin/abuse-queue', { headers: bearer(adminToken) })).response.status, 429);

    const currentState = JSON.parse(await fs.readFile(path.join(dataDir, 'platform-db.json'), 'utf8'));
    const currentLabelUser = currentState.orgUsers.find((entry) => entry.id === 'user_label');
    currentLabelUser.orgId = 'org_collective';
    await fs.writeFile(path.join(dataDir, 'platform-db.json'), JSON.stringify(currentState, null, 2));
    const movedOrgCases = await request('/api/authority-prototype/cases', { headers: bearer(labelToken) });
    assert.equal(movedOrgCases.response.status, 200);
    assert.deepEqual(movedOrgCases.payload.cases.map((entry) => entry.id), ['report-collective']);
    assert.equal((await fetch(signedMediaUrl)).status, 404);

    currentLabelUser.role = 'viewer';
    await fs.writeFile(path.join(dataDir, 'platform-db.json'), JSON.stringify(currentState, null, 2));
    assert.equal((await request('/api/authority-prototype/cases', { headers: bearer(labelToken) })).response.status, 403);

    console.log('security gate S1-S3 routes: PASS');
} finally {
    if (child.exitCode === null) {
        child.kill('SIGTERM');
        await new Promise((resolve) => child.once('exit', resolve));
    }
    await fs.rm(dataDir, { recursive: true, force: true });
}
