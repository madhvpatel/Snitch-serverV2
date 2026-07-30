-- Bonus venue-evidence photo (bill/UPI QR, event poster, signage, ...): the
-- single optional photo captureProtocols.ts's per-archetype bonusAsk prompts
-- for. Role is NOT stored here — it's derived from submissions.capture_protocol
-- (getCaptureProtocol(key).bonusAsk.kind) so there is one source of truth.
--
-- Must run BEFORE deploying a server whose pgProductionSpec includes these
-- columns: pgRead hydrates every table in TABLE_ORDER, and driver=pg reads
-- fail-closed on a missing column.

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS venue_photo_asset_id text REFERENCES assets(id);

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS venue_photo_sha256 text;

-- Phase 2 AI extraction of identifying details (business name, GSTIN, UPI ID,
-- event name/date, license number) read off the bonus photo. Null until
-- advanced processing runs AND a photo was uploaded — same contract as
-- reports.visual_analysis.
ALTER TABLE reports
    ADD COLUMN IF NOT EXISTS venue_photo_extraction jsonb;
