// Health/readiness reporting: ffmpeg availability, pg schema readiness, and the
// aggregate /health payload (store driver, mirror status, pipeline, service
// config). ffmpegPath is passed in — it's a boot-time probe result owned by
// index.js — everything else is imported directly.

import { execFile } from 'child_process';
import { config, allowedOrigins } from '../config.js';
import { getStoreDriver, query as pgQuery } from '../db.js';
import { getMirrorStatus } from '../pgMirror.js';
import { getPipelineStatus } from '../jobQueue.js';

const REQUIRED_SUBMISSION_COLUMNS = [
    'capture_mode',
    'capture_mode_signed_supported',
    'evidence_contract_version',
    'signed_payload_canonical',
    'server_media_sha256',
    'evidence_strength_grade',
    'finalized_at',
];

// Also used by the boot guard in index.js to fail closed when the schema is
// behind — exported for that reason, not only for the health payload.
export const findMissingRequiredSubmissionColumns = async () => {
    const { rows } = await pgQuery(
        `SELECT attribute.attname AS column_name
         FROM pg_catalog.pg_attribute AS attribute
         WHERE attribute.attrelid = to_regclass('submissions')
           AND attribute.attnum > 0
           AND NOT attribute.attisdropped
           AND attribute.attname = ANY($1::text[])`,
        [REQUIRED_SUBMISSION_COLUMNS],
    );
    const present = new Set(rows.map((row) => row.column_name));
    return REQUIRED_SUBMISSION_COLUMNS.filter((column) => !present.has(column));
};

const runCommand = (command, args = [], timeout = 2500) => new Promise((resolve, reject) => {
    execFile(command, args, { timeout }, (error, stdout, stderr) => {
        if (error) {
            reject(error);
            return;
        }

        resolve({ stdout, stderr });
    });
});

const getFfmpegStatus = async (ffmpegPath) => {
    try {
        const { stdout, stderr } = await runCommand(ffmpegPath, ['-version']);
        const output = stdout || stderr || '';
        const versionLine = output.split('\n').find(Boolean) || 'ffmpeg available';

        return {
            configured: Boolean(ffmpegPath),
            available: true,
            version: versionLine.trim()
        };
    } catch (error) {
        return {
            configured: Boolean(ffmpegPath),
            available: false,
            error: error.message
        };
    }
};

const getDatabaseHealth = async () => {
    const driver = getStoreDriver();
    if (driver !== 'pg' && driver !== 'dual') {
        return { required: false, available: true, schema_current: true, missing_columns: [] };
    }

    try {
        const missing = await findMissingRequiredSubmissionColumns();
        return {
            required: true,
            available: true,
            schema_current: missing.length === 0,
            missing_columns: missing,
        };
    } catch (error) {
        return {
            required: true,
            available: false,
            schema_current: false,
            missing_columns: REQUIRED_SUBMISSION_COLUMNS,
            error: error?.message || 'Postgres health check failed',
        };
    }
};

export const buildHealthPayload = async ({ ffmpegPath }) => {
    const database = await getDatabaseHealth();
    const healthy = database.available && database.schema_current;
    return {
        status: healthy ? 'ok' : 'error',
        message: healthy ? 'Snitch API is running' : 'Snitch API database is not ready',
        timestamp: new Date().toISOString(),
        config: {
            allowed_origins: allowedOrigins,
            ffmpeg_path: ffmpegPath,
            auth_mode: 'local_jwt_totp'
        },
        store: {
            driver: getStoreDriver(),
            // Where production.* reads are sourced: 'pg' once the read path is cut
            // over (driver=pg), else the JSON store. Writes follow pg_mirror.mode.
            production_read_source: getMirrorStatus().mode === 'pg' ? 'pg' : 'json',
            pg_mirror: getMirrorStatus(),
            database,
        },
        pipeline: await getPipelineStatus(),
        services: {
            acrcloud: {
                required: true,
                configured: Boolean(config.host && config.access_key && config.access_secret)
            },
            foursquare: {
                required: false,
                configured: Boolean(config.foursquare_key)
            },
            groq: {
                required: false,
                configured: Boolean(config.groq_key)
            },
            google_places: {
                required: false,
                configured: Boolean(config.google_places_key)
            },
            storage: {
                required: true,
                configured: true,
                mode: 'local_filesystem'
            },
            auth: {
                required: true,
                configured: true,
                mode: 'local_jwt_totp'
            },
            ffmpeg: await getFfmpegStatus(ffmpegPath)
        }
    };
};
