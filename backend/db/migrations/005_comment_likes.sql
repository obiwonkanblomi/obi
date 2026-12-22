-- 005_comment_likes.sql
-- Likes on comments (and replies). Mirrors the post `likes` table shape.
CREATE TABLE IF NOT EXISTS comment_likes (
  comment_id UUID NOT NULL REFERENCES comments(id) ON DELETE CASCADE,
  user_id    UUID NOT NULL REFERENCES users(id)    ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (comment_id, user_id)
);

-- Serves the per-comment like count + viewer's liked-state in the comments feed.
CREATE INDEX IF NOT EXISTS idx_comment_likes_comment ON comment_likes(comment_id);
