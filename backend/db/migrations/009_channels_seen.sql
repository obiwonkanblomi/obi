-- 009_channels_seen.sql
-- Per-user "last seen" read marker for the Channels guide, mirroring the two
-- Street markers from 007. A single timestamp — NOT per-post tracking — used
-- to light a dot on the Channels tab icon and on individual guide rows when a
-- followed creator has broadcast something since the user last visited
-- Channels. No behavioral profiling.
ALTER TABLE users ADD COLUMN IF NOT EXISTS channels_seen TIMESTAMPTZ;
