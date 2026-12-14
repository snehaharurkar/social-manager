-- Migration 017: Phase 1 WhatsApp Business Official Cloud API Settings & Connection Health

ALTER TABLE whatsapp_accounts
  ADD COLUMN IF NOT EXISTS meta_app_id TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS embedded_signup_config_id TEXT DEFAULT '',
  ADD COLUMN IF NOT EXISTS token_status TEXT DEFAULT 'unknown',
  ADD COLUMN IF NOT EXISTS permissions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS last_connected_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS connection_health_json JSONB NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS webhook_subscribed INTEGER DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_wa_accounts_ws_phone_id
  ON whatsapp_accounts(workspace_id, phone_number_id)
  WHERE phone_number_id <> '';

CREATE INDEX IF NOT EXISTS idx_wa_accounts_ws_waba_id
  ON whatsapp_accounts(workspace_id, waba_id)
  WHERE waba_id <> '';
