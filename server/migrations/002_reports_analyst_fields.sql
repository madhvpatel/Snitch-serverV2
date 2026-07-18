-- Read-path field-coverage fix (production-migration-plan.md read-path phase).
--
-- reports.analyst_note and reports.analyst_audit are written inline by the
-- analyst stage-transition handler (index.js) and read by the CRM case audit
-- trail, but were never added to the core schema or pgProductionSpec. That was
-- harmless while reads came from JSON; once reads are sourced from Postgres,
-- an unmirrored field returns undefined. Adding the columns here (and to the
-- spec + factory) closes the gap — and also fixes a latent DR bug: the restore
-- path silently dropped these two fields.
--
-- Idempotent so it is safe to re-run against Neon and the CI throwaway db.

ALTER TABLE reports ADD COLUMN IF NOT EXISTS analyst_note  text;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS analyst_audit jsonb;
