import fs from 'node:fs/promises';
import path from 'node:path';
import express from 'express';

import { asyncRoute } from '../lib/asyncRoute.js';
import { verifyMediaGrant, normalizeMediaPath } from '../mediaGrant.js';
import { MEDIA_DIR, readPlatformData } from '../platformStore.js';
import { authorizeMediaObjectPg, isDirectPilotPg } from '../repositories/pilotPgRepository.js';
import { getObjectStorage } from '../storage/objectStorage.js';

const router = express.Router();

const includesAssetId = (report, assetIds) => (
    report?.frame_asset_ids?.some?.((id) => assetIds.has(id))
    || report?.audio_deconstruction?.stems?.some?.((entry) => assetIds.has(entry?.assetId || entry?.asset_id))
    || assetIds.has(report?.derived_audio_asset_id)
    || assetIds.has(report?.raw_video_asset_id)
);

const findAssetContext = (data, relativePath) => {
    const legacyAsset = (data.assets || []).find((entry) => normalizeMediaPath(entry.relativePath) === relativePath) || null;
    const productionAssets = (data.production?.assets || []).filter((entry) => normalizeMediaPath(entry.object_key) === relativePath);
    if (!legacyAsset && !productionAssets.length) return null;

    const assetIds = new Set(productionAssets.map((entry) => entry.id));
    const submissionIds = new Set(
        productionAssets
            .map((entry) => entry.metadata?.submission_id || entry.metadata?.submissionId)
            .filter(Boolean),
    );
    if (legacyAsset?.metadata?.submissionId || legacyAsset?.metadata?.submission_id) {
        submissionIds.add(legacyAsset.metadata.submissionId || legacyAsset.metadata.submission_id);
    }

    const productionSubmissions = (data.production?.submissions || []).filter((entry) => (
        submissionIds.has(entry.id)
        || assetIds.has(entry.raw_video_asset_id)
        || assetIds.has(entry.derived_audio_asset_id)
        || assetIds.has(entry.venue_photo_asset_id)
    ));
    productionSubmissions.forEach((entry) => submissionIds.add(entry.id));

    const productionReports = (data.production?.reports || []).filter((entry) => (
        submissionIds.has(entry.submission_id) || includesAssetId(entry, assetIds)
    ));
    const legacySubmissionIds = new Set([
        ...submissionIds,
        ...(data.submissions || [])
            .filter((entry) => entry.assetIds?.includes?.(legacyAsset?.id))
            .map((entry) => entry.id),
    ]);
    const legacySubmissions = (data.submissions || []).filter((entry) => legacySubmissionIds.has(entry.id));
    const legacyReports = (data.reports || []).filter((entry) => legacySubmissionIds.has(entry.submissionId));
    const casePackets = legacyAsset
        ? (data.casePackets || []).filter((entry) => entry.exportAssetId === legacyAsset.id)
        : [];

    return {
        legacyAsset,
        productionAssets,
        productionSubmissions,
        productionReports,
        legacySubmissions,
        legacyReports,
        casePackets,
    };
};

const authorizePortal = (data, context, subject) => {
    const user = (data.orgUsers || []).find((entry) => entry.id === subject);
    if (!user || user.status !== 'active') return { status: 401, allowed: false };
    if (user.isPlatformAdmin) return { status: 200, allowed: true };

    const allowed = context.productionReports.some((entry) => entry.rights_owner_org_id === user.orgId)
        || context.legacyReports.some((entry) => entry.rightsOwnerOrgId === user.orgId)
        || context.casePackets.some((entry) => entry.orgId === user.orgId);
    return { status: allowed ? 200 : 404, allowed };
};

const authorizeMobile = (data, context, subject) => {
    const user = (data.mobileUsers || []).find((entry) => entry.id === subject);
    if (!user || user.status !== 'active') return { status: 401, allowed: false };

    const allowed = context.productionSubmissions.some((entry) => entry.mobile_user_id === user.id)
        || context.legacySubmissions.some((entry) => entry.snitcherId === user.id || entry.mobileUserId === user.id);
    return { status: allowed ? 200 : 404, allowed };
};

router.get('/media/*', asyncRoute(async (req, res) => {
    const relativePath = normalizeMediaPath(req.params[0]);
    if (!relativePath || relativePath.split('/').includes('..')) {
        return res.status(404).json({ error: 'Media not found' });
    }

    const grant = verifyMediaGrant(req.query.grant, relativePath);
    if (!grant) {
        return res.status(401).json({ error: 'A valid media grant is required' });
    }

    if (isDirectPilotPg()) {
        const authorization = await authorizeMediaObjectPg({
            objectKey: relativePath,
            viewerType: grant.t,
            subjectId: grant.s,
        });
        if (!authorization.allowed) {
            return res.status(authorization.status).json({ error: authorization.status === 401 ? 'Account is unavailable' : 'Media not found' });
        }
        const materialized = await getObjectStorage().materialize(relativePath).catch(() => null);
        if (!materialized) return res.status(404).json({ error: 'Media not found' });
        res.set({
            'Cache-Control': 'private, no-store',
            'Referrer-Policy': 'no-referrer',
            'X-Content-Type-Options': 'nosniff',
            ...(authorization.asset.mime_type ? { 'Content-Type': authorization.asset.mime_type } : {}),
        });
        return res.sendFile(materialized.filePath, async (error) => {
            await materialized.cleanup().catch(() => {});
            if (error && !res.headersSent) res.status(error.statusCode || 500).end();
        });
    }

    const data = await readPlatformData();
    const context = findAssetContext(data, relativePath);
    if (!context) {
        return res.status(404).json({ error: 'Media not found' });
    }

    const authorization = grant.t === 'portal'
        ? authorizePortal(data, context, grant.s)
        : authorizeMobile(data, context, grant.s);
    if (!authorization.allowed) {
        return res.status(authorization.status).json({ error: authorization.status === 401 ? 'Account is unavailable' : 'Media not found' });
    }

    const mediaRoot = path.resolve(MEDIA_DIR);
    const absolutePath = path.resolve(mediaRoot, relativePath);
    if (!absolutePath.startsWith(`${mediaRoot}${path.sep}`)) {
        return res.status(404).json({ error: 'Media not found' });
    }
    const stats = await fs.stat(absolutePath).catch(() => null);
    if (!stats?.isFile()) {
        return res.status(404).json({ error: 'Media not found' });
    }

    res.set({
        'Cache-Control': 'private, no-store',
        'Referrer-Policy': 'no-referrer',
        'X-Content-Type-Options': 'nosniff',
    });
    return res.sendFile(absolutePath);
}));

export default router;
