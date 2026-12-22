-- Enable UUID generation
CREATE EXTENSION IF NOT EXISTS "pgcrypto";

-- Users
CREATE TABLE users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  username VARCHAR(50) UNIQUE NOT NULL,
  email VARCHAR(255) UNIQUE NOT NULL,
  obi_email VARCHAR(255) UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  display_name VARCHAR(100),
  bio TEXT,
  avatar_url TEXT,
  is_verified BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Posts
CREATE TABLE posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  caption TEXT,
  media_url TEXT,
  media_type VARCHAR(20) CHECK (media_type IN ('image', 'video', 'text')),
  fingerprint VARCHAR(255),
  -- Perceptual hashes (Layer 1 of content protection). Populated at
  -- upload time by services/phash-service. Image XOR video — never
  -- both. See backend/db/migrations/001_add_phash_columns.sql.
  phash_image VARCHAR(32),
  phash_video VARCHAR(64),
  -- Layer 2 (forensic watermarking) per-post opt-out. Defaults TRUE
  -- so new posts are watermarked. Set FALSE for public-domain or
  -- raw-asset releases — the delivery middleware serves the
  -- original bytes when this is FALSE.
  watermark_enabled BOOLEAN DEFAULT TRUE,
  crawler_enabled BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
CREATE INDEX idx_posts_phash_image ON posts(phash_image) WHERE phash_image IS NOT NULL;
CREATE INDEX idx_posts_phash_video ON posts(phash_video) WHERE phash_video IS NOT NULL;

-- Follows
CREATE TABLE follows (
  follower_id UUID REFERENCES users(id) ON DELETE CASCADE,
  following_id UUID REFERENCES users(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (follower_id, following_id)
);

-- Likes
CREATE TABLE likes (
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (user_id, post_id)
);

-- Comments
CREATE TABLE comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE,
  content TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Ownership certificates
CREATE TABLE ownership_certificates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE,
  fingerprint VARCHAR(255) NOT NULL,
  certificate_data JSONB NOT NULL,
  signature TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Crawler matches (stolen content found)
CREATE TABLE crawler_matches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  match_url TEXT NOT NULL,
  confidence_score DECIMAL(5,2),
  status VARCHAR(20) DEFAULT 'pending'
    CHECK (status IN ('pending', 'dmca_sent', 'resolved', 'ignored')),
  detected_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- DMCA notices
CREATE TABLE dmca_notices (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  match_id UUID REFERENCES crawler_matches(id) ON DELETE CASCADE,
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  post_id UUID REFERENCES posts(id) ON DELETE CASCADE,
  infringing_url TEXT NOT NULL,
  platform VARCHAR(100),
  notice_sent_at TIMESTAMPTZ,
  response_received_at TIMESTAMPTZ,
  status VARCHAR(20) DEFAULT 'draft'
    CHECK (status IN ('draft', 'sent', 'responded', 'resolved', 'escalated')),
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Notifications
CREATE TABLE notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id) ON DELETE CASCADE,
  type VARCHAR(50) NOT NULL,
  title TEXT NOT NULL,
  body TEXT,
  data JSONB,
  read BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW()
);
