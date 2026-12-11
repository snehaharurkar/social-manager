-- 008_mission_execution_engine.sql
-- Phase 2.3: Persistent Mission Execution Engine, DAG Tasks, Agent Runs, Checkpoints, Events & Memory.

CREATE TABLE IF NOT EXISTS missions (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  objective TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'SUBMITTED' CHECK (
    status IN (
      'SUBMITTED',
      'PLANNING',
      'PLAN_READY',
      'APPROVAL_PENDING',
      'EXECUTING',
      'VERIFYING',
      'COMPLETED',
      'PAUSED',
      'WAITING_FOR_INPUT',
      'FAILED',
      'CANCELLED',
      'NEEDS_ATTENTION'
    )
  ),
  execution_mode TEXT NOT NULL DEFAULT 'AUTONOMOUS' CHECK (
    execution_mode IN ('DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS')
  ),
  created_by TEXT NOT NULL,
  created_by_role TEXT NOT NULL,
  approved_by TEXT NULL,
  approved_at TIMESTAMPTZ NULL,
  plan_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  budget_estimate JSONB NOT NULL DEFAULT '{}'::jsonb,
  restricted_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
  questions JSONB NOT NULL DEFAULT '[]'::jsonb,
  user_answers JSONB NOT NULL DEFAULT '{}'::jsonb,
  final_report JSONB NULL,
  error_message TEXT NULL,
  priority INTEGER NOT NULL DEFAULT 5,
  replan_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_missions_ws_status
  ON missions (workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS mission_tasks (
  id UUID PRIMARY KEY,
  mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  task_type TEXT NOT NULL DEFAULT 'tool' CHECK (
    task_type IN ('tool', 'ai_synthesis', 'verification', 'report')
  ),
  tool_id TEXT NULL,
  tool_input JSONB NOT NULL DEFAULT '{}'::jsonb,
  dependencies JSONB NOT NULL DEFAULT '[]'::jsonb,
  parallel_group TEXT NULL,
  priority INTEGER NOT NULL DEFAULT 5,
  risk_level TEXT NOT NULL DEFAULT 'READ',
  requires_approval BOOLEAN NOT NULL DEFAULT FALSE,
  execution_mode TEXT NOT NULL DEFAULT 'AUTONOMOUS',
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN (
      'PENDING',
      'READY',
      'RUNNING',
      'APPROVAL_REQUIRED',
      'WAITING_FOR_INPUT',
      'COMPLETED',
      'FAILED',
      'SKIPPED',
      'CANCELLED'
    )
  ),
  idempotency_key TEXT NOT NULL,
  tool_execution_id UUID NULL REFERENCES tool_executions(id) ON DELETE SET NULL,
  approval_ref TEXT NULL,
  output_summary JSONB NULL,
  error_message TEXT NULL,
  retry_count INTEGER NOT NULL DEFAULT 0,
  max_retries INTEGER NOT NULL DEFAULT 2,
  timeout_ms INTEGER NOT NULL DEFAULT 30000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ NULL,
  completed_at TIMESTAMPTZ NULL,
  UNIQUE (mission_id, task_key)
);

CREATE INDEX IF NOT EXISTS idx_mission_tasks_mission_status
  ON mission_tasks (mission_id, status, priority DESC, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_mission_tasks_ws_status
  ON mission_tasks (workspace_id, status);

CREATE TABLE IF NOT EXISTS agent_runs (
  id UUID PRIMARY KEY,
  mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  task_id UUID NULL REFERENCES mission_tasks(id) ON DELETE SET NULL,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  node_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (
    status IN ('RUNNING', 'COMPLETED', 'FAILED', 'CANCELLED', 'WAITING')
  ),
  ai_request_id TEXT NULL,
  provider TEXT NULL,
  model TEXT NULL,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  estimated_cost_usd NUMERIC(12, 6) NOT NULL DEFAULT 0,
  decision_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  error_message TEXT NULL,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ NULL
);

CREATE INDEX IF NOT EXISTS idx_agent_runs_mission
  ON agent_runs (workspace_id, mission_id, started_at DESC);

CREATE TABLE IF NOT EXISTS mission_checkpoints (
  id UUID PRIMARY KEY,
  mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  node_name TEXT NOT NULL,
  step_number INTEGER NOT NULL DEFAULT 1,
  mission_status TEXT NOT NULL,
  state_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mission_checkpoints_mission_step
  ON mission_checkpoints (mission_id, step_number DESC, created_at DESC);

CREATE TABLE IF NOT EXISTS mission_events (
  id BIGSERIAL PRIMARY KEY,
  mission_id UUID NOT NULL REFERENCES missions(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  task_id UUID NULL,
  event_type TEXT NOT NULL,
  from_state TEXT NULL,
  to_state TEXT NULL,
  actor_id TEXT NULL,
  message TEXT NOT NULL,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mission_events_mission_created
  ON mission_events (workspace_id, mission_id, created_at ASC);

CREATE TABLE IF NOT EXISTS mission_memories (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  mission_id UUID NULL REFERENCES missions(id) ON DELETE SET NULL,
  memory_type TEXT NOT NULL DEFAULT 'mission_summary',
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  tags JSONB NOT NULL DEFAULT '[]'::jsonb,
  relevance_score NUMERIC(5, 2) NOT NULL DEFAULT 1.00,
  metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_mission_memories_ws_type
  ON mission_memories (workspace_id, memory_type, created_at DESC);
