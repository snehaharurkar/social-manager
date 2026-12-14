-- Migration 016: Production SaaS Auth, Email Verification, Password Reset, Roles & Auth Audit Logs
-- Safe, additive, non-destructive migration preserving all existing records.

-- 1. Add Workspace Owner and Workspace Member roles alongside existing admin/operator/viewer
INSERT INTO roles (id, name, permissions) VALUES
  ('10000000-0000-4000-8000-000000000004', 'owner', '["*"]'::jsonb),
  ('10000000-0000-4000-8000-000000000005', 'member', '["read:*","write:content","write:crm","write:messaging","write:calling","write:automations","run:copilot"]'::jsonb)
ON CONFLICT (name) DO NOTHING;

-- 2. Extend auth_users for email verification, super-admin isolation, and security metadata
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS email_verified BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS email_verified_at TIMESTAMPTZ;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS is_super_admin BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMPTZ;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS avatar_url TEXT;
ALTER TABLE auth_users ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'UTC';

-- Preserve seamless access for existing pre-upgrade accounts created before this migration
UPDATE auth_users
SET email_verified = TRUE,
    email_verified_at = COALESCE(email_verified_at, created_at)
WHERE email_verified = FALSE;

UPDATE auth_users
SET is_super_admin = TRUE
WHERE role = 'admin'
  AND workspace_id = '00000000-0000-4000-8000-000000000001'
  AND is_super_admin = FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_email_lower
  ON auth_users (LOWER(email))
  WHERE email IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_auth_users_ws
  ON auth_users (workspace_id);

-- 3. Extend workspaces with explicit owner tracking
ALTER TABLE workspaces ADD COLUMN IF NOT EXISTS owner_user_id UUID REFERENCES auth_users(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces (owner_user_id);

-- 4. Extend auth_sessions for persistent remember-me sessions and CSRF token binding
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS remember_me BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS csrf_token_hash TEXT;
ALTER TABLE auth_sessions ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- 5. Single-use Email Verification Tokens (hashed at rest)
CREATE TABLE IF NOT EXISTS email_verification_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_email_verif_user_used ON email_verification_tokens (user_id, used_at);
CREATE INDEX IF NOT EXISTS idx_email_verif_expires ON email_verification_tokens (expires_at);

-- 6. Single-use Password Reset Tokens (hashed at rest, 15-30 min TTL)
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES auth_users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  requested_ip TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_pw_reset_user_used ON password_reset_tokens (user_id, used_at);
CREATE INDEX IF NOT EXISTS idx_pw_reset_expires ON password_reset_tokens (expires_at);

-- 7. Security Audit Log for Authentication & Access Control Events
CREATE TABLE IF NOT EXISTS auth_audit_logs (
  id BIGSERIAL PRIMARY KEY,
  user_id UUID REFERENCES auth_users(id) ON DELETE SET NULL,
  workspace_id UUID REFERENCES workspaces(id) ON DELETE SET NULL,
  event_type TEXT NOT NULL,
  status TEXT NOT NULL,
  email_masked TEXT,
  ip_address TEXT,
  user_agent TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_auth_audit_user_created ON auth_audit_logs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_ws_created ON auth_audit_logs (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_auth_audit_event_created ON auth_audit_logs (event_type, created_at DESC);
