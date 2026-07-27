// Contributor/case read-model shared by portal, admin, and authorityPrototype
// routes. Extracted from index.js (routes phase).
import { getTrustTierPolicy } from '../platformRewards.js';

export const isSameCalendarMonth = (left, right) => {
    const leftDate = new Date(left);
    const rightDate = new Date(right);
    return leftDate.getUTCFullYear() === rightDate.getUTCFullYear()
        && leftDate.getUTCMonth() === rightDate.getUTCMonth();
};

export const buildContributorPublicView = (contributor, data) => {
    if (!contributor) {
        return null;
    }

    const policy = getTrustTierPolicy(contributor.trustTier);
    const linkedInstalls = data.anonymousInstalls.filter((install) => install.contributorId === contributor.id).length;
    const currentMonthRewards = data.rewardLedger
        .filter((reward) => reward.contributorId === contributor.id && reward.status !== 'reversed' && isSameCalendarMonth(reward.createdAt, new Date().toISOString()))
        .reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0);

    return {
        id: contributor.id,
        displayName: contributor.displayName,
        trustTier: contributor.trustTier,
        trustTierLabel: policy.label,
        city: contributor.city || null,
        status: contributor.status,
        monthlyPayoutCapInr: policy.monthlyPayoutCapInr,
        linkedInstalls,
        currentMonthRewardsInr: currentMonthRewards
    };
};

export const getContributorByInstall = (data, installId) => {
    const install = (data.production?.device_installs || []).find((item) => item.install_id === installId);
    if (!install?.contributor_id) {
        return null;
    }
    return data.contributors.find((item) => item.id === install.contributor_id) || null;
};

const getRewardBreakdownForCase = (data, caseId) => {
    const rewards = data.rewardLedger.filter((reward) => reward.caseId === caseId);
    return {
        rewards,
        heldAmountInr: rewards.filter((reward) => reward.status === 'held').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        paidAmountInr: rewards.filter((reward) => reward.status === 'paid').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0),
        reversedAmountInr: rewards.filter((reward) => reward.status === 'reversed').reduce((sum, reward) => sum + Number(reward.amountInr || 0), 0)
    };
};

export const buildCaseView = (data, caseRecord) => {
    if (!caseRecord) {
        return null;
    }

    const merchant = caseRecord.merchantMasterId ? data.merchantMaster.find((item) => item.id === caseRecord.merchantMasterId) || null : null;
    const contributor = caseRecord.primaryContributorId ? data.contributors.find((item) => item.id === caseRecord.primaryContributorId) || null : null;
    const rewardBreakdown = getRewardBreakdownForCase(data, caseRecord.id);

    return {
        ...caseRecord,
        merchant,
        contributor: buildContributorPublicView(contributor, data),
        rewardSummary: {
            heldAmountInr: rewardBreakdown.heldAmountInr,
            paidAmountInr: rewardBreakdown.paidAmountInr,
            reversedAmountInr: rewardBreakdown.reversedAmountInr
        },
        rewards: rewardBreakdown.rewards
    };
};
