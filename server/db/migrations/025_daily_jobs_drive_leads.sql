-- Migration 025: Daily jobs from Google Drive, sent to Telegram leads
--
-- ADDITIVE ONLY. Adds one empty (NULL) column and one new table. No existing row is
-- changed, moved or deleted.
--
--   telegram_leads.daily_jobs_opt_out_at  set when a lead sends /stopjobs, cleared by
--                                         /startjobs. NULL (every existing lead) means
--                                         the lead can get the daily jobs message.
--   daily_jobs_lead_sends                 one row per run + chat, so a retried or
--                                         restarted run never messages a lead twice.

ALTER TABLE telegram_leads ADD COLUMN IF NOT EXISTS daily_jobs_opt_out_at TIMESTAMPTZ;

CREATE TABLE IF NOT EXISTS daily_jobs_lead_sends (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES daily_jobs_runs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  bot_channel_id TEXT NOT NULL,
  chat_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sending' CHECK (status IN ('sending', 'sent', 'failed', 'blocked')),
  error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, chat_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_jobs_lead_sends_chat
  ON daily_jobs_lead_sends(workspace_id, chat_id, created_at DESC);
