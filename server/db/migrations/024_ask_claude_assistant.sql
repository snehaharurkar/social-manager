-- Migration 024: "Ask Claude" chat panel (per-user chat history + confirmed actions)
--
-- ADDITIVE ONLY. Creates three new tables. No existing table, column or row is
-- altered, dropped or rewritten.
--
--   assistant_conversations  one row per chat thread, owned by one user in one workspace.
--                            state tells the app whether Claude is answering, waiting
--                            for the admin to confirm an action, or idle.
--   assistant_messages       every message of a thread, stored as the exact content
--                            blocks the Claude API returned, so the next turn can send
--                            them back unchanged.
--   assistant_actions        every tool Claude used in the chat. Read-only tools are
--                            recorded as completed. Tools that post, send or reply wait
--                            here as 'pending' until the admin approves or declines
--                            them in the chat; this is also the audit trail.

CREATE TABLE IF NOT EXISTS assistant_conversations (
  id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT 'New chat',
  model TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'idle'
    CHECK (state IN ('idle', 'running', 'awaiting_confirmation')),
  state_changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assistant_conversations_owner
  ON assistant_conversations (workspace_id, user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS assistant_messages (
  id BIGSERIAL PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content JSONB NOT NULL,
  stop_reason TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assistant_messages_conv
  ON assistant_messages (conversation_id, id);

CREATE TABLE IF NOT EXISTS assistant_actions (
  id UUID PRIMARY KEY,
  conversation_id UUID NOT NULL REFERENCES assistant_conversations(id) ON DELETE CASCADE,
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  message_id BIGINT NOT NULL REFERENCES assistant_messages(id) ON DELETE CASCADE,
  tool_use_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  requires_confirmation BOOLEAN NOT NULL DEFAULT FALSE,
  status TEXT NOT NULL
    CHECK (status IN ('completed', 'failed', 'pending', 'approved', 'declined')),
  summary TEXT,
  result JSONB,
  decided_by TEXT,
  decided_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (conversation_id, tool_use_id)
);
CREATE INDEX IF NOT EXISTS idx_assistant_actions_pending
  ON assistant_actions (conversation_id, status);
