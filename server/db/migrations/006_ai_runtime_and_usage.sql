-- 006_ai_runtime_and_usage.sql
-- PostgreSQL telemetry, provider health tracking, and budget configuration for Phase 2.1 AI Runtime.

CREATE TABLE IF NOT EXISTS ai_workspace_budgets (
  workspace_id UUID PRIMARY KEY,
  default_provider TEXT NOT NULL DEFAULT 'auto',
  fallback_order JSONB NOT NULL DEFAULT '["gemini","openai","anthropic","groq","openai_compatible","local"]'::jsonb,
  daily_limit_usd NUMERIC(12, 4) NOT NULL DEFAULT 10.0000,
  monthly_limit_usd NUMERIC(12, 4) NOT NULL DEFAULT 200.0000,
  daily_token_limit BIGINT NOT NULL DEFAULT 2000000,
  monthly_token_limit BIGINT NOT NULL DEFAULT 30000000,
  max_requests_per_minute INTEGER NOT NULL DEFAULT 60,
  enforce_hard_limit BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_usage_logs (
  id BIGSERIAL PRIMARY KEY,
  request_id TEXT NOT NULL,
  workspace_id UUID NOT NULL,
  task_type TEXT NOT NULL DEFAULT 'completion',
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'success',
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  total_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  tool_calls_count INTEGER NOT NULL DEFAULT 0,
  attempts_count INTEGER NOT NULL DEFAULT 1,
  error_code TEXT NULL,
  error_message TEXT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_ai_usage_ws_created
  ON ai_usage_logs (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_usage_ws_status
  ON ai_usage_logs (workspace_id, provider, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_ai_usage_request_id
  ON ai_usage_logs (request_id);

CREATE TABLE IF NOT EXISTS ai_provider_health (
  workspace_id UUID NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'unknown',
  last_checked_at TIMESTAMPTZ NULL,
  last_success_at TIMESTAMPTZ NULL,
  last_error_at TIMESTAMPTZ NULL,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  avg_latency_ms INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NULL,
  PRIMARY KEY (workspace_id, provider)
);
