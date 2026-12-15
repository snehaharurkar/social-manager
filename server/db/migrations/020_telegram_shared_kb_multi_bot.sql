-- Migration 020: Shared knowledge base + multiple independent Telegram bots
--
-- ADDITIVE ONLY. No table, column or row is dropped, reset or rewritten.
--   * Existing bots, tokens, conversations, leads, destinations and polling
--     positions (channels.metadata.lastUpdateId) are not touched.
--   * The shared enquiry flow and knowledge base need no schema change: they are
--     workspace-level already; the code now makes every bot read them.

-- 1. Alerts can name the bot that sends them (NULL = the workspace default bot).
ALTER TABLE telegram_notification_rules
  ADD COLUMN IF NOT EXISTS bot_channel_id TEXT REFERENCES channels(id) ON DELETE SET NULL;

-- 2. Record which bot actually sent each alert.
ALTER TABLE telegram_notification_logs
  ADD COLUMN IF NOT EXISTS bot_channel_id TEXT;

-- 3. Keep today's alert routing unchanged after deploy. Until now an alert went
--    through the oldest active bot of the workspace; that bot becomes the
--    workspace's explicit, editable default alert bot. Workspaces that already
--    chose a default are left alone (ON CONFLICT DO NOTHING).
INSERT INTO settings (workspace_id, key, value)
SELECT DISTINCT ON (c.workspace_id) c.workspace_id, 'TELEGRAM_DEFAULT_BOT_ID', c.id
FROM channels c
WHERE c.platform = 'telegram' AND c.status = 'active'
ORDER BY c.workspace_id, c.created_at ASC
ON CONFLICT (workspace_id, key) DO NOTHING;
