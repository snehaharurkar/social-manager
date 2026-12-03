-- 010_comment_engagement_agent.sql
-- Phase 3: Production AI Comment Engagement Agent tables (Instagram, Facebook, YouTube).
-- Reuses workspaces, channels, comments, brand_knowledge, instagram_leads, tool_executions, missions.

CREATE TABLE IF NOT EXISTS comment_agent_settings (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  autonomy_mode TEXT NOT NULL DEFAULT 'approval_required' CHECK (
    autonomy_mode IN ('disabled', 'suggestions_only', 'approval_required', 'autonomous')
  ),
  confidence_threshold NUMERIC(4, 3) NOT NULL DEFAULT 0.850,
  max_daily_replies INTEGER NOT NULL DEFAULT 50,
  reply_cooldown_seconds INTEGER NOT NULL DEFAULT 30,
  allowed_intents JSONB NOT NULL DEFAULT '["pricing_enquiry","product_enquiry","course_enquiry","curriculum_enquiry","eligibility_enquiry","enrolment_intent","purchase_intent","general_question","positive_feedback"]'::jsonb,
  blocked_topics JSONB NOT NULL DEFAULT '["refund","lawsuit","medical","bank_details","password","otp"]'::jsonb,
  supported_languages JSONB NOT NULL DEFAULT '["en","es","de","fr","hi","ta"]'::jsonb,
  brand_voice TEXT NULL,
  quiet_hours JSONB NOT NULL DEFAULT '{"enabled":false,"startHour":22,"endHour":7,"timezone":"UTC"}'::jsonb,
  emergency_paused BOOLEAN NOT NULL DEFAULT FALSE,
  escalation_rules JSONB NOT NULL DEFAULT '{"alwaysEscalateRefunds":true,"alwaysEscalateComplaints":true,"alwaysEscalateMissingKnowledge":true}'::jsonb,
  updated_by TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, channel_id)
);

CREATE INDEX IF NOT EXISTS idx_comment_agent_settings_ws
  ON comment_agent_settings (workspace_id, autonomy_mode);

CREATE TABLE IF NOT EXISTS comment_conversations (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('instagram', 'facebook', 'youtube')),
  post_id TEXT NOT NULL DEFAULT '',
  participant_id TEXT NULL,
  participant_username TEXT NULL,
  participant_name TEXT NOT NULL DEFAULT 'User',
  lead_id BIGINT NULL,
  turn_count INTEGER NOT NULL DEFAULT 0,
  last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_comment_conv_lookup
  ON comment_conversations (workspace_id, channel_id, platform, participant_username, post_id);

CREATE TABLE IF NOT EXISTS social_comments (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('instagram', 'facebook', 'youtube')),
  platform_comment_id TEXT NOT NULL,
  parent_comment_id TEXT NULL,
  root_comment_id TEXT NULL,
  post_id TEXT NOT NULL DEFAULT '',
  post_title TEXT NULL,
  post_caption TEXT NULL,
  author_id TEXT NULL,
  author_username TEXT NULL,
  author_name TEXT NOT NULL,
  comment_text TEXT NOT NULL,
  commented_at TIMESTAMPTZ NULL,
  conversation_id UUID NULL REFERENCES comment_conversations(id) ON DELETE SET NULL,
  lead_id BIGINT NULL,
  status TEXT NOT NULL DEFAULT 'received' CHECK (
    status IN (
      'received',
      'analyzing',
      'analyzed',
      'pending_approval',
      'approved',
      'publishing',
      'published',
      'escalated',
      'ignored',
      'rejected',
      'failed'
    )
  ),
  is_own_reply BOOLEAN NOT NULL DEFAULT FALSE,
  duplicate_count INTEGER NOT NULL DEFAULT 0,
  raw_metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, platform, platform_comment_id)
);

CREATE INDEX IF NOT EXISTS idx_social_comments_ws_status
  ON social_comments (workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_social_comments_channel
  ON social_comments (workspace_id, channel_id, platform, created_at DESC);

CREATE TABLE IF NOT EXISTS comment_analysis (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  social_comment_id UUID NOT NULL REFERENCES social_comments(id) ON DELETE CASCADE,
  intent TEXT NOT NULL,
  sentiment TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'en',
  confidence NUMERIC(4, 3) NOT NULL DEFAULT 0,
  risk_level TEXT NOT NULL DEFAULT 'MEDIUM',
  recommended_action TEXT NOT NULL,
  requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
  escalation_reason TEXT NULL,
  knowledge_sources JSONB NOT NULL DEFAULT '[]'::jsonb,
  knowledge_gaps JSONB NOT NULL DEFAULT '[]'::jsonb,
  guard_findings JSONB NOT NULL DEFAULT '{}'::jsonb,
  ai_request_id TEXT NULL,
  provider TEXT NULL,
  model TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (social_comment_id)
);

CREATE INDEX IF NOT EXISTS idx_comment_analysis_ws_intent
  ON comment_analysis (workspace_id, intent, sentiment, created_at DESC);

CREATE TABLE IF NOT EXISTS comment_reply_drafts (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  social_comment_id UUID NOT NULL REFERENCES social_comments(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('instagram', 'facebook', 'youtube')),
  draft_text TEXT NOT NULL,
  edited_text TEXT NULL,
  final_text TEXT NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (
    status IN (
      'draft',
      'pending_approval',
      'approved',
      'publishing',
      'published',
      'delivery_unconfirmed',
      'rejected',
      'escalated',
      'failed'
    )
  ),
  idempotency_key TEXT NOT NULL,
  tool_execution_id UUID NULL REFERENCES tool_executions(id) ON DELETE SET NULL,
  approval_ref TEXT NULL,
  approved_by TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  rejected_by TEXT NULL,
  rejection_reason TEXT NULL,
  provider_reply_id TEXT NULL,
  verified_at TIMESTAMPTZ NULL,
  delivery_attempts INTEGER NOT NULL DEFAULT 0,
  failure_reason TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, idempotency_key)
);

CREATE INDEX IF NOT EXISTS idx_comment_reply_drafts_ws_status
  ON comment_reply_drafts (workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS comment_lead_links (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
  platform TEXT NOT NULL CHECK (platform IN ('instagram', 'facebook', 'youtube')),
  participant_key TEXT NOT NULL,
  conversation_id UUID NULL REFERENCES comment_conversations(id) ON DELETE SET NULL,
  last_comment_id UUID NULL REFERENCES social_comments(id) ON DELETE SET NULL,
  crm_table TEXT NOT NULL,
  crm_record_id TEXT NOT NULL,
  crm_path TEXT NOT NULL DEFAULT 'crm',
  qualification_status TEXT NOT NULL DEFAULT 'interested',
  intent TEXT NOT NULL,
  lead_score INTEGER NOT NULL DEFAULT 60,
  follow_up_required BOOLEAN NOT NULL DEFAULT TRUE,
  follow_up_notes TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (workspace_id, channel_id, participant_key)
);

CREATE TABLE IF NOT EXISTS comment_events (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  social_comment_id UUID NOT NULL REFERENCES social_comments(id) ON DELETE CASCADE,
  draft_id UUID NULL REFERENCES comment_reply_drafts(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  actor_id TEXT NULL,
  message TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_comment_events_comment
  ON comment_events (workspace_id, social_comment_id, created_at ASC);
