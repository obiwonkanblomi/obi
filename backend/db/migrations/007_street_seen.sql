-- 007_street_seen.sql
-- Per-user "last seen" read markers for the two Street feeds (Main / Private).
-- A single timestamp each — NOT per-post tracking — used to float genuinely-new
-- posts to the top (newest-first) and mark them NEW until the user leaves the
-- feed, after which they rejoin the shuffled pool. No behavioral profiling.
ALTER TABLE users ADD COLUMN IF NOT EXISTS street_seen_main    TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN IF NOT EXISTS street_seen_private TIMESTAMPTZ;
