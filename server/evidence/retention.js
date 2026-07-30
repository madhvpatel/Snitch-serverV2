export class EvidenceDeletionBlockedError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'EvidenceDeletionBlockedError';
        this.code = code;
    }
}

export const assertEvidenceDeletionAllowed = (asset, now = new Date()) => {
    if (!asset) throw new EvidenceDeletionBlockedError('asset_not_found', 'Evidence asset not found');
    if (asset.legal_hold_status === 'held') {
        throw new EvidenceDeletionBlockedError('legal_hold_active', 'Evidence asset is subject to a legal hold');
    }
    if (asset.deletion_status !== 'approved') {
        throw new EvidenceDeletionBlockedError('deletion_not_approved', 'Evidence deletion is not approved');
    }
    if (!asset.retention_until) {
        throw new EvidenceDeletionBlockedError('retention_not_defined', 'Evidence retention period is not defined');
    }
    if (new Date(asset.retention_until).getTime() > now.getTime()) {
        throw new EvidenceDeletionBlockedError('retention_not_expired', 'Evidence retention period has not expired');
    }
    return true;
};
