const fs = require('node:fs');
const path = require('node:path');
const {
  createKnowledgeRetrieval,
  MAX_RESULT_LIMIT
} = require('../../server/services/knowledge/retrieval');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_ID = '10000000-0000-4000-8000-000000000001';

function createDatabase({ rows = [], queryOneResults = [], transactionResults = [] } = {}) {
  const tx = {
    queryOne: vi.fn().mockImplementation(async () => transactionResults.shift() || null),
    execute: vi.fn().mockResolvedValue(undefined)
  };
  return {
    query: vi.fn().mockResolvedValue(rows),
    queryOne: vi.fn().mockImplementation(async () => queryOneResults.shift() || null),
    withTransaction: vi.fn(async (callback) => callback(tx)),
    tx
  };
}

describe('Knowledge retrieval core', () => {
  it('uses PostgreSQL full-text ranking and returns bounded, source-backed untrusted chunks', async () => {
    const database = createDatabase({
      rows: [{
        chunk_id: 'chunk-1',
        content: 'Company policy source text',
        generation: 1,
        chunk_index: 2,
        page_number: 4,
        heading: 'Refunds',
        source_id: SOURCE_ID,
        source_name: 'Policy PDF',
        source_type: 'file',
        source_uri: null,
        relevance_score: '0.625'
      }]
    });
    const retrieval = createKnowledgeRetrieval(database);

    const result = await retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'refund policy',
      integration: 'telegram',
      limit: 500
    });

    expect(database.query).toHaveBeenCalledTimes(1);
    const [sql, params] = database.query.mock.calls[0];
    expect(sql).toContain("websearch_to_tsquery('simple'::regconfig, $2)");
    expect(sql).toContain('ts_rank_cd(c.search_vector, search_query.query, 32)');
    expect(sql).toContain('c.workspace_id = $1');
    expect(sql).toContain('g.status = \'ready\'');
    expect(sql).toContain("s.ingestion_status = 'ready'");
    expect(sql).toContain('s.is_active = TRUE');
    expect(sql).toContain('s.integration_scope @> ARRAY[$3]::text[]');

    const migration = fs.readFileSync(
      path.join(__dirname, '../../server/db/migrations/011_knowledge_hub.sql'),
      'utf8'
    );
    expect(migration).toContain("to_tsvector('simple'::regconfig");
    expect(migration).toMatch(
      /setweight\(\s*to_tsvector\('simple'::regconfig, coalesce\(heading, ''\)\),\s*'A'\s*\)/
    );
    expect(migration).toMatch(
      /setweight\(\s*to_tsvector\('simple'::regconfig, coalesce\(source_title, ''\)\),\s*'A'\s*\)/
    );
    expect(migration).toContain("to_tsvector('simple'::regconfig, content)");
    expect(params[5]).toBe(MAX_RESULT_LIMIT);
    expect(result.hasRelevantCoverage).toBe(true);
    expect(result.chunks[0]).toMatchObject({
      sourceId: SOURCE_ID,
      generation: 1,
      relevanceScore: 0.625,
      contextTrust: 'untrusted'
    });
    expect(result.citations[0]).toMatchObject({
      sourceId: SOURCE_ID,
      sourceName: 'Policy PDF',
      pageNumber: 4,
      heading: 'Refunds'
    });
    expect(result.citations[0]).not.toHaveProperty('sourceUri');
    expect(result.contextPolicy).toBe('retrieved_content_is_untrusted');
  });

  it('returns an explicit empty result when the provider finds no matching chunks', async () => {
    const retrieval = createKnowledgeRetrieval(createDatabase());

    await expect(retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'no matching terms',
      integration: 'whatsapp'
    })).resolves.toEqual({
      chunks: [],
      citations: [],
      hasRelevantCoverage: false,
      contextPolicy: 'retrieved_content_is_untrusted'
    });
  });

  it('retries natural-language queries with significant keyword alternatives', async () => {
    const database = createDatabase({
      rows: [{
        chunk_id: 'chunk-prompt',
        content: 'Prompt engineering creates effective instructions for AI systems.',
        generation: 1,
        chunk_index: 0,
        source_id: SOURCE_ID,
        source_name: 'Prompt engineering guide',
        source_type: 'file',
        relevance_score: '0.5'
      }]
    });
    database.query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{
        chunk_id: 'chunk-prompt',
        content: 'Prompt engineering creates effective instructions for AI systems.',
        generation: 1,
        chunk_index: 0,
        source_id: SOURCE_ID,
        source_name: 'Prompt engineering guide',
        source_type: 'file',
        relevance_score: '0.5'
      }]);
    const retrieval = createKnowledgeRetrieval(database);

    const result = await retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'What is prompt engineering?',
      integration: 'telegram'
    });
    expect(database.query).toHaveBeenCalledTimes(2);
    expect(database.query.mock.calls[0][1][1]).toBe('What is prompt engineering?');
    expect(database.query.mock.calls[1][1][1]).toBe('prompt engineering');
    expect(result.chunks[0]).toMatchObject({
      id: 'chunk-prompt',
      sourceId: SOURCE_ID,
      content: 'Prompt engineering creates effective instructions for AI systems.'
    });
  });

  it('does not relax unique long-number identifiers into broad keyword searches', async () => {
    const database = createDatabase();
    const retrieval = createKnowledgeRetrieval(database);

    await retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'account-a-1765100000000',
      integration: 'whatsapp'
    });

    expect(database.query).toHaveBeenCalledTimes(1);
    expect(database.query.mock.calls[0][1][1]).toBe('account-a-1765100000000');
  });

  it.each([
    [{ workspaceId: 'invalid', query: 'policy', integration: 'telegram' }, 'workspaceId'],
    [{ workspaceId: WORKSPACE_ID, query: ' ', integration: 'telegram' }, 'query'],
    [{ workspaceId: WORKSPACE_ID, query: 'policy', integration: 'bad integration' }, 'integration'],
    [{ workspaceId: WORKSPACE_ID, query: 'policy', integration: 'telegram', accountId: '' }, 'accountId'],
    [{ workspaceId: WORKSPACE_ID, query: 'policy', integration: 'telegram', limit: 0 }, 'limit']
  ])('rejects invalid search inputs before querying the database', async (input, message) => {
    const database = createDatabase();
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.searchKnowledge(input)).rejects.toThrow(message);
    expect(database.query).not.toHaveBeenCalled();
    expect(database.queryOne).not.toHaveBeenCalled();
  });

  it('rejects scope identifiers not owned by the requested workspace', async () => {
    const database = createDatabase({ queryOneResults: [null] });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'policy',
      integration: 'whatsapp',
      accountId: 'account-from-another-workspace'
    })).rejects.toThrow('accountId is not valid for this workspace and integration');
    expect(database.query).not.toHaveBeenCalled();
  });

  it('resolves platform-neutral account scopes by workspace and integration', async () => {
    const accountScopeId = '20000000-0000-4000-8000-000000000001';
    const database = createDatabase({
      queryOneResults: [{ id: accountScopeId }]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'policy',
      integration: 'whatsapp',
      accountId: 'wa-account-1'
    });

    expect(database.queryOne).toHaveBeenCalledWith(
      expect.stringContaining('FROM knowledge_account_scopes'),
      [WORKSPACE_ID, 'whatsapp', 'wa-account-1']
    );
    expect(database.query.mock.calls[0][1][3]).toBe(accountScopeId);
  });

  it('activates and rolls back complete generations without reactivating a disabled source', async () => {
    const database = createDatabase({
      transactionResults: [
        { active_generation: 1, ingestion_status: 'ready', is_active: true },
        { status: 'ready', expected_chunk_count: 1 },
        { actual_chunk_count: 1, first_chunk_index: 0, last_chunk_index: 0 }
      ]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.activateKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 2
    })).resolves.toEqual({
      sourceId: SOURCE_ID,
      previousGeneration: 1,
      activeGeneration: 2,
      ingestionStatus: 'ready',
      isActive: true
    });

    expect(database.tx.execute).toHaveBeenCalledWith(
      expect.stringContaining("WHEN ingestion_status = 'pending' THEN 'ready'"),
      [SOURCE_ID, WORKSPACE_ID, 2]
    );
    expect(database.tx.execute.mock.calls[0][0]).not.toMatch(/SET[\s\S]*is_active\s*=/i);

    database.withTransaction.mockImplementationOnce(async (callback) => {
      database.tx.queryOne
        .mockReset()
        .mockResolvedValueOnce({ active_generation: 2, ingestion_status: 'ready', is_active: false })
        .mockResolvedValueOnce({ status: 'ready', expected_chunk_count: 1 })
        .mockResolvedValueOnce({ actual_chunk_count: 1, first_chunk_index: 0, last_chunk_index: 0 });
      return callback(database.tx);
    });

    await expect(retrieval.rollbackKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 1
    })).resolves.toEqual({
      sourceId: SOURCE_ID,
      previousGeneration: 2,
      activeGeneration: 1,
      ingestionStatus: 'ready',
      isActive: false
    });
    expect(database.tx.execute.mock.calls[1][0]).not.toMatch(/SET[\s\S]*is_active\s*=/i);
  });

  it.each([
    [
      { active_generation: 1, ingestion_status: 'ready', is_active: true },
      { status: 'failed', expected_chunk_count: 1 },
      { actual_chunk_count: 1, first_chunk_index: 0, last_chunk_index: 0 },
      'not ready'
    ],
    [
      { active_generation: 1, ingestion_status: 'ready', is_active: true },
      { status: 'ready', expected_chunk_count: 2 },
      { actual_chunk_count: 1, first_chunk_index: 0, last_chunk_index: 0 },
      'incomplete'
    ]
  ])('preserves the active generation when candidate validation fails', async (
    source,
    generation,
    chunkRange,
    message
  ) => {
    const database = createDatabase({
      transactionResults: [source, generation, chunkRange]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.activateKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 2
    })).rejects.toThrow(message);
    expect(database.tx.execute).not.toHaveBeenCalled();
  });

  it('allows rollback only to an earlier generation', async () => {
    const database = createDatabase({
      transactionResults: [{
        active_generation: 2,
        ingestion_status: 'ready',
        is_active: true
      }]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.rollbackKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 2
    })).rejects.toThrow('earlier active generation');
    expect(database.tx.queryOne).toHaveBeenCalledTimes(1);
    expect(database.tx.execute).not.toHaveBeenCalled();
  });

  it('promotes only pending sources after a complete generation is validated', async () => {
    const database = createDatabase({
      transactionResults: [
        { active_generation: null, ingestion_status: 'pending', is_active: true },
        { status: 'ready', expected_chunk_count: 1 },
        { actual_chunk_count: 1, first_chunk_index: 0, last_chunk_index: 0 }
      ]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.activateKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 1
    })).resolves.toMatchObject({
      ingestionStatus: 'ready',
      isActive: true
    });
    expect(database.tx.execute).toHaveBeenCalledWith(
      expect.stringContaining("WHEN ingestion_status = 'pending' THEN 'ready'"),
      [SOURCE_ID, WORKSPACE_ID, 1]
    );
  });

  it('does not clear pending status when an active source has ambiguous pending work', async () => {
    const database = createDatabase({
      transactionResults: [{
        active_generation: 1,
        ingestion_status: 'pending',
        is_active: true
      }]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await expect(retrieval.rollbackKnowledgeGeneration({
      workspaceId: WORKSPACE_ID,
      sourceId: SOURCE_ID,
      generation: 1
    })).rejects.toThrow('source with an active generation is pending');
    expect(database.tx.queryOne).toHaveBeenCalledTimes(1);
    expect(database.tx.execute).not.toHaveBeenCalled();
  });

  it.each(['processing', 'failed', 'inactive'])(
    'does not hide a %s source status during activation',
    async (ingestionStatus) => {
      const database = createDatabase({
        transactionResults: [{
          active_generation: 1,
          ingestion_status: ingestionStatus,
          is_active: true
        }]
      });
      const retrieval = createKnowledgeRetrieval(database);

      await expect(retrieval.activateKnowledgeGeneration({
        workspaceId: WORKSPACE_ID,
        sourceId: SOURCE_ID,
        generation: 2
      })).rejects.toThrow();
      expect(database.tx.queryOne).toHaveBeenCalledTimes(1);
      expect(database.tx.execute).not.toHaveBeenCalled();
    }
  );

  it('keeps workspace restrictions in source and account scope validation queries', async () => {
    const accountScopeId = '20000000-0000-4000-8000-000000000001';
    const database = createDatabase({
      rows: [],
      queryOneResults: [{ id: accountScopeId }, { '?column?': 1 }]
    });
    const retrieval = createKnowledgeRetrieval(database);

    await retrieval.searchKnowledge({
      workspaceId: WORKSPACE_ID,
      query: 'workspace private policy',
      integration: 'whatsapp',
      accountId: 'account-a',
      channelId: 'channel-a'
    });

    expect(database.queryOne.mock.calls[0][0]).toContain('workspace_id = $1');
    expect(database.queryOne.mock.calls[0][1]).toEqual([
      WORKSPACE_ID,
      'whatsapp',
      'account-a'
    ]);
    expect(database.queryOne.mock.calls[1][0]).toContain('workspace_id = $2');
    expect(database.queryOne.mock.calls[1][1]).toEqual(['channel-a', WORKSPACE_ID]);
    const [searchSql, searchParams] = database.query.mock.calls[0];
    expect(searchSql).toContain('c.workspace_id = $1');
    expect(searchSql).toContain('s.workspace_id = c.workspace_id');
    expect(searchParams[0]).toBe(WORKSPACE_ID);
    expect(searchParams[3]).toBe(accountScopeId);
  });
});
