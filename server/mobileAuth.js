import crypto from 'crypto';
import jwt from 'jsonwebtoken';
import './config.js';

import {
    createPasswordRecord,
    findMobileUserByEmail,
    findMobileUserByPhone,
    readPlatformData,
    mutatePlatformData,
    verifyPassword,
} from './platformStore.js';
import {
    findMobileUserPg,
    insertMobileUserPg,
    isDirectPilotPg,
    updateMobileUserPg,
} from './repositories/pilotPgRepository.js';

const E164_RE = /^\+[1-9]\d{6,14}$/;

const MOBILE_JWT_SECRET = process.env.MOBILE_JWT_SECRET || process.env.PORTAL_JWT_SECRET || 'snitch-mobile-dev-secret';

const buildMobileAuthPayload = (user) => ({
    sub: user.id,
    email: user.email,
    trustTier: user.trustTier,
});

const buildMobileUserPublic = (user) => ({
    user_id: user.id,
    phone_e164: user.phoneE164 || null,
    email: user.email || null,
    display_name: user.displayName,
    trust_tier: user.trustTier,
    referral_code: user.referralCode || null,
});

const createMobileToken = (user) => jwt.sign(buildMobileAuthPayload(user), MOBILE_JWT_SECRET, {
    expiresIn: process.env.MOBILE_JWT_TTL || (process.env.NODE_ENV === 'production' ? '12h' : '30d'),
    issuer: 'snitch-api',
    audience: 'mobile',
});

// Phone-primary signup (2026-07-15): the E.164 phone is the account identifier.
// Email is OPTIONAL and normally arrives later via completeAccountSetup — the
// "finish account setup" flow. Legacy email-only accounts keep working (login
// accepts either identifier).
export const signupMobileUser = async ({
    phone_e164, phoneE164, phone,
    password, displayName, display_name, email,
    referralCode, referral_code,
}) => {
    const normalizedPhone = String(phone_e164 || phoneE164 || phone || '').trim();
    if (!E164_RE.test(normalizedPhone) || !password) {
        throw new Error('Phone (E.164, e.g. +919812345678) and password are required');
    }

    const findByPhone = isDirectPilotPg()
        ? findMobileUserPg({ phone: normalizedPhone })
        : findMobileUserByPhone(normalizedPhone);
    if (await findByPhone) {
        throw new Error('Phone already registered');
    }

    const normalizedEmail = String(email || '').trim().toLowerCase() || null;
    const existingEmail = normalizedEmail && (isDirectPilotPg()
        ? await findMobileUserPg({ email: normalizedEmail })
        : await findMobileUserByEmail(normalizedEmail));
    if (existingEmail) {
        throw new Error('Email already registered');
    }

    const now = new Date().toISOString();
    const passwordRecord = createPasswordRecord(password, 'mobile-user');
    const nextUser = {
            id: `mobile_${crypto.randomUUID()}`,
            phoneE164: normalizedPhone,
            email: normalizedEmail,
            displayName: displayName?.trim() || display_name?.trim() || `Snitcher ${normalizedPhone.slice(-4)}`,
            referralCode: referralCode?.trim() || referral_code?.trim() || null,
            trustTier: 'new',
            status: 'active',
            createdAt: now,
            updatedAt: now,
            restrictions: [],
            submissionCount: 0,
            confirmedCount: 0,
            totalRewardsInr: 0,
            ...passwordRecord,
    };
    const user = isDirectPilotPg()
        ? await insertMobileUserPg(nextUser).catch((error) => {
            if (error?.code === '23505') {
                throw new Error(normalizedEmail && String(error.constraint || '').includes('email')
                    ? 'Email already registered'
                    : 'Phone already registered');
            }
            throw error;
        })
        : await mutatePlatformData((data) => {
            data.mobileUsers.push(nextUser);
            return nextUser;
        });

    return {
        token: createMobileToken(user),
        ...buildMobileUserPublic(user),
    };
};

// Login by phone (primary) or email (legacy / optional). `identifier` is the
// canonical field; `email`/`phone_e164` accepted for compatibility.
export const loginMobileUser = async ({ identifier, email, phone_e164, phoneE164, password }) => {
    const raw = String(identifier || phone_e164 || phoneE164 || email || '').trim();
    const user = isDirectPilotPg()
        ? await findMobileUserPg(E164_RE.test(raw) ? { phone: raw } : { email: raw.toLowerCase() })
        : (E164_RE.test(raw) ? await findMobileUserByPhone(raw) : await findMobileUserByEmail(raw.toLowerCase()));
    if (!user || user.status !== 'active') {
        throw new Error('Invalid credentials');
    }
    if (!verifyPassword(user, password)) {
        throw new Error('Invalid credentials');
    }

    return {
        token: createMobileToken(user),
        ...buildMobileUserPublic(user),
    };
};

// "Finish account setup" (post-signup): attach the optional email and/or fix
// the display name. Idempotent; email uniqueness enforced. Email is contact
// info here, never the identifier.
export const completeAccountSetup = async (userId, { email, displayName, display_name }) => {
    const normalizedEmail = String(email || '').trim().toLowerCase() || null;
    if (normalizedEmail) {
        const holder = isDirectPilotPg()
            ? await findMobileUserPg({ email: normalizedEmail })
            : await findMobileUserByEmail(normalizedEmail);
        if (holder && holder.id !== userId) {
            throw new Error('Email already registered');
        }
    }
    const nextName = (displayName || display_name || '').trim() || null;

    const user = isDirectPilotPg()
        ? await updateMobileUserPg(userId, {
            ...(normalizedEmail ? { email: normalizedEmail } : {}),
            ...(nextName ? { displayName: nextName } : {}),
        })
        : await mutatePlatformData((data) => {
        const row = data.mobileUsers.find((item) => item.id === userId);
        if (!row) {
            throw new Error('Account not found');
        }
        if (normalizedEmail) row.email = normalizedEmail;
        if (nextName) row.displayName = nextName;
        row.updatedAt = new Date().toISOString();
        return row;
        });

    return buildMobileUserPublic(user);
};

const parseAuthToken = (req) => {
    const header = req.headers.authorization || '';
    if (!header.startsWith('Bearer ')) {
        return null;
    }

    return header.slice('Bearer '.length);
};

export const requireMobileAuth = async (req, res, next) => {
    try {
        const token = parseAuthToken(req);
        if (!token) {
            return res.status(401).json({ error: 'Authentication required' });
        }

        const claims = jwt.verify(token, MOBILE_JWT_SECRET, { issuer: 'snitch-api', audience: 'mobile' });
        const user = isDirectPilotPg()
            ? await findMobileUserPg({ id: claims.sub })
            : (await readPlatformData()).mobileUsers.find((item) => item.id === claims.sub);
        if (!user || user.status !== 'active') {
            return res.status(401).json({ error: 'Account is unavailable' });
        }

        req.mobileUser = user;
        next();
    } catch {
        return res.status(401).json({ error: 'Invalid or expired token' });
    }
};

export const toMobileUserPublic = buildMobileUserPublic;
