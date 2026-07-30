import assert from 'node:assert/strict';
import fs from 'node:fs/promises';

import { createEvidenceMediaGrant, verifyMediaGrant } from './mediaGrant.js';
import { assertEvidenceDeletionAllowed } from './evidence/retention.js';

const now = Math.floor(Date.now() / 1000);
const token = createEvidenceMediaGrant({
    viewerType: 'portal', subjectId: 'actor-1', relativePath: 'raw-video/asset-1.mp4',
    grantId: 'grant-1', purpose: 'qualified counsel review',
    issuedAtEpochSeconds: now, expiresAtEpochSeconds: now + 600,
});
const claims = verifyMediaGrant(token, 'raw-video/asset-1.mp4');
assert.equal(claims.g, 'grant-1');
assert.equal(claims.u, 'qualified counsel review');
assert.equal(verifyMediaGrant(token, 'raw-video/asset-2.mp4'), null);
assert.ok(!token.includes('qualified counsel review'), 'purpose is encoded and signed, not logged as a bearer secret');

const expired = createEvidenceMediaGrant({
    viewerType: 'portal', subjectId: 'actor-1', relativePath: 'raw-video/asset-1.mp4',
    grantId: 'grant-expired', purpose: 'review', issuedAtEpochSeconds: now - 20, expiresAtEpochSeconds: now - 1,
});
assert.equal(verifyMediaGrant(expired, 'raw-video/asset-1.mp4'), null);

const deletable = {
    id: 'asset-1', legal_hold_status: 'none', deletion_status: 'approved',
    retention_until: '2026-01-01T00:00:00.000Z',
};
assert.equal(assertEvidenceDeletionAllowed(deletable, new Date('2026-07-30T00:00:00.000Z')), true);
assert.throws(() => assertEvidenceDeletionAllowed({ ...deletable, legal_hold_status: 'held' }), { code: 'legal_hold_active' });
assert.throws(() => assertEvidenceDeletionAllowed({ ...deletable, deletion_status: 'not_requested' }), { code: 'deletion_not_approved' });
assert.throws(() => assertEvidenceDeletionAllowed({ ...deletable, retention_until: '2027-01-01T00:00:00.000Z' }, new Date('2026-07-30T00:00:00.000Z')), { code: 'retention_not_expired' });
assert.throws(() => assertEvidenceDeletionAllowed({ ...deletable, retention_until: null }), { code: 'retention_not_defined' });

const repository = await fs.readFile(new URL('./repositories/pilotPgRepository.js', import.meta.url), 'utf8');
assert.match(repository, /INSERT INTO evidence_access_grants/);
assert.match(repository, /INSERT INTO evidence_access_events/);
assert.doesNotMatch(repository, /grant.*token|bearer.*grant/i);
const mediaRoute = await fs.readFile(new URL('./routes/media.js', import.meta.url), 'utf8');
assert.match(mediaRoute, /reason: 'object_unavailable'/);
const migration = await fs.readFile(new URL('./migrations/009_evidence_legal_readiness.sql', import.meta.url), 'utf8');
assert.match(migration, /guard_evidence_asset_deletion/);
assert.match(migration, /deletion_status IS DISTINCT FROM 'approved'/);
assert.match(migration, /retention_until IS NULL OR OLD\.retention_until > now\(\)/);
assert.match(migration, /guard_assets_mark_deleted/);

console.log('auditable media grants and fail-closed retention/deletion: PASS');
