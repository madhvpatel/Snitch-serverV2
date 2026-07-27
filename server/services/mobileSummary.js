// Mobile submission read-model. Turns legacy (camelCase, data.submissions) and
// v2/production (snake_case, data.production.submissions) rows into one
// frontend-facing summary shape, plus the per-user install/trust/reward
// rollups the /api/user/* routes serve. Extracted verbatim from index.js
// (routes phase) — the mobileCapture routes and the user router both consume it.
import { getLatestRadioEntry, summarizeRadioEntry } from '../pipeline/index.js';
import { formatMatchedSong } from '../lib/songFormat.js';

export const getMobileUserInstalls = (data, mobileUserId) => (data.production?.device_installs || []).filter((install) => install.mobile_user_id === mobileUserId);

// Submissions live in two stores depending on which capture pipeline wrote
// them: legacy /api/mobile/capture/submissions writes camelCase rows into
// data.submissions; the v2 pipeline (/api/mobile/v2/capture/submissions)
// writes snake_case rows into data.production.submissions. Every user-facing
// read (list, trust, rewards) needs both, or v2 captures are invisible.
export const getMobileUserSubmissions = (data, mobileUserId) => (
    (data.production?.submissions || []).filter((submission) => submission.mobile_user_id === mobileUserId)
);

// Production submission rows are snake_case and store derived fields
// (matched song, source analysis, analyst status) on a linked report row
// rather than on the submission itself. Legacy rows are camelCase and carry
// all of that inline. This distinguishes them without mutating either.
export const isProductionSubmission = (submission) => Object.prototype.hasOwnProperty.call(submission, 'mobile_user_id');

export const getSubmissionCreatedAt = (submission) => submission.createdAt || submission.created_at;

export const findProductionReportForSubmission = (data, submission) => (
    (submission.report_ids || [])
        .map((reportId) => data.production?.reports?.find((report) => report.id === reportId))
        .find(Boolean) || null
);

export const getMobileSubmissionRewardTotals = (data, submissionId) => ({
    held: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'held')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
    paid: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'paid')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
    reversed: data.rewardLedger
        .filter((reward) => reward.submissionId === submissionId && reward.status === 'reversed')
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
});

export const getMobileSubmissionRewardState = (data, submission) => {
    const totals = getMobileSubmissionRewardTotals(data, submission.id);
    if (totals.paid > 0) {
        return 'paid';
    }
    if (totals.held > 0) {
        return 'held';
    }
    if (totals.reversed > 0) {
        return 'reversed';
    }
    return submission.rewardState || 'pending';
};

export const buildLegacyMobileSubmissionSummary = (data, submission) => {
    const rewardTotals = getMobileSubmissionRewardTotals(data, submission.id);
    const sourceAnalysis = submission.sourceAnalysis || null;
    const radioEvidence = submission.radioEvidence || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    return {
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.createdAt,
        duration_seconds: Number(submission.durationSeconds || 0),
        file_size: Number(submission.fileSize || 0),
        media_hash: submission.mediaSha256 || null,
        start_lat: submission.geolocationStart?.lat ?? null,
        start_lng: submission.geolocationStart?.lon ?? null,
        start_accuracy: submission.geolocationStart?.accuracy ?? null,
        end_lat: submission.geolocationEnd?.lat ?? null,
        end_lng: submission.geolocationEnd?.lon ?? null,
        end_accuracy: submission.geolocationEnd?.accuracy ?? null,
        device_model: submission.deviceModel || submission.deviceSnapshot?.deviceModel || null,
        app_version: submission.appVersion || null,
        business_name: submission.businessName || null,
        gstin: submission.gstin || null,
        note: submission.note || null,
        selected_venue_name: submission.selectedVenue?.name || null,
        selected_venue_address: submission.selectedVenue?.address || null,
        selected_venue_place_provider_id: submission.selectedVenue?.placeProviderId || null,
        selected_venue_provider: submission.selectedVenue?.provider || null,
        matched_venue: submission.matchedVenue || null,
        matched_song: submission.matchedSong || formatMatchedSong(submission.songIdentity) || null,
        analyst_result: submission.analystResult || null,
        source_classifier_mode: submission.sourceClassifierMode || null,
        source_model_version: sourceAnalysis?.modelVersion || null,
        source_class: sourceAnalysis?.sourceClass || null,
        source_confidence: sourceAnalysis?.confidence ?? null,
        source_score: sourceAnalysis?.score ?? null,
        source_summary: sourceAnalysis?.explanation?.[0] || null,
        radio_evidence: radioEvidence,
        wifi_status: wifiEvidence?.status || null,
        wifi_summary: summarizeRadioEntry(wifiEvidence),
        bluetooth_status: bluetoothEvidence?.status || null,
        bluetooth_summary: summarizeRadioEntry(bluetoothEvidence),
        reward_state: getMobileSubmissionRewardState(data, submission),
        reward_amount: rewardTotals.paid || rewardTotals.held || 0,
        rejection_reason: submission.processingError || null,
    };
};

// Mirrors buildLegacyMobileSubmissionSummary's output shape so the frontend
// (which only knows the response JSON, not which pipeline wrote it) renders
// v2/production submissions identically to legacy ones. Derived analysis
// fields (matched song, source class, analyst status) live on the linked
// report row, not the submission row -- see productionSchema.js.
export const buildProductionSubmissionSummary = (data, submission) => {
    const rewardTotals = getMobileSubmissionRewardTotals(data, submission.id);
    const report = findProductionReportForSubmission(data, submission);
    const sourceAnalysis = report?.source_analysis || null;
    const radioEvidence = submission.radio_context || null;
    const wifiEvidence = getLatestRadioEntry(radioEvidence, 'wifi');
    const bluetoothEvidence = getLatestRadioEntry(radioEvidence, 'bluetooth');
    const venueContext = submission.selected_venue_context || null;
    const recognized = Boolean(report?.title && report.title !== 'Unknown Track');
    return {
        submission_id: submission.id,
        reference_id: submission.reference,
        status: submission.status,
        created_at: submission.created_at,
        duration_seconds: Number(submission.duration_seconds || 0),
        capture_mode: submission.capture_mode || 'standard',
        capture_mode_signed_supported: Boolean(submission.capture_mode_signed_supported),
        file_size: Number(submission.file_size || 0),
        media_hash: submission.media_sha256 || null,
        start_lat: submission.geolocation_start?.lat ?? null,
        start_lng: submission.geolocation_start?.lng ?? null,
        start_accuracy: submission.geolocation_start_raw?.accuracy ?? null,
        end_lat: submission.geolocation_end?.lat ?? null,
        end_lng: submission.geolocation_end?.lng ?? null,
        end_accuracy: submission.geolocation_end_raw?.accuracy ?? null,
        device_model: submission.device_model || null,
        app_version: submission.app_version || null,
        business_name: submission.capture_context?.business_name || null,
        gstin: submission.capture_context?.gstin || null,
        note: submission.capture_context?.note || null,
        selected_venue_name: venueContext?.name || null,
        selected_venue_address: venueContext?.address || null,
        selected_venue_place_provider_id: venueContext?.place_provider_id || null,
        selected_venue_provider: venueContext?.place_provider || null,
        matched_venue: venueContext?.name || null,
        matched_song: recognized ? formatMatchedSong({ title: report.title, artist: report.artist }) : null,
        analyst_result: report && report.analyst_status !== 'unreviewed' ? report.analyst_status : null,
        source_classifier_mode: submission.capture_context?.source_classifier_mode || null,
        source_model_version: sourceAnalysis?.modelVersion || null,
        source_class: sourceAnalysis?.sourceClass || null,
        source_confidence: sourceAnalysis?.confidence ?? null,
        source_score: sourceAnalysis?.score ?? null,
        source_summary: sourceAnalysis?.explanation?.[0] || null,
        radio_evidence: radioEvidence,
        wifi_status: wifiEvidence?.status || null,
        wifi_summary: summarizeRadioEntry(wifiEvidence),
        bluetooth_status: bluetoothEvidence?.status || null,
        bluetooth_summary: summarizeRadioEntry(bluetoothEvidence),
        reward_state: getMobileSubmissionRewardState(data, submission),
        reward_amount: rewardTotals.paid || rewardTotals.held || 0,
        rejection_reason: null,
    };
};

export const buildMobileSubmissionSummary = (data, submission) => (
    isProductionSubmission(submission)
        ? buildProductionSubmissionSummary(data, submission)
        : buildLegacyMobileSubmissionSummary(data, submission)
);

export const buildMobileTrustPayload = (data, mobileUser) => {
    const submissions = getMobileUserSubmissions(data, mobileUser.id);
    const confirmedCount = submissions.filter((submission) => (
        submission.status === 'confirmed_actionable'
        || submission.status === 'paid'
    )).length;
    const confirmationRate = submissions.length
        ? Number(((confirmedCount / submissions.length) * 100).toFixed(0))
        : 0;
    const limits = {
        new: { daily_limit: 3, hold_days: 14 },
        trusted: { daily_limit: 10, hold_days: 7 },
        'high-trust': { daily_limit: 25, hold_days: 3 },
        restricted: { daily_limit: 0, hold_days: 30 },
        banned: { daily_limit: 0, hold_days: 0 },
    };

    return {
        trust_tier: mobileUser.trustTier || 'new',
        limits: limits[mobileUser.trustTier] || limits.new,
        submission_count: submissions.length,
        confirmed_count: confirmedCount,
        confirmation_rate: confirmationRate,
        restrictions: mobileUser.restrictions || [],
    };
};

export const buildMobileRewardsPayload = (data, mobileUser) => {
    const submissions = getMobileUserSubmissions(data, mobileUser.id);
    const submissionIds = new Set(submissions.map((submission) => submission.id));
    const rewards = data.rewardLedger.filter((reward) => submissionIds.has(reward.submissionId));

    return {
        pending: rewards.filter((reward) => reward.status === 'pending').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        held: rewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        paid: rewards.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        ...buildMobileTrustPayload(data, mobileUser),
        reward_items: rewards
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
            .map((reward) => ({
                reference_id: submissions.find((submission) => submission.id === reward.submissionId)?.reference || reward.submissionId,
                stage: reward.stage || 'stage_1',
                amount: Number(reward.amountInr || 0),
                state: reward.status,
            })),
    };
};
