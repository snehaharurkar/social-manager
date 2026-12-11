-- Migration 015: Store multi-file media_items arrays cleanly for Telegram drafts, scheduled messages, broadcasts, and scheduled posts
ALTER TABLE telegram_message_drafts
  ADD COLUMN IF NOT EXISTS media_items_json JSONB DEFAULT '[]'::jsonb;

ALTER TABLE telegram_scheduled_messages
  ADD COLUMN IF NOT EXISTS media_items_json JSONB DEFAULT '[]'::jsonb;

ALTER TABLE telegram_broadcasts
  ADD COLUMN IF NOT EXISTS media_items_json JSONB DEFAULT '[]'::jsonb;

ALTER TABLE scheduled_posts
  ADD COLUMN IF NOT EXISTS media_items_json JSONB DEFAULT '[]'::jsonb;
