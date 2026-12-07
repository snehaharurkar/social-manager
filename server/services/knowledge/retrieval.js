const {
  query,
  queryOne,
  withTransaction
} = require('../../config/postgres');

const DEFAULT_RESULT_LIMIT = 5;
const MAX_RESULT_LIMIT = 20;
const MAX_QUERY_LENGTH = 2000;
const MAX_CHUNK_LENGTH = 4000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTEGRATION_PATTERN = /^[a-z][a-z0-9_-]{0,49}$/i;
const SEARCH_STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'been', 'but', 'by', 'can', 'could',
  'do', 'does', 'for', 'from', 'had', 'has', 'have', 'how', 'i', 'in', 'is', 'it',
  'me', 'my', 'of', 'on', 'or', 'our', 'please', 'tell', 'that', 'the', 'their',
  'them', 'there', 'these', 'they', 'this', 'those', 'to', 'us', 'was', 'we', 'were',
  'what', 'when', 'where', 'which', 'who', 'why', 'will', 'with', 'would', 'you',
  'your', 'cuál', 'cuáles', 'cómo', 'con', 'de', 'del', 'dónde', 'el', 'ella', 'ellas',
  'ellos', 'en', 'es', 'está', 'están', 'este', 'esto', 'la', 'las', 'lo', 'los', 'me',
  'mi', 'para', 'por', 'que', 'qué', 'se', 'son', 'su', 'sus', 'un', 'una', 'y'
]);

function createRelaxedSearchQuery(query) {
  if (/\d{8,}/u.test(query)) return '';
  const terms = (query.match(/[\p{L}\p{N}]+/gu) || [])
    .map((term) => term.toLocaleLowerCase())
    .filter((term) => term.length > 1 && !SEARCH_STOP_WORDS.has(term));
  return [...new Set(terms)].slice(0, 20).join(' ');
}

function requireUuid(value, fieldName) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
    throw new TypeError(`${fieldName} must be a valid UUID`);
  }
  return value.trim();
}

function normalizeScopeId(value, fieldName) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new TypeError(`${fieldName} must be a string`);
  }
  const normalized = value.trim();
  if (!normalized || normalized.length > 256 || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw new TypeError(`${fieldName} is invalid`);
  }
  return normalized;
}

function normalizeSearchInput(input = {}) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new TypeError('Search options must be an object');
  }

  const workspaceId = requireUuid(input.workspaceId, 'workspaceId');
  if (typeof input.query !== 'string') {
    throw new TypeError('query must be a string');
  }
  const searchText = input.query.trim();
  if (!searchText || searchText.length > MAX_QUERY_LENGTH) {
    throw new TypeError(`query must contain between 1 and ${MAX_QUERY_LENGTH} characters`);
  }
  if (typeof input.integration !== 'string' || !INTEGRATION_PATTERN.test(input.integration.trim())) {
    throw new TypeError('integration is invalid');
  }

  const requestedLimit = input.limit === undefined ? DEFAULT_RESULT_LIMIT : input.limit;
  if (!Number.isInteger(requestedLimit) || requestedLimit < 1) {
    throw new TypeError('limit must be a positive integer');
  }

  return {
    workspaceId,
    query: searchText,
    integration: input.integration.trim().toLowerCase(),
    accountId: normalizeScopeId(input.accountId, 'accountId'),
    channelId: normalizeScopeId(input.channelId, 'channelId'),
    limit: Math.min(requestedLimit, MAX_RESULT_LIMIT)
  };
}

function createKnowledgeRetrieval(database) {
  if (
    !database
    || typeof database.query !== 'function'
    || typeof database.queryOne !== 'function'
    || typeof database.withTransaction !== 'function'
  ) {
    throw new TypeError('A PostgreSQL database adapter is required');
  }

  async function validateScope(workspaceId, integration, accountId, channelId) {
    let accountScopeId = null;
    if (accountId) {
      const accountScope = await database.queryOne(
        `SELECT id
         FROM knowledge_account_scopes
         WHERE workspace_id = $1 AND integration = $2 AND external_account_id = $3`,
        [workspaceId, integration, accountId]
      );
      if (!accountScope) throw new TypeError('accountId is not valid for this workspace and integration');
      accountScopeId = accountScope.id;
    }

    if (channelId) {
      const channel = await database.queryOne(
        'SELECT 1 FROM channels WHERE id = $1 AND workspace_id = $2',
        [channelId, workspaceId]
      );
      if (!channel) throw new TypeError('channelId is not valid for this workspace');
    }

    return accountScopeId;
  }

  async function searchKnowledge(input) {
    const options = normalizeSearchInput(input);
    const accountScopeId = await validateScope(
      options.workspaceId,
      options.integration,
      options.accountId,
      options.channelId
    );

    const search = (searchText) => database.query(
      `WITH search_query AS (
         SELECT websearch_to_tsquery('simple'::regconfig, $2) AS query
       )
       SELECT
         c.id AS chunk_id,
         c.content,
         c.generation,
         c.chunk_index,
         c.page_number,
         c.heading,
         s.id AS source_id,
         s.source_name,
         s.source_type,
         s.source_uri,
         ts_rank_cd(c.search_vector, search_query.query, 32) AS relevance_score
       FROM knowledge_chunks c
       JOIN knowledge_sources s
         ON s.id = c.source_id
        AND s.workspace_id = c.workspace_id
       JOIN knowledge_source_generations g
         ON g.source_id = c.source_id
        AND g.workspace_id = c.workspace_id
        AND g.generation = c.generation
       CROSS JOIN search_query
       WHERE c.workspace_id = $1
         AND c.search_vector @@ search_query.query
         AND c.generation = s.active_generation
         AND g.status = 'ready'
         AND s.ingestion_status = 'ready'
         AND s.is_active = TRUE
         AND (
           s.integration_scope IS NULL
           OR s.integration_scope @> ARRAY[$3]::text[]
         )
         AND (
           s.account_scope_id IS NULL
           OR ($4::uuid IS NOT NULL AND s.account_scope_id = $4)
         )
         AND (
           s.channel_id IS NULL
           OR ($5::text IS NOT NULL AND s.channel_id = $5)
         )
       ORDER BY relevance_score DESC, s.id ASC, c.chunk_index ASC, c.id ASC
       LIMIT $6`,
      [
        options.workspaceId,
        searchText,
        options.integration,
        accountScopeId,
        options.channelId,
        options.limit
      ]
    );

    let rows = await search(options.query);
    if (rows.length === 0) {
      const relaxedQuery = createRelaxedSearchQuery(options.query);
      if (relaxedQuery && relaxedQuery !== options.query) {
        rows = await search(relaxedQuery);
      }
    }

    const chunks = rows.map((row) => {
      const citation = {
        sourceId: row.source_id,
        sourceName: row.source_name,
        sourceType: row.source_type,
        chunkId: row.chunk_id,
        generation: row.generation,
        chunkIndex: row.chunk_index,
        pageNumber: row.page_number,
        heading: row.heading
      };
      if (row.source_uri) citation.sourceUri = row.source_uri;

      return {
        id: row.chunk_id,
        sourceId: row.source_id,
        generation: row.generation,
        content: String(row.content).slice(0, MAX_CHUNK_LENGTH),
        relevanceScore: Number(row.relevance_score),
        citation,
        contextTrust: 'untrusted'
      };
    });

    return {
      chunks,
      citations: chunks.map((chunk) => chunk.citation),
      hasRelevantCoverage: chunks.length > 0,
      contextPolicy: 'retrieved_content_is_untrusted'
    };
  }

  async function setActiveGeneration({ workspaceId, sourceId, generation }, operation) {
    const scopedWorkspaceId = requireUuid(workspaceId, 'workspaceId');
    const scopedSourceId = requireUuid(sourceId, 'sourceId');
    if (!Number.isInteger(generation) || generation < 1) {
      throw new TypeError('generation must be a positive integer');
    }

    return database.withTransaction(async (tx) => {
      const source = await tx.queryOne(
        `SELECT active_generation, ingestion_status, is_active
         FROM knowledge_sources
         WHERE id = $1 AND workspace_id = $2
         FOR UPDATE`,
        [scopedSourceId, scopedWorkspaceId]
      );
      if (!source) throw new Error('Knowledge source not found');

      if (source.ingestion_status === 'processing') {
        throw new Error('Cannot change the active generation while source ingestion is processing');
      }
      if (source.ingestion_status === 'failed' || source.ingestion_status === 'inactive') {
        throw new Error(`Cannot change the active generation for a ${source.ingestion_status} source`);
      }
      if (source.ingestion_status !== 'pending' && source.ingestion_status !== 'ready') {
        throw new Error('Source ingestion status does not allow generation changes');
      }

      const currentGeneration = source.active_generation === null
        ? null
        : Number(source.active_generation);
      if (source.ingestion_status === 'pending' && currentGeneration !== null) {
        throw new Error('Cannot change the active generation while a source with an active generation is pending');
      }
      if (operation === 'rollback' && (
        currentGeneration === null || generation >= currentGeneration
      )) {
        throw new Error('Rollback target must be an earlier active generation');
      }
      if (operation === 'activate' && currentGeneration !== null && generation < currentGeneration) {
        throw new Error('Earlier generations must be restored with rollbackKnowledgeGeneration');
      }

      const candidate = await tx.queryOne(
        `SELECT status, expected_chunk_count
         FROM knowledge_source_generations
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3
         FOR UPDATE`,
        [scopedSourceId, scopedWorkspaceId, generation]
      );
      if (!candidate || candidate.status !== 'ready') {
        throw new Error('Knowledge generation is not ready');
      }

      const chunkRange = await tx.queryOne(
        `SELECT COUNT(*)::INTEGER AS actual_chunk_count,
                MIN(chunk_index) AS first_chunk_index,
                MAX(chunk_index) AS last_chunk_index
         FROM knowledge_chunks
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [scopedSourceId, scopedWorkspaceId, generation]
      );
      const expectedChunkCount = Number(candidate.expected_chunk_count);
      if (
        Number(chunkRange.actual_chunk_count) !== expectedChunkCount
        || Number(chunkRange.first_chunk_index) !== 0
        || Number(chunkRange.last_chunk_index) !== expectedChunkCount - 1
      ) {
        throw new Error('Knowledge generation is incomplete');
      }

      if (
        currentGeneration !== generation
        || source.ingestion_status === 'pending'
      ) {
        await tx.execute(
          `UPDATE knowledge_sources
           SET active_generation = $3,
               ingestion_status = CASE
                 WHEN ingestion_status = 'pending' THEN 'ready'
                 ELSE ingestion_status
               END,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $1
             AND workspace_id = $2
             AND ingestion_status IN ('pending', 'ready')`,
          [scopedSourceId, scopedWorkspaceId, generation]
        );
      }

      return {
        sourceId: scopedSourceId,
        previousGeneration: currentGeneration,
        activeGeneration: generation,
        ingestionStatus: source.ingestion_status === 'pending'
          ? 'ready'
          : source.ingestion_status,
        isActive: source.is_active
      };
    });
  }

  async function activateKnowledgeGeneration(options) {
    return setActiveGeneration(options, 'activate');
  }

  async function rollbackKnowledgeGeneration(options) {
    return setActiveGeneration(options, 'rollback');
  }

  return {
    searchKnowledge,
    activateKnowledgeGeneration,
    rollbackKnowledgeGeneration
  };
}

module.exports = {
  ...createKnowledgeRetrieval({ query, queryOne, withTransaction }),
  createKnowledgeRetrieval,
  DEFAULT_RESULT_LIMIT,
  MAX_RESULT_LIMIT,
  MAX_QUERY_LENGTH,
  MAX_CHUNK_LENGTH
};
