// AuthorityPrototype router — CRM-facing authority/legal case list, stage
// transitions, Phase-2 (re)processing trigger, and FK resolve-field.
// Extracted from index.js (routes phase). Absolute paths, mounted via
// app.use(router) with no prefix. Unauthenticated by design (collaborative
// pilot threat model — same surface as /stage).
import crypto from 'crypto';
import express from 'express';
import { asyncRoute } from '../lib/asyncRoute.js';
import { mutatePlatformData, readPlatformData } from '../platformStore.js';
import { recomputeCrmReadiness, deriveResolutionsFromFks } from '../reportContract.js';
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

const router = express.Router();

router.get('/api/authority-prototype/cases', asyncRoute(async (req, res) => {
    const data = await readPlatformData();

    res.json({
        cases: buildAuthorityPrototypeCases(req, data),
        generatedAt: new Date().toISOString(),
    });
}));

router.post('/api/authority-prototype/cases/:id/stage', async (req, res) => {
    const nextStage = req.body?.stage;
    const actorRole = String(req.body?.actorRole || 'Admin').trim() || 'Admin';
    const details = String(req.body?.note || '').trim();

    if (!isPrototypeCaseStage(nextStage)) {
        return res.status(400).json({ error: 'Invalid prototype case stage' });
    }

    const result = await mutatePlatformData((data) => {
        // Production-first: if the id is a production report, persist the analyst
        // stage there. We store the exact CaseStage label (analyst_stage) for a
        // lossless round-trip plus the coarse analyst_status for the contract.
        // Stage changes do not touch FK resolutions, so no crm_readiness recompute
        // is needed here (FK resolution is a separate action).
        const prodReport = (data.production?.reports || []).find((entry) => entry.id === req.params.id);
        if (prodReport) {
            const currentStage = prodReport.analyst_stage
                || PROD_STATUS_TO_STAGE[prodReport.analyst_status || 'unreviewed']
                || 'New';
            if (currentStage !== nextStage && !PROTOTYPE_STAGE_TRANSITIONS[currentStage]?.includes(nextStage)) {
                throw new Error(`Invalid stage transition: ${currentStage} -> ${nextStage}`);
            }
            if (currentStage !== nextStage) {
                const now = new Date().toISOString();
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
            }
            return { production: true, id: prodReport.id };
        }

        // Canonical path: stage lives on cases.stage (enum). The frontend speaks
        // CRM labels; we validate the transition in label space (existing graph)
        // then persist the enum + append a caseEvent. This is the authoritative
        // write once cases are populated -- no split-brain with the read path.
        const canonicalCase = (data.cases || []).find((entry) => entry.id === req.params.id || entry.reference === req.params.id);
        if (canonicalCase) {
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
        return res.status(400).json({ error: result.error.message });
    }

    const data = await readPlatformData();
    const updatedCase = buildAuthorityPrototypeCases(req, data).find((entry) => entry.id === req.params.id) || null;
    res.json({
        ok: true,
        case: updatedCase,
    });
});

// CRM-reachable Phase 2 trigger. Mirrors the unauthenticated /stage posture
// above (collaborative pilot threat model — same surface, no portal auth). The
// case id IS the production report id; we resolve its submission_id and queue
// the same advanced pass the admin endpoints use. Idempotent/re-runnable: a
// repeat call re-enriches in place (processing_stage stays 'full'). /re-evaluate
// is an alias matching the old CRM call name.
const triggerAuthorityPrototypeAdvanced = async (req, res) => {
    const data = await readPlatformData();
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report?.submission_id) {
        return res.status(404).json({ error: 'Case not found or has no submission to process' });
    }
    queueAdvancedProcessing(report.submission_id);
    res.json({
        queued: true,
        submission_id: report.submission_id,
        auto_advanced: AUTO_ADVANCED,
        demucs_backend: process.env.DEMUCS_BACKEND || 'local',
    });
};
router.post('/api/authority-prototype/cases/:id/process-advanced', triggerAuthorityPrototypeAdvanced);
router.post('/api/authority-prototype/cases/:id/re-evaluate', triggerAuthorityPrototypeAdvanced);

// Analyst FK resolution: write rights_owner_org_id or merchant_master_id onto
// a production report, derive the resolution object, and recompute crm_readiness.
// This closes the two analyst-owned export blockers (D3) without touching pipeline
// fields. Returns the updated case so the CRM can apply it without a full refresh.
router.post('/api/authority-prototype/cases/:id/resolve-field', async (req, res) => {
    const { field, value, reason } = req.body || {};
    const allowedFields = { rights_owner: 'rights_owner_org_id', merchant: 'merchant_master_id' };
    const fkField = allowedFields[field];
    if (!fkField) {
        return res.status(400).json({ error: `field must be one of: ${Object.keys(allowedFields).join(', ')}` });
    }
    if (!value || typeof value !== 'string' || !value.trim()) {
        return res.status(400).json({ error: 'value is required' });
    }

    const data = await readPlatformData();
    const report = (data.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    if (!report) {
        return res.status(404).json({ error: 'Case not found' });
    }

    await mutatePlatformData((draft) => {
        const r = (draft.production?.reports || []).find((entry) => entry.id === req.params.id);
        if (!r) return;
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
    });

    const refreshed = await readPlatformData();
    const updatedReport = (refreshed.production?.reports || []).find((entry) => entry.id === req.params.id) || null;
    const updatedCase = updatedReport ? buildProductionAuthorityCase(req, refreshed, updatedReport) : null;
    res.json({ ok: true, case: updatedCase });
});

export default router;
