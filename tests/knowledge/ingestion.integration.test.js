const fs = require('node:fs/promises');
const request = require('supertest');
const {
  queryOne,
  execute,
  closePool
} = require('../../server/config/postgres');
const {
  getWorkspaceMediaById,
  resolveMediaStreamOrUrl,
  deleteWorkspaceMedia
} = require('../../server/services/mediaStorage');
const { searchKnowledge } = require('../../server/services/knowledge/retrieval');
const {
  handleKnowledgeIngestionJob
} = require('../../server/services/knowledge/ingestion');
const {
  QUEUES,
  startBoss,
  stopBoss
} = require('../../server/jobs/boss');
const { registerQueueHandler } = require('../../server/jobs/handlers/jobRunner');
const {
  resetTestDatabase,
  createAppAndAdminSession
} = require('../helpers/testHarness');

describe('Knowledge document ingestion API and PostgreSQL pipeline', () => {
  let app;
  let adminToken;
  let workspaceId;
  const uploadedAssets = [];

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    adminToken = boot.token;
    workspaceId = boot.workspaceId;
  });

  afterAll(async () => {
    await stopBoss().catch(() => {});
    for (const assetId of uploadedAssets) {
      await deleteWorkspaceMedia(assetId, workspaceId).catch(() => {});
    }
    await closePool();
  });

  async function uploadTextDocument(filename, text, fields = {}) {
    let uploadRequest = request(app)
      .post('/api/knowledge/documents')
      .set('Authorization', `Bearer ${adminToken}`);
    for (const [field, value] of Object.entries(fields)) {
      uploadRequest = uploadRequest.field(field, String(value));
    }
    const response = await uploadRequest.attach('files', Buffer.from(text, 'utf8'), {
      filename,
      contentType: filename.endsWith('.md') ? 'text/markdown' : 'text/plain'
    });
    expect(response.status).toBe(202);
    expect(response.body.batch.sources).toHaveLength(1);
    const source = response.body.batch.sources[0];
    const row = await queryOne(
      'SELECT media_asset_id FROM knowledge_sources WHERE id = $1 AND workspace_id = $2',
      [source.id, workspaceId]
    );
    uploadedAssets.push(row.media_asset_id);
    return { batch: response.body.batch, sourceId: source.id, assetId: row.media_asset_id };
  }

  async function waitForGeneration(sourceId, expectedStatus, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = await queryOne(
        `SELECT g.status, g.generation, s.active_generation, s.ingestion_status
         FROM knowledge_source_generations g
         JOIN knowledge_sources s
           ON s.id = g.source_id AND s.workspace_id = g.workspace_id
         WHERE g.source_id = $1 AND g.workspace_id = $2
         ORDER BY g.generation DESC
         LIMIT 1`,
        [sourceId, workspaceId]
      );
      if (
        row?.status === expectedStatus
        && (expectedStatus !== 'ready'
          || (Number(row.active_generation) === Number(row.generation) && row.ingestion_status === 'ready'))
      ) return row;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error(`Timed out waiting for Knowledge generation status "${expectedStatus}".`);
  }

  it('stores uploaded bytes through media storage, processes them asynchronously, and retrieves real text', async () => {
    const marker = `service-facts-${Date.now()}`;
    const { batch, sourceId, assetId } = await uploadTextDocument(
      'company-handbook.txt',
      `The internal service region is ${marker}.`
    );

    expect(['pending', 'processing']).toContain(batch.status);
    const asset = await getWorkspaceMediaById(assetId, workspaceId);
    expect(asset).toBeTruthy();
    expect(asset.sha256).toMatch(/^[a-f0-9]{64}$/);

    await stopBoss();
    const workerBoss = await startBoss({ supervise: true, schedule: false });
    await registerQueueHandler(
      workerBoss,
      QUEUES.KNOWLEDGE_INGESTION,
      { batchSize: 1, pollingIntervalSeconds: 0.5 },
      handleKnowledgeIngestionJob
    );
    await waitForGeneration(sourceId, 'ready');

    const status = await request(app)
      .get(`/api/knowledge/batches/${batch.batchId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(status.status).toBe(200);
    expect(status.body.batch.status).toBe('completed');
    expect(status.body.batch.sources[0].generation_status).toBe('ready');
    expect(Number(status.body.batch.sources[0].actual_chunk_count)).toBeGreaterThan(0);

    const results = await searchKnowledge({
      workspaceId,
      query: marker,
      integration: 'telegram'
    });
    expect(results.hasRelevantCoverage).toBe(true);
    expect(results.chunks[0].content).toContain(marker);
    expect(results.chunks[0].contextTrust).toBe('untrusted');

    const sourceDetails = await request(app)
      .get(`/api/knowledge/sources/${sourceId}`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(sourceDetails.status).toBe(200);
    expect(sourceDetails.body.source.chunks[0].content).toContain(marker);

    const chunkCount = Number(status.body.batch.sources[0].actual_chunk_count);
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId, generation: 1 }
    });
    const unchangedCount = await queryOne(
      `SELECT COUNT(*)::INTEGER AS count
       FROM knowledge_chunks
       WHERE source_id = $1 AND workspace_id = $2 AND generation = 1`,
      [sourceId, workspaceId]
    );
    expect(Number(unchangedCount.count)).toBe(chunkCount);
    await stopBoss();
  });

  it('isolates batch and retry endpoints by workspace', async () => {
    const { batch, sourceId } = await uploadTextDocument(
      'workspace-private.txt',
      'Workspace-specific knowledge.'
    );

    const workspaceResponse = await request(app)
      .post('/api/auth/workspaces')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ name: 'Knowledge Tenant B', slug: `knowledge-tenant-${Date.now()}` });
    expect([200, 201]).toContain(workspaceResponse.status);

    const switchResponse = await request(app)
      .post(`/api/auth/workspaces/${workspaceResponse.body.workspace.id}/switch`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(switchResponse.status).toBe(200);
    const otherWorkspaceToken = switchResponse.body.token || adminToken;

    const batchResponse = await request(app)
      .get(`/api/knowledge/batches/${batch.batchId}`)
      .set('Authorization', `Bearer ${otherWorkspaceToken}`);
    expect(batchResponse.status).toBe(404);

    const sourceResponse = await request(app)
      .get(`/api/knowledge/sources/${sourceId}`)
      .set('Authorization', `Bearer ${otherWorkspaceToken}`);
    expect(sourceResponse.status).toBe(404);

    const sourcesResponse = await request(app)
      .get('/api/knowledge/sources')
      .set('Authorization', `Bearer ${otherWorkspaceToken}`);
    expect(sourcesResponse.status).toBe(200);
    expect(sourcesResponse.body.sources.some((source) => source.id === sourceId)).toBe(false);

    const searchResponse = await request(app)
      .post('/api/knowledge/search')
      .set('Authorization', `Bearer ${otherWorkspaceToken}`)
      .send({ query: 'Workspace-specific knowledge', integration: 'all' });
    expect(searchResponse.status).toBe(200);
    expect(searchResponse.body.hasRelevantCoverage).toBe(false);

    const retryResponse = await request(app)
      .post(`/api/knowledge/sources/${sourceId}/retry`)
      .set('Authorization', `Bearer ${otherWorkspaceToken}`);
    expect(retryResponse.status).toBe(404);
  });

  it('lists workspace sources and searches uploaded content through the shared retriever', async () => {
    const marker = `hub-search-${Date.now()}`;
    const { sourceId } = await uploadTextDocument(
      'searchable-handbook.md',
      `# Operations\n\nThe approved process is ${marker}.`
    );
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId, generation: 1 }
    });

    const listResponse = await request(app)
      .get('/api/knowledge/sources?limit=100&offset=0')
      .set('Authorization', `Bearer ${adminToken}`);
    expect(listResponse.status).toBe(200);
    expect(listResponse.body.sources).toEqual(expect.arrayContaining([
      expect.objectContaining({
        id: sourceId,
        source_name: 'searchable-handbook.md',
        display_status: 'ready',
        actual_chunk_count: expect.any(Number)
      })
    ]));
    expect(listResponse.body.summary.total).toBeGreaterThan(0);
    expect(listResponse.body.summary.processed).toBeGreaterThan(0);

    const searchResponse = await request(app)
      .post('/api/knowledge/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: marker, integration: 'all' });
    expect(searchResponse.status).toBe(200);
    expect(searchResponse.body.hasRelevantCoverage).toBe(true);
    expect(searchResponse.body.chunks[0].content).toContain(marker);
    expect(searchResponse.body.chunks[0].citation.sourceName).toBe('searchable-handbook.md');
    expect(searchResponse.body.chunks[0].contextTrust).toBe('untrusted');
  });

  it('creates account scopes only for workspace-owned accounts and isolates account retrieval', async () => {
    const accountA = `wa-knowledge-a-${Date.now()}`;
    const accountB = `wa-knowledge-b-${Date.now()}`;
    await execute(
      `INSERT INTO whatsapp_accounts (id, workspace_id, account_name)
       VALUES ($1, $2, 'Knowledge account A'), ($3, $2, 'Knowledge account B')`,
      [accountA, workspaceId, accountB]
    );

    const markerA = `account-a-${Date.now()}`;
    const markerB = `account-b-${Date.now()}`;
    const sourceA = await uploadTextDocument('account-a.txt', markerA, {
      integration: 'whatsapp',
      accountId: accountA
    });
    const sourceB = await uploadTextDocument('account-b.txt', markerB, {
      integration: 'whatsapp',
      accountId: accountB
    });
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId: sourceA.sourceId, generation: 1 }
    });
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId: sourceB.sourceId, generation: 1 }
    });

    const accountSearch = await searchKnowledge({
      workspaceId,
      query: markerA,
      integration: 'whatsapp',
      accountId: accountA
    });
    expect(accountSearch.hasRelevantCoverage).toBe(true);

    const otherAccountSearch = await searchKnowledge({
      workspaceId,
      query: markerA,
      integration: 'whatsapp',
      accountId: accountB
    });
    expect(otherAccountSearch.hasRelevantCoverage).toBe(false);

    const scopedSearchResponse = await request(app)
      .post('/api/knowledge/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: markerA, integration: 'whatsapp', accountId: accountA });
    expect(scopedSearchResponse.status).toBe(200);
    expect(scopedSearchResponse.body.hasRelevantCoverage).toBe(true);

    const otherScopeResponse = await request(app)
      .post('/api/knowledge/search')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ query: markerA, integration: 'whatsapp', accountId: accountB });
    expect(otherScopeResponse.status).toBe(200);
    expect(otherScopeResponse.body.hasRelevantCoverage).toBe(false);

    await execute('DELETE FROM whatsapp_accounts WHERE id = $1 AND workspace_id = $2', [
      accountA,
      workspaceId
    ]);
    const retainedSource = await queryOne(
      `SELECT s.id, COUNT(c.id)::INTEGER AS chunk_count
       FROM knowledge_sources s
       LEFT JOIN knowledge_chunks c
         ON c.source_id = s.id AND c.workspace_id = s.workspace_id
       WHERE s.id = $1 AND s.workspace_id = $2
       GROUP BY s.id`,
      [sourceA.sourceId, workspaceId]
    );
    expect(retainedSource).toBeTruthy();
    expect(Number(retainedSource.chunk_count)).toBeGreaterThan(0);

    const foreignWorkspaceId = require('node:crypto').randomUUID();
    const foreignAccountId = `foreign-wa-${Date.now()}`;
    await execute(
      'INSERT INTO workspaces (id, slug, name) VALUES ($1, $2, $3)',
      [foreignWorkspaceId, `knowledge-foreign-${foreignWorkspaceId}`, 'Foreign knowledge workspace']
    );
    await execute(
      `INSERT INTO whatsapp_accounts (id, workspace_id, account_name)
       VALUES ($1, $2, 'Foreign account')`,
      [foreignAccountId, foreignWorkspaceId]
    );

    const rejectedUpload = await request(app)
      .post('/api/knowledge/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .field('integration', 'whatsapp')
      .field('accountId', foreignAccountId)
      .attach('files', Buffer.from('not stored', 'utf8'), {
        filename: 'foreign-account.txt',
        contentType: 'text/plain'
      });
    expect(rejectedUpload.status).toBe(400);
    expect(rejectedUpload.body.code).toBe('INVALID_SCOPE');
  });

  it('preserves the active generation after a failed candidate and supports an explicit retry', async () => {
    const oldMarker = `active-policy-${Date.now()}`;
    const nextMarker = `replacement-policy-${Date.now()}`;
    const { sourceId, assetId } = await uploadTextDocument(
      'versioned-policy.txt',
      `Current approved policy ${oldMarker}.`
    );
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId, generation: 1 }
    });

    await execute(
      `INSERT INTO knowledge_source_generations (
         workspace_id, source_id, generation, status, expected_chunk_count
       ) VALUES ($1, $2, 2, 'failed', 1)`,
      [workspaceId, sourceId]
    );
    const asset = await getWorkspaceMediaById(assetId, workspaceId);
    const resolved = await resolveMediaStreamOrUrl(asset);
    expect(resolved.driver).toBe('local');
    await fs.writeFile(resolved.filePath, Buffer.from([0xff, 0xfe, 0xfd]));

    await expect(handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId, generation: 2 }
    })).rejects.toMatchObject({ code: 'INVALID_TEXT_ENCODING' });

    const preservedSource = await queryOne(
      `SELECT active_generation, ingestion_status, is_active
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, workspaceId]
    );
    expect(preservedSource.active_generation).toBe(1);
    expect(preservedSource.ingestion_status).toBe('ready');

    const oldSearch = await searchKnowledge({
      workspaceId,
      query: oldMarker,
      integration: 'whatsapp'
    });
    expect(oldSearch.hasRelevantCoverage).toBe(true);

    const retryResponse = await request(app)
      .post(`/api/knowledge/sources/${sourceId}/retry`)
      .set('Authorization', `Bearer ${adminToken}`);
    expect(retryResponse.status).toBe(202);
    await fs.writeFile(resolved.filePath, Buffer.from(`Updated approved policy ${nextMarker}.`, 'utf8'));
    await handleKnowledgeIngestionJob({
      data: { workspaceId, sourceId, generation: 2 }
    });

    const activatedSource = await queryOne(
      `SELECT active_generation, ingestion_status, is_active
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, workspaceId]
    );
    expect(activatedSource.active_generation).toBe(2);
    expect(activatedSource.ingestion_status).toBe('ready');
    expect(activatedSource.is_active).toBe(true);

    const newSearch = await searchKnowledge({
      workspaceId,
      query: nextMarker,
      integration: 'telegram'
    });
    expect(newSearch.hasRelevantCoverage).toBe(true);
    expect(newSearch.chunks[0].content).toContain(nextMarker);
    expect((await searchKnowledge({
      workspaceId,
      query: oldMarker,
      integration: 'telegram'
    })).hasRelevantCoverage).toBe(false);
  });

  it('rejects uploads with a mismatched file signature before creating knowledge records', async () => {
    const response = await request(app)
      .post('/api/knowledge/documents')
      .set('Authorization', `Bearer ${adminToken}`)
      .attach('files', Buffer.from('this is not a PDF'), {
        filename: 'invalid.pdf',
        contentType: 'application/pdf'
      });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_PDF');
    const count = await queryOne(
      `SELECT COUNT(*)::INTEGER AS count
       FROM knowledge_sources
       WHERE workspace_id = $1 AND source_name = 'invalid.pdf'`,
      [workspaceId]
    );
    expect(Number(count.count)).toBe(0);
  });

  it('automatically retries a transient ingestion failure through pg-boss', async () => {
    const originalText = `Transient queue recovery ${Date.now()}.`;
    const { sourceId, assetId } = await uploadTextDocument('retryable.txt', originalText);
    const asset = await getWorkspaceMediaById(assetId, workspaceId);
    const resolved = await resolveMediaStreamOrUrl(asset);
    expect(resolved.driver).toBe('local');
    await fs.writeFile(resolved.filePath, Buffer.from([0xff, 0xfe]));

    await stopBoss();
    const workerBoss = await startBoss({ supervise: true, schedule: false });
    await registerQueueHandler(
      workerBoss,
      QUEUES.KNOWLEDGE_INGESTION,
      { batchSize: 1, pollingIntervalSeconds: 0.5 },
      handleKnowledgeIngestionJob
    );
    await waitForGeneration(sourceId, 'failed');
    await fs.writeFile(resolved.filePath, Buffer.from(originalText, 'utf8'));
    await waitForGeneration(sourceId, 'ready', 30000);

    const source = await queryOne(
      `SELECT ingestion_status, active_generation
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, workspaceId]
    );
    expect(source.ingestion_status).toBe('ready');
    expect(source.active_generation).toBe(1);
    await stopBoss();
  });
});
