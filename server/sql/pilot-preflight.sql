-- Read-only preflight. Run before validating historical constraints or
-- declaring the pg pilot path deployable. Every query should return zero rows.

SELECT submission_id, count(*) AS report_count
FROM reports
WHERE submission_id IS NOT NULL
GROUP BY submission_id
HAVING count(*) > 1;

SELECT storage_provider, coalesce(bucket, ''), object_key, count(*) AS object_count
FROM assets
GROUP BY storage_provider, coalesce(bucket, ''), object_key
HAVING count(*) > 1;

SELECT s.id, s.capture_session_id
FROM submissions s
LEFT JOIN capture_sessions cs ON cs.id = s.capture_session_id
WHERE s.capture_session_id IS NOT NULL AND cs.id IS NULL;

SELECT s.id, s.install_id
FROM submissions s
LEFT JOIN device_installs di ON di.install_id = s.install_id
WHERE s.install_id IS NOT NULL AND di.install_id IS NULL;

SELECT j.id, j.input_asset_id
FROM processing_jobs j
LEFT JOIN assets a ON a.id = j.input_asset_id
WHERE j.input_asset_id IS NOT NULL AND a.id IS NULL;
