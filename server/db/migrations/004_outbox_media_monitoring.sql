-- Migration 004: Webhook Event Outbox, Media Asset Storage, Job Execution Logs & Worker Monitoring

CREATE TABLE IF NOT EXISTS webhook_outbox_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  event_type TEXT NOT NULL DEFAULT 'inbound',
  event_key TEXT NOT NULL,
  account_id TEXT,
  signature_valid BOOLEAN NOT NULL DEFAULT TRUE,
  headers_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  status TEXT NOT NULL DEFAULT 'pending', -- pending | dispatched | processing | completed | failed | dead_letter
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_retry_at TIMESTAMPTZ,
  processed_at TIMESTAMPTZ,
  last_error TEXT,
  job_id TEXT,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(provider, event_key)
);
CREATE INDEX IF NOT EXISTS idx_outbox_pending ON webhook_outbox_events(status, next_retry_at, received_at);
CREATE INDEX IF NOT EXISTS idx_outbox_ws ON webhook_outbox_events(workspace_id, provider, created_at DESC);

CREATE TABLE IF NOT EXISTS media_assets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL DEFAULT '00000000-0000-4000-8000-000000000001' REFERENCES workspaces(id) ON DELETE CASCADE,
  uploaded_by UUID REFERENCES auth_users(id) ON DELETE SET NULL,
  storage_driver TEXT NOT NULL DEFAULT 'local', -- 'local' | 's3'
  storage_key TEXT NOT NULL UNIQUE,
  public_url TEXT NOT NULL,
  original_name TEXT NOT NULL,
  mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
  media_type TEXT NOT NULL DEFAULT 'other', -- 'image' | 'video' | 'document' | 'other'
  size_bytes BIGINT NOT NULL DEFAULT 0,
  sha256 TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_media_ws ON media_assets(workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS job_execution_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  queue_name TEXT NOT NULL,
  job_id TEXT NOT NULL,
  singleton_key TEXT,
  status TEXT NOT NULL, -- 'started' | 'completed' | 'failed' | 'retrying'
  attempt INTEGER NOT NULL DEFAULT 1,
  duration_ms INTEGER NOT NULL DEFAULT 0,
  payload_summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  result_summary JSONB,
  error_message TEXT,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_job_logs_queue ON job_execution_logs(queue_name, status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_job_logs_ws ON job_execution_logs(workspace_id, started_at DESC);

CREATE TABLE IF NOT EXISTS worker_heartbeats (
  worker_id TEXT PRIMARY KEY,
  hostname TEXT NOT NULL,
  pid INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT 'background_worker',
  status TEXT NOT NULL DEFAULT 'healthy',
  queues JSONB NOT NULL DEFAULT '[]'::jsonb,
  metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
