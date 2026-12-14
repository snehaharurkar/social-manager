-- Phase 2: Core Two-Way WhatsApp Messaging Columns & Indexes (Additive / Non-Destructive)

ALTER TABLE whatsapp_messages
  ADD COLUMN IF NOT EXISTS reply_to_message_id TEXT,
  ADD COLUMN IF NOT EXISTS reply_to_external_id TEXT,
  ADD COLUMN IF NOT EXISTS reply_to_snippet TEXT,
  ADD COLUMN IF NOT EXISTS client_msg_id TEXT,
  ADD COLUMN IF NOT EXISTS media_id TEXT,
  ADD COLUMN IF NOT EXISTS media_sha256 TEXT,
  ADD COLUMN IF NOT EXISTS provider_timestamp TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS context_json JSONB DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS retry_count INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_wa_msg_reply_ext
  ON whatsapp_messages(workspace_id, reply_to_external_id)
  WHERE reply_to_external_id IS NOT NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_wa_msg_client_idempotency
  ON whatsapp_messages(workspace_id, client_msg_id)
  WHERE client_msg_id IS NOT NULL;
