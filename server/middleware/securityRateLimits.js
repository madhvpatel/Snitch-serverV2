import crypto from 'node:crypto';

const envPositiveInt = (name, fallback) => {
    const parsed = Number(process.env[name]);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

const digest = (value) => crypto.createHash('sha256').update(String(value || 'unknown')).digest('hex').slice(0, 20);
const requestIpKey = (req) => digest(req.ip || req.socket?.remoteAddress || 'unknown');
const authenticatedKey = (req) => digest(`${req.ip || 'unknown'}:${req.get('authorization') || 'anonymous'}`);
const loginIdentityKey = (req) => digest([
    req.ip || 'unknown',
    req.body?.email,
    req.body?.identifier,
    req.body?.phone_e164,
    req.body?.phoneE164,
].filter(Boolean).join(':').toLowerCase());

export const createFixedWindowLimiter = ({ label, max, windowMs, keyGenerator }) => {
    const entries = new Map();
    const maximumEntries = envPositiveInt('RATE_LIMIT_MAX_KEYS', 10000);

    return (req, res, next) => {
        const now = Date.now();
        const key = keyGenerator(req);
        let entry = entries.get(key);
        if (!entry || entry.resetAt <= now) {
            entry = { count: 0, resetAt: now + windowMs };
            entries.set(key, entry);
        }
        entry.count += 1;

        if (entries.size > maximumEntries) {
            for (const [candidate, value] of entries) {
                if (value.resetAt <= now || entries.size > maximumEntries) entries.delete(candidate);
                if (entries.size <= maximumEntries) break;
            }
        }

        const remaining = Math.max(max - entry.count, 0);
        const retryAfterSeconds = Math.max(Math.ceil((entry.resetAt - now) / 1000), 1);
        res.set({
            'RateLimit-Limit': String(max),
            'RateLimit-Remaining': String(remaining),
            'RateLimit-Reset': String(Math.ceil(entry.resetAt / 1000)),
        });

        if (entry.count > max) {
            res.set('Retry-After', String(retryAfterSeconds));
            console.warn('security_rate_limit', JSON.stringify({ label, key, method: req.method, path: req.path }));
            return res.status(429).json({
                code: 'rate_limit_exceeded',
                error: 'Too many requests. Try again later.',
                retry_after_seconds: retryAfterSeconds,
            });
        }

        next();
    };
};

const minutes = (value) => value * 60 * 1000;
const loginIp = createFixedWindowLimiter({
    label: 'login_ip',
    max: envPositiveInt('RATE_LIMIT_LOGIN_IP_MAX', 20),
    windowMs: minutes(envPositiveInt('RATE_LIMIT_LOGIN_WINDOW_MINUTES', 15)),
    keyGenerator: requestIpKey,
});
const loginIdentity = createFixedWindowLimiter({
    label: 'login_identity',
    max: envPositiveInt('RATE_LIMIT_LOGIN_IDENTITY_MAX', 5),
    windowMs: minutes(envPositiveInt('RATE_LIMIT_LOGIN_WINDOW_MINUTES', 15)),
    keyGenerator: loginIdentityKey,
});
const otpRequest = createFixedWindowLimiter({
    label: 'otp_request',
    max: envPositiveInt('RATE_LIMIT_OTP_REQUEST_MAX', 5),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const otpVerify = createFixedWindowLimiter({
    label: 'otp_verify',
    max: envPositiveInt('RATE_LIMIT_OTP_VERIFY_MAX', 8),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const capture = createFixedWindowLimiter({
    label: 'capture',
    max: envPositiveInt('RATE_LIMIT_CAPTURE_MAX', 30),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const captureFinalize = createFixedWindowLimiter({
    label: 'capture_finalize',
    max: envPositiveInt('RATE_LIMIT_CAPTURE_FINALIZE_MAX', 10),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const captureUpload = createFixedWindowLimiter({
    label: 'capture_upload',
    max: envPositiveInt('RATE_LIMIT_CAPTURE_UPLOAD_MAX', 20),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const captureChunks = createFixedWindowLimiter({
    label: 'capture_chunks',
    max: envPositiveInt('RATE_LIMIT_CAPTURE_CHUNK_MAX', 200),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});
const reprocess = createFixedWindowLimiter({
    label: 'reprocess',
    max: envPositiveInt('RATE_LIMIT_REPROCESS_MAX', 10),
    windowMs: minutes(60),
    keyGenerator: authenticatedKey,
});
const admin = createFixedWindowLimiter({
    label: 'admin',
    max: envPositiveInt('RATE_LIMIT_ADMIN_MAX', 120),
    windowMs: minutes(15),
    keyGenerator: authenticatedKey,
});
const analysis = createFixedWindowLimiter({
    label: 'analysis',
    max: envPositiveInt('RATE_LIMIT_ANALYSIS_MAX', 30),
    windowMs: minutes(10),
    keyGenerator: authenticatedKey,
});

const apply = (limiters, req, res, next) => {
    let index = 0;
    const run = () => {
        const limiter = limiters[index];
        index += 1;
        if (!limiter) return next();
        return limiter(req, res, run);
    };
    return run();
};

export const securityRateLimits = (req, res, next) => {
    const pathname = req.path;
    const method = req.method.toUpperCase();
    if (method === 'POST' && ['/api/auth/login', '/api/mobile/auth/login', '/api/mobile/auth/signup'].includes(pathname)) {
        return apply([loginIp, loginIdentity], req, res, next);
    }
    if (method === 'POST' && ['/api/mobile/identity/otp/request', '/api/mobile/identity/phone/request'].includes(pathname)) {
        return otpRequest(req, res, next);
    }
    if (method === 'POST' && ['/api/mobile/identity/otp/verify', '/api/mobile/identity/phone/verify'].includes(pathname)) {
        return otpVerify(req, res, next);
    }
    if (method === 'POST' && (
        pathname === '/api/mobile/capture/session'
        || pathname.endsWith('/start') && pathname.startsWith('/api/mobile/capture/session/')
        || pathname === '/api/mobile/v2/capture/submissions'
        || pathname.endsWith('/upload/complete')
    )) {
        return capture(req, res, next);
    }
    if (method === 'POST' && pathname.endsWith('/finalize') && pathname.startsWith('/api/mobile/v2/capture/submissions/')) {
        return apply([capture, captureFinalize], req, res, next);
    }
    if (method === 'POST' && pathname.startsWith('/api/mobile/v2/capture/submissions/') && (
        pathname.endsWith('/upload') || pathname.endsWith('/venue-photo')
    )) {
        return captureUpload(req, res, next);
    }
    if (method === 'PUT' && pathname.includes('/upload/chunks/')) {
        return captureChunks(req, res, next);
    }
    if (method === 'POST' && (
        pathname.includes('/process-advanced')
        || pathname.endsWith('/re-evaluate')
        || pathname.endsWith('/reprocess')
        || pathname.endsWith('/rescore')
    )) {
        return apply(pathname.startsWith('/api/admin/') ? [admin, reprocess] : [reprocess], req, res, next);
    }
    if (pathname.startsWith('/api/admin/')) {
        return admin(req, res, next);
    }
    if (
        pathname.startsWith('/python/')
        || ['/api/identify', '/api/identify-lyrics', '/api/nearby-venues', '/api/forensic-report', '/api/extract-audio'].includes(pathname)
    ) {
        return analysis(req, res, next);
    }
    return next();
};
