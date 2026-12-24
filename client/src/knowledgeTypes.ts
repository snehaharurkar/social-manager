export interface KnowledgeSource {
  id: string;
  batch_id: string | null;
  source_name: string;
  source_type: string;
  source_uri: string | null;
  metadata: Record<string, unknown>;
  account_scope_id: string | null;
  account_integration: string | null;
  external_account_id: string | null;
  channel_id: string | null;
  channel_name: string | null;
  channel_platform: string | null;
  integration_scope: string[] | null;
  ingestion_status: string;
  display_status: string;
  generation_status: string | null;
  is_active: boolean;
  active_generation: number | null;
  latest_generation: number | null;
  latest_generation_status: string | null;
  latest_expected_chunk_count: number | null;
  latest_generation_metadata: Record<string, unknown> | null;
  expected_chunk_count: number | null;
  actual_chunk_count: number;
  generation_metadata: Record<string, unknown> | null;
  ingestion_error_code: string | null;
  source_checksum: string | null;
  created_at: string;
  updated_at: string;
}

export interface KnowledgeSourceSummary {
  total: number;
  processed: number;
  processing: number;
  failed: number;
}

export interface KnowledgeSourceList {
  sources: KnowledgeSource[];
  summary: KnowledgeSourceSummary;
  pagination: {
    limit: number;
    offset: number;
    hasMore: boolean;
  };
}

export interface KnowledgeBatch {
  batchId: string;
  workspaceId: string;
  status: string;
  sources: Array<{
    id: string;
    sourceName: string;
    generation: number;
    status: string;
    errorCode?: string;
  }>;
}

export interface KnowledgeCitation {
  sourceId: string;
  sourceName: string;
  sourceType: string;
  chunkId: string;
  generation: number;
  chunkIndex: number;
  pageNumber: number | null;
  heading: string | null;
  sourceUri?: string;
}

export interface KnowledgeChunk {
  id: string;
  sourceId: string;
  generation: number;
  content: string;
  relevanceScore: number;
  citation: KnowledgeCitation;
  contextTrust: 'untrusted';
}

export interface KnowledgeSearchResult {
  chunks: KnowledgeChunk[];
  citations: KnowledgeCitation[];
  hasRelevantCoverage: boolean;
  contextPolicy: 'retrieved_content_is_untrusted';
}

export interface KnowledgeSourceDetail {
  id: string;
  source_name: string;
  source_type: string;
  source_uri: string | null;
  metadata: Record<string, unknown>;
  account_scope_id: string | null;
  account_integration: string | null;
  external_account_id: string | null;
  channel_id: string | null;
  channel_name: string | null;
  channel_platform: string | null;
  integration_scope: string[] | null;
  ingestion_status: string;
  display_status: string;
  is_active: boolean;
  active_generation: number | null;
  latest_generation: number | null;
  latest_generation_status: string | null;
  latestGeneration: {
    generation: number;
    status: string;
    expectedChunkCount: number;
    metadata: Record<string, unknown>;
  } | null;
  latest_generation_metadata: Record<string, unknown> | null;
  ingestion_error_code: string | null;
  source_checksum: string | null;
  created_at: string;
  updated_at: string;
  generation?: {
    generation: number;
    status: string;
    expected_chunk_count: number;
    created_at: string;
    completed_at: string | null;
  } | null;
  chunks: Array<{
    id: string;
    chunk_index: number;
    content: string;
    page_number: number | null;
    heading: string | null;
    metadata: Record<string, unknown>;
    contextTrust: 'untrusted';
  }>;
  totalChunks: number;
  hasMore: boolean;
  contextTrust: 'untrusted';
}

export interface KnowledgeScope {
  integration?: string;
  accountId?: string;
  channelId?: string;
  integrationScope?: string[];
  /** Course category (AWS, GCP, ...) to file the uploaded documents under. */
  categoryId?: string;
}

export interface KnowledgeDeleteResult {
  deleted: Array<{ id: string; sourceName: string }>;
  notFound: string[];
  deletedChunkCount: number;
  filesRemoved: number;
}

export interface KnowledgeDuplicateSource {
  id: string;
  sourceName: string;
  checksum: string | null;
  createdAt: string;
  ingestionStatus: string;
  isActive: boolean;
  sizeBytes: number | null;
  chunkCount: number;
}

export interface KnowledgeDuplicateGroup {
  reason: 'same_content' | 'same_name';
  key: string;
  sources: KnowledgeDuplicateSource[];
  keepSourceId: string;
  duplicateSourceIds: string[];
}

export interface KnowledgeDuplicateReport {
  groups: KnowledgeDuplicateGroup[];
  suggestedSourceIds: string[];
  totalGroups: number;
}
