// Client-activity logger middleware. Owns `connectedClients` — the in-memory
// map of who is hitting the server (mobile app / CRM / browser), surfaced by
// the admin connected-clients route. Logs each finished request to
// server/logs/client-activity.log (env-toggleable) and tracks per-client
// rollups. First global middleware in the chain.

import crypto from 'crypto';
import fsSync from 'fs';
import fs from 'fs/promises';
import path from 'path';
import { fileURLToPath } from 'url';
import { stableHash } from '../platformStore.js';

// Logs live under server/logs — resolve from this file's parent (server/),
// not its own dir (server/middleware/).
const serverDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const clientActivityLogDir = path.join(serverDir, 'logs');
const clientActivityLogFile = path.join(clientActivityLogDir, 'client-activity.log');
export const clientActivityLoggingEnabled = String(process.env.CLIENT_ACTIVITY_LOGGING || 'true').toLowerCase() !== 'false';
const clientActivityConsoleEnabled = String(process.env.CLIENT_ACTIVITY_LOG_CONSOLE || 'true').toLowerCase() !== 'false';
const clientActivityLogStatic = String(process.env.CLIENT_ACTIVITY_LOG_STATIC || '').toLowerCase() === 'true';
export const connectedClients = new Map();
const staticAssetPattern = /\.(?:avif|css|gif|ico|jpe?g|js|map|png|svg|ttf|webp|woff2?)$/i;

const trimLogValue = (value, maxLength = 180) => {
    if (value === undefined || value === null) {
        return null;
    }

    const text = String(value);
    return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
};

const sanitizeQueryForLog = (query = {}) => Object.fromEntries(
    Object.entries(query)
        .slice(0, 20)
        .map(([key, value]) => {
            const redacted = /grant|token|secret|password|code|otp|signature/i.test(key);
            return [
                key,
                redacted ? '[REDACTED]' : trimLogValue(Array.isArray(value) ? value.join(',') : value, 160),
            ];
        })
);

const getAuthSummary = (req) => {
    const authorization = req.get('authorization') || '';
    const [scheme] = authorization.split(/\s+/, 1);

    return {
        present: Boolean(authorization),
        scheme: scheme ? scheme.toLowerCase() : null,
    };
};

const getRouteFamily = (pathName) => {
    if (pathName.startsWith('/api/mobile')) return 'mobile_api';
    if (pathName.startsWith('/api/capture')) return 'legacy_capture_api';
    if (pathName.startsWith('/api/authority-prototype')) return 'authority_prototype_api';
    if (pathName.startsWith('/api/portal')) return 'portal_api';
    if (pathName.startsWith('/api/admin')) return 'admin_api';
    if (pathName.startsWith('/api/auth')) return 'auth_api';
    if (pathName.startsWith('/api-docs')) return 'docs';
    if (pathName.startsWith('/media')) return 'media';
    if (pathName.startsWith('/python')) return 'python_proxy';
    if (pathName.startsWith('/api')) return 'api';
    if (pathName === '/' || pathName === '/authority') return 'crm_frontend';
    return staticAssetPattern.test(pathName) ? 'static_asset' : 'frontend_route';
};

const classifyClientType = ({ pathName, routeFamily, origin, referer, userAgent }) => {
    const combined = `${origin || ''} ${referer || ''} ${userAgent || ''}`.toLowerCase();

    if (pathName.startsWith('/api/mobile') || pathName.startsWith('/api/capture')) {
        return 'snitching_app';
    }

    if (
        routeFamily.includes('portal')
        || routeFamily.includes('admin')
        || routeFamily.includes('authority')
        || routeFamily === 'auth_api'
        || routeFamily === 'crm_frontend'
        || combined.includes('/authority')
        || combined.includes('localhost:3000')
        || combined.includes('localhost:3001')
        || combined.includes('127.0.0.1:3000')
        || combined.includes('127.0.0.1:3001')
    ) {
        return 'crm';
    }

    if (combined.includes('expo') || combined.includes('reactnative') || combined.includes('android') || combined.includes('iphone')) {
        return 'snitching_app';
    }

    if (routeFamily === 'media') return 'media_consumer';
    if (routeFamily === 'docs') return 'api_docs';
    if (routeFamily === 'static_asset' || routeFamily === 'frontend_route') return 'browser_frontend';
    return 'unknown';
};

const getClientActivityKey = ({ ip, userAgent, origin, clientId }) => stableHash([
    ip || 'unknown-ip',
    userAgent || 'unknown-ua',
    origin || 'no-origin',
    clientId || 'no-client-id',
].join('|')).slice(0, 16);

const rememberClientActivity = (entry) => {
    const current = connectedClients.get(entry.clientKey) || {
        clientKey: entry.clientKey,
        firstSeenAt: entry.timestamp,
        lastSeenAt: entry.timestamp,
        requestCount: 0,
        routes: {},
        recentRequests: [],
    };

    current.lastSeenAt = entry.timestamp;
    current.requestCount += 1;
    current.clientType = entry.clientType;
    current.routeFamily = entry.routeFamily;
    current.ip = entry.ip;
    current.origin = entry.origin;
    current.referer = entry.referer;
    current.userAgent = entry.userAgent;
    current.lastMethod = entry.method;
    current.lastPath = entry.path;
    current.lastStatus = entry.statusCode;
    current.lastDurationMs = entry.durationMs;
    current.portalUser = entry.portalUser;
    current.mobileUser = entry.mobileUser;
    current.routes[entry.routeFamily] = (current.routes[entry.routeFamily] || 0) + 1;
    current.recentRequests.unshift({
        timestamp: entry.timestamp,
        method: entry.method,
        path: entry.path,
        statusCode: entry.statusCode,
        durationMs: entry.durationMs,
    });
    current.recentRequests = current.recentRequests.slice(0, 25);

    connectedClients.set(entry.clientKey, current);
    return current.requestCount === 1;
};

const writeClientActivityLog = (entry) => {
    if (!clientActivityLoggingEnabled) {
        return;
    }

    const line = `${JSON.stringify(entry)}\n`;
    try {
        fsSync.mkdirSync(clientActivityLogDir, { recursive: true });
    } catch (error) {
        console.warn('client_activity_log_dir_error', error.message);
    }

    fs.appendFile(clientActivityLogFile, line).catch((error) => {
        console.warn('client_activity_log_write_error', error.message);
    });

    if (clientActivityConsoleEnabled) {
        console.log('client_activity', JSON.stringify({
            requestId: entry.requestId,
            clientKey: entry.clientKey,
            clientType: entry.clientType,
            routeFamily: entry.routeFamily,
            method: entry.method,
            path: entry.path,
            statusCode: entry.statusCode,
            durationMs: entry.durationMs,
            ip: entry.ip,
            origin: entry.origin,
            newClient: entry.newClient,
        }));
    }
};

export const clientActivityLogger = (req, res, next) => {
    const startMs = Date.now();
    const pathName = req.path || '/';
    const routeFamily = getRouteFamily(pathName);

    if (!clientActivityLogStatic && routeFamily === 'static_asset') {
        next();
        return;
    }

    const origin = trimLogValue(req.get('origin'));
    const referer = trimLogValue(req.get('referer'));
    const userAgent = trimLogValue(req.get('user-agent'), 260);
    const ip = trimLogValue(req.ip || req.socket?.remoteAddress || null);
    const clientId = trimLogValue(req.get('x-snitch-client-id') || req.get('x-client-id') || req.get('x-device-id'));
    const clientType = classifyClientType({ pathName, routeFamily, origin, referer, userAgent });
    const clientKey = getClientActivityKey({ ip, userAgent, origin, clientId });
    const requestId = req.get('x-request-id') || crypto.randomUUID();

    res.setHeader('x-request-id', requestId);

    res.on('finish', () => {
        const durationMs = Date.now() - startMs;
        const entry = {
            event: 'request_finished',
            timestamp: new Date().toISOString(),
            requestId,
            clientKey,
            clientType,
            routeFamily,
            method: req.method,
            path: pathName,
            originalUrl: pathName,
            query: sanitizeQueryForLog(req.query),
            statusCode: res.statusCode,
            durationMs,
            responseBytes: Number(res.getHeader('content-length') || 0) || null,
            ip,
            forwardedFor: trimLogValue(req.get('x-forwarded-for'), 260),
            host: trimLogValue(req.get('host')),
            origin,
            referer,
            userAgent,
            accept: trimLogValue(req.get('accept'), 260),
            contentType: trimLogValue(req.get('content-type')),
            contentLength: Number(req.get('content-length') || 0) || null,
            auth: getAuthSummary(req),
            portalUser: req.portalUser ? {
                id: req.portalUser.id,
                email: req.portalUser.email,
                role: req.portalUser.role,
                isPlatformAdmin: Boolean(req.portalUser.isPlatformAdmin),
            } : null,
            mobileUser: req.mobileUser ? {
                id: req.mobileUser.id,
                email: req.mobileUser.email,
                trustTier: req.mobileUser.trustTier,
            } : null,
        };

        entry.newClient = rememberClientActivity(entry);
        writeClientActivityLog(entry);
    });

    next();
};
