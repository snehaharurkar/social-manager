// Mocked unit tests: no database. The live PostgreSQL behaviour is covered by
// sourceManagement.integration.test.js.
const { createKnowledgeSourceManagement } = require('../../server/services/knowledge/sourceManagement');

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001';
const SOURCE_A = '10000000-0000-4000-8000-00000000000a';
const SOURCE_B = '10000000-0000-4000-8000-00000000000b';
const ASSET_A = '20000000-0000-4000-8000-00000000000a';
const ASSET_B = '20000000-0000-4000-8000-00000000000b';
const BATCH = '30000000-0000-4000-8000-000000000001';

function setup({ selected = [], remainingChunks = 0, stillUsedAssets = [], duplicateRows = [] } = {}) {
  const tx = {
    query: vi.fn(async (sql) => {
      if (sql.includes('FOR UPDATE OF s')) return selected;
      if (sql.includes('COUNT(*)::INTEGER AS chunk_count')) return [{ chunk_count: remainingChunks }];
      if (sql.includes('SELECT DISTINCT media_asset_id')) return stillUsedAssets.map((id) => ({ media_asset_id: id }));
      return [];
    }),
    execute: vi.fn(async () => ({ rowCount: 1 }))
  };
  const deps = {
    query: vi.fn(async () => duplicateRows),
    withTransaction: vi.fn(async (fn) => fn(tx)),
    deleteMedia: vi.fn(async () => ({})),
    logger: { warn: vi.fn() }
  };
  return { tx, deps, management: createKnowledgeSourceManagement(deps) };
}

describe('Knowledge source deletion (mocked database)', () => {
  it('rejects an empty list, too many ids and malformed ids before touching the database', async () => {
    const { deps, management } = setup();
    for (const sourceIds of [[], undefined, ['not-a-uuid'], Array.from({ length: 101 }, () => SOURCE_A)]) {
      await expect(management.deleteKnowledgeSources({ workspaceId: WORKSPACE_ID, sourceIds }))
        .rejects.toMatchObject({ code: 'INVALID_SOURCE_IDS' });
    }
    await expect(management.deleteKnowledgeSources({ workspaceId: 'nope', sourceIds: [SOURCE_A] }))
      .rejects.toMatchObject({ code: 'INVALID_WORKSPACE' });
    expect(deps.withTransaction).not.toHaveBeenCalled();
  });

  it('deletes only rows in the caller workspace, reports chunk counts and removes orphaned files after commit', async () => {
    const { tx, deps, management } = setup({
      selected: [
        { id: SOURCE_A, source_name: 'a.txt', media_asset_id: ASSET_A, batch_id: BATCH, chunk_count: 3 },
        { id: SOURCE_B, source_name: 'b.txt', media_asset_id: ASSET_B, batch_id: BATCH, chunk_count: 2 }
      ],
      stillUsedAssets: [ASSET_B]
    });

    const result = await management.deleteKnowledgeSources({
      workspaceId: WORKSPACE_ID,
      sourceIds: [SOURCE_A, SOURCE_B, SOURCE_A.toUpperCase()]
    });

    const [selectSql, selectParams] = tx.query.mock.calls[0];
    expect(selectSql).toContain('s.workspace_id = $1');
    expect(selectParams).toEqual([WORKSPACE_ID, [SOURCE_A, SOURCE_B]]);
    const deleteCall = tx.execute.mock.calls.find(([sql]) => sql.startsWith('DELETE FROM knowledge_sources'));
    expect(deleteCall[1]).toEqual([WORKSPACE_ID, [SOURCE_A, SOURCE_B]]);
    expect(tx.execute.mock.calls.some(([sql]) => sql.includes('DELETE FROM knowledge_ingestion_batches'))).toBe(true);

    expect(result.deleted.map((item) => item.id)).toEqual([SOURCE_A, SOURCE_B]);
    expect(result.notFound).toEqual([]);
    expect(result.deletedChunkCount).toBe(5);
    // ASSET_B is still used by another source, so only ASSET_A's file is removed.
    expect(deps.deleteMedia).toHaveBeenCalledTimes(1);
    expect(deps.deleteMedia).toHaveBeenCalledWith(ASSET_A, WORKSPACE_ID);
    expect(result.filesRemoved).toBe(1);
  });

  it('reports ids from another workspace or already deleted as not found and deletes nothing', async () => {
    const { tx, deps, management } = setup({ selected: [] });
    const result = await management.deleteKnowledgeSources({ workspaceId: WORKSPACE_ID, sourceIds: [SOURCE_A] });
    expect(result).toEqual({ deleted: [], notFound: [SOURCE_A], deletedChunkCount: 0, filesRemoved: 0 });
    expect(tx.execute).not.toHaveBeenCalled();
    expect(deps.deleteMedia).not.toHaveBeenCalled();
  });

  it('rolls back (throws) if any chunk survives the cascade, and leaves files alone', async () => {
    const { deps, management } = setup({
      selected: [{ id: SOURCE_A, source_name: 'a.txt', media_asset_id: ASSET_A, batch_id: null, chunk_count: 1 }],
      remainingChunks: 1
    });
    await expect(management.deleteKnowledgeSources({ workspaceId: WORKSPACE_ID, sourceIds: [SOURCE_A] }))
      .rejects.toMatchObject({ code: 'DELETE_INCOMPLETE' });
    expect(deps.deleteMedia).not.toHaveBeenCalled();
  });

  it('still succeeds when removing the stored file fails', async () => {
    const { deps, management } = setup({
      selected: [{ id: SOURCE_A, source_name: 'a.txt', media_asset_id: ASSET_A, batch_id: null, chunk_count: 1 }]
    });
    deps.deleteMedia.mockRejectedValue(new Error('disk'));
    const result = await management.deleteKnowledgeSources({ workspaceId: WORKSPACE_ID, sourceIds: [SOURCE_A] });
    expect(result.deleted).toHaveLength(1);
    expect(result.filesRemoved).toBe(0);
    expect(deps.logger.warn).toHaveBeenCalled();
  });
});

describe('Knowledge duplicate finder (mocked database)', () => {
  it('groups rows, keeps the oldest copy and never suggests a kept copy for removal', async () => {
    const row = (reason, key, id, name, createdAt) => ({
      reason, group_key: key, id, source_name: name, source_checksum: reason === 'same_content' ? key : null,
      created_at: new Date(createdAt), ingestion_status: 'ready', is_active: true, size_bytes: '10', chunk_count: 1
    });
    const C = '10000000-0000-4000-8000-00000000000c';
    const { deps, management } = setup({
      duplicateRows: [
        row('same_content', 'f'.repeat(64), SOURCE_A, 'a.txt', '2026-01-01'),
        row('same_content', 'f'.repeat(64), SOURCE_B, 'a copy.txt', '2026-01-02'),
        // SOURCE_B is the oldest of this name group, so it must not be suggested.
        row('same_name', 'a copy.txt', SOURCE_B, 'a copy.txt', '2026-01-02'),
        row('same_name', 'a copy.txt', C, 'A Copy.txt', '2026-01-03')
      ]
    });

    const report = await management.findDuplicateKnowledgeSources({ workspaceId: WORKSPACE_ID });
    expect(deps.query.mock.calls[0][1]).toEqual([WORKSPACE_ID]);
    expect(report.totalGroups).toBe(2);
    expect(report.groups[0]).toMatchObject({ reason: 'same_content', keepSourceId: SOURCE_A, duplicateSourceIds: [SOURCE_B] });
    expect(report.groups[1]).toMatchObject({ reason: 'same_name', keepSourceId: SOURCE_B, duplicateSourceIds: [C] });
    expect(report.suggestedSourceIds).toEqual([C]);
    expect(report.groups[0].sources[0]).toMatchObject({ sizeBytes: 10, createdAt: new Date('2026-01-01').toISOString() });
  });

  it('returns an empty report when nothing is duplicated', async () => {
    const { management } = setup({ duplicateRows: [] });
    await expect(management.findDuplicateKnowledgeSources({ workspaceId: WORKSPACE_ID }))
      .resolves.toEqual({ groups: [], suggestedSourceIds: [], totalGroups: 0 });
  });
});
