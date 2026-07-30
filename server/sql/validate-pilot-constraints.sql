-- Operator-run only after pilot-preflight.sql returns zero rows.
-- Validation takes locks; schedule it outside the request path.

ALTER TABLE assets VALIDATE CONSTRAINT assets_state_check;
ALTER TABLE processing_jobs VALIDATE CONSTRAINT processing_jobs_stage_version_check;
ALTER TABLE submissions VALIDATE CONSTRAINT submissions_capture_session_fk;
ALTER TABLE submissions VALIDATE CONSTRAINT submissions_install_fk;
ALTER TABLE processing_jobs VALIDATE CONSTRAINT processing_jobs_input_asset_fk;
ALTER TABLE submission_events VALIDATE CONSTRAINT submission_events_submission_fk;
