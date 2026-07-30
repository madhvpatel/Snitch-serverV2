import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import './config.js';

import { findUserByEmail, readPlatformData, verifyPassword } from './platformStore.js';
import { findAuthorityUserPg, isDirectPilotPg } from './repositories/pilotPgRepository.js';

const JWT_SECRET = process.env.PORTAL_JWT_SECRET || 'snitch-dev-jwt-secret';
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const PORTAL_PERMISSION = Object.freeze({
    AUTHORITY_READ: 'authority:read',
    AUTHORITY_STAGE: 'authority:stage',
    AUTHORITY_PROCESS: 'authority:process',
    AUTHORITY_RESOLVE: 'authority:resolve',
    PORTAL_READ: 'portal:read',
    PORTAL_REVIEW: 'portal:review',
    PORTAL_EXPORT: 'portal:export',
    PORTAL_OUTCOME: 'portal:outcome',
});

const ROLE_PERMISSIONS = Object.freeze({
    admin: new Set(Object.values(PORTAL_PERMISSION)),
    manager: new Set(Object.values(PORTAL_PERMISSION)),
    analyst: new Set(Object.values(PORTAL_PERMISSION)),
    agent: new Set([PORTAL_PERMISSION.AUTHORITY_READ, PORTAL_PERMISSION.AUTHORITY_STAGE, PORTAL_PERMISSION.PORTAL_READ]),
    lawyer: new Set([PORTAL_PERMISSION.AUTHORITY_READ, PORTAL_PERMISSION.AUTHORITY_STAGE, PORTAL_PERMISSION.PORTAL_READ]),
});

const buildAuthPayload = (user) => ({
    sub: user.id,
    email: user.email,
    orgId: user.orgId,
    role: user.role,
    isPlatformAdmin: Boolean(user.isPlatformAdmin),
});

const isProductionDemoUser = (user) => process.env.NODE_ENV === 'production' && (
    String(user?.id || '').endsWith('_demo')
    || String(user?.email || '').endsWith('.demo')
    || String(user?.email || '').endsWith('@snitch.local')
);

const decodeBase32 = (value) => {
    const normalized = (value || '')
        .toUpperCase()
        .replace(/=+$/g, '')
        .replace(/[^A-Z2-7]/g, '');

    let bits = '';
    for (const char of normalized) {
        const index = BASE32_ALPHABET.indexOf(char);
        if (index === -1) {
            throw new Error('Invalid base32 secret');
        }
        bits += index.toString(2).padStart(5, '0');
    }

    const bytes = [];
    for (let offset = 0; offset + 8 <= bits.length; offset += 8) {
        bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
    }

    return Buffer.from(bytes);
};

const generateTotpCode = (secret, timestamp = Date.now(), digits = 6, periodSeconds = 30) => {
    const key = decodeBase32(secret);
    const counter = BigInt(Math.floor(timestamp / 1000 / periodSeconds));
    const message = Buffer.alloc(8);
    message.writeBigUInt64BE(counter);

    const hmac = crypto.createHmac('sha1', key).update(message).digest();
    const offset = hmac[hmac.length - 1] & 0x0f;
    const binary = (
        ((hmac[offset] & 0x7f) << 24)
        | (hmac[offset + 1] << 16)
        | (hmac[offset + 2] << 8)
        | hmac[offset + 3]
    );

    return String(binary % (10 ** digits)).padStart(digits, '0');
};

const verifyTotpCode = (token, secret, windowSteps = 1) => {
    if (!token || !secret) {
        return false;
    }

    const normalizedToken = String(token).trim();
    if (!/^\d{6}$/.test(normalizedToken)) {
        return false;
    }

    const now = Date.now();
    for (let offset = -windowSteps; offset <= windowSteps; offset += 1) {
        const candidate = generateTotpCode(secret, now + (offset * 30 * 1000));
        if (crypto.timingSafeEqual(Buffer.from(normalizedToken), Buffer.from(candidate))) {
            return true;
        }
    }

    return false;
};

export const getCurrentTotpCode = (secret, timestamp = Date.now()) => generateTotpCode(secret, timestamp);

export const getTotpExpiryEpochMs = (timestamp = Date.now(), periodSeconds = 30) => (
    Math.floor(timestamp / 1000 / periodSeconds) * periodSeconds * 1000
) + (periodSeconds * 1000);

export const loginPortalUser = async ({ email, password, totpCode } = {}) => {
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    if (!normalizedEmail || typeof password !== 'string') {
        throw new Error('Invalid credentials');
    }
    const user = isDirectPilotPg()
        ? await findAuthorityUserPg({ email: normalizedEmail })
        : await findUserByEmail(normalizedEmail);
    if (!user || user.status !== 'active' || isProductionDemoUser(user)) {
        throw new Error('Invalid credentials');
    }

    if (!verifyPassword(user, password)) {
        throw new Error('Invalid credentials');
    }

    if (!verifyTotpCode(totpCode, user.totpSecret)) {
        throw new Error('Invalid credentials');
    }

    const token = jwt.sign(buildAuthPayload(user), JWT_SECRET, {
        expiresIn: process.env.PORTAL_JWT_TTL || (process.env.NODE_ENV === 'production' ? '30m' : '8h'),
        issuer: 'snitch-api',
        audience: 'portal',
    });
    const org = isDirectPilotPg()
        ? user.org
        : (await readPlatformData()).orgs.find((item) => item.id === user.orgId) || null;

    return {
        token,
        user: {
            id: user.id,
            email: user.email,
            displayName: user.displayName,
            role: user.role,
            isPlatformAdmin: Boolean(user.isPlatformAdmin),
            org
        }
    };
};

const parseAuthToken = (req) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
        return null;
    }

    return header.slice('Bearer '.length);
};

export const requireAuth = async (req, res, next) => {
    try {
        const token = parseAuthToken(req);
        if (!token) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const claims = jwt.verify(token, JWT_SECRET, { issuer: 'snitch-api', audience: 'portal' });
        const data = isDirectPilotPg() ? null : await readPlatformData();
        const user = isDirectPilotPg()
            ? await findAuthorityUserPg({ id: claims.sub })
            : data.orgUsers.find((item) => item.id === claims.sub);

        if (!user || user.status !== 'active' || isProductionDemoUser(user)) {
            return res.status(401).json({ error: 'Account is unavailable' });
        }

        const org = isDirectPilotPg()
            ? user.org
            : data.orgs.find((item) => item.id === user.orgId) || null;
        if (!user.isPlatformAdmin && !org) {
            return res.status(401).json({ error: 'Account is unavailable' });
        }

        req.portalUser = {
            sub: user.id,
            id: user.id,
            email: user.email,
            displayName: user.displayName,
            orgId: user.orgId,
            role: user.role,
            isPlatformAdmin: Boolean(user.isPlatformAdmin),
            org
        };

        next();
    } catch {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
};

export const requirePlatformAdmin = (req, res, next) => {
    if (!req.portalUser?.isPlatformAdmin) {
        return res.status(403).json({ error: 'Platform admin access required' });
    }

    next();
};

export const requirePermission = (permission) => (req, res, next) => {
    const user = req.portalUser;
    const role = String(user?.role || '').trim().toLowerCase();
    const allowed = Boolean(user?.isPlatformAdmin) || Boolean(ROLE_PERMISSIONS[role]?.has(permission));

    if (!allowed) {
        return res.status(403).json({ error: 'Insufficient permission' });
    }

    next();
};

export const canAccessOrg = (portalUser, orgId) => Boolean(
    portalUser?.isPlatformAdmin
    || (portalUser?.orgId && orgId && portalUser.orgId === orgId)
);
