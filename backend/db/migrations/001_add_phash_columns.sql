-- 001 — Perceptual hashes on posts.
--
-- Layer 1 of the content-protection stack. Populated at upload time
-- by services/phash-service. Both columns are nullable: a given
-- post is either image XOR video, never both, and posts created
-- before this migration have neither.
--
-- Indexes are plain btree — they only support exact-match lookups
-- (i.e. "do we already know this exact hash?"). Hamming-distance
-- similarity queries need either a pg_trgm-style extension on the
-- hex form or an in-process scan; out of scope for this migration.
--
-- Idempotent so it's safe to re-run during deploys.

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS phash_image VARCHAR(32),
  ADD COLUMN IF NOT EXISTS phash_video VARCHAR(64);

CREATE INDEX IF NOT EXISTS idx_posts_phash_image ON posts(phash_image)
  WHERE phash_image IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_posts_phash_video ON posts(phash_video)
  WHERE phash_video IS NOT NULL;
