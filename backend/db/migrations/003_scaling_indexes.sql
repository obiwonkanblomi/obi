-- 003_scaling_indexes.sql
--
-- Hot-path indexes for the social graph. Before this, the core tables
-- (follows / posts / likes / comments / notifications) carried only their
-- primary keys, so every profile view, feed build, like/comment count, and
-- notification poll was a sequential scan that degrades linearly as rows
-- grow. These make the highest-traffic reads index-backed.
--
-- All CONCURRENTLY + IF NOT EXISTS so this is online-safe and idempotent
-- (re-runnable). CONCURRENTLY cannot run inside a transaction block — run
-- these statements outside any BEGIN/COMMIT (psql runs them auto-committed
-- one at a time by default).

-- follows: the PK (follower_id, following_id) serves "who do I follow" but
-- NOT the reverse. Every follower-count, go-live fan-out, and discovery
-- JOIN filters on following_id. Highest-value index in the system.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_follows_following ON follows(following_id);

-- posts: author lookups (profile grids, home feed) + chronological sort +
-- rebroadcast resolution. Partial on the ubiquitous deleted_at IS NULL.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_user_created ON posts(user_id, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_created ON posts(created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_posts_original ON posts(original_post_id) WHERE original_post_id IS NOT NULL;

-- likes / comments: per-post counts computed on every feed row.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_likes_post ON likes(post_id);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_comments_post_created ON comments(post_id, created_at);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_comments_user ON comments(user_id);

-- notifications: grows fastest of any table (one row per like/comment/
-- follow/live fan-out) and is polled on an interval by every open client.
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC);
CREATE INDEX CONCURRENTLY IF NOT EXISTS idx_notifications_user_unread ON notifications(user_id) WHERE read = false;
