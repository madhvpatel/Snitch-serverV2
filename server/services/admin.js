// Admin-only helpers: venue backfill, rewards overview, and the rescore
// pipeline (recomputeSubmissionAssessments / rescoreStoredEvidence). Extracted
// from index.js (routes phase).
import crypto from 'crypto';
import fs from 'fs/promises';
import { config } from '../config.js';
import { getAssetAbsolutePath, mutatePlatformData, stableHash } from '../platformStore.js';
import {
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    buildFallbackVisualAnalysis,
    cleanString,
} from '../pipeline/index.js';
import { generateApplicationAssessment, generateVisualEvidenceAssessment } from './aiAssessments.js';
import { buildCaseView, buildContributorPublicView, getContributorByInstall } from './caseView.js';
import { findCaseForReport } from './evidencePackage.js';

const looksLikeDegenerateVisualRefresh = (visualAnalysis) => {
    if (!visualAnalysis) {
        return true;
    }

    const summary = cleanString(visualAnalysis.summary || '');
    return !visualAnalysis.visibleEquipment?.length
        && !visualAnalysis.venueIdentitySignals?.length
        && (!summary || summary.includes('no still frames were provided') || summary.includes('visual analysis cannot be performed'));
};

const getStoredFrameAssetsForSubmission = (data, submission) => {
    const assetIds = Array.isArray(submission?.keyFrameAssetIds) && submission.keyFrameAssetIds.length
        ? submission.keyFrameAssetIds
        : Array.isArray(submission?.assetIds)
            ? submission.assetIds
            : [];

    return assetIds
        .map((assetId) => data.assets.find((asset) => asset.id === assetId) || null)
        .filter((asset) => asset?.kind === 'video-frame')
        .sort((left, right) => Number(left.metadata?.timestampSeconds || 0) - Number(right.metadata?.timestampSeconds || 0));
};

const buildStoredPeakWindows = ({ submission, reports = [], frameAssets = [] }) => {
    const existingPeakWindows = submission?.visualAnalysis?.peakWindows
        || reports.find((report) => Array.isArray(report.visualAnalysis?.peakWindows) && report.visualAnalysis.peakWindows.length)?.visualAnalysis?.peakWindows
        || null;
    if (existingPeakWindows?.length) {
        return existingPeakWindows;
    }

    return frameAssets.map((asset, index) => ({
        rank: Number(asset.metadata?.peakRank || index + 1),
        startSeconds: Number(asset.metadata?.startSeconds || asset.metadata?.timestampSeconds || 0),
        endSeconds: Number(asset.metadata?.endSeconds || asset.metadata?.timestampSeconds || 0),
        timestampSeconds: Number(asset.metadata?.timestampSeconds || 0),
        rms: Number(asset.metadata?.rms || 0),
        relativeIntensity: Number(asset.metadata?.relativeIntensity || 0),
        clipDurationSeconds: Number(asset.metadata?.clipDurationSeconds || submission?.durationSeconds || 0),
    }));
};

const loadStoredSubmissionFrames = async (data, submission) => {
    const frameAssets = getStoredFrameAssetsForSubmission(data, submission);
    const frames = [];

    for (const asset of frameAssets) {
        const assetPath = await getAssetAbsolutePath(asset.id);
        if (!assetPath) {
            continue;
        }

        try {
            const buffer = await fs.readFile(assetPath);
            frames.push({
                assetId: asset.id,
                buffer,
                mimeType: asset.mimeType || 'image/jpeg',
                fileName: asset.fileName || `${asset.id}.jpg`,
                timestampSeconds: Number(asset.metadata?.timestampSeconds || 0),
                rank: Number(asset.metadata?.peakRank || 0),
                relativeIntensity: Number(asset.metadata?.relativeIntensity || 0),
            });
        } catch (error) {
            console.warn(`Stored frame read failed for ${asset.id}:`, error.message);
        }
    }

    return {
        frameAssets,
        frames,
    };
};

export const findOrCreateVenueFromRecord = (data, record) => {
    let venue = null;

    if (record.venue_id) {
        venue = data.venues.find((item) => item.id === record.venue_id) || null;
    }

    if (!venue && record.place_provider_id) {
        venue = data.venues.find((item) => item.placeProviderId === record.place_provider_id) || null;
    }

    if (!venue && record.venue_name) {
        venue = data.venues.find((item) => (
            cleanString(item.name) === cleanString(record.venue_name)
            && cleanString(item.address) === cleanString(record.address || item.address || '')
        )) || null;
    }

    if (!venue && record.venue_name) {
        venue = {
            id: crypto.randomUUID(),
            placeProviderId: record.place_provider_id || null,
            fallbackKey: stableHash(`${cleanString(record.venue_name)}:${cleanString(record.address || '')}`).slice(0, 12),
            name: record.venue_name,
            address: record.address || '',
            city: record.city || null,
            latitude: record.latitude ? Number(record.latitude) : null,
            longitude: record.longitude ? Number(record.longitude) : null,
            createdAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString()
        };
        data.venues.push(venue);
    }

    return venue;
};

export const buildRewardsOverview = (data) => {
    const totalEstimatedRecoverableValueInr = data.caseLedger.reduce((sum, entry) => sum + Number(entry.estimatedRecoverableValueInr || 0), 0);
    const totalRealizedValueInr = data.caseLedger.reduce((sum, entry) => sum + Number(entry.realizedValueInr || 0), 0);
    const heldRewardsInr = data.rewardLedger.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);
    const paidRewardsInr = data.rewardLedger.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);
    const actionableCases = data.caseLedger.filter((entry) => entry.rewardEligible).length;
    const confirmedCases = data.caseLedger.filter((entry) => {
        const primaryReport = data.reports.find((report) => report.id === entry.primaryReportId);
        return primaryReport?.analystStatus === 'confirmed';
    }).length;
    const duplicateRate = data.caseLedger.length
        ? Number((data.caseLedger.filter((entry) => (entry.corroborationReportIds || []).length > 0).length / data.caseLedger.length).toFixed(2))
        : 0;
    const confirmationRate = actionableCases ? Number((confirmedCases / actionableCases).toFixed(2)) : 0;
    const unlicensedHitRate = data.reports.length
        ? Number((data.caseLedger.filter((entry) => entry.licenseStatus === 'unlicensed' || entry.licenseStatus === 'expired').length / data.reports.length).toFixed(2))
        : 0;

    return {
        summary: {
            contributors: data.contributors.length,
            linkedInstalls: data.anonymousInstalls.filter((install) => install.contributorId).length,
            actionableCases,
            totalEstimatedRecoverableValueInr,
            totalRealizedValueInr,
            heldRewardsInr,
            paidRewardsInr,
            duplicateRate,
            confirmationRate,
            unlicensedHitRate
        },
        contributors: data.contributors
            .map((contributor) => buildContributorPublicView(contributor, data))
            .sort((left, right) => right.currentMonthRewardsInr - left.currentMonthRewardsInr),
        recentCases: data.caseLedger
            .slice()
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .slice(0, 10)
            .map((entry) => buildCaseView(data, entry)),
        recentRewards: data.rewardLedger
            .slice()
            .sort((left, right) => new Date(right.createdAt) - new Date(left.createdAt))
            .slice(0, 10)
    };
};

const toIdentifierList = (value) => (Array.isArray(value) ? value : [value])
    .map((entry) => String(entry || '').trim())
    .filter(Boolean);

const findReportByIdentifier = (data, identifier) => data.reports.find((report) => report.id === identifier || report.reference === identifier) || null;

const findSubmissionByIdentifier = (data, identifier) => data.submissions.find((submission) => submission.id === identifier || submission.reference === identifier) || null;

const buildSongContextForAssessment = (submission, report) => submission?.songIdentity || {
    title: report?.title || 'Unknown Track',
    artist: report?.artist || 'Unknown Artist',
    label: report?.label || 'Unknown Label',
};

const shouldUseAIForRescore = (useGemini = true) => useGemini && Boolean(config.groq_key);

async function recomputeSubmissionAssessments({
    data,
    submission,
    refreshVisualAnalysis = true,
    useGemini = true,
    requestedAt = new Date().toISOString(),
}) {
    if (!submission) {
        throw new Error('Submission is required for rescore.');
    }

    const relatedReports = data.reports.filter((report) => report.submissionId === submission.id);
    if (!relatedReports.length) {
        throw new Error(`No reports found for submission ${submission.reference || submission.id}.`);
    }

    const contributor = submission.installId ? getContributorByInstall(data, submission.installId) : null;
    const sourceAnalysis = submission.sourceAnalysis || relatedReports.find((report) => report.sourceAnalysis)?.sourceAnalysis || null;
    const primaryReport = relatedReports[0];
    const primaryVenue = primaryReport?.venueId ? data.venues.find((venue) => venue.id === primaryReport.venueId) || null : null;
    const merchant = primaryReport?.merchantMasterId
        ? data.merchantMaster.find((entry) => entry.id === primaryReport.merchantMasterId) || null
        : null;
    const song = buildSongContextForAssessment(submission, primaryReport);
    const { frameAssets, frames } = await loadStoredSubmissionFrames(data, submission);
    const peakWindows = buildStoredPeakWindows({ submission, reports: relatedReports, frameAssets });

    let visualAnalysis = submission.visualAnalysis
        || primaryReport.visualAnalysis
        || buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames });
    let visualAnalysisRefreshed = false;

    if (refreshVisualAnalysis) {
        let refreshedVisualAnalysis = null;

        if (shouldUseAIForRescore(useGemini) && frames.length) {
            refreshedVisualAnalysis = await generateVisualEvidenceAssessment({
                frames,
                peakWindows,
                song,
                venue: primaryVenue,
                sourceAnalysis,
            }).catch((error) => {
                console.warn(`Visual rescore failed for ${submission.reference || submission.id}:`, error.message);
                return null;
            });
        }

        const normalizedRefresh = refreshedVisualAnalysis
            ? {
                ...refreshedVisualAnalysis,
                peakWindows,
            }
            : null;

        if (normalizedRefresh && !looksLikeDegenerateVisualRefresh(normalizedRefresh)) {
            visualAnalysis = normalizedRefresh;
            visualAnalysisRefreshed = true;
        } else if (!visualAnalysis) {
            visualAnalysis = {
                ...buildFallbackVisualAnalysis({ peakWindows, sourceAnalysis, frames }),
                peakWindows,
            };
        } else if (!visualAnalysis.peakWindows?.length) {
            visualAnalysis = {
                ...visualAnalysis,
                peakWindows,
            };
        }
    } else if (!visualAnalysis.peakWindows?.length) {
        visualAnalysis = {
            ...visualAnalysis,
            peakWindows,
        };
    }

    const reportSummaries = [];

    for (const report of relatedReports) {
        const venue = report.venueId ? data.venues.find((entry) => entry.id === report.venueId) || null : primaryVenue;
        const reportMerchant = report.merchantMasterId
            ? data.merchantMaster.find((entry) => entry.id === report.merchantMasterId) || null
            : merchant;
        const caseRecord = findCaseForReport(data, report.id);
        const context = buildApplicationAssessmentContext({
            data,
            report,
            submission,
            venue,
            merchant: reportMerchant,
            caseRecord,
            contributor,
            sourceAnalysis: report.sourceAnalysis || sourceAnalysis,
            visualAnalysis,
            forensicSummary: report.forensicSummary || '',
            radioEvidence: submission.radioEvidence || null,
        });

        const applicationAssessment = shouldUseAIForRescore(useGemini)
            ? await generateApplicationAssessment({ context, frames }).catch((error) => {
                console.warn(`Application rescore failed for ${report.reference || report.id}:`, error.message);
                return buildFallbackApplicationAssessment(context);
            })
            : buildFallbackApplicationAssessment(context);

        report.visualAnalysis = visualAnalysis;
        report.applicationAssessment = applicationAssessment;
        report.updatedAt = requestedAt;

        reportSummaries.push({
            reportId: report.id,
            reference: report.reference,
            locationContext: applicationAssessment.locationContext,
            recommendedDisposition: applicationAssessment.recommendedDisposition,
            privateSpaceRisk: applicationAssessment.privateSpaceRisk,
            replayRisk: applicationAssessment.replayRisk,
            farmingRisk: applicationAssessment.farmingRisk,
            modelVersion: applicationAssessment.modelVersion,
        });
    }

    submission.visualAnalysis = visualAnalysis;
    submission.applicationAssessment = relatedReports[0]?.applicationAssessment || submission.applicationAssessment || null;
    submission.updatedAt = requestedAt;

    return {
        submissionId: submission.id,
        submissionReference: submission.reference || null,
        reportCount: relatedReports.length,
        visualAnalysisRefreshed,
        visualAnalysisModelVersion: visualAnalysis?.modelVersion || null,
        frameCount: frames.length,
        reports: reportSummaries,
    };
}

export const rescoreStoredEvidence = async ({
    reportIdentifiers = [],
    submissionIdentifiers = [],
    refreshVisualAnalysis = true,
    useGemini = true,
} = {}) => mutatePlatformData(async (data) => {
    const targetSubmissionIds = new Set();

    toIdentifierList(reportIdentifiers).forEach((identifier) => {
        const report = findReportByIdentifier(data, identifier);
        if (!report) {
            throw new Error(`Report ${identifier} was not found.`);
        }
        targetSubmissionIds.add(report.submissionId);
    });

    toIdentifierList(submissionIdentifiers).forEach((identifier) => {
        const submission = findSubmissionByIdentifier(data, identifier);
        if (!submission) {
            throw new Error(`Submission ${identifier} was not found.`);
        }
        targetSubmissionIds.add(submission.id);
    });

    if (!targetSubmissionIds.size) {
        throw new Error('Provide at least one report or submission identifier to rescore.');
    }

    const requestedAt = new Date().toISOString();
    const summaries = [];

    for (const submissionId of targetSubmissionIds) {
        const submission = data.submissions.find((entry) => entry.id === submissionId) || null;
        summaries.push(await recomputeSubmissionAssessments({
            data,
            submission,
            refreshVisualAnalysis,
            useGemini,
            requestedAt,
        }));
    }

    return {
        rescoredAt: requestedAt,
        submissionCount: summaries.length,
        reportCount: summaries.reduce((sum, entry) => sum + Number(entry.reportCount || 0), 0),
        summaries,
    };
});
