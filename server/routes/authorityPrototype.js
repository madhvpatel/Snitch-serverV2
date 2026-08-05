// AuthorityPrototype router — CRM-facing authority/legal case list, stage
// transitions, Phase-2 (re)processing trigger, and FK resolve-field.
// Extracted from index.js (routes phase). Absolute paths, mounted via
// app.use(router) with no prefix.
import crypto from 'crypto';
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import { canAccessOrg, PORTAL_PERMISSION, requireAuth, requirePermission } from '../platformAuth.js';
import {
    isDirectPilotPg,
    loadEvidenceExportBundlePg,
    mutatePilotData,
    readPilotData,
    recordEvidenceExportPg,
    recordEvidenceLegalHoldPg,
} from '../repositories/pilotPgRepository.js';
import {
    makeResolution,
    RESOLUTION_OWNER,
    RESOLUTION_STATUS,
    recomputeCrmReadiness,
    deriveResolutionsFromFks,
} from '../reportContract.js';
import { stageToLabel, labelToStage, makeCaseEvent, CASE_EVENT_TYPE, ACTOR_TYPE } from '../schema.js';
import { queueAdvancedProcessing, AUTO_ADVANCED } from '../pipeline/index.js';
import {
    isPrototypeCaseStage,
    getPrototypeCaseRecordByIdentifier,
    getPrimaryReportForCaseRecord,
    derivePrototypeStageFromCase,
    buildPrototypeDefaultAuditTrail,
    PROTOTYPE_STAGE_TRANSITIONS,
} from '../services/authorityPrototypeCase.js';
import {
    buildAuthorityPrototypeCases,
    buildProductionAuthorityCase,
    PROD_STATUS_TO_STAGE,
    STAGE_TO_PROD_STATUS,
} from '../services/authorityPrototypeView.js';
import { appendCustodyEvent, CUSTODY_EVENT, recordReportVersion } from '../evidence/custody.js';
import { buildReportAssertionProvenance } from '../evidence/provenance.js';
import {
    evaluateReportRightsPg,
    loadRightsCaseSummariesPg,
    recordRightsAnalystDecisionPg,
} from '../rights/resolutionRepository.js';
import {
    buildEvidenceManifest,
    createEvidenceExportSigner,
    protectEvidenceManifest,
} from '../evidence/manifest.js';
import {
    exportAudioSourceReviewsPg,
    recordAudioSourceReviewPg,
} from '../audio/sourceReviews.js';
import { applyAnalystIdentityCandidateSelection } from '../audio/contracts.js';

const router = express.Router();

const recordOrgId = (record) => (
    record?.rights_owner_org_id
    || record?.rightsOwnerOrgId
    || record?.org_id
    || record?.orgId
    || record?.contract?.rights_owner_org_id
    || null
);

const scopeAuthorityData = (data, portalUser) => {
    if (portalUser.isPlatformAdmin) return data;

    const visibleReports = (data.reports || []).filter((entry) => canAccessOrg(portalUser, recordOrgId(entry)));
    const visibleReportIds = new Set(visibleReports.map((entry) => entry.id));
    const visibleCases = (data.cases || []).filter((entry) => canAccessOrg(portalUser, recordOrgId(entry)));
    const visibleCaseIds = new Set(visibleCases.map((entry) => entry.id));
    const visibleCaseLedger = (data.caseLedger || []).filter((entry) => (
        canAccessOrg(portalUser, recordOrgId(entry))
        || visibleReportIds.has(entry.primaryReportId)
        || entry.reportIds?.some?.((id) => visibleReportIds.has(id))
    ));

    return {
        ...data,
        production: {
            ...(data.production || {}),
            reports: (data.production?.reports || []).filter((entry) => canAccessOrg(portalUser, recordOrgId(entry))),
        },
        reports: visibleReports,
        cases: visibleCases,
        caseLedger: visibleCaseLedger,
        caseEvents: (data.caseEvents || []).filter((entry) => visibleCaseIds.has(entry.caseId)),
        prototypeCases: (data.prototypeCases || []).filter((entry) => canAccessOrg(portalUser, recordOrgId(entry))),
    };
};

const productionOnlyAuthorityData = (data) => isDirectPilotPg() ? {
    ...data,
    reports: [], cases: [], caseLedger: [], caseEvents: [], prototypeCases: [],
} : data;

const serverActor = (req) => req.portalUser?.displayName || req.portalUser?.email || req.portalUser?.id || 'Authenticated user';

const assertOrgAccess = (req, record) => {
    if (!record || !canAccessOrg(req.portalUser, recordOrgId(record))) {
        const error = new Error('Case not found');
        error.status = 404;
        throw error;
    }
};

router.get(
    '/api/authority-prototype/cases',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_READ),
    asyncRoute(async (req, res) => {
    const data = await readPilotData({
        authorityAdmin: req.portalUser.isPlatformAdmin,
        authorityOrgId: req.portalUser.orgId,
    });
    const scopedData = productionOnlyAuthorityData(scopeAuthorityData(data, req.portalUser));

    let cases = buildAuthorityPrototypeCases(req, scopedData);
    if (isDirectPilotPg() && cases.length) {
        const summaries = await loadRightsCaseSummariesPg({ reportIds: cases.map((entry) => entry.id) });
        cases = cases.map((entry) => ({
            ...entry,
            contract: {
                ...(entry.contract || {}),
                music_rights: summaries[entry.id] || entry.contract?.music_rights || null,
            },
        }));
    }
    res.json({
        cases,
        generatedAt: new Date().toISOString(),
    });
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/audio-candidate-selection',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({
                error: 'Audio candidate selection requires the direct PostgreSQL pilot store',
            });
        }
        const actorId = req.portalUser.id || req.portalUser.sub;
        const requestId = req.headers['idempotency-key']
            || req.headers['x-request-id']
            || req.id
            || null;
        const result = await mutatePilotData({ reportId: req.params.id }, async (data, client) => {
            const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id);
            if (!report) throw Object.assign(new Error('Case not found'), { status: 404 });
            assertOrgAccess(req, report);
            if (client && requestId) {
                const replay = await client.query(
                    `SELECT 1 FROM analyst_actions
                     WHERE report_id = $1 AND action_type = 'audio_candidate_selected' AND request_id = $2
                     LIMIT 1`,
                    [report.id, requestId],
                );
                if (replay.rows[0]) {
                    const selectedCandidate = (report.audio_identity_candidates || [])
                        .find((candidate) => candidate.id === report.selected_audio_candidate_id);
                    return { report, selectedCandidate };
                }
            }
            const previousCandidateId = report.selected_audio_candidate_id || null;
            const selection = applyAnalystIdentityCandidateSelection(report, {
                candidateId: req.body?.candidate_id || req.body?.candidateId,
                reason: req.body?.reason,
                actorId,
            });
            const selectedCandidate = selection.selectedCandidate;
            delete selection.selectedCandidate;
            Object.assign(report, selection, {
                matched_track_id: report.matched_track_id || null,
                matched_track_resolution: report.matched_track_id
                    ? report.matched_track_resolution
                    : makeResolution({
                        owner: RESOLUTION_OWNER.PIPELINE,
                        status: RESOLUTION_STATUS.UNRESOLVED,
                        reason: 'analyst_selected_provider_candidate_requires_catalog_resolution',
                    }),
            });
            report.assertion_provenance = buildReportAssertionProvenance(
                report,
                report.assertion_provenance,
                { submission: data.production?.submissions?.find((entry) => entry.id === report.submission_id) || null },
            );
            if (client) {
                await client.query(
                    `INSERT INTO analyst_actions
                     (report_id, submission_id, org_id, actor_id, actor_role, action_type,
                      previous_value, next_value, request_id)
                     VALUES ($1,$2,$3,$4,$5,'audio_candidate_selected',$6::jsonb,$7::jsonb,$8)`,
                    [
                        report.id,
                        report.submission_id,
                        req.portalUser.orgId || null,
                        actorId,
                        req.portalUser.role || null,
                        JSON.stringify({ selected_audio_candidate_id: previousCandidateId }),
                        JSON.stringify({
                            selected_audio_candidate_id: report.selected_audio_candidate_id,
                            reason: String(req.body?.reason || '').trim(),
                            legal_semantics: 'identity_candidate_only',
                        }),
                        requestId,
                    ],
                );
                const version = await recordReportVersion(client, {
                    report,
                    submissionId: report.submission_id,
                    assertionProvenance: report.assertion_provenance,
                    reason: 'analyst_audio_candidate_selected',
                });
                report.report_evidence_hash = version.report_sha256;
                report.report_evidence_version = version.version_no;
                await appendCustodyEvent(client, {
                    submissionId: report.submission_id,
                    eventType: CUSTODY_EVENT.REPORT_VERSIONED,
                    actorType: 'authority_user',
                    actorId,
                    orgId: req.portalUser.orgId || null,
                    requestId,
                    purpose: 'analyst_review',
                    objectType: 'report',
                    objectId: report.id,
                    objectSha256: version.report_sha256,
                    idempotencyKey: requestId ? `${report.submission_id}:audio-candidate:${requestId}` : null,
                    payload: {
                        version_no: version.version_no,
                        previous_candidate_id: previousCandidateId,
                        selected_candidate_id: report.selected_audio_candidate_id,
                    },
                });
                await client.query(
                    `UPDATE audio_provider_attempts
                     SET selected = id = ANY($2::uuid[]),
                         metadata = CASE
                             WHEN id = ANY($2::uuid[]) THEN metadata || $3::jsonb
                             ELSE metadata
                         END,
                         updated_at = now()
                     WHERE report_id = $1`,
                    [
                        report.id,
                        selectedCandidate.providerAttemptIds || [],
                        JSON.stringify({
                            selected_candidate_id: selectedCandidate.id,
                            selection_reason: 'selected_by_authorized_analyst',
                        }),
                    ],
                );
            }
            return { report, selectedCandidate };
        }).catch((error) => ({ error }));
        if (result.error) {
            return res.status(result.error.status || 400).json({ error: result.error.message });
        }
        res.json({
            ok: true,
            report_id: result.report.id,
            selected_candidate_id: result.report.selected_audio_candidate_id,
            conflict_requires_review: result.report.audio_candidate_conflict,
            semantics: 'identity_candidate_only',
        });
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/stage',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_STAGE),
    asyncRoute(async (req, res) => {
    const nextStage = req.body?.stage;
    const actorRole = serverActor(req);
    const details = String(req.body?.note || '').trim();

    if (!isPrototypeCaseStage(nextStage)) {
        return res.status(400).json({ error: 'Invalid prototype case stage' });
    }

    const result = await mutatePilotData({ reportId: req.params.id }, async (data, client) => {
        // Production-first: if the id is a production report, persist the analyst
        // stage there. We store the exact CaseStage label (analyst_stage) for a
        // lossless round-trip plus the coarse analyst_status for the contract.
        // Stage changes do not touch FK resolutions, so no crm_readiness recompute
        // is needed here (FK resolution is a separate action).
        const prodReport = (data.production?.reports || []).find((entry) => entry.id === req.params.id);
        if (prodReport) {
            assertOrgAccess(req, prodReport);
            const currentStage = prodReport.analyst_stage
                || PROD_STATUS_TO_STAGE[prodReport.analyst_status || 'unreviewed']
                || 'New';
            if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
            }
            if (['Ready For Legal', 'Recovery In Progress'].includes(nextStage)
                && prodReport.rights_actionability?.operations_actionable !== true) {
                const error = new Error('Rights and licence readiness blocks this stage transition');
                error.status = 409;
                error.code = 'rights_actionability_blocked';
                error.blockingReasonCodes = prodReport.rights_actionability?.blocking_reason_codes || [
                    'authoritative_rights_source_unavailable',
                    'licence_not_assessed',
                ];
                throw error;
            }
            if (currentStage !== nextStage) {
                const now = new Date().toISOString();
                const previous = { analyst_stage: currentStage, analyst_status: prodReport.analyst_status || 'unreviewed' };
                prodReport.analyst_stage = nextStage;
                prodReport.analyst_status = STAGE_TO_PROD_STATUS[nextStage] || prodReport.analyst_status || 'unreviewed';
                prodReport.updated_at = now;
                if (details) prodReport.analyst_note = details;
                if (!Array.isArray(prodReport.analyst_audit)) prodReport.analyst_audit = [];
                prodReport.analyst_audit.push({
                    id: crypto.randomUUID(),
                    timestamp: now,
                    action: 'Stage Updated',
                    actor: actorRole,
                    previousStage: currentStage,
                    newStage: nextStage,
                    details: details || null,
                });
                if (client) {
                    await client.query(
                        `INSERT INTO analyst_actions
                         (report_id, submission_id, org_id, actor_id, actor_role, action_type, previous_value, next_value, request_id)
                         VALUES ($1,$2,$3,$4,$5,'stage_changed',$6::jsonb,$7::jsonb,$8)`,
                        [prodReport.id, prodReport.submission_id, req.portalUser.orgId || null,
                            req.portalUser.id || req.portalUser.sub, req.portalUser.role || null,
                            JSON.stringify(previous), JSON.stringify({ analyst_stage: nextStage, analyst_status: prodReport.analyst_status }),
                            req.id || req.headers['x-request-id'] || null],
                    );
                    prodReport.assertion_provenance = buildReportAssertionProvenance(
                        prodReport,
                        prodReport.assertion_provenance,
                        { submission: data.production?.submissions?.find((entry) => entry.id === prodReport.submission_id) || null },
                    );
                    const version = await recordReportVersion(client, {
                        report: prodReport,
                        submissionId: prodReport.submission_id,
                        assertionProvenance: prodReport.assertion_provenance,
                        reason: 'analyst_stage_changed',
                    });
                    prodReport.report_evidence_hash = version.report_sha256;
                    prodReport.report_evidence_version = version.version_no;
                    await appendCustodyEvent(client, {
                        submissionId: prodReport.submission_id,
                        eventType: CUSTODY_EVENT.REPORT_VERSIONED,
                        actorType: 'authority_user',
                        actorId: req.portalUser.id || req.portalUser.sub,
                        orgId: req.portalUser.orgId || null,
                        requestId: req.id || req.headers['x-request-id'] || null,
                        purpose: 'analyst_review',
                        objectType: 'report',
                        objectId: prodReport.id,
                        objectSha256: version.report_sha256,
                        idempotencyKey: req.id ? `${prodReport.submission_id}:stage:${req.id}` : null,
                        payload: { version_no: version.version_no, previous_stage: currentStage, next_stage: nextStage },
                    });
                }
            }
            return { production: true, id: prodReport.id };
        }

        if (isDirectPilotPg()) throw new Error('Case not found');

        // Canonical path: stage lives on cases.stage (enum). The frontend speaks
        // CRM labels; we validate the transition in label space (existing graph)
        // then persist the enum + append a caseEvent. This is the authoritative
        // write once cases are populated -- no split-brain with the read path.
        const canonicalCase = (data.cases || []).find((entry) => entry.id === req.params.id || entry.reference === req.params.id);
        if (canonicalCase) {
            assertOrgAccess(req, canonicalCase);
            const currentLabel = stageToLabel(canonicalCase.stage);
            if (currentLabel !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentLabel]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentLabel} -> ${nextStage}`);
            }
            if (currentLabel !== nextStage) {
                const now = new Date().toISOString();
                const fromStage = canonicalCase.stage;
                canonicalCase.stage = labelToStage(nextStage);
                canonicalCase.updatedAt = now;
                if (details) canonicalCase.notes = details;
                if (!Array.isArray(data.caseEvents)) data.caseEvents = [];
                data.caseEvents.push(makeCaseEvent({
                    caseId: canonicalCase.id,
                    eventType: CASE_EVENT_TYPE.STAGE_CHANGE,
                    fromStage,
                    toStage: canonicalCase.stage,
                    actorType: ACTOR_TYPE.STAFF,
                    actorId: actorRole,
                    payload: { note: details || null, fromLabel: currentLabel, toLabel: nextStage },
                }));
            }
            return { canonical: true, id: canonicalCase.id };
        }

        const importedCase = (data.prototypeCases || []).find((entry) => entry.id === req.params.id);
        if (importedCase) {
            assertOrgAccess(req, importedCase);
            const currentStage = importedCase.stage || 'New';
            if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
            }

            const now = new Date().toISOString();
            const auditTrail = Array.isArray(importedCase.auditTrail) ? importedCase.auditTrail : [];
            if (!auditTrail.length) {
                auditTrail.push({
                    id: `AUD-INIT-${importedCase.id}`,
                    timestamp: importedCase.timestamp || importedCase.createdAt || now,
                    action: 'Case Created',
                    actor: 'System',
                    newStage: currentStage,
                    details: 'Imported from the latest prototype case export.',
                });
            }

            if (currentStage !== nextStage) {
                importedCase.stage = nextStage;
                importedCase.isNew = nextStage === 'New';
                importedCase.updatedAt = now;
                if (details) {
                    importedCase.notes = details;
                }
                auditTrail.push({
                    id: crypto.randomUUID(),
                    timestamp: now,
                    action: 'Stage Updated',
                    actor: actorRole,
                    previousStage: currentStage,
                    newStage: nextStage,
                    details: details || 'No additional notes provided.',
                });
            }
            importedCase.auditTrail = auditTrail;
            return { imported: true, id: importedCase.id };
        }

        const caseRecord = getPrototypeCaseRecordByIdentifier(data, req.params.id);
        const primaryReport = getPrimaryReportForCaseRecord(data, caseRecord);
        if (!caseRecord || !primaryReport) {
            throw new Error('Case not found');
        }
        assertOrgAccess(req, primaryReport);

        const currentStage = derivePrototypeStageFromCase({ caseRecord, primaryReport });
        if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
            throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
        }

        if (!Array.isArray(caseRecord.authorityAuditTrail) || !caseRecord.authorityAuditTrail.length) {
            caseRecord.authorityAuditTrail = buildPrototypeDefaultAuditTrail({
                caseRecord,
                primaryReport,
                stage: currentStage,
            });
        }

        if (currentStage !== nextStage) {
            const now = new Date().toISOString();
            caseRecord.authorityStage = nextStage;
            caseRecord.authorityStageUpdatedAt = now;
            caseRecord.updatedAt = now;
            if (details) {
                caseRecord.authorityNotes = details;
            }
            caseRecord.authorityAuditTrail.push({
                id: crypto.randomUUID(),
                timestamp: now,
                action: 'Stage Updated',
                actor: actorRole,
                previousStage: currentStage,
                newStage: nextStage,
                details: details || 'No additional notes provided.',
            });
        }

        return caseRecord;
    }).catch((error) => ({ error }));

    if (result.error) {
        return res.status(result.error.status || 400).json({
            error: result.error.message,
            code: result.error.code,
            blockingReasonCodes: result.error.blockingReasonCodes,
        });
    }

    const data = await readPilotData({ reportId: req.params.id });
    const scopedData = productionOnlyAuthorityData(scopeAuthorityData(data, req.portalUser));
    const updatedCase = buildAuthorityPrototypeCases(req, scopedData).find((entry) => entry.id === req.params.id) || null;
    res.json({
        ok: true,
        case: updatedCase,
    });
    }),
);

// CRM-reachable Phase 2 trigger. The case id IS the production report id; we
// resolve its submission_id and queue
// the same advanced pass the admin endpoints use. Idempotent/re-runnable: a
// repeat call re-enriches in place (processing_stage stays 'full'). /re-evaluate
// is an alias matching the old CRM call name.
const triggerAuthorityPrototypeAdvanced = async (req, res) => {
    const data = await readPilotData({ reportId: req.params.id });
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report?.submission_id) {
        return res.status(404).json({ error: 'Case not found or has no submission to process' });
    }
    if (!canAccessOrg(req.portalUser, recordOrgId(report))) {
        return res.status(404).json({ error: 'Case not found or has no submission to process' });
    }
    await queueAdvancedProcessing(report.submission_id, { forceNewVersion: true });
    res.json({
        queued: true,
        submission_id: report.submission_id,
        auto_advanced: AUTO_ADVANCED,
        demucs_backend: process.env.DEMUCS_BACKEND || 'local',
    });
};
router.post('/api/authority-prototype/cases/:id/process-advanced', requireAuth, requirePermission(PORTAL_PERMISSION.AUTHORITY_PROCESS), asyncRoute(triggerAuthorityPrototypeAdvanced));
router.post('/api/authority-prototype/cases/:id/re-evaluate', requireAuth, requirePermission(PORTAL_PERMISSION.AUTHORITY_PROCESS), asyncRoute(triggerAuthorityPrototypeAdvanced));

router.get(
    '/api/authority-prototype/cases/:id/analysis-status',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_READ),
    asyncRoute(async (req, res) => {
        const data = await readPilotData({ reportId: req.params.id });
        const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
        if (!report?.submission_id || !canAccessOrg(req.portalUser, recordOrgId(report))) {
            return res.status(404).json({ error: 'Case not found or has no submission to process' });
        }

        const jobs = (data.production?.processing_jobs || [])
            .filter((entry) => entry.submission_id === report.submission_id && entry.job_type === 'full_pipeline')
            .sort((left, right) => (
                Number(right.stage_version || 0) - Number(left.stage_version || 0)
                || Date.parse(right.created_at || 0) - Date.parse(left.created_at || 0)
            ));
        const latest = jobs[0] || null;
        const responsePayload = latest?.response_payload || null;
        const status = !latest
            ? 'not_started'
            : latest.status === 'done' && responsePayload?.skipped
                ? 'skipped'
                : latest.status;

        res.set('Cache-Control', 'no-store');
        res.json({
            case_id: report.id,
            submission_id: report.submission_id,
            processing_stage: report.processing_stage || null,
            status,
            job: latest ? {
                id: latest.id,
                stage_version: Number(latest.stage_version || 0),
                status: latest.status,
                attempt_count: Number(latest.attempt_count || 0),
                queued_at: latest.created_at || null,
                started_at: latest.started_at || null,
                heartbeat_at: latest.heartbeat_at || null,
                finished_at: latest.finished_at || null,
                skipped: responsePayload?.skipped === true,
                skip_reason: responsePayload?.skip_reason || null,
                error_code: latest.error_code || null,
                error_message: latest.error_message || null,
            } : null,
        });
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/source-review-v2',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({
                error: 'Audio source review v2 requires the direct PostgreSQL pilot store',
                code: 'audio_source_review_unavailable',
            });
        }
        const data = await readPilotData({ reportId: req.params.id });
        const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
        if (!report || !canAccessOrg(req.portalUser, recordOrgId(report))) {
            return res.status(404).json({ error: 'Case not found' });
        }
        const review = await recordAudioSourceReviewPg({
            reportId: report.id,
            reviewerId: req.portalUser.id || req.portalUser.sub,
            reviewerOrgId: req.portalUser.orgId || null,
            requestId: req.get('X-Request-Id') || null,
            idempotencyKey: req.get('Idempotency-Key') || null,
            input: req.body,
        });
        res.status(201).json({
            ok: true,
            review,
            semantics: 'human_label_not_rights_decision',
        });
    }),
);

router.get(
    '/api/authority-prototype/audio/source-reviews/export',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({
                error: 'Audio source review v2 requires the direct PostgreSQL pilot store',
                code: 'audio_source_review_unavailable',
            });
        }
        res.set('Cache-Control', 'no-store');
        res.json(await exportAudioSourceReviewsPg({
            reviewerOrgId: req.portalUser.orgId || null,
            platformAdmin: Boolean(req.portalUser.isPlatformAdmin),
        }));
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/rights/re-evaluate',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({
                error: 'Music-rights resolution requires the direct PostgreSQL pilot store',
                code: 'rights_framework_unavailable',
            });
        }
        const actor = {
            type: 'authority_user',
            id: req.portalUser.id || req.portalUser.sub,
            orgId: req.portalUser.orgId || null,
            role: req.portalUser.role || null,
            isPlatformAdmin: req.portalUser.isPlatformAdmin,
        };
        try {
            const result = await evaluateReportRightsPg({
                reportId: req.params.id,
                actor,
                triggerType: 'manual_reevaluation',
                requestId: req.id || req.headers['x-request-id'] || null,
            });
            const summaries = await loadRightsCaseSummariesPg({ reportIds: [req.params.id] });
            res.json({
                ok: true,
                actionability: result.evaluation?.evaluation_payload || null,
                music_rights: summaries[req.params.id] || null,
            });
        } catch (error) {
            res.status(error.status || 400).json({
                error: error.message,
                code: error.code || 'rights_evaluation_failed',
                blockingReasonCodes: error.blockingReasonCodes || [],
            });
        }
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/rights/decisions',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({
                error: 'Music-rights decisions require the direct PostgreSQL pilot store',
                code: 'rights_framework_unavailable',
            });
        }
        const actor = {
            type: 'authority_user',
            id: req.portalUser.id || req.portalUser.sub,
            orgId: req.portalUser.orgId || null,
            role: req.portalUser.role || null,
            isPlatformAdmin: req.portalUser.isPlatformAdmin,
        };
        try {
            const result = await recordRightsAnalystDecisionPg({
                reportId: req.params.id,
                actor,
                requestId: req.id || req.headers['x-request-id'] || null,
                decisionType: req.body?.decisionType,
                subjectType: req.body?.subjectType,
                candidateId: req.body?.candidateId || null,
                selectedId: req.body?.selectedId || null,
                reasonCode: req.body?.reasonCode,
                reasonDetail: req.body?.reasonDetail || null,
                effectiveAt: req.body?.effectiveAt || null,
                territoryCode: req.body?.territoryCode || null,
                useType: req.body?.useType || null,
                evidenceReferences: Array.isArray(req.body?.evidenceReferences) ? req.body.evidenceReferences : [],
                sourceReferences: Array.isArray(req.body?.sourceReferences) ? req.body.sourceReferences : [],
            });
            const summaries = await loadRightsCaseSummariesPg({ reportIds: [req.params.id] });
            res.status(result.duplicate ? 200 : 201).json({
                ok: true,
                duplicate: Boolean(result.duplicate),
                decision: result.decision,
                music_rights: summaries[req.params.id] || null,
            });
        } catch (error) {
            res.status(error.status || 400).json({
                error: error.message,
                code: error.code || 'rights_decision_failed',
            });
        }
    }),
);

// Analyst FK resolution: write rights_owner_org_id or merchant_master_id onto
// a production report, derive the resolution object, and recompute crm_readiness.
// This closes the two analyst-owned export blockers (D3) without touching pipeline
// fields. Returns the updated case so the CRM can apply it without a full refresh.
router.post('/api/authority-prototype/cases/:id/resolve-field', requireAuth, requirePermission(PORTAL_PERMISSION.AUTHORITY_RESOLVE), asyncRoute(async (req, res) => {
    const { field, value, reason } = req.body || {};
    if (field === 'rights_owner') {
        return res.status(409).json({
            error: 'Legacy rights-owner assignment cannot establish ownership. Use a source-backed rights decision.',
            code: 'source_backed_rights_decision_required',
        });
    }
    const allowedFields = { merchant: 'merchant_master_id' };
    const fkField = allowedFields[field];
    if (!fkField) {
        return res.status(400).json({ error: `field must be one of: ${Object.keys(allowedFields).join(', ')}` });
    }
    if (!value || typeof value !== 'string' || !value.trim()) {
        return res.status(400).json({ error: 'value is required' });
    }

    const data = await readPilotData({ reportId: req.params.id });
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report) {
        return res.status(404).json({ error: 'Case not found' });
    }
    if (!canAccessOrg(req.portalUser, recordOrgId(report))) {
        return res.status(404).json({ error: 'Case not found' });
    }
    if (field === 'rights_owner' && !req.portalUser.isPlatformAdmin && value.trim() !== req.portalUser.orgId) {
        return res.status(403).json({ error: 'Rights owner must remain within your organization' });
    }

    const result = await mutatePilotData({ reportId: req.params.id }, async (draft, client) => {
        const r = (draft.production?.reports || []).find((entry) => entry.id === req.params.id);
        assertOrgAccess(req, r);
        const previous = { [fkField]: r[fkField] || null };
        r[fkField] = value.trim();
        // Rebuild resolution objects from the updated FK values
        const derived = deriveResolutionsFromFks(r);
        r.rights_owner_resolution = derived.rights_owner_resolution;
        r.merchant_resolution = derived.merchant_resolution;
        r.updated_at = new Date().toISOString();
        if (reason) r.analyst_note = String(reason).trim();
        // Recompute crm_readiness so missing_resolution_fields + analyst_required_actions
        // are immediately accurate for the CRM's export-gate rendering.
        r.crm_readiness = recomputeCrmReadiness(r);
        if (client) {
            await client.query(
                `INSERT INTO analyst_actions
                 (report_id, submission_id, org_id, actor_id, actor_role, action_type, previous_value, next_value, request_id)
                 VALUES ($1,$2,$3,$4,$5,'field_resolved',$6::jsonb,$7::jsonb,$8)`,
                [r.id, r.submission_id, req.portalUser.orgId || null,
                    req.portalUser.id || req.portalUser.sub, req.portalUser.role || null,
                    JSON.stringify(previous), JSON.stringify({ [fkField]: r[fkField], reason: reason || null }),
                    req.id || req.headers['x-request-id'] || null],
            );
            r.assertion_provenance = buildReportAssertionProvenance(
                r,
                r.assertion_provenance,
                { submission: draft.production?.submissions?.find((entry) => entry.id === r.submission_id) || null },
            );
            const version = await recordReportVersion(client, {
                report: r,
                submissionId: r.submission_id,
                assertionProvenance: r.assertion_provenance,
                reason: 'analyst_field_resolved',
            });
            r.report_evidence_hash = version.report_sha256;
            r.report_evidence_version = version.version_no;
            await appendCustodyEvent(client, {
                submissionId: r.submission_id,
                eventType: CUSTODY_EVENT.REPORT_VERSIONED,
                actorType: 'authority_user',
                actorId: req.portalUser.id || req.portalUser.sub,
                orgId: req.portalUser.orgId || null,
                requestId: req.id || req.headers['x-request-id'] || null,
                purpose: 'analyst_resolution',
                objectType: 'report',
                objectId: r.id,
                objectSha256: version.report_sha256,
                idempotencyKey: req.id ? `${r.submission_id}:resolve:${req.id}` : null,
                payload: { version_no: version.version_no, field: fkField },
            });
        }
        return r.id;
    }).catch((error) => ({ error }));
    if (result?.error) {
        return res.status(result.error.status || 400).json({ error: result.error.message });
    }

    const refreshed = await readPilotData({ reportId: req.params.id });
    const updatedReport = (refreshed.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    const updatedCase = updatedReport ? buildProductionAuthorityCase(req, refreshed, updatedReport) : null;
    res.json({ ok: true, case: updatedCase });
}));

router.post(
    '/api/authority-prototype/cases/:id/legal-hold',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.PORTAL_EXPORT),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({ error: 'Evidence legal holds require the direct PostgreSQL pilot store' });
        }
        const action = req.body?.action;
        const reason = String(req.body?.reason || '').trim();
        if (!['placed', 'released'].includes(action)) {
            return res.status(400).json({ error: 'action must be placed or released' });
        }
        if (reason.length < 5 || reason.length > 500) {
            return res.status(400).json({ error: 'reason must contain 5 to 500 characters' });
        }
        const result = await recordEvidenceLegalHoldPg({
            reportId: req.params.id,
            actorId: req.portalUser.id || req.portalUser.sub,
            requestId: req.id || req.headers['x-request-id'] || null,
            action,
            reason,
        });
        if (!result.allowed) {
            return res.status(result.status).json({ error: result.status === 401 ? 'Account is unavailable' : 'Case not found' });
        }
        res.json({ ok: true, submission_id: result.submissionId, action, occurred_at: result.occurredAt });
    }),
);

router.post(
    '/api/authority-prototype/cases/:id/evidence-export',
    requireAuth,
    requirePermission(PORTAL_PERMISSION.PORTAL_EXPORT),
    asyncRoute(async (req, res) => {
        if (!isDirectPilotPg()) {
            return res.status(409).json({ error: 'Protected evidence exports require the direct PostgreSQL pilot store' });
        }
        const encodedPrivateKey = String(process.env.EVIDENCE_EXPORT_PRIVATE_KEY_B64 || '').trim();
        if (!encodedPrivateKey) {
            return res.status(503).json({
                code: 'evidence_export_signer_unavailable',
                error: 'Evidence export signing is not configured',
            });
        }
        let signer;
        try {
            signer = createEvidenceExportSigner({
                privateKeyPem: Buffer.from(encodedPrivateKey, 'base64').toString('utf8'),
                keyId: process.env.EVIDENCE_EXPORT_KEY_ID || null,
            });
        } catch {
            return res.status(503).json({
                code: 'evidence_export_signer_invalid',
                error: 'Evidence export signing is unavailable',
            });
        }
        const actorId = req.portalUser.id || req.portalUser.sub;
        const loaded = await loadEvidenceExportBundlePg({ reportId: req.params.id, actorId });
        if (!loaded.allowed) {
            return res.status(loaded.status).json({ error: loaded.status === 401 ? 'Account is unavailable' : 'Case not found' });
        }
        const exportId = crypto.randomUUID();
        const generatedAt = new Date().toISOString();
        const manifest = buildEvidenceManifest(loaded.bundle, {
            exportId,
            generatedAt,
            generatedBy: actorId,
            orgId: loaded.orgId,
        });
        const envelope = protectEvidenceManifest(manifest, signer);
        await recordEvidenceExportPg({
            envelope,
            reportId: req.params.id,
            submissionId: loaded.bundle.submission.id,
            orgId: loaded.orgId,
            actorId,
            requestId: req.id || req.headers['x-request-id'] || null,
        });
        res.set({
            'Cache-Control': 'private, no-store',
            'Content-Disposition': `attachment; filename="evidence-${loaded.bundle.submission.reference || loaded.bundle.submission.id}-${exportId}.json"`,
        });
        res.json(envelope);
    }),
);

export default router;
