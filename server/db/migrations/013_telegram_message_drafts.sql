-- Migration 013: Saved drafts & configurations for Telegram Message & Poll Builder
CREATE TABLE IF NOT EXISTS telegram_message_drafts (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  bot_channel_id TEXT NOT NULL DEFAULT '',
  draft_name TEXT NOT NULL DEFAULT 'Untitled Draft',
  message_type TEXT NOT NULL DEFAULT 'text',
  send_mode TEXT NOT NULL DEFAULT 'now',
  target_mode TEXT NOT NULL DEFAULT 'destinations',
  destination_ids_json JSONB DEFAULT '[]'::jsonb,
  chat_id TEXT DEFAULT '',
  audience TEXT NOT NULL DEFAULT 'subscribers',
  target_status TEXT NOT NULL DEFAULT 'all',
  title TEXT DEFAULT '',
  content TEXT DEFAULT '',
  media_url TEXT DEFAULT '',
  link_url TEXT DEFAULT '',
  disable_link_preview INTEGER NOT NULL DEFAULT 0,
  keyboard_type TEXT NOT NULL DEFAULT 'none',
  button_rows_json JSONB DEFAULT '[]'::jsonb,
  one_time_reply_keyboard INTEGER NOT NULL DEFAULT 1,
  reply_markup_json JSONB,
  poll_config_json JSONB,
  scheduled_at TEXT DEFAULT '',
  repeat_interval TEXT NOT NULL DEFAULT 'none',
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tg_drafts_ws_bot_updated
  ON telegram_message_drafts(workspace_id, bot_channel_id, updated_at DESC);
