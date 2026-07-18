-- Evidence presentation mode is distinct from device_installs.capture_mode,
-- which records the transport surface (for example, mobile_pilot).
ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS capture_mode text NOT NULL DEFAULT 'standard';

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS capture_mode_signed_supported boolean NOT NULL DEFAULT false;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'submissions_capture_mode_check'
    ) THEN
        ALTER TABLE submissions
            ADD CONSTRAINT submissions_capture_mode_check
            CHECK (capture_mode IN ('standard', 'discreet'));
    END IF;
END $$;
