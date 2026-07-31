import {
    appendCustodyEvent,
    CUSTODY_EVENT,
    recordReportVersion,
} from '../evidence/custody.js';
import { buildReportAssertionProvenance } from '../evidence/provenance.js';
import { withTransaction } from '../db.js';
import {
    CLAIM_STATE,
    deterministicRecordingCandidateKeys,
    evaluateRightsActionability,
    normalizeIdentifier,
    RIGHTS_SUBJECT,
    sha256Hex,
} from './domain.js';

export const RIGHTS_DECISION_REASON = Object.freeze({
    EXACT_IDENTIFIER_VERIFIED: 'exact_identifier_verified',
    PROVIDER_CANDIDATE_REJECTED: 'provider_candidate_rejected',
    METADATA_CONFLICT: 'metadata_conflict',
    SOURCE_RECORD_CORRECTED: 'source_record_corrected',
    TERRITORY_CONFIRMED: 'territory_confirmed',
    EFFECTIVE_DATE_CONFIRMED: 'effective_date_confirmed',
    VENUE_LINK_VERIFIED: 'venue_link_verified',
    LICENCE_SCOPE_VERIFIED: 'licence_scope_verified',
    INSUFFICIENT_AUTHORITATIVE_DATA: 'insufficient_authoritative_data',
    OTHER_WITH_DETAIL: 'other_with_detail',
});

const decisionReasonCodes = new Set(Object.values(RIGHTS_DECISION_REASON));
const selectedFieldForSubject = {
    [RIGHTS_SUBJECT.RECORDING_IDENTITY]: 'recording_id',
    [RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]: 'rights_mandate_id',
    [RIGHTS_SUBJECT.VENUE_IDENTITY]: 'rights_venue_id',
    [RIGHTS_SUBJECT.VENUE_LICENSE]: 'licence_id',
};
const candidateTypeForSubject = {
    [RIGHTS_SUBJECT.RECORDING_IDENTITY]: 'recording',
    [RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]: 'rights_mandate',
    [RIGHTS_SUBJECT.VENUE_IDENTITY]: 'venue',
    [RIGHTS_SUBJECT.VENUE_LICENSE]: 'licence',
};

const assertReportAccess = async (client, { reportId, actor }) => {
    const result = await client.query(
        `SELECT r.*, s.created_at AS submission_created_at
         FROM reports r
         JOIN submissions s ON s.id = r.submission_id
         WHERE r.id = $1
         FOR UPDATE OF r`,
        [reportId],
    );
    const report = result.rows[0];
    const allowed = Boolean(
        report
        && (
            actor?.isPlatformAdmin
            || (actor?.orgId && report.rights_owner_org_id && actor.orgId === report.rights_owner_org_id)
        )
    );
    if (!allowed) {
        const error = new Error('Case not found');
        error.status = 404;
        throw error;
    }
    const submission = (await client.query(
        'SELECT * FROM submissions WHERE id = $1',
        [report.submission_id],
    )).rows[0];
    return { report, submission };
};

const activeSources = async (client, orgId) => (await client.query(
    `SELECT s.*, v.id AS catalogue_version_id, v.publication_state
     FROM rights_data_sources s
     JOIN rights_catalogue_versions v ON v.data_source_id = s.id
     WHERE s.status = 'active' AND v.publication_state = 'active'
       AND (s.owner_org_id IS NULL OR s.owner_org_id = $1)
     ORDER BY s.id, v.id`,
    [orgId],
)).rows;

const insertExternalCandidate = async (client, { report, key, orgId }) => {
    const idempotencyKey = sha256Hex([
        'rights-candidate-v1', report.id, key.providerName,
        key.identifierScheme, key.identifierValue,
    ].join(':'));
    await client.query(
        `INSERT INTO rights_resolution_candidates
         (report_id, submission_id, org_id, candidate_type, provider_name,
          provider_identifier_scheme, provider_identifier_value, match_rule,
          deterministic, state, candidate_payload, idempotency_key)
         VALUES ($1,$2,$3,'external_recording',$4,$5,$6,$7,true,'candidate',$8::jsonb,$9)
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [report.id, report.submission_id, orgId, key.providerName, key.identifierScheme,
            key.identifierValue, key.matchRule, JSON.stringify({
                authoritative: false,
                usage: 'candidate_only',
                warning: 'External provider identifier is not an internal catalogue authority.',
            }), idempotencyKey],
    );
};

const generateRecordingCandidates = async (client, { report, orgId }) => {
    const keys = deterministicRecordingCandidateKeys(report);
    for (const key of keys.filter((entry) => entry.candidateType === 'external_provider')) {
        await insertExternalCandidate(client, { report, key, orgId });
    }
    const isrcKey = keys.find((entry) => entry.candidateType === 'catalogue_lookup');
    if (!isrcKey) return;
    const matches = (await client.query(
        `SELECT DISTINCT ri.recording_id, ri.catalogue_version_id, s.id AS data_source_id,
                s.source_class, s.authority_scopes
         FROM rights_recording_identifiers ri
         JOIN rights_catalogue_versions v ON v.id = ri.catalogue_version_id
         JOIN rights_data_sources s ON s.id = v.data_source_id
         WHERE ri.identifier_scheme = 'ISRC'
           AND ri.normalized_value = $1
           AND v.publication_state = 'active'
           AND s.status = 'active'
           AND (s.owner_org_id IS NULL OR s.owner_org_id = $2)
         ORDER BY ri.recording_id`,
        [isrcKey.identifierValue, orgId],
    )).rows;
    const matchState = matches.length > 1 ? CLAIM_STATE.CONFLICTING : CLAIM_STATE.CANDIDATE;
    for (const match of matches) {
        const idempotencyKey = sha256Hex([
            'rights-candidate-v1', report.id, match.catalogue_version_id,
            match.recording_id, isrcKey.matchRule, isrcKey.identifierValue,
        ].join(':'));
        await client.query(
            `INSERT INTO rights_resolution_candidates
             (report_id, submission_id, org_id, catalogue_version_id, candidate_type,
              recording_id, provider_identifier_scheme, provider_identifier_value,
              match_rule, match_score, deterministic, state, candidate_payload, idempotency_key)
             VALUES ($1,$2,$3,$4,'recording',$5,'ISRC',$6,$7,1,true,$8,$9::jsonb,$10)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [report.id, report.submission_id, orgId, match.catalogue_version_id,
                match.recording_id, isrcKey.identifierValue, isrcKey.matchRule, matchState,
                JSON.stringify({
                    source_id: match.data_source_id,
                    source_class: match.source_class,
                    authority_scopes: match.authority_scopes,
                }), idempotencyKey],
        );
    }
};

const latestDecisions = async (client, reportId) => (await client.query(
    `SELECT * FROM rights_analyst_decisions
     WHERE report_id = $1
     ORDER BY created_at, id`,
    [reportId],
)).rows;

const latestDecisionMap = (decisions) => {
    const supersededIds = new Set(
        decisions.map((decision) => decision.supersedes_decision_id).filter(Boolean),
    );
    return Object.fromEntries(
        decisions
            .filter((decision) => !supersededIds.has(decision.id))
            .map((decision) => [decision.subject_type, decision]),
    );
};

const generateMandateCandidates = async (client, { report, orgId, decisions }) => {
    const selectedRecordingId = latestDecisionMap(decisions)[RIGHTS_SUBJECT.RECORDING_IDENTITY]?.recording_id;
    if (!selectedRecordingId) return;
    const mandates = (await client.query(
        `SELECT m.id, m.catalogue_version_id, m.claim_state
         FROM rights_mandates m
         JOIN rights_catalogue_versions v ON v.id = m.catalogue_version_id
         WHERE m.recording_id = $1
           AND m.rights_layer = 'sound_recording'
           AND v.publication_state = 'active'
         ORDER BY m.id`,
        [selectedRecordingId],
    )).rows;
    const state = mandates.length > 1 ? CLAIM_STATE.CONFLICTING : CLAIM_STATE.CANDIDATE;
    for (const mandate of mandates) {
        const idempotencyKey = sha256Hex([
            'rights-candidate-v1', report.id, mandate.catalogue_version_id,
            mandate.id, 'active_recording_mandate',
        ].join(':'));
        await client.query(
            `INSERT INTO rights_resolution_candidates
             (report_id, submission_id, org_id, catalogue_version_id, candidate_type,
              rights_mandate_id, match_rule, deterministic, state, idempotency_key)
             VALUES ($1,$2,$3,$4,'rights_mandate',$5,'selected_recording_mandate',true,$6,$7)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [report.id, report.submission_id, orgId, mandate.catalogue_version_id,
                mandate.id, mandate.claim_state === CLAIM_STATE.CONFLICTING ? CLAIM_STATE.CONFLICTING : state,
                idempotencyKey],
        );
    }
};

const generateVenueCandidates = async (client, { report, orgId }) => {
    if (!report.venue_id) return;
    const observedVenue = (await client.query(
        'SELECT id, name, address, city FROM venues WHERE id = $1',
        [report.venue_id],
    )).rows[0];
    if (!observedVenue?.name) return;
    const matches = (await client.query(
        `SELECT vv.rights_venue_id, vv.catalogue_version_id
         FROM rights_venue_versions vv
         JOIN rights_catalogue_versions v ON v.id = vv.catalogue_version_id
         JOIN rights_data_sources s ON s.id = v.data_source_id
         WHERE v.publication_state = 'active'
           AND s.status = 'active'
           AND (s.owner_org_id IS NULL OR s.owner_org_id = $4)
           AND lower(btrim(vv.venue_name)) = lower(btrim($1))
           AND lower(btrim(coalesce(vv.address_line, ''))) = lower(btrim(coalesce($2, '')))
           AND lower(btrim(coalesce(vv.city, ''))) = lower(btrim(coalesce($3, '')))
         ORDER BY vv.rights_venue_id`,
        [observedVenue.name, observedVenue.address, observedVenue.city, orgId],
    )).rows;
    const state = matches.length > 1 ? CLAIM_STATE.CONFLICTING : CLAIM_STATE.CANDIDATE;
    for (const match of matches) {
        const idempotencyKey = sha256Hex([
            'rights-candidate-v1', report.id, match.catalogue_version_id,
            match.rights_venue_id, 'exact_normalized_venue_fields',
        ].join(':'));
        await client.query(
            `INSERT INTO rights_resolution_candidates
             (report_id, submission_id, org_id, catalogue_version_id, candidate_type,
              rights_venue_id, match_rule, deterministic, state, candidate_payload, idempotency_key)
             VALUES ($1,$2,$3,$4,'venue',$5,'exact_normalized_venue_fields',true,$6,$7::jsonb,$8)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [report.id, report.submission_id, orgId, match.catalogue_version_id,
                match.rights_venue_id, state, JSON.stringify({
                    observed_venue_id: observedVenue.id,
                    warning: 'Exact text match is a candidate and requires analyst confirmation.',
                }), idempotencyKey],
        );
    }
};

const generateLicenceCandidates = async (client, { report, orgId, decisions }) => {
    const selectedVenueId = latestDecisionMap(decisions)[RIGHTS_SUBJECT.VENUE_IDENTITY]?.rights_venue_id;
    if (!selectedVenueId) return;
    const licences = (await client.query(
        `SELECT DISTINCT lv.licence_id, lv.catalogue_version_id
         FROM rights_licence_versions lv
         JOIN rights_licence_venues lvn ON lvn.licence_version_id = lv.id
         JOIN rights_catalogue_versions v ON v.id = lv.catalogue_version_id
         WHERE lvn.rights_venue_id = $1
           AND v.publication_state = 'active'
         ORDER BY lv.licence_id`,
        [selectedVenueId],
    )).rows;
    const state = licences.length > 1 ? CLAIM_STATE.CONFLICTING : CLAIM_STATE.CANDIDATE;
    for (const licence of licences) {
        const idempotencyKey = sha256Hex([
            'rights-candidate-v1', report.id, licence.catalogue_version_id,
            licence.licence_id, 'selected_venue_licence',
        ].join(':'));
        await client.query(
            `INSERT INTO rights_resolution_candidates
             (report_id, submission_id, org_id, catalogue_version_id, candidate_type,
              licence_id, match_rule, deterministic, state, idempotency_key)
             VALUES ($1,$2,$3,$4,'licence',$5,'selected_venue_licence',true,$6,$7)
             ON CONFLICT (idempotency_key) DO NOTHING`,
            [report.id, report.submission_id, orgId, licence.catalogue_version_id,
                licence.licence_id, state, idempotencyKey],
        );
    }
};

const loadCandidates = async (client, reportId) => (await client.query(
    `SELECT c.*, s.source_key, s.display_name AS source_name, s.source_class, s.authority_scopes, v.publication_state,
            rv.title AS recording_title, rv.version_title, rv.primary_artist_text,
            vv.venue_name, vv.address_line AS venue_address,
            lv.source_licence_id, lv.licence_status, lv.product_code, lv.use_type AS licence_use_type,
            pv.display_name AS rights_party_name, m.mandate_role, m.mandate_status
     FROM rights_resolution_candidates c
     LEFT JOIN rights_catalogue_versions v ON v.id = c.catalogue_version_id
     LEFT JOIN rights_data_sources s ON s.id = v.data_source_id
     LEFT JOIN rights_recording_versions rv
       ON rv.catalogue_version_id = c.catalogue_version_id AND rv.recording_id = c.recording_id
     LEFT JOIN rights_venue_versions vv
       ON vv.catalogue_version_id = c.catalogue_version_id AND vv.rights_venue_id = c.rights_venue_id
     LEFT JOIN rights_licence_versions lv
       ON lv.catalogue_version_id = c.catalogue_version_id AND lv.licence_id = c.licence_id
     LEFT JOIN rights_mandates m ON m.id = c.rights_mandate_id
     LEFT JOIN rights_party_versions pv
       ON pv.catalogue_version_id = c.catalogue_version_id AND pv.party_id = m.rights_party_id
     WHERE c.report_id = $1
       AND (c.candidate_type = 'external_recording' OR v.publication_state = 'active')
     ORDER BY c.candidate_type, c.created_at, c.id`,
    [reportId],
)).rows;

const loadMandates = async (client, reportId) => (await client.query(
    `SELECT DISTINCT m.*, s.source_key, s.display_name AS source_name,
            s.source_class, s.authority_scopes, v.publication_state,
            pv.display_name AS rights_party_name,
            coalesce(array_agg(mt.territory_code) FILTER (WHERE mt.coverage = 'include'), '{}') AS included_territories,
            coalesce(array_agg(mt.territory_code) FILTER (WHERE mt.coverage = 'exclude'), '{}') AS excluded_territories
     FROM rights_resolution_candidates c
     JOIN rights_mandates m ON m.id = c.rights_mandate_id
     JOIN rights_catalogue_versions v ON v.id = m.catalogue_version_id
     JOIN rights_data_sources s ON s.id = v.data_source_id
     JOIN rights_party_versions pv
       ON pv.catalogue_version_id = m.catalogue_version_id AND pv.party_id = m.rights_party_id
     LEFT JOIN rights_mandate_territories mt ON mt.mandate_id = m.id
     WHERE c.report_id = $1 AND v.publication_state = 'active'
     GROUP BY m.id, s.id, v.id, pv.id
     ORDER BY m.id`,
    [reportId],
)).rows;

const loadLicences = async (client, reportId) => (await client.query(
    `SELECT DISTINCT l.id, lv.source_licence_id, lv.licence_status, lv.product_code,
            lv.use_type, lv.effective_from, lv.effective_through, lv.claim_state,
            s.source_key, s.display_name AS source_name,
            s.source_class, s.authority_scopes, v.publication_state,
            coalesce(le.trading_name, le.legal_name) AS licensee_name,
            coalesce(array_agg(DISTINCT lvn.rights_venue_id) FILTER (WHERE lvn.rights_venue_id IS NOT NULL), '{}') AS rights_venue_ids,
            coalesce(array_agg(DISTINCT lt.territory_code) FILTER (WHERE lt.coverage = 'include'), '{}') AS included_territories,
            coalesce(array_agg(DISTINCT lt.territory_code) FILTER (WHERE lt.coverage = 'exclude'), '{}') AS excluded_territories
     FROM rights_resolution_candidates c
     JOIN rights_licences l ON l.id = c.licence_id
     JOIN rights_licence_versions lv
       ON lv.licence_id = l.id AND lv.catalogue_version_id = c.catalogue_version_id
     JOIN rights_catalogue_versions v ON v.id = lv.catalogue_version_id
     JOIN rights_data_sources s ON s.id = v.data_source_id
     JOIN rights_licensee_versions le
       ON le.catalogue_version_id = lv.catalogue_version_id AND le.licensee_id = lv.licensee_id
     LEFT JOIN rights_licence_venues lvn ON lvn.licence_version_id = lv.id
     LEFT JOIN rights_licence_territories lt ON lt.licence_version_id = lv.id
     WHERE c.report_id = $1 AND v.publication_state = 'active'
     GROUP BY l.id, lv.id, s.id, v.id, le.id
     ORDER BY l.id`,
    [reportId],
)).rows;

const writeEvaluation = async (client, {
    report,
    submission,
    actor,
    triggerType,
    requestId,
    actionability,
    candidates,
    decisions,
    sources,
}) => {
    const catalogueVersionIds = [...new Set(sources.map((source) => source.catalogue_version_id))];
    const inserted = await client.query(
        `INSERT INTO rights_report_evaluations
         (report_id, submission_id, org_id, catalogue_version_ids, recording_state,
          repertoire_state, venue_state, licence_state, human_review_state,
          evidence_reviewable, resolution_complete, operations_actionable,
          legal_review_eligible, blocking_reason_codes, evaluation_payload,
          trigger_type, actor_id, request_id)
         VALUES ($1,$2,$3,$4::uuid[],$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18)
         RETURNING *`,
        [report.id, report.submission_id, actor?.orgId || null, catalogueVersionIds,
            actionability.dimensions.recording_identity, actionability.dimensions.sound_recording_rights,
            actionability.dimensions.venue_identity, actionability.dimensions.venue_licence,
            actionability.dimensions.human_review, actionability.evidence_reviewable,
            actionability.resolution_complete, actionability.operations_actionable,
            actionability.legal_review_eligible, actionability.blocking_reason_codes,
            JSON.stringify({
                ...actionability,
                candidate_ids: candidates.map((candidate) => candidate.id),
                decision_ids: decisions.map((decision) => decision.id),
            }), triggerType, actor?.id || null, requestId],
    );
    const evaluation = inserted.rows[0];
    const previousReadiness = report.crm_readiness || {};
    const nextReadiness = {
        ...previousReadiness,
        legacy_is_case_ready: previousReadiness.is_case_ready ?? null,
        readiness_contract: 'music-rights-v1',
        evidence_reviewable: actionability.evidence_reviewable,
        resolution_complete: actionability.resolution_complete,
        operations_actionable: actionability.operations_actionable,
        legal_review_eligible: actionability.legal_review_eligible,
        blocking_reason_codes: actionability.blocking_reason_codes,
        readiness_dimensions: actionability.dimensions,
    };
    const selectedRecordingId = actionability.selected_entities.recording_id;
    const selectedCandidate = candidates.find((candidate) => candidate.recording_id === selectedRecordingId);
    const updated = await client.query(
        `UPDATE reports
         SET resolved_recording_id = $2,
             recording_catalogue_version_id = $3,
             recording_resolution_state = $4,
             repertoire_resolution_state = $5,
             venue_licence_resolution_state = $6,
             rights_actionability = $7::jsonb,
             crm_readiness = $8::jsonb,
             rights_evaluated_at = $9,
             updated_at = now()
         WHERE id = $1
         RETURNING *`,
        [report.id, selectedRecordingId, selectedCandidate?.catalogue_version_id || null,
            actionability.dimensions.recording_identity, actionability.dimensions.sound_recording_rights,
            actionability.dimensions.venue_licence, JSON.stringify(actionability),
            JSON.stringify(nextReadiness), evaluation.evaluated_at],
    );
    const updatedReport = updated.rows[0];
    updatedReport.assertion_provenance = {
        ...buildReportAssertionProvenance(updatedReport, updatedReport.assertion_provenance, { submission }),
        recording_identity: actionability.dimensions.recording_identity === CLAIM_STATE.AUTHORITATIVE
            ? 'authoritative_source_plus_analyst_decision'
            : 'unresolved',
        sound_recording_rights: actionability.dimensions.sound_recording_rights === CLAIM_STATE.AUTHORITATIVE
            ? 'authoritative_source_plus_analyst_decision'
            : 'unresolved',
        venue_licence: actionability.dimensions.venue_licence === CLAIM_STATE.AUTHORITATIVE
            ? 'authoritative_source_plus_analyst_decision'
            : 'unresolved',
        operations_actionability: actionability.operations_actionable
            ? 'deterministic_policy_gate'
            : 'unresolved',
    };
    await client.query(
        'UPDATE reports SET assertion_provenance = $2::jsonb WHERE id = $1',
        [report.id, JSON.stringify(updatedReport.assertion_provenance)],
    );
    const version = await recordReportVersion(client, {
        report: updatedReport,
        submissionId: report.submission_id,
        assertionProvenance: updatedReport.assertion_provenance,
        reason: `rights_${triggerType}`,
    });
    if (version) {
        await client.query(
            `UPDATE reports
             SET report_evidence_hash = $2, report_evidence_version = $3
             WHERE id = $1`,
            [report.id, version.report_sha256, version.version_no],
        );
        await appendCustodyEvent(client, {
            submissionId: report.submission_id,
            eventType: CUSTODY_EVENT.RIGHTS_EVALUATED,
            actorType: actor?.type || 'system',
            actorId: actor?.id || null,
            orgId: actor?.orgId || null,
            requestId,
            purpose: 'rights_resolution',
            objectType: 'report',
            objectId: report.id,
            objectSha256: version.report_sha256,
            idempotencyKey: `${report.submission_id}:rights-evaluation:${evaluation.id}`,
            payload: {
                evaluation_id: evaluation.id,
                report_version_no: version.version_no,
                operations_actionable: actionability.operations_actionable,
                blocking_reason_codes: actionability.blocking_reason_codes,
            },
        });
    }
    return { evaluation, report: updatedReport };
};

export const evaluateReportRightsWithClient = async (client, {
    reportId,
    actor = { type: 'system', id: null, orgId: null, isPlatformAdmin: true },
    triggerType = 'manual_reevaluation',
    requestId = null,
}) => {
    const { report, submission } = await assertReportAccess(client, { reportId, actor });
    const resolutionOrgId = report.rights_owner_org_id || actor.orgId || null;
    const evaluationActor = { ...actor, orgId: resolutionOrgId };
    await generateRecordingCandidates(client, { report, orgId: resolutionOrgId });
    let decisions = await latestDecisions(client, report.id);
    await generateMandateCandidates(client, { report, orgId: resolutionOrgId, decisions });
    await generateVenueCandidates(client, { report, orgId: resolutionOrgId });
    await generateLicenceCandidates(client, { report, orgId: resolutionOrgId, decisions });
    decisions = await latestDecisions(client, report.id);
    // A transaction owns one pg client; keep its queries sequential so pg does
    // not queue concurrent client.query calls (deprecated in pg 9).
    const sources = await activeSources(client, resolutionOrgId);
    const candidates = await loadCandidates(client, report.id);
    const mandates = await loadMandates(client, report.id);
    const licences = await loadLicences(client, report.id);
    const latest = latestDecisionMap(decisions);
    const territoryCode = latest[RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]?.territory_code
        || latest[RIGHTS_SUBJECT.VENUE_LICENSE]?.territory_code
        || null;
    const useType = latest[RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]?.use_type
        || latest[RIGHTS_SUBJECT.VENUE_LICENSE]?.use_type
        || null;
    const evaluationTime = latest[RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS]?.effective_at
        || latest[RIGHTS_SUBJECT.VENUE_LICENSE]?.effective_at
        || report.created_at;
    const actionability = evaluateRightsActionability({
        report,
        submission,
        sources,
        candidates,
        decisions,
        mandates,
        licences,
        evaluationTerritory: territoryCode,
        evaluationUseType: useType,
        evaluationTime,
    });
    return writeEvaluation(client, {
        report,
        submission,
        actor: evaluationActor,
        triggerType,
        requestId,
        actionability,
        candidates,
        decisions,
        sources,
    });
};

const validateDecisionSelection = async (client, {
    reportId,
    subjectType,
    decisionType,
    candidateId,
    selectedId,
}) => {
    const selectedField = selectedFieldForSubject[subjectType];
    if (!selectedField) throw new Error('Invalid rights decision subject');
    if (['confirm', 'reject'].includes(decisionType)) {
        if (!candidateId) throw new Error(`${decisionType} requires a candidateId`);
        const candidate = (await client.query(
            `SELECT c.*, v.publication_state
             FROM rights_resolution_candidates c
             LEFT JOIN rights_catalogue_versions v ON v.id = c.catalogue_version_id
             WHERE c.id = $1 AND c.report_id = $2`,
            [candidateId, reportId],
        )).rows[0];
        const candidateTypeMatches = candidate
            && (
                candidate.candidate_type === candidateTypeForSubject[subjectType]
                || (
                    subjectType === RIGHTS_SUBJECT.RECORDING_IDENTITY
                    && decisionType === 'reject'
                    && candidate.candidate_type === 'external_recording'
                )
            );
        if (!candidateTypeMatches) {
            throw new Error('Decision candidate does not match the report and subject');
        }
        if (candidate.candidate_type !== 'external_recording' && candidate.publication_state !== 'active') {
            throw new Error('Decision candidate belongs to an inactive catalogue version');
        }
        if (decisionType === 'confirm') {
            if (!candidate[selectedField]) throw new Error('Candidate has no selectable internal entity');
            return { selectedField, selectedId: candidate[selectedField], candidate };
        }
        return { selectedField, selectedId: null, candidate };
    }
    if (decisionType === 'override') {
        if (!selectedId) throw new Error('override requires selectedId');
        const lookupSql = {
            recording_id: `SELECT target.id FROM rights_recordings target
                WHERE target.id = $1 AND EXISTS (
                    SELECT 1 FROM rights_catalogue_versions v
                    WHERE v.data_source_id = target.data_source_id AND v.publication_state = 'active'
                )`,
            rights_mandate_id: `SELECT target.id FROM rights_mandates target
                JOIN rights_catalogue_versions v ON v.id = target.catalogue_version_id
                WHERE target.id = $1 AND v.publication_state = 'active'`,
            rights_venue_id: `SELECT target.id FROM rights_venue_records target
                WHERE target.id = $1 AND EXISTS (
                    SELECT 1 FROM rights_catalogue_versions v
                    WHERE v.data_source_id = target.data_source_id AND v.publication_state = 'active'
                )`,
            licence_id: `SELECT target.id FROM rights_licences target
                WHERE target.id = $1 AND EXISTS (
                    SELECT 1 FROM rights_catalogue_versions v
                    WHERE v.data_source_id = target.data_source_id AND v.publication_state = 'active'
                )`,
        }[selectedField];
        const exists = (await client.query(lookupSql, [selectedId])).rows[0];
        if (!exists) throw new Error('Override target is not present in an active catalogue version');
        return { selectedField, selectedId, candidate: null };
    }
    if (decisionType === 'mark_unresolved') return { selectedField, selectedId: null, candidate: null };
    throw new Error('Invalid rights decision type');
};

export const recordRightsAnalystDecisionWithClient = async (client, {
    reportId,
    actor,
    requestId = null,
    decisionType,
    subjectType,
    candidateId = null,
    selectedId = null,
    reasonCode,
    reasonDetail = null,
    effectiveAt = null,
    territoryCode = null,
    useType = null,
    evidenceReferences = [],
    sourceReferences = [],
}) => {
    const { report } = await assertReportAccess(client, { reportId, actor });
    const resolutionOrgId = report.rights_owner_org_id || actor.orgId || null;
    if (!decisionReasonCodes.has(reasonCode)) throw new Error('Invalid rights decision reason code');
    if (reasonCode === RIGHTS_DECISION_REASON.OTHER_WITH_DETAIL && String(reasonDetail || '').trim().length < 5) {
        throw new Error('other_with_detail requires a reason detail');
    }
    if (!['confirm', 'reject', 'override', 'mark_unresolved'].includes(decisionType)) {
        throw new Error('Invalid rights decision type');
    }
    const normalizedTerritory = territoryCode ? String(territoryCode).trim().toUpperCase() : null;
    if (normalizedTerritory && !/^[A-Z0-9_-]{2,32}$/.test(normalizedTerritory)) {
        throw new Error('Invalid territory code');
    }
    const normalizedUseType = useType ? String(useType).trim().toLowerCase() : null;
    if (['confirm', 'override'].includes(decisionType)
        && [RIGHTS_SUBJECT.SOUND_RECORDING_RIGHTS, RIGHTS_SUBJECT.VENUE_LICENSE].includes(subjectType)
        && (!normalizedTerritory || !normalizedUseType)) {
        throw new Error('Rights and licence confirmations require territoryCode and useType');
    }
    const decisionEffectiveAt = effectiveAt || report.created_at;
    if (Number.isNaN(new Date(decisionEffectiveAt).getTime())) throw new Error('Invalid effectiveAt');
    const idempotencyKey = requestId
        ? sha256Hex(['rights-decision-v1', reportId, subjectType, requestId].join(':'))
        : null;
    if (idempotencyKey) {
        const existing = (await client.query(
            'SELECT * FROM rights_analyst_decisions WHERE idempotency_key = $1',
            [idempotencyKey],
        )).rows[0];
        if (existing) {
            return {
                duplicate: true,
                decision: existing,
            };
        }
    }
    const selection = await validateDecisionSelection(client, {
        reportId,
        subjectType,
        decisionType,
        candidateId,
        selectedId,
    });
    const previous = (await client.query(
        `SELECT current.id
         FROM rights_analyst_decisions current
         WHERE current.report_id = $1 AND current.subject_type = $2
           AND NOT EXISTS (
               SELECT 1 FROM rights_analyst_decisions newer
               WHERE newer.supersedes_decision_id = current.id
           )
         ORDER BY current.created_at DESC, current.id DESC LIMIT 1`,
        [reportId, subjectType],
    )).rows[0];
    const values = {
        recording_id: null,
        rights_mandate_id: null,
        rights_venue_id: null,
        licence_id: null,
    };
    if (selection.selectedId) values[selection.selectedField] = selection.selectedId;
    const inserted = await client.query(
        `INSERT INTO rights_analyst_decisions
         (report_id, submission_id, org_id, decision_type, subject_type, candidate_id,
          recording_id, rights_mandate_id, rights_venue_id, licence_id, decision_state,
          reason_code, reason_detail, effective_at, territory_code, use_type, actor_id,
          actor_role, request_id, idempotency_key, evidence_references, source_references, supersedes_decision_id)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21::jsonb,$22::jsonb,$23)
         RETURNING *`,
        [report.id, report.submission_id, resolutionOrgId, decisionType, subjectType,
            candidateId, values.recording_id, values.rights_mandate_id, values.rights_venue_id,
            values.licence_id,
            ['confirm', 'override'].includes(decisionType) ? CLAIM_STATE.ANALYST_SOURCED : CLAIM_STATE.UNRESOLVED,
            reasonCode, reasonDetail ? String(reasonDetail).trim() : null, new Date(decisionEffectiveAt).toISOString(),
            normalizedTerritory, normalizedUseType, actor.id, actor.role || null, requestId,
            idempotencyKey, JSON.stringify(evidenceReferences), JSON.stringify(sourceReferences), previous?.id || null],
    );
    await client.query(
        `INSERT INTO analyst_actions
         (report_id, submission_id, org_id, actor_id, actor_role, action_type,
          previous_value, next_value, request_id)
         VALUES ($1,$2,$3,$4,$5,'rights_decision_recorded',$6::jsonb,$7::jsonb,$8)`,
        [report.id, report.submission_id, resolutionOrgId, actor.id, actor.role || null,
            JSON.stringify({ superseded_decision_id: previous?.id || null }),
            JSON.stringify({ decision_id: inserted.rows[0].id, subject_type: subjectType, decision_type: decisionType }),
            requestId],
    );
    const evaluation = await evaluateReportRightsWithClient(client, {
        reportId,
        actor: { ...actor, orgId: resolutionOrgId },
        triggerType: 'analyst_decision',
        requestId,
    });
    return { decision: inserted.rows[0], ...evaluation };
};

export const evaluateReportRightsPg = (args) => withTransaction((client) => evaluateReportRightsWithClient(client, args));
export const recordRightsAnalystDecisionPg = (args) => withTransaction((client) => recordRightsAnalystDecisionWithClient(client, args));

export const reevaluateUnresolvedReportsWithClient = async (client, {
    actor = { type: 'system', id: null, orgId: null, isPlatformAdmin: true },
    requestId = null,
    limit = 500,
} = {}) => {
    const reports = (await client.query(
        `SELECT id FROM reports
         WHERE coalesce((rights_actionability->>'operations_actionable')::boolean, false) = false
         ORDER BY created_at, id
         LIMIT $1`,
        [limit],
    )).rows;
    const results = [];
    for (const report of reports) {
        results.push(await evaluateReportRightsWithClient(client, {
            reportId: report.id,
            actor,
            triggerType: 'catalogue_publication',
            requestId,
        }));
    }
    return { evaluatedCount: results.length, results };
};

const loadSummaryWithClient = async (client, reportId) => {
    const evaluation = (await client.query(
        `SELECT * FROM rights_report_evaluations
         WHERE report_id = $1
         ORDER BY evaluated_at DESC, id DESC LIMIT 1`,
        [reportId],
    )).rows[0] || null;
    const report = (await client.query(
        'SELECT rights_actionability FROM reports WHERE id = $1',
        [reportId],
    )).rows[0] || null;
    // A transaction owns one pg Client. Queries on that client must remain
    // ordered: pg@8 only warns when client.query() overlaps, while pg@9 will
    // reject the pattern. Pool-level reads may run in parallel; transaction
    // client reads may not.
    const candidates = await loadCandidates(client, reportId);
    const decisions = await latestDecisions(client, reportId);
    const mandates = await loadMandates(client, reportId);
    const licences = await loadLicences(client, reportId);
    const actionability = evaluation?.evaluation_payload || report?.rights_actionability || null;
    return {
        framework_version: 1,
        actionability,
        candidates,
        mandates,
        licences,
        analyst_decisions: decisions,
        provenance: evaluation ? {
            evaluation_id: evaluation.id,
            catalogue_version_ids: evaluation.catalogue_version_ids,
            evaluated_at: evaluation.evaluated_at,
            trigger_type: evaluation.trigger_type,
        } : null,
        policy_note: 'Technical readiness only. No ownership, licence, infringement, liability or legal conclusion.',
    };
};

export const loadRightsCaseSummariesPg = ({ reportIds }) => withTransaction(async (client) => {
    const entries = [];
    for (const reportId of reportIds) entries.push([reportId, await loadSummaryWithClient(client, reportId)]);
    return Object.fromEntries(entries);
});
