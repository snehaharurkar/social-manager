-- Migration 022: Course categories, catalog courses, category-tagged documents and Knowledge Hub links
--
-- ADDITIVE ONLY. Creates four new tables. No existing table, column or row is
-- altered, dropped or rewritten. Knowledge sources, bots, conversations and
-- leads are untouched.
--
--   course_categories           main course list (AWS, GCP, Azure, ...), one shared
--                               list per workspace used by every Telegram bot and the
--                               Knowledge Hub.
--   courses                     optional catalog entries inside a category (name,
--                               hours/mode, fee text, page link, optional brochure).
--   knowledge_source_categories which category an uploaded Knowledge Hub document
--                               (course PDF) belongs to. Kept in its own table so the
--                               knowledge_sources table itself does not change.
--   knowledge_links             URLs with a title, purpose and "when to share", used by
--                               the YouTube comment agent and the Telegram bots.

CREATE TABLE IF NOT EXISTS course_categories (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  slug TEXT NOT NULL CHECK (slug ~ '^[a-z0-9][a-z0-9-]{0,79}$'),
  emoji TEXT CHECK (emoji IS NULL OR char_length(emoji) <= 16),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 2000),
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, workspace_id),
  UNIQUE (workspace_id, slug)
);

CREATE INDEX IF NOT EXISTS idx_course_categories_workspace_order
  ON course_categories(workspace_id, is_active, sort_order, name);

CREATE TABLE IF NOT EXISTS courses (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  category_id UUID NOT NULL,
  name TEXT NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 160),
  duration_text TEXT CHECK (duration_text IS NULL OR char_length(duration_text) <= 80),
  fee_text TEXT CHECK (fee_text IS NULL OR char_length(fee_text) <= 120),
  page_url TEXT CHECK (page_url IS NULL OR (page_url ~* '^https?://' AND char_length(page_url) <= 2000)),
  description TEXT CHECK (description IS NULL OR char_length(description) <= 4000),
  knowledge_source_id UUID,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (id, workspace_id),
  -- A category that still has courses cannot be deleted by accident.
  FOREIGN KEY (category_id, workspace_id)
    REFERENCES course_categories(id, workspace_id) ON DELETE RESTRICT,
  FOREIGN KEY (knowledge_source_id, workspace_id)
    REFERENCES knowledge_sources(id, workspace_id) ON DELETE SET NULL (knowledge_source_id)
);

CREATE INDEX IF NOT EXISTS idx_courses_workspace_category
  ON courses(workspace_id, category_id, is_active, sort_order);

CREATE TABLE IF NOT EXISTS knowledge_source_categories (
  source_id UUID PRIMARY KEY,
  workspace_id UUID NOT NULL,
  category_id UUID NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (source_id, workspace_id)
    REFERENCES knowledge_sources(id, workspace_id) ON DELETE CASCADE,
  -- Deleting a category only un-tags its documents; the documents stay.
  FOREIGN KEY (category_id, workspace_id)
    REFERENCES course_categories(id, workspace_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_knowledge_source_categories_category
  ON knowledge_source_categories(workspace_id, category_id);

CREATE TABLE IF NOT EXISTS knowledge_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  title TEXT NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 160),
  url TEXT NOT NULL CHECK (url ~* '^https?://' AND char_length(url) <= 2000),
  purpose TEXT CHECK (purpose IS NULL OR char_length(purpose) <= 1000),
  share_when TEXT CHECK (share_when IS NULL OR char_length(share_when) <= 1000),
  keywords TEXT[] NOT NULL DEFAULT '{}'::text[],
  -- NULL = every platform; otherwise e.g. {youtube,telegram}
  platforms TEXT[] CHECK (platforms IS NULL OR cardinality(platforms) > 0),
  category_id UUID,
  course_id UUID,
  sort_order INTEGER NOT NULL DEFAULT 0,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (category_id, workspace_id)
    REFERENCES course_categories(id, workspace_id) ON DELETE SET NULL (category_id),
  FOREIGN KEY (course_id, workspace_id)
    REFERENCES courses(id, workspace_id) ON DELETE SET NULL (course_id)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_links_workspace_active
  ON knowledge_links(workspace_id, is_active, sort_order);
