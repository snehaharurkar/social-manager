ALTER TABLE telegram_leads
  ADD COLUMN IF NOT EXISTS telegram_user_id TEXT;

ALTER TABLE telegram_messages
  ADD COLUMN IF NOT EXISTS telegram_user_id TEXT;

ALTER TABLE telegram_leads
  DROP CONSTRAINT IF EXISTS telegram_leads_workspace_id_bot_channel_id_chat_id_key;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_leads_legacy_chat_unique
  ON telegram_leads (workspace_id, bot_channel_id, chat_id)
  WHERE telegram_user_id IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_tg_leads_participant_unique
  ON telegram_leads (workspace_id, bot_channel_id, chat_id, telegram_user_id)
  WHERE telegram_user_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tg_messages_conversation
  ON telegram_messages (workspace_id, bot_channel_id, chat_id, telegram_user_id, created_at);
