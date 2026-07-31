-- PostgreSQL CHECK constraints accept NULL results, so explicitly require
-- both clip bounds to be present together. This strengthens migration 012
-- without dropping or rewriting any existing evidence fact.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'audio_source_reviews_clip_pair_check'
          AND conrelid = 'audio_source_reviews'::regclass
    ) THEN
        ALTER TABLE audio_source_reviews
            ADD CONSTRAINT audio_source_reviews_clip_pair_check CHECK (
                (
                    clip_window_start_ms IS NULL
                    AND clip_window_end_ms IS NULL
                )
                OR (
                    clip_window_start_ms IS NOT NULL
                    AND clip_window_end_ms IS NOT NULL
                    AND clip_window_start_ms >= 0
                    AND clip_window_end_ms > clip_window_start_ms
                )
            );
    END IF;
END $$;
