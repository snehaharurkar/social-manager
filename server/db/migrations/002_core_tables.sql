-- Migration 002: Core Social, Channels, Calling, Instagram, Telegram & Security Replay Tables
CREATE TABLE IF NOT EXISTS settings (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  key TEXT NOT NULL,
  value TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, key)
);

CREATE TABLE IF NOT EXISTS channels (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  platform_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  custom_label TEXT,
  username TEXT,
  avatar_url TEXT,
  access_token TEXT NOT NULL,
  refresh_token TEXT,
  token_expires_at BIGINT,
  metadata JSONB DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_channels_ws_plat ON channels(workspace_id, platform, status);

CREATE TABLE IF NOT EXISTS rules (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  platform TEXT DEFAULT 'all',
  trigger_type TEXT DEFAULT 'contains',
  keywords TEXT NOT NULL,
  reply_template TEXT NOT NULL,
  use_ai_polish INTEGER DEFAULT 0,
  ai_prompt TEXT,
  cooldown_seconds INTEGER DEFAULT 60,
  is_active INTEGER DEFAULT 1,
  match_count INTEGER DEFAULT 0,
  description TEXT,
  conditions_json JSONB,
  actions_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rules_ws_active ON rules(workspace_id, is_active);

CREATE TABLE IF NOT EXISTS scheduled_posts (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  title TEXT,
  content TEXT NOT NULL DEFAULT '',
  media_url TEXT,
  scheduled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status TEXT DEFAULT 'pending',
  published_at TIMESTAMPTZ,
  error_message TEXT,
  privacy_status TEXT DEFAULT 'public',
  media_type TEXT,
  published_url TEXT,
  is_draft INTEGER DEFAULT 0,
  retry_count INTEGER DEFAULT 0,
  tags TEXT,
  batch_id TEXT,
  hashtags TEXT,
  link_url TEXT,
  platform_meta_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_sched_posts_ws_due ON scheduled_posts(workspace_id, status, is_draft, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_sched_posts_batch ON scheduled_posts(batch_id);

CREATE TABLE IF NOT EXISTS comments (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  parent_id TEXT,
  video_or_post_id TEXT NOT NULL,
  post_title TEXT,
  author_name TEXT NOT NULL,
  author_avatar TEXT,
  author_id TEXT,
  text TEXT NOT NULL,
  replied INTEGER DEFAULT 0,
  reply_text TEXT,
  published_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_comments_ws_replied ON comments(workspace_id, replied, published_at DESC);

CREATE TABLE IF NOT EXISTS activity_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  details TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_activity_ws_created ON activity_logs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS automation_executions (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  rule_id BIGINT REFERENCES rules(id) ON DELETE SET NULL,
  rule_name TEXT,
  platform TEXT NOT NULL,
  trigger_type TEXT NOT NULL,
  input_content TEXT,
  author_name TEXT,
  status TEXT NOT NULL,
  action_taken TEXT,
  output_content TEXT,
  execution_time_ms INTEGER DEFAULT 0,
  error_details TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_automation_exec_ws_created ON automation_executions(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS brand_knowledge (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  category TEXT DEFAULT 'faq',
  content TEXT NOT NULL,
  tags TEXT,
  is_active INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_brand_knowledge_ws_cat ON brand_knowledge(workspace_id, category);

CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT DEFAULT 'general',
  level TEXT DEFAULT 'info',
  is_read INTEGER DEFAULT 0,
  link_tab TEXT,
  link_id TEXT,
  metadata_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_notifications_ws_unread ON notifications(workspace_id, is_read, created_at DESC);

CREATE TABLE IF NOT EXISTS calling_campaigns (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  file_name TEXT,
  total_leads INTEGER DEFAULT 0,
  completed_calls INTEGER DEFAULT 0,
  status TEXT DEFAULT 'idle',
  call_script TEXT,
  delay_seconds INTEGER DEFAULT 8,
  assistant_id TEXT,
  max_attempts INTEGER DEFAULT 3,
  batch_size INTEGER DEFAULT 5,
  calling_window_start TEXT DEFAULT '10:00',
  calling_window_end TEXT DEFAULT '19:00',
  timezone TEXT DEFAULT 'Asia/Kolkata',
  concurrency_limit INTEGER DEFAULT 1,
  interested_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  provider TEXT DEFAULT 'vapi',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_calling_campaigns_ws ON calling_campaigns(workspace_id, status);

CREATE TABLE IF NOT EXISTS calling_leads (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id BIGINT REFERENCES calling_campaigns(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  phone_number TEXT NOT NULL,
  email TEXT,
  interest TEXT,
  notes TEXT,
  call_status TEXT DEFAULT 'pending',
  call_attempts INTEGER DEFAULT 0,
  last_called_at TIMESTAMPTZ,
  call_duration INTEGER DEFAULT 0,
  call_transcript TEXT,
  follow_up_date TIMESTAMPTZ,
  follow_up_notes TEXT,
  follow_up_status TEXT DEFAULT 'pending',
  external_call_id TEXT,
  recording_url TEXT,
  company TEXT,
  lead_source TEXT DEFAULT 'manual',
  consent_status TEXT DEFAULT 'consented',
  do_not_contact INTEGER DEFAULT 0,
  custom_fields JSONB,
  interest_level TEXT DEFAULT 'medium',
  last_call_outcome TEXT,
  end_reason TEXT,
  provider TEXT DEFAULT 'vapi',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_calling_leads_ws_campaign ON calling_leads(workspace_id, campaign_id);
CREATE INDEX IF NOT EXISTS idx_calling_leads_ws_phone ON calling_leads(workspace_id, phone_number);
CREATE INDEX IF NOT EXISTS idx_calling_leads_ws_followup ON calling_leads(workspace_id, follow_up_date);

CREATE TABLE IF NOT EXISTS call_logs (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  lead_id BIGINT REFERENCES calling_leads(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  lead_name TEXT,
  direction TEXT DEFAULT 'outbound',
  duration INTEGER DEFAULT 0,
  status TEXT NOT NULL,
  transcript TEXT,
  outcome TEXT,
  external_call_id TEXT,
  recording_url TEXT,
  campaign_id BIGINT REFERENCES calling_campaigns(id) ON DELETE SET NULL,
  end_reason TEXT,
  ai_summary TEXT,
  customer_intent TEXT,
  objections TEXT,
  questions_asked TEXT,
  interest_level TEXT,
  next_action TEXT,
  cost DOUBLE PRECISION DEFAULT 0,
  provider TEXT DEFAULT 'vapi',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_call_logs_ws_created ON call_logs(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS do_not_contact (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  phone_number TEXT NOT NULL,
  reason TEXT,
  source TEXT DEFAULT 'manual',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, phone_number)
);

CREATE TABLE IF NOT EXISTS instagram_leads (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  ig_username TEXT NOT NULL,
  full_name TEXT,
  source TEXT DEFAULT 'direct_message',
  status TEXT DEFAULT 'new',
  tags TEXT DEFAULT 'lead',
  notes TEXT,
  last_interaction_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, ig_username)
);

CREATE TABLE IF NOT EXISTS instagram_messages (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  ig_username TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender_name TEXT,
  message_text TEXT NOT NULL,
  status TEXT DEFAULT 'sent',
  is_escalated INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ig_messages_ws_user ON instagram_messages(workspace_id, ig_username);

CREATE TABLE IF NOT EXISTS telegram_destinations (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  label TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  dest_type TEXT DEFAULT 'channel',
  bot_channel_id TEXT NOT NULL,
  title TEXT,
  username TEXT,
  can_post INTEGER DEFAULT 1,
  member_status TEXT,
  status TEXT DEFAULT 'active',
  last_error TEXT,
  is_active INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, bot_channel_id, chat_id)
);

CREATE TABLE IF NOT EXISTS telegram_commands (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  bot_channel_id TEXT DEFAULT '',
  command TEXT NOT NULL,
  description TEXT NOT NULL,
  response_text TEXT NOT NULL,
  reply_markup_json JSONB,
  is_active INTEGER DEFAULT 1,
  sort_order INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, bot_channel_id, command)
);

CREATE TABLE IF NOT EXISTS telegram_leads (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  bot_channel_id TEXT DEFAULT '',
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  source TEXT DEFAULT 'bot_direct',
  status TEXT DEFAULT 'new',
  tags TEXT DEFAULT 'lead',
  notes TEXT,
  bot_paused INTEGER DEFAULT 0,
  last_interaction_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, bot_channel_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_tg_leads_ws_chat ON telegram_leads(workspace_id, chat_id);

CREATE TABLE IF NOT EXISTS telegram_messages (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender_name TEXT,
  message_text TEXT NOT NULL,
  status TEXT DEFAULT 'sent',
  is_escalated INTEGER DEFAULT 0,
  message_type TEXT DEFAULT 'text',
  media_url TEXT,
  reply_markup_json JSONB,
  ai_generated INTEGER DEFAULT 0,
  model_used TEXT,
  escalated_reason TEXT,
  bot_channel_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tg_messages_ws_chat ON telegram_messages(workspace_id, chat_id);

CREATE TABLE IF NOT EXISTS telegram_broadcasts (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT,
  audience TEXT DEFAULT 'all',
  message_type TEXT DEFAULT 'text',
  content TEXT,
  media_url TEXT,
  link_url TEXT,
  reply_markup_json JSONB,
  poll_config_json JSONB,
  total_targets INTEGER DEFAULT 0,
  delivered_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  status TEXT DEFAULT 'completed',
  results_json JSONB,
  bot_channel_id TEXT,
  destination_ids_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS telegram_scheduled_messages (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT,
  chat_id TEXT NOT NULL,
  message_type TEXT NOT NULL DEFAULT 'text',
  content TEXT,
  media_url TEXT,
  link_url TEXT,
  disable_link_preview INTEGER DEFAULT 0,
  reply_markup_json JSONB,
  poll_config_json JSONB,
  scheduled_at TIMESTAMPTZ NOT NULL,
  repeat_interval TEXT DEFAULT 'none',
  status TEXT DEFAULT 'pending',
  sent_at TIMESTAMPTZ,
  last_error TEXT,
  retry_count INTEGER DEFAULT 0,
  telegram_message_id TEXT,
  dispatch_key TEXT,
  bot_channel_id TEXT,
  destination_id BIGINT REFERENCES telegram_destinations(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_tg_sched_ws_due ON telegram_scheduled_messages(workspace_id, status, scheduled_at);

CREATE TABLE IF NOT EXISTS telegram_notification_rules (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  event_type TEXT NOT NULL,
  description TEXT,
  chat_id TEXT,
  template TEXT NOT NULL,
  is_enabled INTEGER DEFAULT 1,
  include_link_preview INTEGER DEFAULT 0,
  trigger_count INTEGER DEFAULT 0,
  last_triggered_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS telegram_notification_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  rule_id BIGINT REFERENCES telegram_notification_rules(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  chat_id TEXT,
  message_text TEXT,
  payload_json JSONB,
  status TEXT NOT NULL,
  error_message TEXT,
  telegram_message_id TEXT,
  event_dedup_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS webhook_replay_events (
  id TEXT PRIMARY KEY,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  event_key TEXT NOT NULL,
  received_at BIGINT NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_webhook_replay_exp ON webhook_replay_events(expires_at);
