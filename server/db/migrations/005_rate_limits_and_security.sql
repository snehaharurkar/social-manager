-- 005_rate_limits_and_security.sql
-- Persistent PostgreSQL-backed rate limiting and autonomous execution budget quotas.

CREATE TABLE IF NOT EXISTS rate_limit_buckets (
  bucket_key TEXT PRIMARY KEY,
  category TEXT NOT NULL DEFAULT 'api_general',
  workspace_id UUID NULL,
  hits INTEGER NOT NULL DEFAULT 1,
  window_reset_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_reset
  ON rate_limit_buckets (window_reset_at);

CREATE INDEX IF NOT EXISTS idx_rate_limit_buckets_ws_cat
  ON rate_limit_buckets (workspace_id, category);
