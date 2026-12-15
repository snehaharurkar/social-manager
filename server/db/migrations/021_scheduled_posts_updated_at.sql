-- Migration 021: Add scheduled_posts.updated_at
--
-- ADDITIVE ONLY. The scheduled-publish path (server/services/scheduler.js) writes
-- updated_at on every status change, but the column was never created, so every
-- scheduled post failed with "column updated_at does not exist" and stayed pending.
-- "Publish now" (server/routes/posts.js) never wrote it, which is why it still worked.
ALTER TABLE scheduled_posts
  ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
