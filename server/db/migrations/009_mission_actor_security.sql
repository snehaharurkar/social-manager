-- 009_mission_actor_security.sql
-- Persist mission creator auth type, API key reference, and scopes for live background actor revalidation.

ALTER TABLE missions
  ADD COLUMN IF NOT EXISTS created_by_auth_type TEXT NOT NULL DEFAULT 'jwt',
  ADD COLUMN IF NOT EXISTS created_by_api_key_id UUID NULL,
  ADD COLUMN IF NOT EXISTS created_by_scopes JSONB NULL;
