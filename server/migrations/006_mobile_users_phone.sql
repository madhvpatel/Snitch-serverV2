-- Phone-primary identity (2026-07-15): the E.164 phone is the mobile account's
-- primary identifier; email becomes optional contact info added later via the
-- "finish account setup" flow. Legacy accounts keep phone_e164 NULL and log in
-- by email.
--
-- Must run BEFORE deploying a server whose pgProductionSpec includes this
-- column (fail-closed pg reads hydrate every spec column).

ALTER TABLE mobile_users
    ADD COLUMN IF NOT EXISTS phone_e164 text;

-- One account per phone. Partial: legacy rows are NULL.
CREATE UNIQUE INDEX IF NOT EXISTS mobile_users_phone_e164_unique
    ON mobile_users (phone_e164)
    WHERE phone_e164 IS NOT NULL;
