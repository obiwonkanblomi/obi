-- 002 — Per-post Layer 2 watermark toggle.
--
-- Default TRUE: existing rows opt in retroactively, matching the
-- behavior the watermark middleware uses for any row that doesn't
-- yet have the column. Setting FALSE on a row makes the media
-- delivery handler skip the watermark sidecar and stream the
-- original bytes byte-for-byte.

ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS watermark_enabled BOOLEAN DEFAULT TRUE;
