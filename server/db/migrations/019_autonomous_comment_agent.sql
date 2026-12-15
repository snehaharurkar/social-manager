-- 019_autonomous_comment_agent.sql
-- Additive, non-destructive schema for the Bounded Autonomous (Mode 4) comment agent:
--   * new comment statuses: 'skipped' (ineligible in Mode 4, reason recorded) and 'deferred'
--     (temporarily blocked by cooldown / daily limit / quiet hours / transient API error, retried later)
--   * per-comment decision + reasons + retry scheduling
--   * per-draft delivery retry scheduling
--   * per-channel sync health (last sync time, error, counts) and age cut-off for autonomous replies
-- No rows are deleted or rewritten. CHECK constraints are only widened (every existing value stays valid).

ALTER TABLE social_comments DROP CONSTRAINT IF EXISTS social_comments_status_check;
ALTER TABLE social_comments ADD CONSTRAINT social_comments_status_check CHECK (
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
    'failed',
    'skipped',
    'deferred'
  )
);

ALTER TABLE social_comments
  ADD COLUMN IF NOT EXISTS agent_decision TEXT NULL,
  ADD COLUMN IF NOT EXISTS agent_reasons JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS process_attempts INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS last_error TEXT NULL;

CREATE INDEX IF NOT EXISTS idx_social_comments_due_retry
  ON social_comments (status, next_attempt_at)
  WHERE status IN ('deferred', 'pending_approval', 'failed');

ALTER TABLE comment_reply_drafts
  ADD COLUMN IF NOT EXISTS next_retry_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_error_kind TEXT NULL;

ALTER TABLE comment_agent_settings
  ADD COLUMN IF NOT EXISTS max_comment_age_hours INTEGER NOT NULL DEFAULT 72,
  ADD COLUMN IF NOT EXISTS last_synced_at TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS last_sync_status TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_sync_error TEXT NULL,
  ADD COLUMN IF NOT EXISTS last_sync_stats JSONB NOT NULL DEFAULT '{}'::jsonb;
