// Health router — liveness/readiness probes. Extracted from index.js (routes
// phase). Absolute paths, mounted via app.use(router) with no prefix.
import express from 'express';
import { buildHealthPayload } from '../lib/health.js';
import { ffmpegPath } from '../config.js';

const router = express.Router();

// /health and /api/health return the same payload — one handler, two mounts.
const healthHandler = async (req, res) => {
    try {
        const payload = await buildHealthPayload({ ffmpegPath });
        res.status(payload.status === 'ok' ? 200 : 503).json(payload);
    } catch (error) {
        res.status(500).json({
            status: 'error',
            message: 'Failed to build health payload',
            details: error.message
        });
    }
};

router.get('/health', healthHandler);
router.get('/api/health', healthHandler);

export default router;
