-- Bind human source labels to the exact measured evidence window reviewed.
-- Additive and nullable so existing source-review facts remain valid.

ALTER TABLE audio_source_reviews
    ADD COLUMN IF NOT EXISTS source_asset_id text REFERENCES assets(id),
    ADD COLUMN IF NOT EXISTS clip_window_start_ms bigint,
    ADD COLUMN IF NOT EXISTS clip_window_end_ms bigint;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'audio_source_reviews_clip_window_check'
          AND conrelid = 'audio_source_reviews'::regclass
    ) THEN
        ALTER TABLE audio_source_reviews
            ADD CONSTRAINT audio_source_reviews_clip_window_check CHECK (
                (
                    clip_window_start_ms IS NULL
                    AND clip_window_end_ms IS NULL
                )
                OR (
                    clip_window_start_ms >= 0
                    AND clip_window_end_ms > clip_window_start_ms
                )
            );
    END IF;
END $$;

CREATE INDEX IF NOT EXISTS audio_source_reviews_clip_idx
    ON audio_source_reviews (source_asset_id, clip_window_start_ms, clip_window_end_ms)
    WHERE clip_window_start_ms IS NOT NULL;

COMMENT ON COLUMN audio_source_reviews.source_asset_id IS
    'Evidence asset decoded for the human-labelled evaluation clip; null for legacy whole-capture reviews.';
COMMENT ON COLUMN audio_source_reviews.clip_window_start_ms IS
    'Inclusive start of the reviewed evidence window in milliseconds.';
COMMENT ON COLUMN audio_source_reviews.clip_window_end_ms IS
    'Exclusive end of the reviewed evidence window in milliseconds.';
