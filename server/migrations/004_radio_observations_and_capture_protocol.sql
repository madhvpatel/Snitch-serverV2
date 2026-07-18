-- Capture-vision additions:
--   1. submissions.capture_protocol / evidence_grade — the venue-based capture
--      recipe the app applied (archetype key) and the capturing persona's
--      evidence grade (crowd | agent).
--   2. wifi_observations — the Wi-Fi constellation (one row per visible AP per
--      snapshot phase), flattened out of submissions.radio_context so venue
--      RF-profile matching can query by BSSID.
--   3. bluetooth_observations — nearby BLE devices per capture; audio
--      accessories corroborate playback hardware.
--
-- Must run BEFORE deploying a server whose pgProductionSpec includes these
-- tables: pgRead hydrates every table in TABLE_ORDER, and driver=pg reads
-- fail-closed on a missing relation.

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS capture_protocol text NOT NULL DEFAULT 'unclassified';

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS evidence_grade text NOT NULL DEFAULT 'crowd';

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint WHERE conname = 'submissions_evidence_grade_check'
    ) THEN
        ALTER TABLE submissions
            ADD CONSTRAINT submissions_evidence_grade_check
            CHECK (evidence_grade IN ('crowd', 'agent'));
    END IF;
END $$;

CREATE TABLE IF NOT EXISTS wifi_observations (
    id              text PRIMARY KEY,
    submission_id   text NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    phase           text NOT NULL DEFAULT 'start' CHECK (phase IN ('start', 'end')),
    bssid           text NOT NULL,
    ssid            text,
    rssi            integer,
    frequency_mhz   integer,
    capabilities    text,
    is_connected    boolean NOT NULL DEFAULT false,
    captured_at     timestamptz,
    created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS wifi_observations_submission_idx ON wifi_observations (submission_id);
-- Constellation matching queries by BSSID across submissions.
CREATE INDEX IF NOT EXISTS wifi_observations_bssid_idx ON wifi_observations (bssid);

CREATE TABLE IF NOT EXISTS bluetooth_observations (
    id                  text PRIMARY KEY,
    submission_id       text NOT NULL REFERENCES submissions(id) ON DELETE CASCADE,
    phase               text NOT NULL DEFAULT 'start' CHECK (phase IN ('start', 'end')),
    device_id           text NOT NULL,
    display_name        text,
    inferred_type       text,
    manufacturer_id     integer,
    manufacturer_name   text,
    rssi                integer,
    tx_power_level      integer,
    service_uuids       text[] NOT NULL DEFAULT '{}',
    is_audio_accessory  boolean NOT NULL DEFAULT false,
    captured_at         timestamptz,
    created_at          timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS bluetooth_observations_submission_idx ON bluetooth_observations (submission_id);
CREATE INDEX IF NOT EXISTS bluetooth_observations_device_idx ON bluetooth_observations (device_id);
