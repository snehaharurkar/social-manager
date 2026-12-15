// Knowledge Hub source management: deleting documents and finding duplicates.
//
// Deleting a knowledge_sources row cascades through knowledge_source_generations to
// knowledge_chunks (migration 011), so every chunk and its full-text search vector goes
// with it in the same transaction. Retrieval for Telegram bots, WhatsApp, email and the
// comment agent reads knowledge_chunks directly, so a deleted document stops being
// retrievable as soon as the transaction commits.

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_DELETE_IDS = 100;
const MAX_DUPLICATE_GROUPS = 200;

function managementError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function requireWorkspaceId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
    throw managementError('INVALID_WORKSPACE', 'A valid workspace is required.');
  }
  return value.trim();
}

function normalizeSourceIds(sourceIds) {
  if (!Array.isArray(sourceIds) || sourceIds.length === 0) {
    throw managementError('INVALID_SOURCE_IDS', 'Choose at least one document to delete.');
  }
  if (sourceIds.length > MAX_DELETE_IDS) {
    throw managementError('INVALID_SOURCE_IDS', `Delete no more than ${MAX_DELETE_IDS} documents at a time.`);
  }
  const unique = [];
  const seen = new Set();
  for (const value of sourceIds) {
    if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
      throw managementError('INVALID_SOURCE_IDS', 'One or more document ids are invalid.');
    }
    const id = value.trim().toLowerCase();
    if (!seen.has(id)) {
      seen.add(id);
      unique.push(id);
    }
  }
  return unique;
}

function createKnowledgeSourceManagement({ query, withTransaction, deleteMedia, logger } = {}) {
  async function deleteKnowledgeSources({ workspaceId, sourceIds }) {
    const scopedWorkspaceId = requireWorkspaceId(workspaceId);
    const ids = normalizeSourceIds(sourceIds);

    const result = await withTransaction(async (tx) => {
      const rows = await tx.query(
        `SELECT s.id, s.source_name, s.media_asset_id, s.batch_id,
                (SELECT COUNT(*)::INTEGER
                   FROM knowledge_chunks c
                  WHERE c.source_id = s.id AND c.workspace_id = s.workspace_id) AS chunk_count
         FROM knowledge_sources s
         WHERE s.workspace_id = $1 AND s.id = ANY($2::uuid[])
         FOR UPDATE OF s`,
        [scopedWorkspaceId, ids]
      );
      if (rows.length === 0) {
        return { deleted: [], assetIds: [], deletedChunkCount: 0 };
      }

      const foundIds = rows.map((row) => String(row.id));
      // Cascades to knowledge_source_generations and knowledge_chunks.
      await tx.execute(
        'DELETE FROM knowledge_sources WHERE workspace_id = $1 AND id = ANY($2::uuid[])',
        [scopedWorkspaceId, foundIds]
      );

      const remaining = await tx.query(
        `SELECT COUNT(*)::INTEGER AS chunk_count
         FROM knowledge_chunks
         WHERE workspace_id = $1 AND source_id = ANY($2::uuid[])`,
        [scopedWorkspaceId, foundIds]
      );
      if (Number(remaining?.[0]?.chunk_count || 0) !== 0) {
        throw managementError('DELETE_INCOMPLETE', 'Document chunks were not removed.');
      }

      const batchIds = [...new Set(rows.map((row) => row.batch_id).filter(Boolean).map(String))];
      if (batchIds.length > 0) {
        await tx.execute(
          `DELETE FROM knowledge_ingestion_batches b
           WHERE b.workspace_id = $1 AND b.id = ANY($2::uuid[])
             AND NOT EXISTS (
               SELECT 1 FROM knowledge_sources s
               WHERE s.batch_id = b.id AND s.workspace_id = b.workspace_id
             )`,
          [scopedWorkspaceId, batchIds]
        );
      }

      const candidateAssetIds = [...new Set(rows.map((row) => row.media_asset_id).filter(Boolean).map(String))];
      let orphanAssetIds = [];
      if (candidateAssetIds.length > 0) {
        const stillUsed = await tx.query(
          `SELECT DISTINCT media_asset_id
           FROM knowledge_sources
           WHERE workspace_id = $1 AND media_asset_id = ANY($2::uuid[])`,
          [scopedWorkspaceId, candidateAssetIds]
        );
        const used = new Set(stillUsed.map((row) => String(row.media_asset_id)));
        orphanAssetIds = candidateAssetIds.filter((id) => !used.has(id));
      }

      return {
        deleted: rows.map((row) => ({ id: String(row.id), sourceName: row.source_name })),
        assetIds: orphanAssetIds,
        deletedChunkCount: rows.reduce((total, row) => total + Number(row.chunk_count || 0), 0)
      };
    });

    // The stored upload is removed only after the database rows are gone, so a failed
    // transaction never leaves a source pointing at a missing file.
    let filesRemoved = 0;
    for (const assetId of result.assetIds) {
      try {
        await deleteMedia(assetId, scopedWorkspaceId);
        filesRemoved += 1;
      } catch {
        logger?.warn?.('knowledge_delete_media_cleanup_failed', {
          workspaceId: scopedWorkspaceId,
          assetId,
          errorCode: 'MEDIA_CLEANUP_FAILED'
        });
      }
    }

    const deletedIds = new Set(result.deleted.map((item) => item.id));
    return {
      deleted: result.deleted,
      notFound: ids.filter((id) => !deletedIds.has(id)),
      deletedChunkCount: result.deletedChunkCount,
      filesRemoved
    };
  }

  async function findDuplicateKnowledgeSources({ workspaceId }) {
    const scopedWorkspaceId = requireWorkspaceId(workspaceId);
    const rows = await query(
      `WITH candidates AS (
         SELECT s.id, s.source_name, s.source_checksum, s.created_at,
                s.ingestion_status, s.is_active,
                NULLIF(s.metadata->>'sizeBytes', '')::BIGINT AS size_bytes,
                lower(btrim(s.source_name)) AS name_key,
                (SELECT COUNT(*)::INTEGER
                   FROM knowledge_chunks c
                  WHERE c.source_id = s.id AND c.workspace_id = s.workspace_id
                    AND c.generation = s.active_generation) AS chunk_count
         FROM knowledge_sources s
         WHERE s.workspace_id = $1
       ),
       content_groups AS (
         SELECT 'same_content'::TEXT AS reason, source_checksum AS group_key
         FROM candidates
         WHERE source_checksum IS NOT NULL
         GROUP BY source_checksum
         HAVING COUNT(*) > 1
       ),
       name_groups AS (
         SELECT 'same_name'::TEXT AS reason, name_key AS group_key
         FROM candidates
         GROUP BY name_key
         HAVING COUNT(*) > 1
            -- A name group whose members all share one checksum is already a content group.
            AND COUNT(DISTINCT COALESCE(source_checksum, id::TEXT)) > 1
       ),
       groups AS (
         SELECT * FROM content_groups
         UNION ALL
         SELECT * FROM name_groups
       )
       SELECT g.reason, g.group_key, c.id, c.source_name, c.source_checksum, c.created_at,
              c.ingestion_status, c.is_active, c.size_bytes, c.chunk_count
       FROM groups g
       JOIN candidates c
         ON (g.reason = 'same_content' AND c.source_checksum = g.group_key)
         OR (g.reason = 'same_name' AND c.name_key = g.group_key)
       ORDER BY g.reason ASC, g.group_key ASC, c.created_at ASC, c.id ASC`,
      [scopedWorkspaceId]
    );

    const groups = new Map();
    for (const row of rows) {
      const key = `${row.reason}:${row.group_key}`;
      if (!groups.has(key)) {
        if (groups.size >= MAX_DUPLICATE_GROUPS) continue;
        groups.set(key, { reason: row.reason, key: row.group_key, sources: [] });
      }
      groups.get(key).sources.push({
        id: String(row.id),
        sourceName: row.source_name,
        checksum: row.source_checksum || null,
        createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
        ingestionStatus: row.ingestion_status,
        isActive: row.is_active !== false,
        sizeBytes: row.size_bytes === null || row.size_bytes === undefined ? null : Number(row.size_bytes),
        chunkCount: Number(row.chunk_count || 0)
      });
    }

    const list = [...groups.values()].map((group) => ({
      ...group,
      // The oldest copy is kept; every later copy is a suggested removal.
      keepSourceId: group.sources[0].id,
      duplicateSourceIds: group.sources.slice(1).map((source) => source.id)
    }));
    const duplicateIds = new Set(list.flatMap((group) => group.duplicateSourceIds));
    // A source that is the kept copy in one group must never be suggested for removal in another.
    for (const group of list) duplicateIds.delete(group.keepSourceId);

    return {
      groups: list,
      suggestedSourceIds: [...duplicateIds],
      totalGroups: list.length
    };
  }

  return { deleteKnowledgeSources, findDuplicateKnowledgeSources };
}

let defaultManagement = null;
function getDefaultManagement() {
  if (!defaultManagement) {
    const postgres = require('../../config/postgres');
    const { deleteWorkspaceMedia } = require('../mediaStorage');
    const { logger } = require('../logger');
    defaultManagement = createKnowledgeSourceManagement({
      query: postgres.query,
      withTransaction: postgres.withTransaction,
      deleteMedia: deleteWorkspaceMedia,
      logger
    });
  }
  return defaultManagement;
}

module.exports = {
  MAX_DELETE_IDS,
  createKnowledgeSourceManagement,
  deleteKnowledgeSources: (input) => getDefaultManagement().deleteKnowledgeSources(input),
  findDuplicateKnowledgeSources: (input) => getDefaultManagement().findDuplicateKnowledgeSources(input)
};
