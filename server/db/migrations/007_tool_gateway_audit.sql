-- 007_tool_gateway_audit.sql
-- Centralized Tool Gateway workspace autonomy policies & unified execution audit ledger.

CREATE TABLE IF NOT EXISTS tool_workspace_policies (
  workspace_id UUID PRIMARY KEY,
  default_execution_mode TEXT NOT NULL DEFAULT 'APPROVAL_REQUIRED',
  allowed_autonomous_risks JSONB NOT NULL DEFAULT '["READ","DRAFT"]'::jsonb,
  require_approval_risks JSONB NOT NULL DEFAULT '["OUTBOUND_MESSAGE","BULK_CAMPAIGN","VOICE_CALL","ADMIN_CONFIGURATION","DESTRUCTIVE"]'::jsonb,
  max_executions_per_minute INTEGER NOT NULL DEFAULT 60,
  daily_action_budget INTEGER NOT NULL DEFAULT 500,
  daily_outbound_limit INTEGER NOT NULL DEFAULT 200,
  daily_voice_call_limit INTEGER NOT NULL DEFAULT 50,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tool_executions (
  id UUID PRIMARY KEY,
  tool_id TEXT NOT NULL,
  workspace_id UUID NOT NULL,
  actor_type TEXT NOT NULL DEFAULT 'user',
  actor_id TEXT NOT NULL,
  actor_role TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  execution_mode TEXT NOT NULL,
  status TEXT NOT NULL,
  idempotency_key TEXT NULL,
  request_hash TEXT NOT NULL,
  approval_ref TEXT NULL,
  approved_by TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  input_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary JSONB NULL,
  failure_reason TEXT NULL,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_tool_executions_idempotency
  ON tool_executions (workspace_id, tool_id, idempotency_key)
  WHERE idempotency_key IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_tool_executions_ws_created
  ON tool_executions (workspace_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tool_executions_ws_status
  ON tool_executions (workspace_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_tool_executions_ws_tool
  ON tool_executions (workspace_id, tool_id, created_at DESC);
