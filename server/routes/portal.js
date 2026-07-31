// Portal router — analyst dashboard/reports/venues/case-packets/case-outcomes
// plus platform auth (/api/auth/*, same requireAuth/loginPortalUser family).
// Extracted from index.js (routes phase). Absolute paths, mounted via
// app.use(router) with no prefix.
import express from 'express';
import crypto from 'crypto';
import {
    getCurrentTotpCode,
    getTotpExpiryEpochMs,
    loginPortalUser,
    PORTAL_PERMISSION,
    requireAuth,
    requirePermission,
} from '../platformAuth.js';
import { buildAssetUrl, createReference, listDemoUsers, mutatePlatformData, readPlatformData, saveAsset } from '../platformStore.js';
import { isDirectPilotPg, listDemoAuthorityUsersPg } from '../repositories/pilotPgRepository.js';
import {
    REWARD_STAGE_KEYS,
    buildRewardHoldDate,
    calculateOutcomeBonus,
    getStageOneAmount,
    getStageTwoAmount,
    getTrustTierPolicy,
} from '../platformRewards.js';
import { cleanString } from '../pipeline/index.js';
import { pickFirstDefined } from '../lib/pickFirstDefined.js';
import { buildCaseView, isSameCalendarMonth } from '../services/caseView.js';
import { buildReportView, buildVenueHistorySummary } from '../services/evidencePackage.js';

const router = express.Router();

const getContributorMonthRewardTotal = (data, contributorId, referenceDate = new Date().toISOString()) => data.rewardLedger
    .filter((reward) => reward.contributorId === contributorId && reward.status !== 'reversed' && isSameCalendarMonth(reward.createdAt, referenceDate))
    .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);

const createRewardLedgerEntry = ({ data, caseRecord, report, contributor, stage, amountInr, createdAt, notes = '', metadata = {} }) => {
    if (!contributor || !amountInr) {
        return null;
    }

    const policy = getTrustTierPolicy(contributor.trustTier);
    const currentTotal = getContributorMonthRewardTotal(data, contributor.id, createdAt);
    const remainingCap = Math.max(policy.monthlyPayoutCapInr - currentTotal, 0);
    const finalAmount = Math.min(Number(amountInr || 0), remainingCap);

    if (!finalAmount) {
        return null;
    }

    const holdDays = stage === REWARD_STAGE_KEYS.outcomeBonus ? policy.outcomeHoldDays : policy.stage1HoldDays;

    const reward = {
        id: crypto.randomUUID(),
        reference: createReference('RWD'),
        caseId: caseRecord.id,
        reportId: report?.id || caseRecord.primaryReportId,
        submissionId: report?.submissionId || caseRecord.primarySubmissionId,
        contributorId: contributor.id,
        stage,
        amountInr: finalAmount,
        status: 'held',
        holdUntil: buildRewardHoldDate({ createdAt, holdDays }),
        trustTier: contributor.trustTier,
        monthlyPayoutCapInr: policy.monthlyPayoutCapInr,
        notes,
        metadata,
        createdAt,
        paidAt: null,
        reversedAt: null,
        reversalReason: null
    };
    data.rewardLedger.push(reward);
    return reward;
};

const reverseRewardEntriesForCase = (data, caseId, reason) => {
    data.rewardLedger.forEach((reward) => {
        if (reward.caseId === caseId && reward.status === 'held') {
            reward.status = 'reversed';
            reward.reversedAt = new Date().toISOString();
            reward.reversalReason = reason;
        }
    });
};

const ensureStageRewardsForCase = ({ data, caseRecord, report, contributor, merchant, createdAt, verdict }) => {
    if (!caseRecord.rewardEligible || !contributor) {
        return;
    }

    const existingStage1 = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.qualifiedProof && reward.status !== 'reversed');
    if (!existingStage1) {
        createRewardLedgerEntry({
            data,
            caseRecord,
            report,
            contributor,
            stage: REWARD_STAGE_KEYS.qualifiedProof,
            amountInr: getStageOneAmount(),
            createdAt,
            notes: 'Stage 1 qualified proof hold'
        });
    }

    if (verdict === 'confirmed') {
        const existingStage2 = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.confirmedActionable && reward.status !== 'reversed');
        if (!existingStage2) {
            createRewardLedgerEntry({
                data,
                caseRecord,
                report,
                contributor,
                stage: REWARD_STAGE_KEYS.confirmedActionable,
                amountInr: getStageTwoAmount(merchant),
                createdAt,
                notes: 'Stage 2 analyst-confirmed actionable proof'
            });
        }
    }
};

const filterReportsForUser = (data, portalUser) => {
    if (portalUser.isPlatformAdmin) {
        return data.reports;
    }

    return data.reports.filter((report) => report.rightsOwnerOrgId === portalUser.orgId);
};

const computeRepeatOffenderScore = (reports) => {
    const now = Date.now();
    let score = 0;
    const songs = new Set();

    for (const report of reports) {
        const ageDays = (now - new Date(report.createdAt).getTime()) / (24 * 60 * 60 * 1000);
        if (ageDays <= 90 && report.analystStatus === 'confirmed') {
            score += 5;
        } else if (ageDays <= 30 && report.analystStatus === 'unreviewed' && report.matchedTrackConfidence >= 0.7) {
            score += 2;
        }
        if (ageDays <= 90) {
            songs.add(`${cleanString(report.title)}::${cleanString(report.artist)}`);
        }
    }

    score += songs.size;
    return score;
};

const buildDashboardPayload = (data, reports, portalUser) => {
    const reportsByVenue = new Map();
    const reportsBySong = new Map();
    const reportsByCity = new Map();
    const now = Date.now();
    const visibleCaseIds = new Set(reports.map((report) => report.caseId).filter(Boolean));
    const visibleCases = data.caseLedger.filter((entry) => visibleCaseIds.has(entry.id));
    const visibleRewards = data.rewardLedger.filter((reward) => visibleCases.some((entry) => entry.id === reward.caseId));

    for (const report of reports) {
        const venue = report.venueId ? data.venues.find((item) => item.id === report.venueId) || null : null;
        const venueKey = venue?.id || 'unmatched';
        const venueBucket = reportsByVenue.get(venueKey) || { venue, reports: [] };
        venueBucket.reports.push(report);
        reportsByVenue.set(venueKey, venueBucket);

        const songKey = `${report.title}::${report.artist}`;
        reportsBySong.set(songKey, (reportsBySong.get(songKey) || 0) + 1);

        const cityKey = venue?.city || 'Unknown';
        reportsByCity.set(cityKey, (reportsByCity.get(cityKey) || 0) + 1);
    }

    const topRepeatOffenders = [...reportsByVenue.values()]
        .map(({ venue, reports: venueReports }) => ({
            venue,
            reportCount: venueReports.length,
            confirmedCount: venueReports.filter((report) => report.analystStatus === 'confirmed').length,
            lastSeenAt: venueReports.reduce((latest, report) => latest > report.createdAt ? latest : report.createdAt, venueReports[0]?.createdAt || null),
            repeatOffenderScore: computeRepeatOffenderScore(venueReports),
            uniqueSongs: new Set(venueReports.map((report) => `${report.title}::${report.artist}`)).size
        }))
        .sort((left, right) => right.repeatOffenderScore - left.repeatOffenderScore)
        .slice(0, 10);

    const topSongs = [...reportsBySong.entries()]
        .map(([key, count]) => {
            const [title, artist] = key.split('::');
            return { title, artist, count };
        })
        .sort((left, right) => right.count - left.count)
        .slice(0, 10);

    const topCities = [...reportsByCity.entries()]
        .map(([city, count]) => ({ city, count }))
        .sort((left, right) => right.count - left.count)
        .slice(0, 10);

    const reportsLastDays = (days) => reports.filter((report) => now - new Date(report.createdAt).getTime() <= days * 24 * 60 * 60 * 1000).length;
    const casePackets = portalUser.isPlatformAdmin
        ? data.casePackets
        : data.casePackets.filter((packet) => packet.orgId === portalUser.orgId);

    return {
        totals: {
            totalReports: reports.length,
            confirmedReports: reports.filter((report) => report.analystStatus === 'confirmed').length,
            uniqueVenues: new Set(reports.map((report) => report.venueId || 'unmatched')).size,
            exportedCasePackets: casePackets.length,
            eligibleCases: visibleCases.filter((entry) => entry.rewardEligible).length,
            estimatedRecoverableValueInr: visibleCases.reduce((sum, entry) => sum + Number(entry.estimatedRecoverableValueInr || 0), 0),
            realizedValueInr: visibleCases.reduce((sum, entry) => sum + Number(entry.realizedValueInr || 0), 0),
            heldRewardLiabilityInr: visibleRewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
            confirmationRate: reports.length ? Number((reports.filter((report) => report.analystStatus === 'confirmed').length / reports.length).toFixed(2)) : 0,
            reportsLast7Days: reportsLastDays(7),
            reportsLast30Days: reportsLastDays(30),
            reportsLast90Days: reportsLastDays(90)
        },
        topRepeatOffenders,
        topSongs,
        topCities
    };
};

const pickStringLike = (value) => typeof value === 'string' && value.trim() ? value.trim() : null;
const SOURCE_REVIEW_LABELS = new Set([
    'likely_pa_system',
    'likely_small_speaker',
    'likely_personal_device',
    'inconclusive'
]);

const normalizeSourceReviewInput = (payload) => {
    const reviewedClass = pickStringLike(
        pickFirstDefined(
            payload?.reviewedClass,
            payload?.reviewed_class,
            payload?.label,
            payload?.sourceClass,
            payload?.source_class
        )
    );

    if (!reviewedClass) {
        throw new Error('Source review label is required');
    }

    if (!SOURCE_REVIEW_LABELS.has(reviewedClass)) {
        throw new Error(`Invalid source review label: ${reviewedClass}`);
    }

    return {
        reviewedClass,
        notes: String(pickFirstDefined(payload?.notes, payload?.note, '') || '').trim(),
    };
};

const createSourceReviewEntry = ({ report, reviewerId, input, reviewedAt }) => {
    const predictedClass = report.sourceAnalysis?.sourceClass || null;
    return {
        id: crypto.randomUUID(),
        reportId: report.id,
        reviewerId,
        reviewedClass: input.reviewedClass,
        notes: input.notes || '',
        reviewedAt,
        predictedClass,
        predictedConfidence: report.sourceAnalysis?.confidence ?? null,
        predictedScore: report.sourceAnalysis?.score ?? null,
        predictedModelVersion: report.sourceAnalysis?.modelVersion || null,
        analystStatusAtReview: report.analystStatus || null,
        isOverride: Boolean(predictedClass) && input.reviewedClass !== predictedClass,
    };
};

router.post('/api/auth/login', async (req, res) => {
    try {
        const session = await loginPortalUser(req.body);
        res.json(session);
    } catch (error) {
        if (error?.message === 'Invalid credentials') {
            return res.status(401).json({ error: 'Invalid credentials' });
        }
        console.error('[portal-auth] login service failure:', error);
        res.status(503).json({
            code: 'auth_service_unavailable',
            error: 'Authentication service is temporarily unavailable. Please retry shortly.',
        });
    }
});

router.get('/api/auth/me', requireAuth, (req, res) => {
    res.json({ user: req.portalUser });
});

router.get('/api/auth/demo-accounts', async (req, res) => {
    if (process.env.NODE_ENV === 'production' || String(process.env.SNITCH_ENABLE_DEMO_ACCOUNTS || '').toLowerCase() !== 'true') {
        return res.status(404).json({ error: 'Unavailable' });
    }

    // Development credentials must come from the same source as login. A
    // direct-PostgreSQL API cannot advertise users from the legacy JSON store.
    const accounts = isDirectPilotPg() ? await listDemoAuthorityUsersPg() : await listDemoUsers();
    res.json({
        accounts: accounts.map((account) => ({
            email: account.email,
            role: account.role,
            org: account.org,
            currentTotpCode: getCurrentTotpCode(account.totpSecret),
            currentTotpExpiresAt: new Date(getTotpExpiryEpochMs()).toISOString()
        }))
    });
});

router.get('/api/portal/dashboard', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_READ), async (req, res) => {
    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser);
    res.json({
        org: req.portalUser.org,
        ...buildDashboardPayload(data, reports, req.portalUser)
    });
});

router.get('/api/portal/reports', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_READ), async (req, res) => {
    const data = await readPlatformData();
    let reports = filterReportsForUser(data, req.portalUser);

    if (req.query.status) {
        reports = reports.filter((report) => report.analystStatus === req.query.status);
    }
    if (req.query.venueId) {
        reports = reports.filter((report) => report.venueId === req.query.venueId);
    }

    res.json({
        reports: reports
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .map((report) => buildReportView(req, data, report))
    });
});

router.get('/api/portal/reports/:id', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_READ), async (req, res) => {
    const data = await readPlatformData();
    const report = filterReportsForUser(data, req.portalUser).find((item) => item.id === req.params.id);
    if (!report) {
        return res.status(404).json({ error: 'Report not found' });
    }

    res.json({ report: buildReportView(req, data, report) });
});

router.post('/api/portal/reports/:id/review', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_REVIEW), async (req, res) => {
    const result = await mutatePlatformData((data) => {
        const visible = filterReportsForUser(data, req.portalUser);
        const report = visible.find((item) => item.id === req.params.id);
        if (!report) {
            throw new Error('Report not found');
        }

        report.analystStatus = req.body.verdict;
        report.updatedAt = new Date().toISOString();

        const review = {
            id: crypto.randomUUID(),
            reportId: report.id,
            reviewerId: req.portalUser.sub,
            verdict: req.body.verdict,
            tags: req.body.tags || [],
            notes: req.body.notes || '',
            reviewedAt: new Date().toISOString()
        };
        data.analystReviews.push(review);

        const caseRecord = report.caseId ? data.caseLedger.find((entry) => entry.id === report.caseId) || null : null;
        if (caseRecord) {
            caseRecord.updatedAt = new Date().toISOString();
            if (req.body.verdict === 'confirmed') {
                caseRecord.caseStatus = caseRecord.rewardEligible ? 'confirmed_actionable' : caseRecord.caseStatus;
                const contributor = caseRecord.primaryContributorId
                    ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null
                    : null;
                const merchant = caseRecord.merchantMasterId
                    ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null
                    : null;
                ensureStageRewardsForCase({
                    data,
                    caseRecord,
                    report,
                    contributor,
                    merchant,
                    createdAt: new Date().toISOString(),
                    verdict: 'confirmed'
                });
            } else if (req.body.verdict === 'rejected' && caseRecord.primaryReportId === report.id) {
                caseRecord.caseStatus = 'rejected';
                reverseRewardEntriesForCase(data, caseRecord.id, 'Primary report rejected during analyst review');
            }
        }
        return report;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({ ok: true, reportId: result.id, analystStatus: result.analystStatus });
});

router.post('/api/portal/reports/:id/source-review', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_REVIEW), async (req, res) => {
    let sourceReviewInput;
    try {
        sourceReviewInput = normalizeSourceReviewInput(req.body);
    } catch (error) {
        return res.status(400).json({ error: error.message });
    }

    const result = await mutatePlatformData((data) => {
        const visible = filterReportsForUser(data, req.portalUser);
        const report = visible.find((item) => item.id === req.params.id);
        if (!report) {
            throw new Error('Report not found');
        }

        const reviewedAt = new Date().toISOString();
        const sourceReview = createSourceReviewEntry({
            report,
            reviewerId: req.portalUser.sub,
            input: sourceReviewInput,
            reviewedAt,
        });

        data.sourceReviews.push(sourceReview);
        report.sourceReview = sourceReview;
        report.updatedAt = reviewedAt;

        return {
            reportId: report.id,
            sourceReview,
        };
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(404).json({ error: result.error.message });
    }

    res.json({
        ok: true,
        reportId: result.reportId,
        sourceReview: result.sourceReview,
    });
});

router.get('/api/portal/venues/:id', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_READ), async (req, res) => {
    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser).filter((report) => report.venueId === req.params.id);
    const venue = data.venues.find((item) => item.id === req.params.id);
    const coverage = data.venueCoverage.filter((item) => item.venueId === req.params.id);
    const merchant = data.merchantMaster.find((item) => item.venueId === req.params.id) || null;
    const licenseStatuses = data.licenseStatus.filter((item) => item.venueId === req.params.id);
    const visibleReportIds = new Set(reports.map((entry) => entry.id));
    const cases = data.caseLedger.filter((entry) => (
        entry.venueId === req.params.id
        && (req.portalUser.isPlatformAdmin || entry.reportIds?.some?.((id) => visibleReportIds.has(id)))
    ));

    if (!venue || (!req.portalUser.isPlatformAdmin && !reports.length)) {
        return res.status(404).json({ error: 'Venue not found' });
    }

    res.json({
        venue,
        merchant,
        coverage,
        licenseStatuses,
        metrics: {
            totalReports: reports.length,
            confirmedReports: reports.filter((report) => report.analystStatus === 'confirmed').length,
            repeatOffenderScore: computeRepeatOffenderScore(reports),
            uniqueSongs: new Set(reports.map((report) => `${report.title}::${report.artist}`)).size,
            lastSeenAt: reports.reduce((latest, report) => latest > report.createdAt ? latest : report.createdAt, venue.lastSeenAt || null)
        },
        reports: reports.map((report) => buildReportView(req, data, report)),
        cases: cases.map((entry) => buildCaseView(data, entry))
    });
});

router.post('/api/portal/case-packets', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_EXPORT), async (req, res) => {
    const reportIds = req.body.reportIds || [];
    if (!Array.isArray(reportIds) || !reportIds.length) {
        return res.status(400).json({ error: 'reportIds is required' });
    }

    const data = await readPlatformData();
    const reports = filterReportsForUser(data, req.portalUser).filter((report) => reportIds.includes(report.id));
    if (!reports.length) {
        return res.status(404).json({ error: 'No reports available for export' });
    }

    const exportReports = reports.map((report) => {
        const view = buildReportView(req, data, report);
        return {
            ...view,
            venueHistory: buildVenueHistorySummary(data, report)
        };
    });
    const exportedAt = new Date().toISOString();
    const exportPayload = {
        casePacketVersion: 'case-packet-v2',
        exportedAt,
        exportedBy: {
            userId: req.portalUser.sub,
            orgId: req.portalUser.orgId,
        },
        reportCount: exportReports.length,
        reports: exportReports,
    };

    const asset = await saveAsset({
        buffer: Buffer.from(JSON.stringify(exportPayload, null, 2)),
        fileName: `case-packet-${Date.now()}.json`,
        mimeType: 'application/json',
        kind: 'case-packets',
        metadata: { reportIds, casePacketVersion: exportPayload.casePacketVersion, reportCount: exportReports.length }
    });

    const casePacket = await mutatePlatformData((draft) => {
        const packet = {
            id: crypto.randomUUID(),
            orgId: req.portalUser.orgId,
            reportIds,
            exportAssetId: asset.id,
            exportedBy: req.portalUser.sub,
            exportedAt
        };
        draft.casePackets.push(packet);
        draft.reports.forEach((report) => {
            if (reportIds.includes(report.id)) {
                report.exportStatus = 'exported';
                report.updatedAt = new Date().toISOString();
            }
        });
        return packet;
    });

    res.json({
        casePacketId: casePacket.id,
        exportUrl: buildAssetUrl(req, asset)
    });
});

router.post('/api/portal/cases/:id/outcome', requireAuth, requirePermission(PORTAL_PERMISSION.PORTAL_OUTCOME), async (req, res) => {
    const realizedValueInr = Number(req.body.realizedValueInr || 0);
    if (!Number.isFinite(realizedValueInr) || realizedValueInr <= 0) {
        return res.status(400).json({ error: 'realizedValueInr must be a positive number' });
    }

    const result = await mutatePlatformData((data) => {
        const visibleReportIds = new Set(filterReportsForUser(data, req.portalUser).map((report) => report.id));
        const caseRecord = data.caseLedger.find((entry) => entry.id === req.params.id && entry.reportIds?.some((reportId) => visibleReportIds.has(reportId)));
        if (!caseRecord) {
            throw new Error('Case not found');
        }
        if (!caseRecord.rewardEligible) {
            throw new Error('Case is not reward eligible');
        }

        caseRecord.realizedValueInr = realizedValueInr;
        caseRecord.settlementSignedAt = req.body.settlementSignedAt || new Date().toISOString().slice(0, 10);
        caseRecord.outcomeType = req.body.outcomeType || 'license_signed';
        caseRecord.caseStatus = 'realized';
        caseRecord.updatedAt = new Date().toISOString();

        const primaryReport = data.reports.find((report) => report.id === caseRecord.primaryReportId) || null;
        const contributor = caseRecord.primaryContributorId
            ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null
            : null;
        const merchant = caseRecord.merchantMasterId
            ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null
            : null;
        const existingReward = data.rewardLedger.find((reward) => reward.caseId === caseRecord.id && reward.stage === REWARD_STAGE_KEYS.outcomeBonus && reward.status !== 'reversed');

        if (!existingReward && contributor && merchant) {
            createRewardLedgerEntry({
                data,
                caseRecord,
                report: primaryReport,
                contributor,
                stage: REWARD_STAGE_KEYS.outcomeBonus,
                amountInr: calculateOutcomeBonus({ merchant, realizedValueInr }),
                createdAt: new Date().toISOString(),
                notes: 'Stage 3 realized outcome bonus',
                metadata: {
                    outcomeType: caseRecord.outcomeType
                }
            });
        }

        return caseRecord;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(400).json({ error: result.error.message });
    }

    const data = await readPlatformData();
    const updatedCase = data.caseLedger.find((entry) => entry.id === result.id) || null;
    res.json({ case: buildCaseView(data, updatedCase) });
});

export default router;
