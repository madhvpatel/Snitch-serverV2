// Mobile user router — profile/trust/rewards/submissions reads for the
// authenticated mobile user. Extracted from index.js (routes phase). Absolute
// paths, mounted via app.use(router) with no prefix.
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import { requireMobileAuth, toMobileUserPublic } from '../mobileAuth.js';
import { readPilotData } from '../repositories/pilotPgRepository.js';
import {
    getMobileUserInstalls,
    getMobileUserSubmissions,
    getSubmissionCreatedAt,
    buildMobileTrustPayload,
    buildMobileRewardsPayload,
    buildMobileSubmissionSummary,
} from '../services/mobileSummary.js';

const router = express.Router();

router.get('/api/user/profile', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id, includeUserSubmissions: true });
    const installs = getMobileUserInstalls(data, req.mobileUser.id);
    const trust = buildMobileTrustPayload(data, req.mobileUser);

    res.json({
        ...toMobileUserPublic(req.mobileUser),
        install_count: installs.length,
        install_ids: installs.map((install) => install.install_id),
        submission_count: trust.submission_count,
        confirmed_count: trust.confirmed_count,
    });
}));

router.get('/api/user/trust', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id, includeUserSubmissions: true });
    res.json(buildMobileTrustPayload(data, req.mobileUser));
}));

router.get('/api/user/rewards', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id, includeUserSubmissions: true });
    res.json(buildMobileRewardsPayload(data, req.mobileUser));
}));

router.get('/api/user/submissions', requireMobileAuth, asyncRoute(async (req, res) => {
    const data = await readPilotData({ userId: req.mobileUser.id, includeUserSubmissions: true });
    const requestedStatus = String(req.query.status || 'all');
    const normalizedStatus = requestedStatus.replace(/\s+/g, '_');
    let submissions = getMobileUserSubmissions(data, req.mobileUser.id);

    if (requestedStatus && requestedStatus !== 'all') {
        submissions = submissions.filter((submission) => (
            submission.status === requestedStatus
            || submission.status === normalizedStatus
            || submission.status.replace(/_/g, ' ') === requestedStatus
        ));
    }

    res.json(
        submissions
            .sort((a, b) => new Date(getSubmissionCreatedAt(b)).getTime() - new Date(getSubmissionCreatedAt(a)).getTime())
            .map((submission) => buildMobileSubmissionSummary(data, submission))
    );
}));

export default router;
