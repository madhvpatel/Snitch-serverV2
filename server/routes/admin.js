// Admin router — device-key visibility, CSV imports, rewards overview,
// pipeline v2 controls, rescore, health/dependencies, client-activity.
// Extracted from index.js (routes phase). Absolute paths, mounted via
// app.use(router) with no prefix.
import crypto from 'crypto';
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import { requireAuth, requirePlatformAdmin } from '../platformAuth.js';
import { listDemoUsers, mutatePlatformData, readPlatformData, stableHash } from '../platformStore.js';
import {
    isDirectPilotPg,
    mutatePilotData,
    readPilotData,
} from '../repositories/pilotPgRepository.js';
import { readCsvRecords } from '../platformCsv.js';
import { getCityTier, inferVenueType } from '../platformRewards.js';
import { upload } from '../lib/uploads.js';
import { buildHealthPayload } from '../lib/health.js';
import { ffmpegPath } from '../config.js';
import {
    makeResolution,
    RESOLUTION_OWNER,
    RESOLUTION_STATUS,
    recomputeCrmReadiness,
} from '../reportContract.js';
import { lookupMusicBrainzIsrc, queueAdvancedProcessing } from '../pipeline/index.js';
import {
    approveDeviceKeyRotation as prodApproveDeviceKeyRotation,
    findDeviceKeys as prodFindDeviceKeys,
    findSubmission as prodFindSubmission,
} from '../productionStore.js';
import { pipelineMode, getPipelineStatus, runReconcilerOnce } from '../jobQueue.js';
import { clientActivityLoggingEnabled, connectedClients } from '../middleware/clientActivity.js';
import { findOrCreateVenueFromRecord, buildRewardsOverview, rescoreStoredEvidence } from '../services/admin.js';
import { getAudioOperationalMetrics } from '../audio/providerTelemetry.js';

const router = express.Router();

const getImportPayload = (req) => req.file?.buffer || req.body.csv || '';

router.post('/api/admin/installs/:installId/keys/:keyId/approve', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    const approved = await mutatePilotData({ installId: req.params.installId }, (data) => prodApproveDeviceKeyRotation(data, {
        installId: req.params.installId,
        keyRowId: req.params.keyId,
        approvedBy: req.portalUser?.id || req.user?.id || 'platform_admin',
    }));

    if (!approved) {
        return res.status(404).json({ error: 'No matching pending key for this install' });
    }
    res.json({
        install_id: req.params.installId,
        device_key_id: approved.id,
        status: approved.status,
        activated_at: approved.activated_at,
    });
}));

// Key history for an install — admin visibility into enrollment/rotations.
router.get('/api/admin/installs/:installId/keys', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPilotData({ installId: req.params.installId });
    const keys = prodFindDeviceKeys(data, req.params.installId).map((row) => ({
        ...row,
        public_key: `${String(row.public_key || '').slice(0, 24)}…`,
    }));
    res.json({ install_id: req.params.installId, keys });
});

router.post('/api/admin/v2/backfill-isrc', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPilotData({ authorityAdmin: true, limit: 1000 });
    const reports = data.production?.reports || [];
    const targets = reports.filter((r) => !r.isrc && r.title && r.title !== 'Unknown Track');
    const results = [];

    for (const report of targets) {
        const mb = await lookupMusicBrainzIsrc(report.title, report.artist);
        if (!mb) {
            results.push({ id: report.id, title: report.title, result: 'not_found' });
            continue;
        }
        await mutatePilotData({ reportId: report.id }, (draft) => {
            const r = (draft.production?.reports || []).find((entry) => entry.id === report.id);
            if (!r) return;
            r.isrc = mb.isrc;
            r.musicbrainz_id = mb.mbid;
            r.matched_track_id = mb.mbid;
            r.matched_track_resolution = makeResolution({
                status: RESOLUTION_STATUS.RESOLVED,
                owner: RESOLUTION_OWNER.PIPELINE,
                reason: 'isrc_resolved_via_musicbrainz_backfill',
                resolved_at: new Date().toISOString(),
                value: mb.mbid,
                resolved_value: mb.isrc,
            });
            r.crm_readiness = recomputeCrmReadiness(r);
            r.updated_at = new Date().toISOString();
        });
        results.push({ id: report.id, title: report.title, isrc: mb.isrc, mbid: mb.mbid, result: 'resolved' });
    }

    res.json({ backfilled: results.filter((r) => r.result === 'resolved').length, total: targets.length, results });
});

router.post('/api/admin/catalog/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const inserted = await mutatePlatformData((data) => {
            const created = records.map((record) => ({
                id: crypto.randomUUID(),
                orgId: data.orgs.find((org) => org.slug === record.org_slug)?.id || null,
                title: record.title,
                artist: record.artist,
                isrc: record.isrc || null,
                externalIds: record.external_ids ? [record.external_ids] : [],
                activeFrom: record.active_from || new Date().toISOString().slice(0, 10),
                activeTo: record.active_to || null,
                createdAt: new Date().toISOString()
            })).filter((record) => record.orgId && record.title && record.artist);
            data.catalogTracks.push(...created);
            return created.length;
        });

        res.json({ imported: inserted });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/rights/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const updated = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.slug);
                if (!org) {
                    continue;
                }
                org.type = record.type || org.type;
                org.name = record.name || org.name;
                org.portalSettings = {
                    ...org.portalSettings,
                    proCode: record.pro_code || org.portalSettings?.proCode || null
                };
                count += 1;
            }
            return count;
        });

        res.json({ imported: updated });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/venue-coverage/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.org_slug);
                if (!org) {
                    continue;
                }

                let venue = data.venues.find((item) => item.placeProviderId === record.place_provider_id);
                if (!venue && record.venue_name) {
                    venue = {
                        id: crypto.randomUUID(),
                        placeProviderId: record.place_provider_id || null,
                        fallbackKey: record.venue_name ? stableHash(record.venue_name.toLowerCase()) : null,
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

                if (!venue) {
                    continue;
                }

                data.venueCoverage.push({
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    orgId: org.id,
                    coverageType: record.coverage_type || 'performance',
                    validFrom: record.valid_from || new Date().toISOString().slice(0, 10),
                    validTo: record.valid_to || null,
                    source: 'admin-import',
                    createdAt: new Date().toISOString()
                });
                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/merchant-master/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const venue = findOrCreateVenueFromRecord(data, record);
                if (!venue) {
                    continue;
                }

                const existing = data.merchantMaster.find((merchant) => merchant.venueId === venue.id)
                    || (record.gstin ? data.merchantMaster.find((merchant) => merchant.gstin === record.gstin) : null);

                const next = existing || {
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    placeProviderId: venue.placeProviderId || null,
                    createdAt: new Date().toISOString()
                };

                next.venueId = venue.id;
                next.placeProviderId = record.place_provider_id || venue.placeProviderId || null;
                next.venueName = record.venue_name || venue.name;
                next.address = record.address || venue.address || '';
                next.city = record.city || venue.city || null;
                next.legalEntityName = record.legal_entity_name || next.legalEntityName || null;
                next.gstin = record.gstin || next.gstin || null;
                next.cityTier = record.city_tier || next.cityTier || getCityTier(next.city || '');
                next.venueType = record.venue_type || next.venueType || inferVenueType(next);
                next.hotelStarClass = record.hotel_star_class ? Number(record.hotel_star_class) : next.hotelStarClass || null;
                next.outletCount = record.outlet_count ? Number(record.outlet_count) : next.outletCount || 1;
                next.eventCapability = record.event_capability || next.eventCapability || 'standard';
                next.rightsLayersApplicable = record.rights_layers
                    ? record.rights_layers.split('|').map((value) => value.trim()).filter(Boolean)
                    : next.rightsLayersApplicable || ['label', 'collective'];
                next.updatedAt = new Date().toISOString();

                if (!existing) {
                    data.merchantMaster.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/license-status/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = data.orgs.find((item) => item.slug === record.org_slug);
                const venue = findOrCreateVenueFromRecord(data, record);
                if (!org || !venue) {
                    continue;
                }

                const existing = data.licenseStatus.find((entry) => (
                    entry.venueId === venue.id
                    && entry.orgId === org.id
                    && (record.rights_layer ? entry.rightsLayer === record.rights_layer : true)
                ));

                const next = existing || {
                    id: crypto.randomUUID(),
                    venueId: venue.id,
                    orgId: org.id,
                    createdAt: new Date().toISOString()
                };

                next.venueId = venue.id;
                next.orgId = org.id;
                next.rightsLayer = record.rights_layer || next.rightsLayer || org.type;
                next.status = record.status || next.status || 'unknown';
                next.evidenceSource = record.evidence_source || next.evidenceSource || 'admin-import';
                next.validFrom = record.valid_from || next.validFrom || null;
                next.validTo = record.valid_to || next.validTo || null;
                next.lastVerifiedAt = record.last_verified_at || new Date().toISOString();
                next.updatedAt = new Date().toISOString();

                if (!existing) {
                    data.licenseStatus.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/tariffs/import', requireAuth, requirePlatformAdmin, upload.single('file'), async (req, res) => {
    try {
        const records = readCsvRecords(getImportPayload(req));
        const imported = await mutatePlatformData((data) => {
            let count = 0;
            for (const record of records) {
                const org = record.org_slug ? data.orgs.find((item) => item.slug === record.org_slug) || null : null;
                const existing = data.tariffTable.find((entry) => (
                    entry.id === record.id
                    || (
                        entry.orgId === (org?.id || entry.orgId)
                        && entry.rightsLayer === (record.rights_layer || entry.rightsLayer)
                        && entry.venueType === (record.venue_type || entry.venueType)
                        && entry.cityTier === (record.city_tier || entry.cityTier)
                        && entry.basis === (record.basis || entry.basis)
                    )
                ));

                const next = existing || {
                    id: record.id || crypto.randomUUID(),
                    createdAt: new Date().toISOString()
                };

                next.orgId = org?.id || next.orgId || null;
                next.rightsLayer = record.rights_layer || next.rightsLayer || 'collective';
                next.venueType = record.venue_type || next.venueType || 'restaurant_bar_lounge';
                next.cityTier = record.city_tier || next.cityTier || 'tier_1';
                next.basis = record.basis || next.basis || 'annual';
                next.minimumFeeInr = record.minimum_fee_inr ? Number(record.minimum_fee_inr) : Number(next.minimumFeeInr || 0);
                next.sourceUrl = record.source_url || next.sourceUrl || null;
                next.effectiveFrom = record.effective_from || next.effectiveFrom || new Date().toISOString().slice(0, 10);
                next.effectiveTo = record.effective_to || next.effectiveTo || null;
                next.notes = record.notes || next.notes || '';

                if (!existing) {
                    data.tariffTable.push(next);
                }

                count += 1;
            }
            return count;
        });

        res.json({ imported });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.get('/api/admin/abuse-queue', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    const abuseInstalls = (data.production?.device_installs || [])
        .filter((install) => (install.abuse_score || 0) >= 25)
        .sort((left, right) => (right.abuse_score || 0) - (left.abuse_score || 0));
    const rejectedSubmissions = (data.production?.submissions || []).filter((submission) => submission.status === 'rejected_abuse');

    res.json({
        installs: abuseInstalls,
        rejectedSubmissions
    });
});

router.get('/api/admin/rewards/overview', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    res.json(buildRewardsOverview(data));
});

// Phase 2 trigger: run the deferred advanced pass (Demucs + full forensic
// analysis) on a v2 submission. Enriches the existing Phase 1 quick-ID report in
// place — does NOT delete it, so the song stays even if the heavy pass re-IDs.
// Safe to re-run (re-enriches). Demucs backend is chosen by DEMUCS_BACKEND.
router.post('/api/admin/v2/submissions/:id/process-advanced', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const submissionId = req.params.id;
        const data = await readPilotData({ submissionId });
        const sub = prodFindSubmission(data, submissionId);
        if (!sub) throw new Error(`Production submission not found: ${submissionId}`);
        await queueAdvancedProcessing(submissionId, { forceNewVersion: true });
        res.json({ queued: true, submission_id: submissionId, demucs_backend: process.env.DEMUCS_BACKEND || 'local' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Batch Phase 2: manual, authorized escalation for unresolved submissions.
// Successfully identified submissions are excluded unless an admin explicitly
// supplies a status filter for a reviewed experiment.
router.post('/api/admin/v2/process-advanced/batch', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const wanted = req.query.status
            ? new Set(String(req.query.status).split(','))
            : new Set(['needs_advanced']);
        const data = await readPilotData({ submissionStatuses: [...wanted], limit: 500 });
        const pending = (data.production?.submissions || []).filter((s) => wanted.has(s.status));
        await Promise.all(pending.map((s) => queueAdvancedProcessing(s.id, { forceNewVersion: true })));
        res.json({ queued: pending.length, references: pending.map((s) => s.reference), demucs_backend: process.env.DEMUCS_BACKEND || 'local' });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Pipeline visibility: queue depths, DLQ retention counts, reconciler stats.
// In queue mode the DLQ queues holding jobs = submissions that exhausted
// retries and need a human look (the submission row also carries status
// 'failed' + processingError from the last attempt).
router.get('/api/admin/v2/pipeline', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    res.json(await getPipelineStatus());
}));

router.get('/api/admin/v2/audio/metrics', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    if (!isDirectPilotPg()) {
        return res.status(409).json({
            error: 'Audio operational metrics require the direct PostgreSQL pilot store',
        });
    }
    const submissionIds = String(req.query.submission_id || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean)
        .slice(0, 100);
    res.set('Cache-Control', 'no-store');
    res.json(await getAudioOperationalMetrics({ submissionIds }));
}));

// Manual reconciler sweep — same logic the worker runs on its interval.
// Useful right after an incident instead of waiting for the next tick.
router.post('/api/admin/v2/pipeline/reconcile', requireAuth, requirePlatformAdmin, asyncRoute(async (req, res) => {
    if (pipelineMode() !== 'queue') {
        return res.status(409).json({ error: 'Reconciler requires PIPELINE_MODE=queue (inline mode recovery is the process-advanced batch endpoint)' });
    }
    res.json(await runReconcilerOnce());
}));

// Fleet-wide adoption audit for the GPS-track-signing / venue-commitment
// hardening: counts derived directly from what each finalize call actually
// verified (see /api/mobile/v2/capture/submissions/:id/finalize), not
// inferred from client version or indirect signals. `*_supported` = the
// client build sent the key at all; the bare flag = it sent a real,
// verified value for that capture.
router.get('/api/admin/v2/hardening-summary', requireAuth, requirePlatformAdmin, async (req, res) => {
    const data = await readPlatformData();
    const finalized = (data.production?.submissions || []).filter((s) => s.has_valid_signature);

    const countWhere = (pred) => finalized.filter(pred).length;

    res.json({
        total_finalized_submissions: finalized.length,
        gps_track_signed: {
            client_supported: countWhere((s) => s.gps_track_signed_supported),
            verified: countWhere((s) => s.gps_track_signed),
        },
        venue_committed: {
            client_supported: countWhere((s) => s.venue_committed_supported),
            verified: countWhere((s) => s.venue_committed),
        },
        by_submission: finalized
            .map((s) => ({
                submission_id: s.id,
                reference: s.reference,
                install_id: s.install_id,
                created_at: s.created_at,
                gps_track_signed_supported: Boolean(s.gps_track_signed_supported),
                gps_track_signed: Boolean(s.gps_track_signed),
                venue_committed_supported: Boolean(s.venue_committed_supported),
                venue_committed: Boolean(s.venue_committed),
            }))
            .sort((a, b) => new Date(b.created_at) - new Date(a.created_at)),
    });
});

// Back-compat alias: /reprocess now means "run advanced processing in place".
router.post('/api/admin/v2/submissions/:id/reprocess', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const submissionId = req.params.id;
        const data = await readPilotData({ submissionId });
        if (!prodFindSubmission(data, submissionId)) throw new Error(`Production submission not found: ${submissionId}`);
        await queueAdvancedProcessing(submissionId, { forceNewVersion: true });
        res.json({ queued: true, submission_id: submissionId });
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

router.post('/api/admin/reports/:id/rescore', requireAuth, requirePlatformAdmin, async (req, res) => {
    try {
        const summary = await rescoreStoredEvidence({
            reportIdentifiers: [req.params.id],
            refreshVisualAnalysis: req.body?.refreshVisualAnalysis !== false,
            useGemini: req.body?.useGemini !== false,
        });

        res.json(summary);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

/**
 * @swagger
 * /api/admin/health/dependencies:
 *   get:
 *     summary: Retrieve health dependencies
 *     description: Returns the status of required services like ACRCloud, Foursquare, Gemini, etc.
 *     tags:
 *       - Admin
 *     responses:
 *       200:
 *         description: OK
 */
router.get('/api/admin/health/dependencies', requireAuth, requirePlatformAdmin, async (req, res) => {
    res.json({
        ...(await buildHealthPayload({ ffmpegPath })),
        demoAccounts: process.env.NODE_ENV === 'production' ? [] : await listDemoUsers()
    });
});

router.get('/api/admin/client-activity', requireAuth, requirePlatformAdmin, (req, res) => {
    const clients = Array.from(connectedClients.values())
        .sort((a, b) => new Date(b.lastSeenAt).getTime() - new Date(a.lastSeenAt).getTime())
        .map((client) => ({
            ...client,
            routes: Object.entries(client.routes || {})
                .sort((a, b) => b[1] - a[1])
                .reduce((summary, [routeFamily, count]) => {
                    summary[routeFamily] = count;
                    return summary;
                }, {}),
        }));

    res.json({
        generatedAt: new Date().toISOString(),
        loggingEnabled: clientActivityLoggingEnabled,
        logFile: clientActivityLoggingEnabled ? 'client-activity.log' : null,
        clientCount: clients.length,
        clients,
    });
});

export default router;
