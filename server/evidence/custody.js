import crypto from 'node:crypto';

export const CUSTODY_EVENT = Object.freeze({
    SESSION_ISSUED: 'capture.session_issued',
    SESSION_STARTED: 'capture.session_started',
    SUBMISSION_CREATED: 'capture.submission_created',
    UPLOAD_HASH_VERIFIED: 'ingestion.upload_hash_verified',
    SIGNATURE_VERIFIED: 'ingestion.signature_verified',
    SUBMISSION_SEALED: 'ingestion.submission_sealed',
    ARTIFACT_DERIVED: 'derivation.artifact_created',
    REPORT_VERSIONED: 'report.version_created',
    RIGHTS_EVALUATED: 'report.rights_evaluated',
    GRANT_ISSUED: 'access.grant_issued',
    ACCESS_COMPLETED: 'access.completed',
    HOLD_PLACED: 'retention.hold_placed',
    HOLD_RELEASED: 'retention.hold_released',
    EXPORT_CREATED: 'export.manifest_created',
});

export const canonicalizeEvidenceJson = (value) => {
    if (Array.isArray(value)) return `[${value.map(canonicalizeEvidenceJson).join(',')}]`;
    if (value instanceof Date) return JSON.stringify(value.toISOString());
    if (value && typeof value === 'object') {
        return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalizeEvidenceJson(value[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
};

export const sha256Hex = (value) => crypto.createHash('sha256').update(value).digest('hex');
export const serviceIdentity = () => `${process.env.SNITCH_SERVICE_ROLE || 'api'}:${process.env.RELEASE_SHA || 'unversioned'}`;

export const buildCustodyEventRecord = ({ previous = null, event }) => {
    const sequenceNo = Number(previous?.sequence_no || 0) + 1;
    const record = {
        submission_id: event.submissionId,
        sequence_no: sequenceNo,
        event_type: event.eventType,
        event_version: event.eventVersion || 1,
        actor_type: event.actorType || 'system',
        actor_id: event.actorId || null,
        org_id: event.orgId || null,
        request_id: event.requestId || null,
        purpose: event.purpose || null,
        object_type: event.objectType || null,
        object_id: event.objectId || null,
        object_sha256: event.objectSha256 || null,
        payload: event.payload || {},
        occurred_at: event.occurredAt || new Date().toISOString(),
        previous_event_hash: previous?.event_hash || null,
        service_identity: event.serviceIdentity || serviceIdentity(),
        idempotency_key: event.idempotencyKey || null,
    };
    return { ...record, event_hash: sha256Hex(canonicalizeEvidenceJson(record)) };
};

export const appendCustodyEvent = async (client, event) => {
    if (!client) return null;
    if (event.idempotencyKey) {
        const existing = await client.query(
            'SELECT * FROM evidence_custody_events WHERE idempotency_key = $1',
            [event.idempotencyKey],
        );
        if (existing.rows[0]) return existing.rows[0];
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [event.submissionId]);
    if (event.idempotencyKey) {
        const existing = await client.query(
            'SELECT * FROM evidence_custody_events WHERE idempotency_key = $1',
            [event.idempotencyKey],
        );
        if (existing.rows[0]) return existing.rows[0];
    }
    const latest = await client.query(
        `SELECT sequence_no, event_hash FROM evidence_custody_events
         WHERE submission_id = $1 ORDER BY sequence_no DESC LIMIT 1`,
        [event.submissionId],
    );
    const record = buildCustodyEventRecord({ previous: latest.rows[0] || null, event });
    const result = await client.query(
        `INSERT INTO evidence_custody_events
         (submission_id, sequence_no, event_type, event_version, actor_type, actor_id, org_id,
          request_id, purpose, object_type, object_id, object_sha256, payload, occurred_at,
          previous_event_hash, event_hash, service_identity, idempotency_key)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16,$17,$18)
         RETURNING *`,
        [record.submission_id, record.sequence_no, record.event_type, record.event_version,
            record.actor_type, record.actor_id, record.org_id, record.request_id, record.purpose,
            record.object_type, record.object_id, record.object_sha256, JSON.stringify(record.payload),
            record.occurred_at, record.previous_event_hash, record.event_hash, record.service_identity,
            record.idempotency_key],
    );
    return result.rows[0];
};

export const recordAssetDerivation = async (client, derivation) => {
    if (!client) return null;
    const result = await client.query(
        `INSERT INTO asset_derivations
         (submission_id, parent_asset_ids, child_asset_id, stage_name, stage_version, service_identity,
          tool_name, tool_version, provider, model_version, input_hashes, output_sha256, parameters,
          started_at, completed_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13::jsonb,$14,$15)
         ON CONFLICT (child_asset_id) DO NOTHING RETURNING *`,
        [derivation.submissionId, derivation.parentAssetIds, derivation.childAssetId,
            derivation.stageName, derivation.stageVersion, derivation.serviceIdentity || serviceIdentity(),
            derivation.toolName, derivation.toolVersion || null, derivation.provider || null,
            derivation.modelVersion || null, JSON.stringify(derivation.inputHashes || []),
            derivation.outputSha256, JSON.stringify(derivation.parameters || {}),
            derivation.startedAt || null, derivation.completedAt || new Date().toISOString()],
    );
    return result.rows[0] || null;
};

export const recordReportVersion = async (client, {
    report, submissionId, assertionProvenance = {}, reason, service = serviceIdentity(),
}) => {
    if (!client) return null;
    // The mutable pointer to this snapshot cannot be part of its own digest.
    const { report_evidence_hash: _hashPointer, report_evidence_version: _versionPointer, ...reportSnapshot } = report;
    const canonicalReport = canonicalizeEvidenceJson(reportSnapshot);
    const reportSha256 = sha256Hex(canonicalReport);
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`report:${report.id}`]);
    const duplicate = await client.query(
        'SELECT * FROM evidence_report_versions WHERE report_id = $1 AND report_sha256 = $2',
        [report.id, reportSha256],
    );
    if (duplicate.rows[0]) return { ...duplicate.rows[0], duplicate: true };
    const latest = await client.query(
        'SELECT coalesce(max(version_no), 0) AS version_no FROM evidence_report_versions WHERE report_id = $1',
        [report.id],
    );
    const versionNo = Number(latest.rows[0]?.version_no || 0) + 1;
    const result = await client.query(
        `INSERT INTO evidence_report_versions
         (report_id, submission_id, version_no, report_sha256, canonical_report, assertion_provenance,
          service_identity, reason)
         VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)
         ON CONFLICT (report_id, report_sha256) DO NOTHING RETURNING *`,
        [report.id, submissionId, versionNo, reportSha256, canonicalReport,
            JSON.stringify(assertionProvenance), service, reason],
    );
    if (result.rows[0]) return result.rows[0];
    return null;
};

export const verifyCustodyChain = (events) => {
    let previous = null;
    for (const event of events) {
        const expected = buildCustodyEventRecord({
            previous,
            event: {
                submissionId: event.submission_id,
                eventType: event.event_type,
                eventVersion: event.event_version,
                actorType: event.actor_type,
                actorId: event.actor_id,
                orgId: event.org_id,
                requestId: event.request_id,
                purpose: event.purpose,
                objectType: event.object_type,
                objectId: event.object_id,
                objectSha256: event.object_sha256,
                payload: event.payload,
                occurredAt: event.occurred_at,
                serviceIdentity: event.service_identity,
                idempotencyKey: event.idempotency_key,
            },
        });
        if (Number(event.sequence_no) !== expected.sequence_no
            || event.previous_event_hash !== expected.previous_event_hash
            || event.event_hash !== expected.event_hash) return false;
        previous = event;
    }
    return true;
};
