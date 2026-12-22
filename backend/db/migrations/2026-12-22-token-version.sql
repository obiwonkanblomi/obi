-- Session revocation: bump users.token_version to invalidate every access token
-- issued before the bump. Checked on every authenticated request.
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;
