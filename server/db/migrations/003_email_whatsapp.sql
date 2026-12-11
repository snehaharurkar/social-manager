-- Migration 003: Complete Multi-Tenant Email Automation & WhatsApp Business Tables

-- ===================== EMAIL TABLES (21) =====================
CREATE TABLE IF NOT EXISTS email_accounts (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  email_address TEXT NOT NULL,
  display_name TEXT,
  custom_label TEXT,
  avatar_url TEXT,
  sender_name TEXT,
  reply_to TEXT,
  signature_html TEXT,
  is_default INTEGER DEFAULT 0,
  daily_limit INTEGER DEFAULT 500,
  sent_today INTEGER DEFAULT 0,
  last_sent_date TEXT,
  oauth_access_token_enc TEXT,
  oauth_refresh_token_enc TEXT,
  token_expires_at BIGINT,
  scopes TEXT,
  smtp_host TEXT,
  smtp_port INTEGER,
  smtp_secure INTEGER DEFAULT 1,
  smtp_user TEXT,
  smtp_pass_enc TEXT,
  imap_host TEXT,
  imap_port INTEGER,
  imap_secure INTEGER DEFAULT 1,
  imap_user TEXT,
  imap_pass_enc TEXT,
  status TEXT DEFAULT 'active',
  last_error TEXT,
  last_synced_at TIMESTAMPTZ,
  sync_cursor TEXT,
  metadata_json JSONB,
  provider_account_id TEXT,
  connected_at TIMESTAMPTZ,
  last_reauth_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_accounts_ws ON email_accounts(workspace_id, status);

CREATE TABLE IF NOT EXISTS email_contacts (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  name TEXT,
  first_name TEXT,
  last_name TEXT,
  company TEXT,
  phone TEXT,
  job_title TEXT,
  source TEXT DEFAULT 'manual',
  lead_status TEXT DEFAULT 'new',
  lead_score INTEGER DEFAULT 20,
  tags_json JSONB DEFAULT '[]'::jsonb,
  custom_fields_json JSONB DEFAULT '{}'::jsonb,
  consent_status TEXT DEFAULT 'subscribed',
  unsubscribed_at TIMESTAMPTZ,
  bounced_at TIMESTAMPTZ,
  unsubscribe_token TEXT,
  last_emailed_at TIMESTAMPTZ,
  last_replied_at TIMESTAMPTZ,
  last_opened_at TIMESTAMPTZ,
  last_clicked_at TIMESTAMPTZ,
  emails_sent_count INTEGER DEFAULT 0,
  emails_replied_count INTEGER DEFAULT 0,
  assigned_to TEXT,
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, email),
  UNIQUE(unsubscribe_token)
);

CREATE TABLE IF NOT EXISTS email_contact_lists (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_contact_list_members (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  list_id BIGINT NOT NULL REFERENCES email_contact_lists(id) ON DELETE CASCADE,
  contact_id BIGINT NOT NULL REFERENCES email_contacts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(list_id, contact_id)
);

CREATE TABLE IF NOT EXISTS email_segments (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_templates (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  category TEXT DEFAULT 'general',
  subject TEXT,
  preheader TEXT,
  body_html TEXT NOT NULL,
  body_text TEXT,
  blocks_json JSONB,
  brand_config_json JSONB,
  is_system INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_campaigns (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  campaign_type TEXT DEFAULT 'newsletter',
  account_id TEXT REFERENCES email_accounts(id) ON DELETE SET NULL,
  template_id BIGINT REFERENCES email_templates(id) ON DELETE SET NULL,
  subject TEXT NOT NULL,
  preheader TEXT,
  body_html TEXT NOT NULL,
  body_text TEXT,
  list_id BIGINT REFERENCES email_contact_lists(id) ON DELETE SET NULL,
  segment_id BIGINT REFERENCES email_segments(id) ON DELETE SET NULL,
  segment_rules_json JSONB,
  exclude_unsubscribed INTEGER DEFAULT 1,
  track_opens INTEGER DEFAULT 1,
  track_clicks INTEGER DEFAULT 1,
  status TEXT DEFAULT 'draft',
  scheduled_at TIMESTAMPTZ,
  repeat_interval TEXT DEFAULT 'none',
  timezone TEXT DEFAULT 'UTC',
  total_recipients INTEGER DEFAULT 0,
  sent_count INTEGER DEFAULT 0,
  delivered_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  open_count INTEGER DEFAULT 0,
  click_count INTEGER DEFAULT 0,
  reply_count INTEGER DEFAULT 0,
  bounce_count INTEGER DEFAULT 0,
  unsubscribe_count INTEGER DEFAULT 0,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_em_campaigns_ws ON email_campaigns(workspace_id, status);

CREATE TABLE IF NOT EXISTS email_campaign_recipients (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id BIGINT NOT NULL REFERENCES email_campaigns(id) ON DELETE CASCADE,
  contact_id BIGINT REFERENCES email_contacts(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  variables_json JSONB DEFAULT '{}'::jsonb,
  status TEXT DEFAULT 'pending',
  message_row_id BIGINT,
  tracking_token TEXT,
  error_message TEXT,
  retry_count INTEGER DEFAULT 0,
  sent_at TIMESTAMPTZ,
  opened_at TIMESTAMPTZ,
  clicked_at TIMESTAMPTZ,
  replied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(campaign_id, email)
);

CREATE TABLE IF NOT EXISTS email_messages (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  provider_message_id TEXT,
  thread_id TEXT,
  message_id_header TEXT,
  in_reply_to TEXT,
  references_header TEXT,
  folder TEXT DEFAULT 'inbox',
  direction TEXT NOT NULL DEFAULT 'inbound',
  from_name TEXT,
  from_email TEXT,
  to_json JSONB DEFAULT '[]'::jsonb,
  cc_json JSONB DEFAULT '[]'::jsonb,
  bcc_json JSONB DEFAULT '[]'::jsonb,
  reply_to TEXT,
  subject TEXT,
  snippet TEXT,
  body_text TEXT,
  body_html TEXT,
  attachments_json JSONB DEFAULT '[]'::jsonb,
  has_attachments INTEGER DEFAULT 0,
  is_read INTEGER DEFAULT 0,
  is_starred INTEGER DEFAULT 0,
  is_urgent INTEGER DEFAULT 0,
  assigned_to TEXT,
  internal_notes TEXT,
  labels_json JSONB DEFAULT '[]'::jsonb,
  ai_category TEXT,
  ai_intent TEXT,
  ai_sentiment TEXT,
  ai_summary TEXT,
  ai_urgency_score INTEGER,
  ai_extracted_json JSONB,
  contact_id BIGINT REFERENCES email_contacts(id) ON DELETE SET NULL,
  campaign_id BIGINT REFERENCES email_campaigns(id) ON DELETE SET NULL,
  sequence_id BIGINT,
  automation_id BIGINT,
  tracking_token TEXT UNIQUE,
  opened_at TIMESTAMPTZ,
  open_count INTEGER DEFAULT 0,
  clicked_at TIMESTAMPTZ,
  click_count INTEGER DEFAULT 0,
  replied_at TIMESTAMPTZ,
  bounced_at TIMESTAMPTZ,
  status TEXT DEFAULT 'received',
  error_message TEXT,
  retry_count INTEGER DEFAULT 0,
  scheduled_at TIMESTAMPTZ,
  timezone TEXT DEFAULT 'UTC',
  sent_at TIMESTAMPTZ,
  received_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_em_acct_prov_msg ON email_messages(account_id, provider_message_id) WHERE provider_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_em_folder ON email_messages(workspace_id, account_id, folder, status);
CREATE INDEX IF NOT EXISTS idx_em_sched ON email_messages(status, scheduled_at);
CREATE INDEX IF NOT EXISTS idx_em_thread ON email_messages(thread_id);

CREATE TABLE IF NOT EXISTS email_automations (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT,
  trigger_type TEXT NOT NULL,
  trigger_config_json JSONB DEFAULT '{}'::jsonb,
  nodes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  edges_json JSONB DEFAULT '[]'::jsonb,
  account_id TEXT,
  is_active INTEGER DEFAULT 1,
  run_count INTEGER DEFAULT 0,
  last_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_automation_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  automation_id BIGINT NOT NULL REFERENCES email_automations(id) ON DELETE CASCADE,
  contact_id BIGINT REFERENCES email_contacts(id) ON DELETE SET NULL,
  email TEXT,
  trigger_event TEXT,
  context_json JSONB DEFAULT '{}'::jsonb,
  current_node_id TEXT,
  next_run_at TIMESTAMPTZ,
  status TEXT DEFAULT 'running',
  error_message TEXT,
  log_json JSONB DEFAULT '[]'::jsonb,
  dedup_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_em_auto_runs_due ON email_automation_runs(status, next_run_at);

CREATE TABLE IF NOT EXISTS email_sequences (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  sequence_type TEXT DEFAULT 'nurture',
  account_id TEXT,
  description TEXT,
  stop_on_reply INTEGER DEFAULT 1,
  stop_on_converted INTEGER DEFAULT 1,
  stop_on_unsubscribe INTEGER DEFAULT 1,
  quiet_hours_start TEXT DEFAULT '21:00',
  quiet_hours_end TEXT DEFAULT '08:00',
  timezone TEXT DEFAULT 'UTC',
  max_followups INTEGER DEFAULT 5,
  is_active INTEGER DEFAULT 1,
  enrolled_count INTEGER DEFAULT 0,
  completed_count INTEGER DEFAULT 0,
  replied_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_sequence_steps (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  sequence_id BIGINT NOT NULL REFERENCES email_sequences(id) ON DELETE CASCADE,
  step_order INTEGER NOT NULL,
  delay_value INTEGER DEFAULT 1,
  delay_unit TEXT DEFAULT 'days',
  subject TEXT NOT NULL,
  body_html TEXT NOT NULL,
  body_text TEXT,
  template_id BIGINT REFERENCES email_templates(id) ON DELETE SET NULL,
  use_ai INTEGER DEFAULT 0,
  ai_prompt TEXT,
  condition_json JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_sequence_enrollments (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  sequence_id BIGINT NOT NULL REFERENCES email_sequences(id) ON DELETE CASCADE,
  contact_id BIGINT REFERENCES email_contacts(id) ON DELETE SET NULL,
  email TEXT NOT NULL,
  account_id TEXT,
  current_step_order INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  next_run_at TIMESTAMPTZ,
  emails_sent INTEGER DEFAULT 0,
  last_sent_at TIMESTAMPTZ,
  stop_reason TEXT,
  retry_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(sequence_id, email)
);
CREATE INDEX IF NOT EXISTS idx_em_seq_due ON email_sequence_enrollments(status, next_run_at);

CREATE TABLE IF NOT EXISTS email_event_rules (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  event_type TEXT NOT NULL,
  account_id TEXT,
  recipient_mode TEXT DEFAULT 'contact',
  recipient_email TEXT,
  subject_template TEXT NOT NULL,
  body_html_template TEXT NOT NULL,
  template_id BIGINT REFERENCES email_templates(id) ON DELETE SET NULL,
  conditions_json JSONB DEFAULT '{}'::jsonb,
  is_enabled INTEGER DEFAULT 1,
  trigger_count INTEGER DEFAULT 0,
  last_triggered_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_followup_rules (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  scenario TEXT NOT NULL,
  account_id TEXT,
  delay_hours INTEGER DEFAULT 48,
  max_followups INTEGER DEFAULT 3,
  subject_template TEXT NOT NULL,
  body_template TEXT NOT NULL,
  use_ai INTEGER DEFAULT 0,
  ai_instructions TEXT,
  conditions_json JSONB DEFAULT '{}'::jsonb,
  stop_on_reply INTEGER DEFAULT 1,
  stop_on_converted INTEGER DEFAULT 1,
  working_hours_only INTEGER DEFAULT 1,
  is_active INTEGER DEFAULT 1,
  triggered_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_suppressions (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  reason TEXT DEFAULT 'unsubscribed',
  source TEXT DEFAULT 'user',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, email)
);

CREATE TABLE IF NOT EXISTS email_tasks (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  description TEXT,
  contact_id BIGINT REFERENCES email_contacts(id) ON DELETE SET NULL,
  email_message_id BIGINT REFERENCES email_messages(id) ON DELETE SET NULL,
  priority TEXT DEFAULT 'medium',
  status TEXT DEFAULT 'open',
  due_date TIMESTAMPTZ,
  assigned_to TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_delivery_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT,
  message_row_id BIGINT,
  campaign_id BIGINT,
  sequence_id BIGINT,
  automation_id BIGINT,
  event_rule_id BIGINT,
  recipient_email TEXT NOT NULL,
  subject TEXT,
  provider TEXT,
  status TEXT NOT NULL,
  provider_message_id TEXT,
  error_message TEXT,
  metadata_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT,
  actor TEXT DEFAULT 'system',
  action TEXT NOT NULL,
  target_type TEXT,
  target_id TEXT,
  details TEXT,
  status TEXT DEFAULT 'info',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS email_oauth_states (
  state_nonce TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  return_origin TEXT,
  account_id TEXT,
  expires_at BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ===================== WHATSAPP TABLES (21) =====================
CREATE TABLE IF NOT EXISTS whatsapp_accounts (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_name TEXT NOT NULL,
  business_name TEXT DEFAULT '',
  phone_number TEXT DEFAULT '',
  connection_type TEXT NOT NULL DEFAULT 'cloud_api',
  phone_number_id TEXT DEFAULT '',
  waba_id TEXT DEFAULT '',
  app_secret_enc TEXT,
  access_token_enc TEXT,
  verify_token TEXT DEFAULT 'social_manager_wa_token',
  profile_picture_url TEXT,
  business_profile_json JSONB DEFAULT '{}'::jsonb,
  status TEXT DEFAULT 'disconnected',
  last_error TEXT,
  last_tested_at TIMESTAMPTZ,
  last_webhook_at TIMESTAMPTZ,
  webhook_status TEXT DEFAULT 'unverified',
  is_default INTEGER DEFAULT 0,
  ai_config_json JSONB DEFAULT '{}'::jsonb,
  welcome_config_json JSONB DEFAULT '{}'::jsonb,
  messaging_settings_json JSONB DEFAULT '{}'::jsonb,
  ecommerce_config_json JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_accounts_ws ON whatsapp_accounts(workspace_id, status);

CREATE TABLE IF NOT EXISTS whatsapp_contacts (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  phone_number TEXT NOT NULL,
  name TEXT,
  email TEXT,
  location TEXT,
  source TEXT DEFAULT 'manual',
  status TEXT DEFAULT 'new',
  tags TEXT,
  notes TEXT,
  custom_fields_json JSONB DEFAULT '{}'::jsonb,
  opt_in_status TEXT DEFAULT 'opted_in',
  opted_out_at TIMESTAMPTZ,
  assigned_to TEXT,
  owner TEXT,
  lead_quality TEXT DEFAULT 'warm',
  lead_score INTEGER DEFAULT 20,
  intent TEXT,
  budget TEXT,
  requirements TEXT,
  urgency TEXT,
  ai_paused INTEGER DEFAULT 0,
  ai_paused_until TIMESTAMPTZ,
  ai_last_summary TEXT,
  last_contacted_at TIMESTAMPTZ,
  last_inbound_at TIMESTAMPTZ,
  is_important INTEGER DEFAULT 0,
  conversation_status TEXT DEFAULT 'open',
  unread_count INTEGER DEFAULT 0,
  list_ids_json JSONB DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, account_id, phone_number)
);
CREATE INDEX IF NOT EXISTS idx_wa_contacts_phone ON whatsapp_contacts(workspace_id, phone_number);

CREATE TABLE IF NOT EXISTS whatsapp_messages (
  id TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  phone_number TEXT NOT NULL,
  direction TEXT NOT NULL,
  sender_name TEXT,
  message_text TEXT NOT NULL,
  status TEXT DEFAULT 'sent',
  is_escalated INTEGER DEFAULT 0,
  external_message_id TEXT,
  message_type TEXT DEFAULT 'text',
  media_url TEXT,
  media_mime TEXT,
  media_filename TEXT,
  interactive_json JSONB,
  template_name TEXT,
  ai_generated INTEGER DEFAULT 0,
  model_used TEXT,
  delivery_error TEXT,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_messages_phone ON whatsapp_messages(workspace_id, phone_number);
CREATE INDEX IF NOT EXISTS idx_wa_msg_acct_phone ON whatsapp_messages(workspace_id, account_id, phone_number, created_at);
CREATE INDEX IF NOT EXISTS idx_wa_msg_ext ON whatsapp_messages(external_message_id);

CREATE TABLE IF NOT EXISTS whatsapp_lists (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_list_members (
  list_id BIGINT NOT NULL REFERENCES whatsapp_lists(id) ON DELETE CASCADE,
  contact_id BIGINT NOT NULL REFERENCES whatsapp_contacts(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (list_id, contact_id)
);

CREATE TABLE IF NOT EXISTS whatsapp_segments (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  rules_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_templates (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  meta_template_id TEXT,
  name TEXT NOT NULL,
  category TEXT DEFAULT 'UTILITY',
  language TEXT DEFAULT 'en_US',
  status TEXT DEFAULT 'LOCAL_DRAFT',
  header_type TEXT DEFAULT 'NONE',
  header_text TEXT DEFAULT '',
  body_text TEXT NOT NULL,
  footer_text TEXT DEFAULT '',
  buttons_json JSONB DEFAULT '[]'::jsonb,
  variables_json JSONB DEFAULT '[]'::jsonb,
  components_json JSONB DEFAULT '[]'::jsonb,
  rejection_reason TEXT,
  synced_from_meta INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(workspace_id, account_id, name, language)
);

CREATE TABLE IF NOT EXISTS whatsapp_campaigns (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  status TEXT DEFAULT 'draft',
  message_type TEXT DEFAULT 'text',
  body_text TEXT DEFAULT '',
  media_url TEXT,
  media_filename TEXT,
  template_name TEXT,
  template_language TEXT,
  template_params_json JSONB DEFAULT '[]'::jsonb,
  interactive_json JSONB,
  audience_filter_json JSONB DEFAULT '{}'::jsonb,
  excluded_contact_ids_json JSONB DEFAULT '[]'::jsonb,
  scheduled_at TIMESTAMPTZ,
  timezone TEXT DEFAULT 'UTC',
  total_recipients INTEGER DEFAULT 0,
  sent_count INTEGER DEFAULT 0,
  delivered_count INTEGER DEFAULT 0,
  read_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  reply_count INTEGER DEFAULT 0,
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_campaign_recipients (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  campaign_id BIGINT NOT NULL REFERENCES whatsapp_campaigns(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  contact_id BIGINT REFERENCES whatsapp_contacts(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  contact_name TEXT,
  status TEXT DEFAULT 'pending',
  external_message_id TEXT,
  error_message TEXT,
  sent_at TIMESTAMPTZ,
  delivered_at TIMESTAMPTZ,
  read_at TIMESTAMPTZ,
  replied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_camp_ext ON whatsapp_campaign_recipients(external_message_id);
CREATE INDEX IF NOT EXISTS idx_wa_camp_rec ON whatsapp_campaign_recipients(campaign_id, status);

CREATE TABLE IF NOT EXISTS whatsapp_scheduled_messages (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  title TEXT DEFAULT '',
  target_type TEXT DEFAULT 'contact',
  recipients_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  message_type TEXT DEFAULT 'text',
  content TEXT DEFAULT '',
  media_url TEXT,
  interactive_json JSONB,
  template_name TEXT,
  template_language TEXT DEFAULT 'en_US',
  template_params_json JSONB DEFAULT '[]'::jsonb,
  scheduled_at TIMESTAMPTZ NOT NULL,
  timezone TEXT DEFAULT 'UTC',
  recurrence TEXT DEFAULT 'none',
  status TEXT DEFAULT 'pending',
  sent_count INTEGER DEFAULT 0,
  failed_count INTEGER DEFAULT 0,
  error_message TEXT,
  retry_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_sched_due ON whatsapp_scheduled_messages(workspace_id, status, scheduled_at);

CREATE TABLE IF NOT EXISTS whatsapp_knowledge_sources (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  title TEXT NOT NULL,
  source_type TEXT DEFAULT 'faq',
  content TEXT NOT NULL,
  tags TEXT DEFAULT '',
  is_active INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_conversation_notes (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  contact_id BIGINT REFERENCES whatsapp_contacts(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  author TEXT DEFAULT 'Team',
  note_text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_workflows (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT DEFAULT '',
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  trigger_type TEXT NOT NULL DEFAULT 'incoming_message',
  trigger_config_json JSONB DEFAULT '{}'::jsonb,
  nodes_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  edges_json JSONB DEFAULT '[]'::jsonb,
  is_enabled INTEGER DEFAULT 1,
  is_draft INTEGER DEFAULT 0,
  run_count INTEGER DEFAULT 0,
  last_run_at TIMESTAMPTZ,
  last_status TEXT,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_workflow_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  workflow_id BIGINT NOT NULL REFERENCES whatsapp_workflows(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  contact_id BIGINT REFERENCES whatsapp_contacts(id) ON DELETE SET NULL,
  phone_number TEXT,
  trigger_event TEXT,
  context_json JSONB DEFAULT '{}'::jsonb,
  current_node_id TEXT,
  status TEXT DEFAULT 'pending',
  next_run_at TIMESTAMPTZ,
  step_history_json JSONB DEFAULT '[]'::jsonb,
  error_message TEXT,
  retry_count INTEGER DEFAULT 0,
  event_dedup_key TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_wf_runs_due ON whatsapp_workflow_runs(status, next_run_at);

CREATE TABLE IF NOT EXISTS whatsapp_followup_sequences (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  trigger_event TEXT DEFAULT 'inquiry_no_reply',
  steps_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  stop_on_reply INTEGER DEFAULT 1,
  stop_on_converted INTEGER DEFAULT 1,
  stop_on_opt_out INTEGER DEFAULT 1,
  respect_business_hours INTEGER DEFAULT 1,
  max_followups INTEGER DEFAULT 4,
  min_hours_between INTEGER DEFAULT 12,
  is_enabled INTEGER DEFAULT 1,
  enrolled_count INTEGER DEFAULT 0,
  completed_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_followup_enrollments (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  sequence_id BIGINT NOT NULL REFERENCES whatsapp_followup_sequences(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  contact_id BIGINT REFERENCES whatsapp_contacts(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  current_step INTEGER DEFAULT 0,
  status TEXT DEFAULT 'active',
  next_send_at TIMESTAMPTZ,
  stop_reason TEXT,
  context_json JSONB DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_wa_fup_due ON whatsapp_followup_enrollments(status, next_send_at);

CREATE TABLE IF NOT EXISTS whatsapp_flows (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  meta_flow_id TEXT,
  name TEXT NOT NULL,
  category TEXT DEFAULT 'OTHER',
  flow_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT DEFAULT 'DRAFT',
  endpoint_uri TEXT,
  submission_count INTEGER DEFAULT 0,
  sync_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_flow_submissions (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  flow_id BIGINT REFERENCES whatsapp_flows(id) ON DELETE SET NULL,
  account_id TEXT NOT NULL,
  contact_id BIGINT REFERENCES whatsapp_contacts(id) ON DELETE SET NULL,
  phone_number TEXT NOT NULL,
  response_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  crm_synced INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_ecommerce_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT NOT NULL,
  event_type TEXT NOT NULL,
  order_id TEXT,
  phone_number TEXT,
  customer_name TEXT,
  amount TEXT,
  currency TEXT DEFAULT 'INR',
  payload_json JSONB DEFAULT '{}'::jsonb,
  status TEXT DEFAULT 'processed',
  error_message TEXT,
  message_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_automation_logs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT,
  source_type TEXT NOT NULL,
  source_id TEXT,
  phone_number TEXT,
  event_name TEXT NOT NULL,
  status TEXT NOT NULL,
  details TEXT,
  error_message TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS whatsapp_webhook_events (
  event_key TEXT PRIMARY KEY,
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  account_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
