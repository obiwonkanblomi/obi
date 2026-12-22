-- 004_big_three_enforcement.sql
--
-- Reactive Big Three (CSAM / terror / animal-abuse) enforcement. Obi does NOT
-- proactively scan (privacy by default) — but the moment a violation is
-- identified, an admin can take swift, atomic action. This adds the state
-- those actions need. See project memory: obi-big-three-response.

-- Hard ban. auth.js already SELECTs the user row on every request, so setting
-- banned_at instantly invalidates every active session on the account's next
-- request and blocks re-login — no token versioning required.
ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_at     TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS banned_reason TEXT;

-- Legal hold: exempt the account + its media from any future purge/cleanup so
-- evidence can't evaporate before it's handed to authorities.
ALTER TABLE users ADD COLUMN IF NOT EXISTS legal_hold BOOLEAN DEFAULT FALSE;

-- Immutable-ish audit trail of moderation actions (who / what / when / why).
-- target_user_id is intentionally NOT a foreign key so the log survives even
-- if the target row is ever removed.
CREATE TABLE IF NOT EXISTS moderation_log (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id       UUID,
  actor_username TEXT,
  target_user_id UUID,
  target_username TEXT,
  action         TEXT NOT NULL,
  reason         TEXT,
  notes          TEXT,
  meta           JSONB DEFAULT '{}',
  created_at     TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_modlog_target ON moderation_log(target_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_modlog_created ON moderation_log(created_at DESC);
