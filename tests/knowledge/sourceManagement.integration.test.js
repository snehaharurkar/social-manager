// Live tests against the isolated PostgreSQL test database (tests/setup.js forces
// TEST_DATABASE_URL and refuses the real "socialmanager" database). Every document here
// is test data uploaded by the test itself.
const fs = require('node:fs');
const request = require('supertest');
const { queryOne, closePool } = require('../../server/config/postgres');
const {
  getWorkspaceMediaById,
  resolveMediaStreamOrUrl,
  deleteWorkspaceMedia
} = require('../../server/services/mediaStorage');
const { searchKnowledge } = require('../../server/services/knowledge/retrieval');
const { handleKnowledgeIngestionJob } = require('../../server/services/knowledge/ingestion');
const { stopBoss } = require('../../server/jobs/boss');
const { resetTestDatabase, createAppAndAdminSession } = require('../helpers/testHarness');

describe('Knowledge Hub delete and duplicates (live test database)', () => {
  let app;
  let token;
  let workspaceId;
  const uploadedAssets = [];

  beforeAll(async () => {
    await resetTestDatabase();
    const boot = await createAppAndAdminSession();
    app = boot.app;
    token = boot.token;
    workspaceId = boot.workspaceId;
  });

  afterAll(async () => {
    await stopBoss().catch(() => {});
    for (const assetId of uploadedAssets) {
      await deleteWorkspaceMedia(assetId, workspaceId).catch(() => {});
    }
    await closePool();
  });

  const auth = (req) => req.set('Authorization', `Bearer ${token}`);

  async function uploadAndProcess(filename, text) {
    const response = await auth(request(app).post('/api/knowledge/documents'))
      .attach('files', Buffer.from(text, 'utf8'), { filename, contentType: 'text/plain' });
    expect(response.status).toBe(202);
    const sourceId = response.body.batch.sources[0].id;
    const row = await queryOne(
      'SELECT media_asset_id FROM knowledge_sources WHERE id = $1 AND workspace_id = $2',
      [sourceId, workspaceId]
    );
    uploadedAssets.push(row.media_asset_id);
    await handleKnowledgeIngestionJob({ data: { workspaceId, sourceId, generation: 1 } });
    const ready = await queryOne(
      `SELECT s.ingestion_status, g.status
       FROM knowledge_sources s
       JOIN knowledge_source_generations g ON g.source_id = s.id AND g.workspace_id = s.workspace_id
       WHERE s.id = $1`,
      [sourceId]
    );
    expect(ready).toMatchObject({ ingestion_status: 'ready', status: 'ready' });
    return { sourceId, assetId: row.media_asset_id };
  }

  async function countRows(sourceId) {
    return await queryOne(
      `SELECT
         (SELECT COUNT(*)::INTEGER FROM knowledge_sources WHERE id = $1) AS sources,
         (SELECT COUNT(*)::INTEGER FROM knowledge_source_generations WHERE source_id = $1) AS generations,
         (SELECT COUNT(*)::INTEGER FROM knowledge_chunks WHERE source_id = $1) AS chunks`,
      [sourceId]
    );
  }

  it('deletes a ready document with its generations, chunks, search index and stored file', async () => {
    const marker = `delete-marker-${Date.now()}`;
    const { sourceId, assetId } = await uploadAndProcess('to-delete.txt', `The secret word is ${marker}.`);

    const before = await countRows(sourceId);
    expect(before.sources).toBe(1);
    expect(before.chunks).toBeGreaterThan(0);
    const found = await searchKnowledge({ workspaceId, query: marker, integration: 'telegram' });
    expect(found.hasRelevantCoverage).toBe(true);
    const asset = await getWorkspaceMediaById(assetId, workspaceId);
    const stored = await resolveMediaStreamOrUrl(asset);
    expect(stored.driver).toBe('local');
    expect(fs.existsSync(stored.filePath)).toBe(true);

    const response = await auth(request(app).delete(`/api/knowledge/sources/${sourceId}`));
    expect(response.status).toBe(200);
    expect(response.body.deleted).toEqual([{ id: sourceId, sourceName: 'to-delete.txt' }]);
    expect(response.body.deletedChunkCount).toBe(before.chunks);
    expect(response.body.filesRemoved).toBe(1);

    expect(await countRows(sourceId)).toEqual({ sources: 0, generations: 0, chunks: 0 });
    for (const integration of ['telegram', 'youtube', 'instagram', 'whatsapp', 'email']) {
      const after = await searchKnowledge({ workspaceId, query: marker, integration });
      expect(after.hasRelevantCoverage).toBe(false);
    }
    expect(await getWorkspaceMediaById(assetId, workspaceId)).toBeFalsy();
    expect(fs.existsSync(stored.filePath)).toBe(false);

    const again = await auth(request(app).delete(`/api/knowledge/sources/${sourceId}`));
    expect(again.status).toBe(404);
  });

  it('finds duplicates by identical content and by name, then bulk deletes the copies', async () => {
    const stamp = Date.now();
    const original = await uploadAndProcess(`policy-${stamp}.txt`, `Refund policy version ${stamp}.`);
    const copy = await uploadAndProcess(`policy-${stamp} (1).txt`, `Refund policy version ${stamp}.`);
    const sameName = await uploadAndProcess(`policy-${stamp}.txt`, `A different refund policy ${stamp}.`);
    const unrelated = await uploadAndProcess(`unrelated-${stamp}.txt`, `Opening hours ${stamp}.`);

    const report = await auth(request(app).get('/api/knowledge/duplicates'));
    expect(report.status).toBe(200);
    const contentGroup = report.body.groups.find((group) => (
      group.reason === 'same_content' && group.sources.some((item) => item.id === original.sourceId)
    ));
    expect(contentGroup.sources.map((item) => item.id)).toEqual([original.sourceId, copy.sourceId]);
    expect(contentGroup.keepSourceId).toBe(original.sourceId);
    const nameGroup = report.body.groups.find((group) => (
      group.reason === 'same_name' && group.sources.some((item) => item.id === sameName.sourceId)
    ));
    expect(nameGroup.keepSourceId).toBe(original.sourceId);
    expect(report.body.suggestedSourceIds).toEqual(expect.arrayContaining([copy.sourceId, sameName.sourceId]));
    expect(report.body.suggestedSourceIds).not.toContain(original.sourceId);
    expect(report.body.suggestedSourceIds).not.toContain(unrelated.sourceId);

    const missingId = '10000000-0000-4000-8000-0000000000ff';
    const bulk = await auth(request(app).post('/api/knowledge/sources/bulk-delete'))
      .send({ sourceIds: [copy.sourceId, sameName.sourceId, missingId] });
    expect(bulk.status).toBe(200);
    expect(bulk.body.deleted.map((item) => item.id).sort()).toEqual([copy.sourceId, sameName.sourceId].sort());
    expect(bulk.body.notFound).toEqual([missingId]);

    expect((await countRows(copy.sourceId)).chunks).toBe(0);
    expect((await countRows(sameName.sourceId)).chunks).toBe(0);
    expect((await countRows(original.sourceId)).chunks).toBeGreaterThan(0);
    expect((await countRows(unrelated.sourceId)).chunks).toBeGreaterThan(0);
    const stillFound = await searchKnowledge({ workspaceId, query: `Refund policy version ${stamp}`, integration: 'telegram' });
    expect(stillFound.chunks.every((chunk) => chunk.sourceId === original.sourceId)).toBe(true);

    const after = await auth(request(app).get('/api/knowledge/duplicates'));
    expect(after.body.groups.some((group) => group.sources.some((item) => item.id === original.sourceId))).toBe(false);
  });

  it('rejects invalid bulk delete requests and ids from another workspace', async () => {
    for (const body of [{}, { sourceIds: [] }, { sourceIds: ['not-a-uuid'] }]) {
      const response = await auth(request(app).post('/api/knowledge/sources/bulk-delete')).send(body);
      expect(response.status).toBe(400);
    }
    const badId = await auth(request(app).delete('/api/knowledge/sources/not-a-uuid'));
    expect(badId.status).toBe(400);

    const { sourceId } = await uploadAndProcess(`tenant-a-${Date.now()}.txt`, 'Tenant A only.');
    const workspaceResponse = await auth(request(app).post('/api/auth/workspaces'))
      .send({ name: 'Delete Tenant B', slug: `delete-tenant-${Date.now()}` });
    expect([200, 201]).toContain(workspaceResponse.status);
    const switchResponse = await auth(request(app)
      .post(`/api/auth/workspaces/${workspaceResponse.body.workspace.id}/switch`));
    const otherToken = switchResponse.body.token;

    const crossDelete = await request(app)
      .delete(`/api/knowledge/sources/${sourceId}`)
      .set('Authorization', `Bearer ${otherToken}`);
    expect(crossDelete.status).toBe(404);
    const crossBulk = await request(app)
      .post('/api/knowledge/sources/bulk-delete')
      .set('Authorization', `Bearer ${otherToken}`)
      .send({ sourceIds: [sourceId] });
    expect(crossBulk.status).toBe(200);
    expect(crossBulk.body.deleted).toEqual([]);
    expect((await countRows(sourceId)).sources).toBe(1);
  });

  it('lets a queued ingestion job for a deleted document finish without retrying', async () => {
    const { sourceId } = await uploadAndProcess(`queued-${Date.now()}.txt`, 'Short lived.');
    await auth(request(app).delete(`/api/knowledge/sources/${sourceId}`)).expect(200);
    await expect(handleKnowledgeIngestionJob({ data: { workspaceId, sourceId, generation: 1 } }))
      .resolves.toMatchObject({ skipped: true, reason: 'source_deleted' });
  });
});
