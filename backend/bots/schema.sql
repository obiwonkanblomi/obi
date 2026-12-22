-- Schema for the LLM-driven bot system. Idempotent; safe to re-run.
-- bot_personas: one row per LLM-driven bot. Identifies them and stores
-- the behavioral config the scheduler reads on every tick.
CREATE TABLE IF NOT EXISTS bot_personas (
  user_id                UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  category               VARCHAR(16) NOT NULL,
  archetype              TEXT NOT NULL,
  voice                  TEXT NOT NULL,
  topics                 JSONB NOT NULL,
  active_hour_start      SMALLINT NOT NULL,
  active_hour_end        SMALLINT NOT NULL,
  daily_posts_target     SMALLINT NOT NULL,
  daily_likes_target     SMALLINT NOT NULL,
  daily_comments_target  SMALLINT NOT NULL,
  daily_reposts_target   SMALLINT NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bot_personas_category_idx ON bot_personas (category);

-- bot_state: per-bot mutable counters and scheduling. Resets daily.
CREATE TABLE IF NOT EXISTS bot_state (
  user_id            UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  day_bucket         DATE NOT NULL,
  posts_today        SMALLINT NOT NULL DEFAULT 0,
  likes_today        SMALLINT NOT NULL DEFAULT 0,
  comments_today     SMALLINT NOT NULL DEFAULT 0,
  reposts_today      SMALLINT NOT NULL DEFAULT 0,
  follows_today      SMALLINT NOT NULL DEFAULT 0,
  last_action_at     TIMESTAMPTZ,
  next_scheduled_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS bot_state_next_scheduled_idx ON bot_state (next_scheduled_at);
