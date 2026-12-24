-- Migration 023: Daily jobs pipeline (Claude finds jobs, app builds the Virajetech pack and posts it)
--
-- ADDITIVE ONLY. Creates four new tables. No existing table, column or row is
-- altered, dropped or rewritten.
--
--   daily_jobs_settings    one row per workspace: on/off, run time, time zone and the
--                          pipeline config (search focus, brand, targets, email list).
--   daily_jobs_runs        one row per run (scheduled or manual) with each step's
--                          output: jobs found, text, asset ids, results and errors.
--   daily_jobs_seen        jobs already posted, so the next days do not repeat them.
--   daily_jobs_deliveries  one row per run + channel + target, so a retried run
--                          never posts the same pack twice to the same place.

CREATE TABLE IF NOT EXISTS daily_jobs_settings (
  workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  enabled BOOLEAN NOT NULL DEFAULT FALSE,
  run_time TEXT NOT NULL DEFAULT '06:00' CHECK (run_time ~ '^[0-2][0-9]:[0-5][0-9]$'),
  timezone TEXT NOT NULL DEFAULT 'Asia/Kolkata',
  config JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS daily_jobs_runs (
  id BIGSERIAL PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_date DATE NOT NULL,
  trigger TEXT NOT NULL DEFAULT 'schedule' CHECK (trigger IN ('schedule', 'manual')),
  status TEXT NOT NULL DEFAULT 'queued'
    CHECK (status IN ('queued', 'running', 'completed', 'partial', 'failed', 'no_jobs')),
  step TEXT,
  jobs_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  dropped_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  content_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  assets_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  results_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  research_notes TEXT,
  ai_cost_usd NUMERIC(10, 4) NOT NULL DEFAULT 0,
  error TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_daily_jobs_runs_ws ON daily_jobs_runs(workspace_id, created_at DESC);
-- At most one scheduled run per workspace per day (manual runs are not limited).
CREATE UNIQUE INDEX IF NOT EXISTS uq_daily_jobs_runs_schedule_day
  ON daily_jobs_runs(workspace_id, run_date) WHERE trigger = 'schedule';

CREATE TABLE IF NOT EXISTS daily_jobs_seen (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  job_key TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  apply_url TEXT,
  first_run_id BIGINT REFERENCES daily_jobs_runs(id) ON DELETE SET NULL,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (workspace_id, job_key)
);
CREATE INDEX IF NOT EXISTS idx_daily_jobs_seen_recent ON daily_jobs_seen(workspace_id, first_seen_at DESC);

CREATE TABLE IF NOT EXISTS daily_jobs_deliveries (
  id BIGSERIAL PRIMARY KEY,
  run_id BIGINT NOT NULL REFERENCES daily_jobs_runs(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  channel TEXT NOT NULL CHECK (channel IN ('youtube', 'telegram', 'instagram', 'email')),
  target_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'failed', 'skipped')),
  external_url TEXT,
  detail TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, channel, target_id)
);
CREATE INDEX IF NOT EXISTS idx_daily_jobs_deliveries_run ON daily_jobs_deliveries(run_id);
