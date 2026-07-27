// Evidence/report read-model shared by portal and authorityPrototype routes.
// Extracted from index.js (routes phase).
import { buildAssetUrl } from '../platformStore.js';
import { buildLocationDelta } from '../lib/geo.js';
import {
    buildApplicationAssessmentContext,
    buildFallbackApplicationAssessment,
    getLatestRadioEntry,
    summarizeRadioEntry,
} from '../pipeline/index.js';
import { formatMatchedSong } from '../lib/songFormat.js';
import { buildCaseView, buildContributorPublicView, getContributorByInstall } from './caseView.js';

// Demo/pilot override so a scripted walkthrough can show a fully-verified
// signature without a real device key — see DEMO_FORCE_SIGNATURE_VERIFIED.
const demoForceSignatureVerified = String(process.env.DEMO_FORCE_SIGNATURE_VERIFIED || '').toLowerCase() === 'true';

const getPresentationSignatureStatus = (submission) => {
    if (demoForceSignatureVerified) {
        return 'signed_and_verified';
    }

    return submission?.hasValidSignature ? 'signed_and_verified' : 'unsigned_or_unverified';
};

export const findCaseForReport = (data, reportId) => data.caseLedger.find((entry) => entry.reportIds?.includes(reportId)) || null;

const getSourceReviewsForReport = (data, reportId) => (Array.isArray(data.sourceReviews)
    ? data.sourceReviews
        .filter((item) => item.reportId === reportId)
        .sort((left, right) => new Date(right.reviewedAt || 0) - new Date(left.reviewedAt || 0))
    : []);

export const buildVenueHistorySummary = (data, report) => {
    const sameVenueReports = data.reports.filter((item) => item.venueId === report.venueId);
    const reports30Days = sameVenueReports.filter((item) => Date.now() - new Date(item.createdAt).getTime() <= 30 * 24 * 60 * 60 * 1000).length;
    const reports90Days = sameVenueReports.filter((item) => Date.now() - new Date(item.createdAt).getTime() <= 90 * 24 * 60 * 60 * 1000).length;

    return {
        reports30Days,
        reports90Days,
        totalReportsAtVenue: sameVenueReports.length
    };
};

const buildEvidencePackage = (req, data, { report, submission, venue, merchant, org, caseRecord, reviews, rawAsset, audioAsset }) => {
    const contributor = submission?.installId ? getContributorByInstall(data, submission.installId) : null;
    const songIdentity = submission?.songIdentity || null;
    const sourceAnalysis = report.sourceAnalysis || submission?.sourceAnalysis || null;
    const sourceReview = report.sourceReview || null;
    const visualAnalysis = report.visualAnalysis || submission?.visualAnalysis || null;
    const radioEvidence = submission?.radioEvidence || null;
    const locationDelta = buildLocationDelta({ submission, venue });
    const applicationAssessment = report.applicationAssessment
        || submission?.applicationAssessment
        || buildFallbackApplicationAssessment(buildApplicationAssessmentContext({
            data,
            report,
            submission,
            venue,
            merchant,
            caseRecord,
            contributor,
            sourceAnalysis,
            visualAnalysis,
            forensicSummary: report.forensicSummary || '',
            radioEvidence,
        }));
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const keyFrameAssets = Array.isArray(submission?.keyFrameAssetIds)
        ? submission.keyFrameAssetIds
            .map((assetId) => data.assets.find((item) => item.id === assetId) || null)
            .filter(Boolean)
        : [];
    const audioDeconstructionAssets = Array.isArray(submission?.audioDeconstruction?.stems)
        ? submission.audioDeconstruction.stems
            .map((entry) => {
                const asset = entry?.assetId ? data.assets.find((item) => item.id === entry.assetId) || null : null;
                if (!asset) {
                    return null;
                }

                return {
                    stem: entry.stem || asset.metadata?.stem || null,
                    asset,
                };
            })
            .filter(Boolean)
        : [];

    return {
        packageVersion: 'evidence-package-v2',
        captureIntegrity: {
            submissionReference: submission?.reference || null,
            captureSessionId: submission?.captureSessionId || null,
            originSurface: submission?.source || null,
            consentVersion: submission?.consentVersion || null,
            durationSeconds: submission?.durationSeconds || null,
            mediaSha256: submission?.mediaSha256 || null,
            signatureStatus: getPresentationSignatureStatus(submission),
            clockSkewStatus: submission?.clockSkewFlag ? 'flagged' : 'clear',
            measuredOffsetsMs: {
                start: submission?.measuredStartOffsetMs ?? null,
                end: submission?.measuredEndOffsetMs ?? null,
            },
            timestamps: {
                localStartTime: submission?.localStartTime || null,
                localEndTime: submission?.localEndTime || null,
                finalizedAt: submission?.finalizedAt || null,
                processingStartedAt: submission?.processingStartedAt || null,
                processingCompletedAt: submission?.processingCompletedAt || null,
            },
            device: {
                model: submission?.deviceModel || null,
                osVersion: submission?.osVersion || null,
                appVersion: submission?.appVersion || null,
                deviceTrustBand: report.deviceTrustBand || null,
            },
            geolocation: {
                start: submission?.geolocationStart || null,
                end: submission?.geolocationEnd || null,
                trackAnalysis: submission?.gpsTrackAnalysis || null,
            },
            assets: {
                rawVideo: rawAsset ? {
                    assetId: rawAsset.id,
                    mimeType: rawAsset.mimeType,
                    sizeBytes: rawAsset.sizeBytes,
                    url: buildAssetUrl(req, rawAsset),
                } : null,
                derivedAudio: audioAsset ? {
                    assetId: audioAsset.id,
                    mimeType: audioAsset.mimeType,
                    sizeBytes: audioAsset.sizeBytes,
                    url: buildAssetUrl(req, audioAsset),
                } : null,
            },
        },
        radioContext: {
            collectionVersion: radioEvidence?.collectionVersion || null,
            limitations: radioEvidence?.limitations || [],
            wifi: wifiEvidence ? {
                ...wifiEvidence,
                summary: summarizeRadioEntry(wifiEvidence),
            } : null,
            bluetooth: bluetoothEvidence ? {
                ...bluetoothEvidence,
                summary: summarizeRadioEntry(bluetoothEvidence),
            } : null,
        },
        audioIdentification: {
            provider: 'ACRCloud',
            fingerprintSource: submission?.audioDeconstruction?.fingerprintStem
                ? 'audio_deconstruction_stem'
                : 'derived_audio',
            fingerprintStem: submission?.audioDeconstruction?.fingerprintStem || null,
            matchedSong: submission?.matchedSong || formatMatchedSong(songIdentity) || null,
            title: songIdentity?.title || report.title || null,
            artist: songIdentity?.artist || report.artist || null,
            label: songIdentity?.label || report.label || null,
            album: songIdentity?.album || null,
            releaseDate: songIdentity?.release_date || null,
            isrc: songIdentity?.external_ids?.isrc || null,
            upc: songIdentity?.external_ids?.upc || null,
            matchedTrackId: report.matchedTrackId || null,
            matchedTrackConfidence: report.matchedTrackConfidence ?? null,
        },
        audioDeconstruction: submission?.audioDeconstruction ? {
            status: submission.audioDeconstruction.status || 'unknown',
            provider: submission.audioDeconstruction.provider || 'demucs',
            model: submission.audioDeconstruction.model || null,
            device: submission.audioDeconstruction.device || null,
            jobId: submission.audioDeconstruction.jobId || null,
            preferredStem: submission.audioDeconstruction.preferredStem || null,
            peakSelectionStem: submission.audioDeconstruction.peakSelectionStem || null,
            fingerprintStem: submission.audioDeconstruction.fingerprintStem || null,
            usedForPeakSelection: Boolean(submission.audioDeconstruction.usedForPeakSelection),
            usedForFingerprinting: Boolean(submission.audioDeconstruction.usedForFingerprinting),
            summary: submission.audioDeconstruction.summary || '',
            error: submission.audioDeconstruction.error || null,
            artifacts: audioDeconstructionAssets.map(({ stem, asset }) => ({
                stem,
                assetId: asset.id,
                mimeType: asset.mimeType,
                sizeBytes: asset.sizeBytes,
                url: buildAssetUrl(req, asset),
            })),
        } : null,
        sourceAssessment: sourceAnalysis ? {
            ...sourceAnalysis,
            requestedMode: submission?.sourceClassifierMode || sourceAnalysis.classifierMode || null,
            analystNote: sourceAnalysis.explanation?.[0] || null,
            reviewedSource: sourceReview ? {
                reviewedClass: sourceReview.reviewedClass,
                notes: sourceReview.notes || '',
                reviewedAt: sourceReview.reviewedAt || null,
                reviewerId: sourceReview.reviewerId || null,
                isOverride: Boolean(sourceReview.isOverride),
            } : null,
        } : null,
        visualContext: visualAnalysis ? {
            ...visualAnalysis,
            peakWindows: visualAnalysis.peakWindows || [],
            frames: keyFrameAssets.map((asset) => ({
                assetId: asset.id,
                timestampSeconds: asset.metadata?.timestampSeconds ?? null,
                peakRank: asset.metadata?.peakRank ?? null,
                relativeIntensity: asset.metadata?.relativeIntensity ?? null,
                mimeType: asset.mimeType,
                url: buildAssetUrl(req, asset),
            })),
        } : (keyFrameAssets.length ? {
            peakWindows: [],
            frames: keyFrameAssets.map((asset) => ({
                assetId: asset.id,
                timestampSeconds: asset.metadata?.timestampSeconds ?? null,
                peakRank: asset.metadata?.peakRank ?? null,
                relativeIntensity: asset.metadata?.relativeIntensity ?? null,
                mimeType: asset.mimeType,
                url: buildAssetUrl(req, asset),
            })),
        } : null),
        locationDelta,
        applicationLayer: applicationAssessment ? {
            ...applicationAssessment,
        } : null,
        venueContext: {
            selectedVenue: submission?.selectedVenue || null,
            matchedVenue: venue ? {
                id: venue.id,
                name: venue.name,
                address: venue.address,
                city: venue.city || null,
                latitude: venue.latitude ?? null,
                longitude: venue.longitude ?? null,
                placeProviderId: venue.placeProviderId || null,
                placeProvider: venue.placeProvider || null,
            } : null,
            merchant: merchant ? {
                id: merchant.id,
                venueName: merchant.venueName,
                legalEntityName: merchant.legalEntityName || null,
                gstin: merchant.gstin || null,
                cityTier: merchant.cityTier || null,
                venueType: merchant.venueType || null,
                outletCount: merchant.outletCount || null,
                eventCapability: merchant.eventCapability || null,
            } : null,
            venueHistory: buildVenueHistorySummary(data, report),
        },
        rightsAndCaseContext: {
            org: org ? {
                id: org.id,
                name: org.name,
                type: org.type,
                slug: org.slug,
            } : null,
            rightsType: report.rightsType || null,
            rightsOrg: report.rightsOrg || null,
            licenseAssessment: report.licenseAssessment || null,
            analystStatus: report.analystStatus || null,
            estimatedRecoverableValueInr: report.estimatedRecoverableValueInr || 0,
            rewardEligibility: Boolean(report.rewardEligibility),
            rewardDisposition: report.rewardDisposition || null,
            case: caseRecord ? {
                id: caseRecord.id,
                reference: caseRecord.reference,
                caseStatus: caseRecord.caseStatus,
                licenseStatus: caseRecord.licenseStatus,
                evidenceCount: caseRecord.evidenceCount,
                planningBand: caseRecord.planningBand,
            } : null,
        },
        contributorContext: buildContributorPublicView(contributor, data),
        reviewTrail: {
            analystReviews: reviews.map((review) => ({
                id: review.id,
                reviewerId: review.reviewerId,
                verdict: review.verdict,
                tags: review.tags || [],
                notes: review.notes || '',
                reviewedAt: review.reviewedAt,
            })),
            sourceReviews: getSourceReviewsForReport(data, report.id).map((review) => ({
                id: review.id,
                reviewerId: review.reviewerId,
                reviewedClass: review.reviewedClass,
                notes: review.notes || '',
                reviewedAt: review.reviewedAt,
                predictedClass: review.predictedClass || null,
                predictedConfidence: review.predictedConfidence ?? null,
                predictedScore: review.predictedScore ?? null,
                predictedModelVersion: review.predictedModelVersion || null,
                isOverride: Boolean(review.isOverride),
            })),
        },
    };
};

export const buildReportView = (req, data, report) => {
    const org = report.rightsOwnerOrgId ? data.orgs.find((item) => item.id === report.rightsOwnerOrgId) || null : null;
    const submission = data.submissions.find((item) => item.id === report.submissionId) || null;
    const venue = report.venueId ? data.venues.find((item) => item.id === report.venueId) || null : null;
    const rawAsset = submission?.rawVideoAssetId ? data.assets.find((item) => item.id === submission.rawVideoAssetId) || null : null;
    const audioAsset = submission?.derivedAudioAssetId ? data.assets.find((item) => item.id === submission.derivedAudioAssetId) || null : null;
    const reviews = data.analystReviews.filter((item) => item.reportId === report.id);
    const sourceReviews = getSourceReviewsForReport(data, report.id);
    const merchant = report.merchantMasterId ? data.merchantMaster.find((item) => item.id === report.merchantMasterId) || null : null;
    const caseRecord = findCaseForReport(data, report.id);
    const evidencePackage = buildEvidencePackage(req, data, {
        report,
        submission,
        venue,
        merchant,
        org,
        caseRecord,
        reviews,
        rawAsset,
        audioAsset
    });

    return {
        ...report,
        org,
        venue,
        merchant,
        case: buildCaseView(data, caseRecord),
        reviews,
        sourceReviews,
        evidencePackage,
        submission: submission ? {
            ...submission,
            rawVideoUrl: rawAsset ? buildAssetUrl(req, rawAsset) : null,
            derivedAudioUrl: audioAsset ? buildAssetUrl(req, audioAsset) : null
        } : null
    };
};
