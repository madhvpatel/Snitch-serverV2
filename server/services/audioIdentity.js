// Audio identity service: ACRCloud fingerprint identify + normalization into
// the song-identity candidate shape. Provider identity metadata is never
// promoted to a rights-owner, licensing, infringement or actionability fact.

import crypto from 'crypto';
import FormData from 'form-data';
import fetch from 'node-fetch';
import { config } from '../config.js';
import {
    executeProviderCall,
    ProviderCallError,
    PROVIDER_ERROR_CLASS,
} from '../audio/providerRuntime.js';
import { providerTelemetryHooks } from '../audio/providerTelemetry.js';

const envNumber = (name, fallback) => {
    const value = Number(process.env[name]);
    return Number.isFinite(value) && value >= 0 ? value : fallback;
};

const acrBudgetFor = (stage) => {
    const stageDefault = stage === 'quick_identity'
        ? 2
        : stage === 'lightweight_audio_analysis'
            ? 2
            : 4;
    return {
        maxCallsPerSubmission: envNumber(`AUDIO_${stage === 'quick_identity' ? 'QUICK' : stage === 'lightweight_audio_analysis' ? 'LIGHTWEIGHT' : 'ADVANCED'}_ACR_MAX_CALLS`, stageDefault),
        maxCallsPerDay: envNumber('AUDIO_ACR_MAX_CALLS_PER_DAY', 500),
        maxCostMicrousdPerSubmission: envNumber('AUDIO_ACR_MAX_COST_MICROUSD_PER_SUBMISSION', 1_000_000),
        maxCostMicrousdPerDay: envNumber('AUDIO_ACR_MAX_COST_MICROUSD_PER_DAY', 10_000_000),
    };
};

// Function to identify audio using ACRCloud REST API
export async function identifyAudio(audioBuffer, options = {}) {
    const current_date = new Date();
    const timestamp = Math.floor(current_date.getTime() / 1000);

    const stringToSign = `POST\n/v1/identify\n${config.access_key}\naudio\n1\n${timestamp}`;
    const signature = crypto.createHmac('sha1', config.access_secret)
        .update(Buffer.from(stringToSign, 'utf-8'))
        .digest()
        .toString('base64');

    const formData = new FormData();
    formData.append('sample', audioBuffer, {
        filename: options.filename || 'sample.webm',
        contentType: options.contentType || 'audio/webm'
    });
    formData.append('access_key', config.access_key);
    formData.append('data_type', 'audio');
    formData.append('signature_version', '1');
    formData.append('signature', signature);
    formData.append('sample_bytes', audioBuffer.length.toString());
    formData.append('timestamp', timestamp.toString());

    const url = `https://${config.host}/v1/identify`;

    const response = await fetch(url, {
        method: 'POST',
        body: formData,
        headers: formData.getHeaders(),
        signal: options.signal,
    });

    const payload = await response.json().catch(() => null);
    if (!response.ok) {
        throw new ProviderCallError(`ACRCloud HTTP ${response.status}`, {
            errorClass: response.status === 429
                ? PROVIDER_ERROR_CLASS.RATE_LIMIT
                : response.status >= 500
                    ? PROVIDER_ERROR_CLASS.UNAVAILABLE
                    : response.status === 401 || response.status === 403
                        ? PROVIDER_ERROR_CLASS.AUTHENTICATION
                        : PROVIDER_ERROR_CLASS.INVALID_REQUEST,
            transient: response.status === 429 || response.status >= 500,
            statusCode: response.status,
        });
    }
    if (!payload?.status) {
        throw new ProviderCallError('ACRCloud returned an invalid response', {
            errorClass: PROVIDER_ERROR_CLASS.INVALID_RESPONSE,
            transient: false,
        });
    }
    return payload;
}

export async function resolveSongIdentity(audioBuffer, uploadMeta = {}) {
    const providerContext = uploadMeta.providerContext || {};
    const stage = providerContext.stage || 'advanced_audio_analysis';
    const inputSha256 = providerContext.inputSha256
        || crypto.createHash('sha256').update(audioBuffer).digest('hex');
    const { result: providerResult, attemptIds } = await executeProviderCall({
        provider: 'acrcloud',
        operation: 'identify',
        modelRevision: process.env.ACRCLOUD_MODEL_REVISION || 'host-managed',
        stage,
        stageVersion: Number(providerContext.stageVersion || 1),
        runId: providerContext.runId || null,
        submissionId: providerContext.submissionId || null,
        reportId: providerContext.reportId || null,
        inputAssetId: providerContext.inputAssetId || null,
        inputSha256,
        inputBytes: audioBuffer.length,
        windowStartMs: providerContext.windowStartMs ?? null,
        windowEndMs: providerContext.windowEndMs ?? null,
        passLabel: providerContext.passLabel || null,
        dspRankingScore: providerContext.dspRankingScore ?? null,
        estimatedCostMicrousd: envNumber('ACRCLOUD_ESTIMATED_COST_MICROUSD_PER_CALL', 0),
        timeoutMs: envNumber('ACRCLOUD_TIMEOUT_MS', 12_000),
        retryLimit: envNumber('ACRCLOUD_RETRY_LIMIT', 1),
        retryBaseMs: envNumber('ACRCLOUD_RETRY_BASE_MS', 250),
        budget: providerContext.budget || acrBudgetFor(stage),
        ...providerTelemetryHooks,
        call: async ({ signal }) => {
            const payload = await identifyAudio(audioBuffer, { ...uploadMeta, signal });
            if (Number(payload.status?.code) === 3001) {
                throw new ProviderCallError('ACRCloud authentication failed', {
                    errorClass: PROVIDER_ERROR_CLASS.AUTHENTICATION,
                    transient: false,
                    providerCode: payload.status.code,
                });
            }
            const recognized = Number(payload.status?.code) === 0
                && Array.isArray(payload.metadata?.music)
                && payload.metadata.music.length > 0;
            return {
                ok: recognized,
                data: recognized
                    ? { matchScore: Number(payload.metadata.music[0]?.score || 0) }
                    : null,
                providerPayload: payload,
            };
        },
    });
    const result = providerResult.providerPayload;

    if (result.status.code !== 0) {
        return {
            ok: false,
            statusCode: result.status.code === 3001 ? 401 : 404,
            error: result.status.code === 3001 ? 'Authentication failed' : 'Song not recognized',
            details: result.status.msg,
            code: result.status.code,
            providerAttemptIds: attemptIds,
        };
    }

    const metadata = result.metadata;
    if (!metadata || !metadata.music || metadata.music.length === 0) {
        return {
            ok: false,
            statusCode: 404,
            error: 'No music found in audio',
            providerAttemptIds: attemptIds,
        };
    }

    const song = metadata.music[0];
    const response = {
        title: song.title,
        artist: song.artists ? song.artists.map((artist) => artist.name).join(', ') : 'Unknown Artist',
        label: song.label || 'Unknown Label',
        matchScore: Number(song.score || 0),
        // Provider copyright text, if present, remains in external_metadata.
        // It is not a rights ownership or mandate assertion.
        rights_org: null,
        rights_text: null,
        pro: null,
        album: song.album?.name,
        release_date: song.release_date,
        cover: song.album?.cover || null,
        external_ids: song.external_ids,
        external_metadata: song.external_metadata
    };

    return {
        ok: true,
        data: response,
        providerAttemptIds: attemptIds,
    };
}
