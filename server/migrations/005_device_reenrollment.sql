-- Device Identity & Key Lifecycle v1 (docs/device-identity-and-key-lifecycle-v1.md).
--   1. submissions.signing_device_key_id / signing_public_key_fp — the EXACT
--      device_keys ledger row that verified each capture, pinned at finalize.
--      Fixes historical verification: device_installs.device_key_id is
--      install-stable (unchanged by rotation) and finalize verified against the
--      current active key, so post-rotation every prior submission would
--      re-verify against the wrong key. Nullable: rows finalized before this
--      column stay null and fall back to install.public_key.
--   2. enrollment_challenges — single-use, expiry-bound challenge that binds a
--      re-enrollment request to {install, new public key, user}. Replay
--      protection that OTP alone does not provide.
--
-- user_sims (verified phone for OTP) already exists from 001_core_and_identity.
--
-- Must run BEFORE deploying a server whose pgProductionSpec includes these:
-- pgRead hydrates every TABLE_ORDER table and driver=pg reads fail-closed on a
-- missing relation.

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS signing_device_key_id text REFERENCES device_keys(id);

ALTER TABLE submissions
    ADD COLUMN IF NOT EXISTS signing_public_key_fp text;

CREATE TABLE IF NOT EXISTS enrollment_challenges (
    id                  text PRIMARY KEY,
    install_id          text NOT NULL,
    mobile_user_id      text NOT NULL REFERENCES mobile_users(id),
    new_public_key      text NOT NULL,
    new_public_key_fp   text NOT NULL,
    status              text NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'consumed', 'expired')),
    expires_at          timestamptz NOT NULL,
    created_at          timestamptz NOT NULL DEFAULT now(),
    consumed_at         timestamptz
);

-- One live challenge per (install, new key): a replayed /install with the same
-- key resolves to the SAME pending challenge rather than stacking duplicates.
CREATE UNIQUE INDEX IF NOT EXISTS enrollment_challenges_one_pending
    ON enrollment_challenges (install_id, new_public_key_fp)
    WHERE status = 'pending';

CREATE INDEX IF NOT EXISTS enrollment_challenges_user_idx
    ON enrollment_challenges (mobile_user_id);
