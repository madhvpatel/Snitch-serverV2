import crypto from 'node:crypto';
import './config.js';

const MEDIA_GRANT_SECRET = crypto.createHash('sha256')
    .update(`snitch-media-grant:${process.env.MEDIA_GRANT_SECRET || process.env.PORTAL_JWT_SECRET || 'snitch-dev-media-grant-secret'}`)
    .digest();
const MEDIA_GRANT_TTL_SECONDS = Number(process.env.MEDIA_GRANT_TTL_SECONDS || 600);

const encode = (value) => Buffer.from(value).toString('base64url');
const sign = (payload) => crypto.createHmac('sha256', MEDIA_GRANT_SECRET).update(payload).digest('base64url');

const viewerForRequest = (req) => {
    if (req.portalUser?.id || req.portalUser?.sub) {
        return { type: 'portal', id: req.portalUser.id || req.portalUser.sub };
    }
    if (req.mobileUser?.id) {
        return { type: 'mobile', id: req.mobileUser.id };
    }
    return null;
};

export const normalizeMediaPath = (value) => String(value || '')
    .replaceAll('\\', '/')
    .replace(/^\/+/, '');

export const createMediaGrant = (req, relativePath) => {
    const viewer = viewerForRequest(req);
    const normalizedPath = normalizeMediaPath(relativePath);
    if (!viewer || !normalizedPath) return null;

    const ttlSeconds = Number.isFinite(MEDIA_GRANT_TTL_SECONDS) && MEDIA_GRANT_TTL_SECONDS > 0
        ? Math.min(MEDIA_GRANT_TTL_SECONDS, 3600)
        : 600;
    return createEvidenceMediaGrant({
        viewerType: viewer.type,
        subjectId: viewer.id,
        relativePath: normalizedPath,
        grantId: crypto.randomUUID(),
        purpose: 'evidence_review',
        issuedAtEpochSeconds: Math.floor(Date.now() / 1000),
        expiresAtEpochSeconds: Math.floor(Date.now() / 1000) + ttlSeconds,
    });
};

export const createEvidenceMediaGrant = ({
    viewerType,
    subjectId,
    relativePath,
    grantId,
    purpose,
    issuedAtEpochSeconds,
    expiresAtEpochSeconds,
}) => {
    const normalizedPath = normalizeMediaPath(relativePath);
    const payload = encode(JSON.stringify({
        v: 2,
        t: viewerType,
        s: subjectId,
        p: normalizedPath,
        g: grantId,
        u: purpose,
        i: issuedAtEpochSeconds,
        e: expiresAtEpochSeconds,
    }));
    return `${payload}.${sign(payload)}`;
};

export const verifyMediaGrant = (grant, relativePath) => {
    const [payload, signature, ...extra] = String(grant || '').split('.');
    if (!payload || !signature || extra.length) return null;

    const expected = sign(payload);
    const suppliedBuffer = Buffer.from(signature);
    const expectedBuffer = Buffer.from(expected);
    if (suppliedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(suppliedBuffer, expectedBuffer)) {
        return null;
    }

    try {
        const claims = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (
            ![1, 2].includes(claims?.v)
            || !['portal', 'mobile'].includes(claims?.t)
            || typeof claims?.s !== 'string'
            || claims?.p !== normalizeMediaPath(relativePath)
            || !Number.isFinite(claims?.e)
            || claims.e <= Math.floor(Date.now() / 1000)
            || (claims.v === 2 && (
                typeof claims.g !== 'string'
                || typeof claims.u !== 'string'
                || !Number.isFinite(claims.i)
                || claims.i > Math.floor(Date.now() / 1000) + 60
            ))
        ) {
            return null;
        }
        return claims;
    } catch {
        return null;
    }
};
