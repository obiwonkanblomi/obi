-- 006_message_gif.sql
-- GIFs in DMs. gif_url holds a Giphy CDN URL, encrypted at rest like the body
-- and media_url (public URL, but kept consistent with the encryption posture).
ALTER TABLE messages ADD COLUMN IF NOT EXISTS gif_url TEXT;
