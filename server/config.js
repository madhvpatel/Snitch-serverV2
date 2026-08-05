// Read-only configuration + tuning constants for the server.
//
// ⚠️ dotenv is loaded HERE, not only in index.js. ES module imports are
// evaluated before the importing module's body, so `import { config } from
// './config.js'` in index.js runs this file's top level BEFORE index.js reaches
// its own dotenv.config() calls. If we read process.env at import time without
// loading .env first, every value below would be undefined. Loading dotenv here
// (idempotent — index.js's later calls become no-ops) keeps the env available.
import dotenv from 'dotenv';
import fsSync from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const serverDir = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.join(serverDir, '.env') });
dotenv.config({ path: path.join(serverDir, '..', '.env') });

// Resolved ffmpeg binary path — shared by the HTTP process (health routes) and
// the pipeline module (audio/frame extraction). Lives here, not index.js, so
// both import it from a lower tier (index → pipeline stays one-directional).
const configuredFfmpegPath = String(process.env.FFMPEG_PATH || '').trim();
const ffmpegCandidates = (
    configuredFfmpegPath && configuredFfmpegPath !== 'ffmpeg'
        ? [configuredFfmpegPath]
        : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', 'ffmpeg']
);
export const ffmpegPath = ffmpegCandidates.find((candidate) => (
    candidate.includes('/') ? fsSync.existsSync(candidate) : true
)) || 'ffmpeg';

const envNumber = (name, fallback, { min = 0 } = {}) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= min ? value : fallback;
};

// Defaults preserve the mobile pilot contract. Local/staging evaluation can
// explicitly widen these limits without silently weakening production.
export const MAX_UPLOAD_BYTES = Math.floor(envNumber(
    'SNITCH_MAX_UPLOAD_BYTES',
    50 * 1024 * 1024,
    { min: 1 },
));

// ACRCloud + external service credentials.
export const config = {
    host: process.env.ACRCLOUD_HOST,
    access_key: process.env.ACRCLOUD_ACCESS_KEY,
    access_secret: process.env.ACRCLOUD_ACCESS_SECRET,
    foursquare_key: process.env.FOURSQUARE_SERVICE_KEY,
    groq_key: process.env.GROQ_API_KEY,
    google_places_key: process.env.GOOGLE_PLACES_API_KEY,
};

// 2026-07-22: llama-4-scout-17b was decommissioned for this key (Groq 404
// model_not_found on every enrichMetadataWithAI call). llama-3.3-70b-versatile
// is the capable model this key can access and supports JSON mode.
export const GROQ_MODEL = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';

export const pythonAiBaseUrl = (process.env.PYTHON_AI_BASE_URL || 'http://127.0.0.1:5001').replace(/\/+$/, '');

const captureMinSeconds = envNumber('SNITCH_CAPTURE_MIN_SECONDS', 15, { min: 0.1 });
const captureMaxSeconds = envNumber('SNITCH_CAPTURE_MAX_SECONDS', 20, { min: captureMinSeconds });

export const CAPTURE_POLICY = {
    minSeconds: captureMinSeconds,
    maxSeconds: captureMaxSeconds,
    maxUploadBytes: MAX_UPLOAD_BYTES,
    acceptedMimeTypes: ['video/webm', 'video/mp4', 'video/quicktime'],
    acceptedCaptureModes: ['standard', 'discreet'],
};

export const CLOCK_SKEW_TOLERANCE_MS = 5000;
export const FINGERPRINT_WINDOW_SECONDS = 8;
export const FINGERPRINT_MAX_WINDOWS_PER_SOURCE = 6;
export const FINGERPRINT_MAX_ATTEMPTS = 8;
export const FINGERPRINT_MIN_SPACING_SECONDS = 3.2;
export const FINGERPRINT_VOCAL_PENALTY_WEIGHT = 4;
export const FINGERPRINT_WINDOW_RETRY_ATTEMPTS = 2;
export const AI_TIMEOUT_MS = 20000;

// CORS allow-list. Production has no defaults and accepts exact configured
// origins only; local/tunnel convenience matching is development-only.
const defaultAllowedOrigins = [
    'http://localhost:4173',
    'http://127.0.0.1:4173',
    'https://localhost:4173',
    'https://127.0.0.1:4173',
    'http://localhost:5173',
    'http://127.0.0.1:5173',
    'https://localhost:5173',
    'https://127.0.0.1:5173',
    'http://localhost:5174',
    'http://127.0.0.1:5174',
    'https://localhost:5174',
    'https://127.0.0.1:5174',
];
const isProduction = process.env.NODE_ENV === 'production';
const configuredAllowedOrigins = String(process.env.ALLOWED_ORIGIN || '');
export const allowedOrigins = (configuredAllowedOrigins || (isProduction ? '' : defaultAllowedOrigins.join(',')))
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

const localhostOriginPattern = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
const publicTunnelOriginPatterns = [
    /^https:\/\/[a-z0-9-]+\.ngrok-free\.dev$/i,
    /^https:\/\/[a-z0-9-]+\.ngrok\.app$/i,
    /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i,
];
export const isAllowedOriginForConfig = (origin, { production, origins }) => !origin
    || origins.includes(origin)
    || (!production && (
        localhostOriginPattern.test(origin)
        || publicTunnelOriginPatterns.some((pattern) => pattern.test(origin))
    ));

export const isAllowedOrigin = (origin) => isAllowedOriginForConfig(origin, {
    production: isProduction,
    origins: allowedOrigins,
});
