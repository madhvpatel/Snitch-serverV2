// Python AI proxy router — forwards health/isolate/media requests to the Python
// stem-separation service. Extracted from index.js (routes phase). Absolute
// paths, mounted via app.use(router) with no prefix.
import express from 'express';
import fetch from 'node-fetch';
import FormData from 'form-data';
import { upload } from '../lib/uploads.js';
import { rewritePythonStemUrl, sendUpstreamResponse } from '../lib/httpUpstream.js';
import { pythonAiBaseUrl } from '../config.js';
import { requireAuth, requirePlatformAdmin } from '../platformAuth.js';

const router = express.Router();

router.get('/python/health', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const upstreamResponse = await fetch(`${pythonAiBaseUrl}/health`);
        await sendUpstreamResponse(res, upstreamResponse);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI service is unreachable',
            details: error.message
        });
    }
});

router.post('/python/api/isolate', requireAuth, requirePlatformAdmin, upload.single('audio'), async (req, res) => {
    if (!req.file) {
        return res.status(400).json({ error: 'No audio file provided' });
    }

    try {
        const formData = new FormData();
        formData.append('audio', req.file.buffer, {
            filename: req.file.originalname || 'input.webm',
            contentType: req.file.mimetype || 'application/octet-stream'
        });

        const upstreamResponse = await fetch(`${pythonAiBaseUrl}/api/isolate`, {
            method: 'POST',
            headers: formData.getHeaders(),
            body: formData
        });

        const contentType = upstreamResponse.headers.get('content-type') || '';
        if (!contentType.includes('application/json')) {
            await sendUpstreamResponse(res, upstreamResponse);
            return;
        }

        const payload = await upstreamResponse.json();
        if (payload?.stems && typeof payload.stems === 'object') {
            payload.stems = Object.fromEntries(
                Object.entries(payload.stems).map(([stem, url]) => [stem, rewritePythonStemUrl(req, url, pythonAiBaseUrl)])
            );
        }

        res.status(upstreamResponse.status).json(payload);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI isolate proxy failed',
            details: error.message
        });
    }
});

router.get('/python/separated/:jobId/:fileName', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const upstreamPath = `${pythonAiBaseUrl}/separated/${encodeURIComponent(req.params.jobId)}/${encodeURIComponent(req.params.fileName)}`;
        const upstreamResponse = await fetch(upstreamPath);
        await sendUpstreamResponse(res, upstreamResponse);
    } catch (error) {
        res.status(502).json({
            error: 'Python AI media proxy failed',
            details: error.message
        });
    }
});

export default router;
