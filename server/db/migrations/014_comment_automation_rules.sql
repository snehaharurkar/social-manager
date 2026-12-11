-- 014_comment_automation_rules.sql
-- Additive schema for Social Media Comment Automation rules (Link Automation + Autonomous AI Replies)
-- and explicit delivery channel tracking (public reply vs private DM).

CREATE TABLE IF NOT EXISTS comment_automation_rules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  rule_type TEXT NOT NULL DEFAULT 'link_automation' CHECK (rule_type IN ('link_automation', 'ai_reply')),
  channel_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  post_scope TEXT NOT NULL DEFAULT 'all' CHECK (post_scope IN ('all', 'specific')),
  post_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  trigger_phrases JSONB NOT NULL DEFAULT '[]'::jsonb,
  trigger_intents JSONB NOT NULL DEFAULT '[]'::jsonb,
  destination_url TEXT NULL,
  reply_template TEXT NULL,
  delivery_mode TEXT NOT NULL DEFAULT 'public_reply' CHECK (
    delivery_mode IN ('public_reply', 'private_dm', 'dm_with_public_fallback')
  ),
  autonomy_mode TEXT NOT NULL DEFAULT 'approval_required' CHECK (
    autonomy_mode IN ('approval_required', 'autonomous')
  ),
  knowledge_source_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  match_count INTEGER NOT NULL DEFAULT 0,
  last_triggered_at TIMESTAMPTZ NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_comment_automation_rules_ws
  ON comment_automation_rules (workspace_id, enabled, created_at DESC);

ALTER TABLE comment_reply_drafts
  ADD COLUMN IF NOT EXISTS matched_rule_id UUID NULL,
  ADD COLUMN IF NOT EXISTS delivery_channel TEXT NOT NULL DEFAULT 'public_reply',
  ADD COLUMN IF NOT EXISTS delivery_fallback_used BOOLEAN NOT NULL DEFAULT FALSE;
