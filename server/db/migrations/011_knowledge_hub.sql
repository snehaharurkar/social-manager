-- Migration 011: PostgreSQL-native Knowledge Hub storage and full-text search

CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_channels_id_workspace
  ON channels(id, workspace_id);

CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_media_assets_id_workspace
  ON media_assets(id, workspace_id);

CREATE TABLE IF NOT EXISTS knowledge_ingestion_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'completed', 'partial', 'failed', 'cancelled')),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  started_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, workspace_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_batches_workspace_status
  ON knowledge_ingestion_batches(workspace_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS knowledge_account_scopes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  integration TEXT NOT NULL
    CHECK (
      integration = lower(integration)
      AND integration ~ '^[a-z][a-z0-9_-]{0,49}$'
    ),
  external_account_id TEXT NOT NULL
    CHECK (
      char_length(external_account_id) BETWEEN 1 AND 256
      AND external_account_id = btrim(external_account_id)
    ),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, workspace_id),
  UNIQUE (workspace_id, integration, external_account_id)
);

CREATE TABLE IF NOT EXISTS knowledge_sources (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  batch_id UUID,
  source_type TEXT NOT NULL
    CHECK (source_type IN ('file', 'url', 'text', 'legacy')),
  source_name TEXT NOT NULL
    CHECK (char_length(source_name) BETWEEN 1 AND 500),
  source_uri TEXT,
  media_asset_id UUID,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  account_scope_id UUID,
  channel_id TEXT,
  integration_scope TEXT[]
    CHECK (
      integration_scope IS NULL
      OR (
        cardinality(integration_scope) > 0
        AND array_position(integration_scope, '') IS NULL
      )
    ),
  source_checksum TEXT
    CHECK (source_checksum IS NULL OR source_checksum ~ '^[a-f0-9]{64}$'),
  version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  active_generation INTEGER CHECK (active_generation IS NULL OR active_generation > 0),
  ingestion_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (ingestion_status IN ('pending', 'processing', 'ready', 'failed', 'inactive')),
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, workspace_id),
  FOREIGN KEY (batch_id, workspace_id)
    REFERENCES knowledge_ingestion_batches(id, workspace_id) ON DELETE SET NULL (batch_id),
  FOREIGN KEY (account_scope_id, workspace_id)
    REFERENCES knowledge_account_scopes(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (channel_id, workspace_id)
    REFERENCES channels(id, workspace_id) ON DELETE CASCADE,
  FOREIGN KEY (media_asset_id, workspace_id)
    REFERENCES media_assets(id, workspace_id) ON DELETE SET NULL (media_asset_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_workspace_status
  ON knowledge_sources(workspace_id, ingestion_status, is_active);

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_workspace_account_scope
  ON knowledge_sources(workspace_id, account_scope_id)
  WHERE account_scope_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_workspace_channel
  ON knowledge_sources(workspace_id, channel_id)
  WHERE channel_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_integration_scope
  ON knowledge_sources USING GIN(integration_scope)
  WHERE integration_scope IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_workspace_batch
  ON knowledge_sources(workspace_id, batch_id)
  WHERE batch_id IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_workspace_media_asset
  ON knowledge_sources(workspace_id, media_asset_id)
  WHERE media_asset_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS knowledge_source_generations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL,
  source_id UUID NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'ready', 'failed')),
  expected_chunk_count INTEGER NOT NULL CHECK (expected_chunk_count > 0),
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_id, workspace_id, generation),
  FOREIGN KEY (source_id, workspace_id)
    REFERENCES knowledge_sources(id, workspace_id) ON DELETE CASCADE
);

ALTER TABLE knowledge_sources
  ADD CONSTRAINT fk_knowledge_sources_active_generation
  FOREIGN KEY (id, workspace_id, active_generation)
  REFERENCES knowledge_source_generations(source_id, workspace_id, generation)
  ON DELETE SET NULL (active_generation);

CREATE INDEX IF NOT EXISTS idx_knowledge_generations_workspace_source_status
  ON knowledge_source_generations(workspace_id, source_id, status, generation);

CREATE TABLE IF NOT EXISTS knowledge_chunks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL,
  source_id UUID NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  chunk_index INTEGER NOT NULL CHECK (chunk_index >= 0),
  source_title TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL
    CHECK (char_length(content) BETWEEN 1 AND 4000),
  page_number INTEGER CHECK (page_number IS NULL OR page_number > 0),
  heading TEXT,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(metadata) = 'object'),
  search_vector TSVECTOR GENERATED ALWAYS AS (
    setweight(
      to_tsvector('simple'::regconfig, coalesce(source_title, '')),
      'A'
    )
    || setweight(
      to_tsvector('simple'::regconfig, coalesce(heading, '')),
      'A'
    )
    || setweight(
      to_tsvector('simple'::regconfig, content),
      'D'
    )
  ) STORED,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (source_id, generation, chunk_index),
  FOREIGN KEY (source_id, workspace_id, generation)
    REFERENCES knowledge_source_generations(source_id, workspace_id, generation)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_workspace_source_generation
  ON knowledge_chunks(workspace_id, source_id, generation, chunk_index);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_search_vector
  ON knowledge_chunks USING GIN(search_vector);

CREATE OR REPLACE FUNCTION knowledge_validate_generation_ready()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  actual_chunk_count INTEGER;
  first_chunk_index INTEGER;
  last_chunk_index INTEGER;
BEGIN
  IF TG_OP = 'UPDATE'
     AND OLD.status = 'ready'
     AND (
       NEW.status <> 'ready'
       OR NEW.expected_chunk_count <> OLD.expected_chunk_count
     ) THEN
    RAISE EXCEPTION 'A ready Knowledge generation is immutable';
  END IF;

  IF NEW.status = 'ready' THEN
    SELECT COUNT(*)::INTEGER, MIN(chunk_index), MAX(chunk_index)
      INTO actual_chunk_count, first_chunk_index, last_chunk_index
      FROM knowledge_chunks
     WHERE workspace_id = NEW.workspace_id
       AND source_id = NEW.source_id
       AND generation = NEW.generation;

    IF actual_chunk_count <> NEW.expected_chunk_count
       OR first_chunk_index <> 0
       OR last_chunk_index <> NEW.expected_chunk_count - 1 THEN
      RAISE EXCEPTION 'Knowledge generation is incomplete';
    END IF;

    NEW.completed_at := COALESCE(NEW.completed_at, NOW());
  END IF;

  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_knowledge_validate_generation_ready
  BEFORE INSERT OR UPDATE OF status, expected_chunk_count
  ON knowledge_source_generations
  FOR EACH ROW
  EXECUTE FUNCTION knowledge_validate_generation_ready();

CREATE OR REPLACE FUNCTION knowledge_guard_ready_generation_chunks()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  generation_status TEXT;
BEGIN
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 THEN
    RETURN OLD;
  END IF;

  IF TG_OP IN ('UPDATE', 'DELETE') THEN
    SELECT status
      INTO generation_status
      FROM knowledge_source_generations
     WHERE workspace_id = OLD.workspace_id
       AND source_id = OLD.source_id
       AND generation = OLD.generation
     FOR UPDATE;
    IF generation_status = 'ready' THEN
      RAISE EXCEPTION 'Chunks in a ready Knowledge generation are immutable';
    END IF;
  END IF;

  IF TG_OP IN ('INSERT', 'UPDATE') THEN
    SELECT status
      INTO generation_status
      FROM knowledge_source_generations
     WHERE workspace_id = NEW.workspace_id
       AND source_id = NEW.source_id
       AND generation = NEW.generation
     FOR UPDATE;
    IF generation_status = 'ready' THEN
      RAISE EXCEPTION 'Chunks in a ready Knowledge generation are immutable';
    END IF;
    RETURN NEW;
  END IF;

  RETURN OLD;
END;
$$;

CREATE TRIGGER trg_knowledge_guard_ready_generation_chunks
  BEFORE INSERT OR UPDATE OR DELETE
  ON knowledge_chunks
  FOR EACH ROW
  EXECUTE FUNCTION knowledge_guard_ready_generation_chunks();
