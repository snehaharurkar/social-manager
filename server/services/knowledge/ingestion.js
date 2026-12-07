const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const {
  query,
  queryOne,
  withTransaction
} = require('../../config/postgres');
const {
  getWorkspaceMediaById,
  saveUploadedMedia,
  resolveMediaStreamOrUrl
} = require('../mediaStorage');
const { activateKnowledgeGeneration } = require('./retrieval');
const {
  MAX_DOCUMENT_BYTES,
  documentError,
  validateDocumentBuffer,
  extractDocumentBuffer,
  chunkSections
} = require('./documentProcessor');
const { enqueueJob, QUEUES } = require('../../jobs/boss');
const { logger } = require('../logger');

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const INTEGRATION_PATTERN = /^[a-z][a-z0-9_-]{0,49}$/;
const MAX_UPLOAD_FILES = 10;

function requireWorkspaceId(value) {
  if (typeof value !== 'string' || !UUID_PATTERN.test(value.trim())) {
    throw documentError('INVALID_WORKSPACE', 'A valid workspace is required.');
  }
  return value.trim();
}

function normalizeOptionalId(value, fieldName, maxLength = 256) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw documentError('INVALID_SCOPE', `${fieldName} is invalid.`);
  const normalized = value.trim();
  if (!normalized || normalized.length > maxLength || /[\u0000-\u001f\u007f]/.test(normalized)) {
    throw documentError('INVALID_SCOPE', `${fieldName} is invalid.`);
  }
  return normalized;
}

function normalizeIntegrationScope(value) {
  if (value === undefined || value === null || value === '') return null;
  if (!Array.isArray(value) || value.length === 0 || value.length > 10) {
    throw documentError('INVALID_SCOPE', 'integrationScope must be a non-empty array of supported integrations.');
  }
  const normalized = [...new Set(value.map((item) => String(item).trim().toLowerCase()))];
  if (normalized.some((item) => !INTEGRATION_PATTERN.test(item))) {
    throw documentError('INVALID_SCOPE', 'integrationScope contains an invalid integration.');
  }
  return normalized;
}

async function resolveAccountScope(workspaceId, integration, accountId) {
  const accountRegistries = {
    whatsapp: { table: 'whatsapp_accounts' },
    email: { table: 'email_accounts' }
  };
  const registry = accountRegistries[integration];
  if (registry) {
    const ownedAccount = await queryOne(
      `SELECT id FROM ${registry.table} WHERE id = $1 AND workspace_id = $2`,
      [accountId, workspaceId]
    );
    if (!ownedAccount) {
      throw documentError('INVALID_SCOPE', 'accountId is not valid for this workspace and integration.');
    }
  }

  return await withTransaction(async (tx) => {
    const existing = await tx.queryOne(
      `SELECT id
       FROM knowledge_account_scopes
       WHERE workspace_id = $1 AND integration = $2 AND external_account_id = $3`,
      [workspaceId, integration, accountId]
    );
    if (existing) return existing.id;

    if (!registry) {
      throw documentError('INVALID_SCOPE', 'accountId is not registered for this integration and workspace.');
    }

    const inserted = await tx.queryOne(
      `INSERT INTO knowledge_account_scopes (
         workspace_id, integration, external_account_id
       ) VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, integration, external_account_id) DO NOTHING
       RETURNING id`,
      [workspaceId, integration, accountId]
    );
    if (inserted) return inserted.id;

    const concurrentScope = await tx.queryOne(
      `SELECT id
       FROM knowledge_account_scopes
       WHERE workspace_id = $1 AND integration = $2 AND external_account_id = $3`,
      [workspaceId, integration, accountId]
    );
    if (!concurrentScope) {
      throw documentError('INVALID_SCOPE', 'accountId is not registered for this integration and workspace.');
    }
    return concurrentScope.id;
  });
}

function normalizeSourceName(value) {
  const name = String(value || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop()
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .trim()
    .slice(0, 500);
  if (!name) throw documentError('INVALID_FILE_NAME', 'The uploaded file name is invalid.');
  return name;
}

function normalizeErrorCode(error) {
  const code = String(error?.code || 'PROCESSING_FAILED').toUpperCase();
  return /^[A-Z0-9_]{1,48}$/.test(code) ? code : 'PROCESSING_FAILED';
}

async function readMediaAssetBuffer(asset, workspaceId) {
  if (!asset || asset.workspace_id !== workspaceId) {
    throw documentError('MEDIA_ASSET_NOT_FOUND', 'The source media asset is unavailable.');
  }
  const resolved = await resolveMediaStreamOrUrl(asset);
  if (!resolved) throw documentError('MEDIA_ASSET_NOT_FOUND', 'The source media asset is unavailable.');

  if (resolved.driver === 'local') {
    if (!resolved.exists || !resolved.filePath) {
      throw documentError('MEDIA_ASSET_NOT_FOUND', 'The source media asset is unavailable.');
    }
    const stat = await fs.stat(resolved.filePath);
    if (stat.size > MAX_DOCUMENT_BYTES) throw documentError('INVALID_FILE_SIZE', 'The document exceeds the 20 MB limit.');
    return await fs.readFile(resolved.filePath);
  }

  if (resolved.driver === 's3') {
    let response;
    try {
      response = await fetch(resolved.signedUrl, {
        redirect: 'error',
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw documentError('MEDIA_ASSET_UNAVAILABLE', 'The source media asset could not be downloaded.');
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw documentError('MEDIA_ASSET_UNAVAILABLE', 'The source media asset could not be downloaded.');
    }
    const contentLength = Number(response.headers.get('content-length') || 0);
    if (contentLength > MAX_DOCUMENT_BYTES) {
      await response.body?.cancel().catch(() => {});
      throw documentError('INVALID_FILE_SIZE', 'The document exceeds the 20 MB limit.');
    }
    const reader = response.body?.getReader();
    if (!reader) throw documentError('MEDIA_ASSET_UNAVAILABLE', 'The source media asset could not be read.');
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        totalBytes += value.byteLength;
        if (totalBytes > MAX_DOCUMENT_BYTES) {
          await reader.cancel();
          throw documentError('INVALID_FILE_SIZE', 'The document exceeds the 20 MB limit.');
        }
        chunks.push(Buffer.from(value));
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, totalBytes);
  }

  throw documentError('MEDIA_ASSET_UNAVAILABLE', 'The source media asset could not be read.');
}

async function updateBatchStatus(workspaceId, batchId) {
  if (!batchId) return null;
  const counts = await queryOne(
    `WITH latest_generations AS (
       SELECT s.id AS source_id,
              s.active_generation,
              g.generation,
              g.status
       FROM knowledge_sources s
       LEFT JOIN LATERAL (
         SELECT generation, status
         FROM knowledge_source_generations
         WHERE source_id = s.id AND workspace_id = s.workspace_id
         ORDER BY generation DESC
         LIMIT 1
       ) g ON TRUE
       WHERE s.workspace_id = $1 AND s.batch_id = $2
     )
     SELECT COUNT(*)::INTEGER AS total_count,
            COUNT(*) FILTER (
              WHERE status = 'ready' AND active_generation = generation
            )::INTEGER AS ready_count,
            COUNT(*) FILTER (WHERE status = 'pending')::INTEGER AS pending_count,
            COUNT(*) FILTER (WHERE status = 'processing')::INTEGER AS processing_count,
            COUNT(*) FILTER (
              WHERE status = 'failed'
                 OR (status = 'ready' AND active_generation IS DISTINCT FROM generation)
            )::INTEGER AS failed_count
     FROM latest_generations`,
    [workspaceId, batchId]
  );

  const total = Number(counts?.total_count || 0);
  const ready = Number(counts?.ready_count || 0);
  const pending = Number(counts?.pending_count || 0);
  const processing = Number(counts?.processing_count || 0);
  const failed = Number(counts?.failed_count || 0);
  const status = total === 0
    ? 'failed'
    : ready === total
      ? 'completed'
      : processing > 0 || (ready > 0 && pending > 0)
        ? 'processing'
        : pending > 0
          ? 'pending'
        : ready > 0
          ? 'partial'
          : failed > 0
            ? 'failed'
            : 'pending';
  const row = await queryOne(
    `UPDATE knowledge_ingestion_batches
     SET status = $3,
         started_at = CASE WHEN $3 = 'processing' THEN COALESCE(started_at, NOW()) ELSE started_at END,
         completed_at = CASE WHEN $3 IN ('completed', 'partial', 'failed') THEN NOW() ELSE NULL END,
         updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2
     RETURNING id, status`,
    [batchId, workspaceId, status]
  );
  return row;
}

async function deleteSavedAssets(savedAssets, workspaceId) {
  const { deleteWorkspaceMedia } = require('../mediaStorage');
  for (const asset of savedAssets) {
    try {
      await deleteWorkspaceMedia(asset.id, workspaceId);
    } catch {
      logger.warn('knowledge_upload_cleanup_failed', {
        workspaceId,
        assetId: asset.id,
        errorCode: 'MEDIA_CLEANUP_FAILED'
      });
    }
  }
}

async function markGenerationFailure({ workspaceId, sourceId, generation, errorCode }) {
  const batchId = await withTransaction(async (tx) => {
    const source = await tx.queryOne(
      `SELECT batch_id, active_generation, ingestion_status
       FROM knowledge_sources
       WHERE id = $1 AND workspace_id = $2
       FOR UPDATE`,
      [sourceId, workspaceId]
    );
    if (!source) return null;

    const candidate = await tx.queryOne(
      `SELECT status
       FROM knowledge_source_generations
       WHERE source_id = $1 AND workspace_id = $2 AND generation = $3
       FOR UPDATE`,
      [sourceId, workspaceId, generation]
    );
    if (!candidate) return source.batch_id;

    if (candidate.status !== 'ready') {
      await tx.execute(
        `UPDATE knowledge_source_generations
         SET status = 'failed',
             metadata = metadata || jsonb_build_object('errorCode', $4::text, 'failedAt', NOW()),
             updated_at = NOW()
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [sourceId, workspaceId, generation, errorCode]
      );
    }

    await tx.execute(
      `UPDATE knowledge_sources
       SET ingestion_status = CASE
             WHEN ingestion_status = 'inactive' THEN 'inactive'
             WHEN active_generation IS NULL THEN 'failed'
             ELSE ingestion_status
           END,
           metadata = metadata || jsonb_build_object('ingestionErrorCode', $3::text),
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, workspaceId, errorCode]
    );
    return source.batch_id;
  });

  if (batchId) await updateBatchStatus(workspaceId, batchId);
}

async function createKnowledgeBatch({
  workspaceId,
  uploadedBy = null,
  files,
  accountId = null,
  integration = null,
  channelId = null,
  integrationScope = null
}) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_UPLOAD_FILES) {
    throw documentError('INVALID_FILE_COUNT', `Upload between 1 and ${MAX_UPLOAD_FILES} documents per batch.`);
  }

  const normalizedAccountId = normalizeOptionalId(accountId, 'accountId');
  const normalizedIntegration = integration === null || integration === undefined || integration === ''
    ? null
    : String(integration).trim().toLowerCase();
  if (normalizedIntegration && !INTEGRATION_PATTERN.test(normalizedIntegration)) {
    throw documentError('INVALID_SCOPE', 'integration is invalid.');
  }
  if (normalizedAccountId && !normalizedIntegration) {
    throw documentError('INVALID_SCOPE', 'integration is required when accountId is provided.');
  }
  const normalizedChannelId = normalizeOptionalId(channelId, 'channelId');
  const normalizedIntegrationScope = normalizeIntegrationScope(integrationScope);
  if (
    normalizedAccountId
    && normalizedIntegrationScope
    && !normalizedIntegrationScope.includes(normalizedIntegration)
  ) {
    throw documentError('INVALID_SCOPE', 'integrationScope conflicts with the account scope.');
  }

  let accountScopeId = null;
  if (normalizedAccountId) {
    accountScopeId = await resolveAccountScope(
      scopedWorkspaceId,
      normalizedIntegration,
      normalizedAccountId
    );
  }
  if (normalizedChannelId) {
    const channel = await queryOne(
      'SELECT 1 FROM channels WHERE id = $1 AND workspace_id = $2',
      [normalizedChannelId, scopedWorkspaceId]
    );
    if (!channel) throw documentError('INVALID_SCOPE', 'channelId is not valid for this workspace.');
  }

  const normalizedFiles = [];
  for (const file of files) {
    if (!file?.path || !Number.isInteger(file.size) || file.size < 1 || file.size > MAX_DOCUMENT_BYTES) {
      throw documentError('INVALID_FILE_SIZE', 'The document is empty or exceeds the 20 MB limit.');
    }
    const sourceName = normalizeSourceName(file.originalname);
    const buffer = await fs.readFile(file.path);
    validateDocumentBuffer(buffer, { fileName: sourceName, mimeType: file.mimetype });
    normalizedFiles.push({ ...file, sourceName });
  }

  const savedAssets = [];
  try {
    for (const file of normalizedFiles) {
      const asset = await saveUploadedMedia({
        workspaceId: scopedWorkspaceId,
        uploadedBy,
        localFilePath: file.path,
        originalName: file.sourceName,
        mimeType: file.mimetype,
        sizeBytes: file.size
      });
      savedAssets.push(asset);
    }
  } catch (error) {
    await deleteSavedAssets(savedAssets, scopedWorkspaceId);
    throw error;
  }

  const batchId = crypto.randomUUID();
  const createdSources = [];
  try {
    await withTransaction(async (tx) => {
      await tx.execute(
        `INSERT INTO knowledge_ingestion_batches (id, workspace_id, status, metadata)
         VALUES ($1, $2, 'pending', $3::jsonb)`,
        [batchId, scopedWorkspaceId, JSON.stringify({ fileCount: savedAssets.length })]
      );

      for (let index = 0; index < savedAssets.length; index++) {
        const asset = savedAssets[index];
        const file = normalizedFiles[index];
        const source = await tx.queryOne(
          `INSERT INTO knowledge_sources (
             workspace_id, batch_id, source_type, source_name, media_asset_id,
             metadata, account_scope_id, channel_id, integration_scope,
             source_checksum, ingestion_status
           ) VALUES (
             $1, $2, 'file', $3, $4, $5::jsonb, $6, $7, $8, $9, 'pending'
           )
           RETURNING id`,
          [
            scopedWorkspaceId,
            batchId,
            file.sourceName,
            asset.id,
            JSON.stringify({
              mimeType: asset.mime_type,
              sizeBytes: Number(asset.size_bytes),
              originalName: asset.original_name
            }),
            accountScopeId,
            normalizedChannelId,
            normalizedIntegrationScope,
            asset.sha256
          ]
        );
        await tx.execute(
          `INSERT INTO knowledge_source_generations (
             workspace_id, source_id, generation, status, expected_chunk_count
           ) VALUES ($1, $2, 1, 'pending', 1)`,
          [scopedWorkspaceId, source.id]
        );
        createdSources.push({ id: source.id, sourceName: file.sourceName, generation: 1 });
      }
    });
  } catch (error) {
    await deleteSavedAssets(savedAssets, scopedWorkspaceId);
    throw error;
  }

  const sources = [];
  for (const source of createdSources) {
    try {
      await enqueueJob(QUEUES.KNOWLEDGE_INGESTION, {
        workspaceId: scopedWorkspaceId,
        sourceId: source.id,
        generation: source.generation
      });
      sources.push({ ...source, status: 'pending' });
    } catch {
      await markGenerationFailure({
        workspaceId: scopedWorkspaceId,
        sourceId: source.id,
        generation: source.generation,
        errorCode: 'QUEUE_UNAVAILABLE'
      }).catch(() => {
        logger.error('knowledge_queue_failure_status_update_failed', {
          workspaceId: scopedWorkspaceId,
          sourceId: source.id,
          generation: source.generation,
          errorCode: 'QUEUE_UNAVAILABLE'
        });
      });
      logger.error('knowledge_ingestion_enqueue_failed', {
        workspaceId: scopedWorkspaceId,
        sourceId: source.id,
        errorCode: 'QUEUE_UNAVAILABLE'
      });
      sources.push({ ...source, status: 'failed', errorCode: 'QUEUE_UNAVAILABLE' });
    }
  }

  const batchStatus = await updateBatchStatus(scopedWorkspaceId, batchId);
  return {
    batchId,
    workspaceId: scopedWorkspaceId,
    status: batchStatus?.status || 'pending',
    sources
  };
}

async function processKnowledgeGeneration({ workspaceId, sourceId, generation }) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  if (typeof sourceId !== 'string' || !UUID_PATTERN.test(sourceId)) {
    throw documentError('INVALID_SOURCE', 'Knowledge source is invalid.');
  }
  const generationNumber = Number(generation);
  if (!Number.isInteger(generationNumber) || generationNumber < 1) {
    throw documentError('INVALID_GENERATION', 'Knowledge generation is invalid.');
  }

  const candidate = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT s.id, s.workspace_id, s.batch_id, s.source_name, s.media_asset_id,
              s.active_generation, s.ingestion_status, s.is_active,
              g.status AS generation_status,
              g.updated_at AS generation_updated_at,
              a.id AS asset_id
       FROM knowledge_sources s
       JOIN knowledge_source_generations g
         ON g.source_id = s.id AND g.workspace_id = s.workspace_id
       LEFT JOIN media_assets a
         ON a.id = s.media_asset_id AND a.workspace_id = s.workspace_id
       WHERE s.id = $1 AND s.workspace_id = $2 AND g.generation = $3
       FOR UPDATE OF s, g`,
      [sourceId, scopedWorkspaceId, generationNumber]
    );
    if (!row) throw documentError('SOURCE_NOT_FOUND', 'Knowledge source was not found in this workspace.');

    if (row.generation_status === 'ready' && Number(row.active_generation) === generationNumber) {
      return { alreadyReady: true, batchId: row.batch_id };
    }
    if (row.ingestion_status === 'inactive') {
      throw documentError('SOURCE_INACTIVE', 'Inactive sources cannot be processed.');
    }
    if (
      row.generation_status === 'processing'
      && Date.now() - new Date(row.generation_updated_at).getTime() < 10 * 60 * 1000
    ) {
      return { alreadyProcessing: true, batchId: row.batch_id };
    }
    if (!['pending', 'failed', 'processing', 'ready'].includes(row.generation_status)) {
      throw documentError('INVALID_GENERATION_STATE', 'Knowledge generation cannot be processed in its current state.');
    }
    if (!row.asset_id) throw documentError('MEDIA_ASSET_NOT_FOUND', 'The source media asset is unavailable.');

    if (row.generation_status === 'failed') {
      await tx.execute(
        `DELETE FROM knowledge_chunks
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [sourceId, scopedWorkspaceId, generationNumber]
      );
    }

    if (row.generation_status !== 'ready') {
      await tx.execute(
        `UPDATE knowledge_source_generations
         SET status = 'processing',
             metadata = metadata - 'errorCode' - 'failedAt',
             updated_at = NOW()
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [sourceId, scopedWorkspaceId, generationNumber]
      );
      await tx.execute(
        `UPDATE knowledge_sources
         SET ingestion_status = CASE
               WHEN active_generation IS NULL AND ingestion_status IN ('pending', 'failed')
                 THEN 'processing'
               ELSE ingestion_status
             END,
             metadata = metadata - 'ingestionErrorCode',
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [sourceId, scopedWorkspaceId]
      );
    } else {
      await tx.execute(
        `UPDATE knowledge_sources
         SET ingestion_status = CASE
               WHEN active_generation IS NULL AND ingestion_status IN ('failed', 'processing')
                 THEN 'pending'
               ELSE ingestion_status
             END,
             metadata = metadata - 'ingestionErrorCode',
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [sourceId, scopedWorkspaceId]
      );
    }
    if (row.batch_id) {
      await tx.execute(
        `UPDATE knowledge_ingestion_batches
         SET status = 'processing', started_at = COALESCE(started_at, NOW()),
             completed_at = NULL, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [row.batch_id, scopedWorkspaceId]
      );
    }
    return {
      sourceId: row.id,
      batchId: row.batch_id,
      sourceName: row.source_name,
      mediaAssetId: row.media_asset_id,
      priorActiveGeneration: row.active_generation === null ? null : Number(row.active_generation),
      generationStatus: row.generation_status
    };
  });

  if (candidate.alreadyReady) {
    await updateBatchStatus(scopedWorkspaceId, candidate.batchId).catch(() => {
      logger.warn('knowledge_batch_status_update_failed', {
        workspaceId: scopedWorkspaceId,
        sourceId,
        errorCode: 'BATCH_STATUS_UPDATE_FAILED'
      });
    });
    return { status: 'ready', alreadyProcessed: true };
  }
  if (candidate.alreadyProcessing) return { status: 'processing', duplicateJob: true };

  let generationReady = candidate.generationStatus === 'ready';
  try {
    if (!generationReady) {
      const asset = await getWorkspaceMediaById(candidate.mediaAssetId, scopedWorkspaceId);
      const buffer = await readMediaAssetBuffer(asset, scopedWorkspaceId);
      const extracted = await extractDocumentBuffer(buffer, {
        fileName: candidate.sourceName,
        mimeType: asset.mime_type
      });
      const chunks = chunkSections(extracted);
      if (chunks.length === 0) throw documentError('NO_EXTRACTABLE_TEXT', 'No searchable text was extracted.');

      await withTransaction(async (tx) => {
        const source = await tx.queryOne(
          `SELECT active_generation, ingestion_status
           FROM knowledge_sources
           WHERE id = $1 AND workspace_id = $2
           FOR UPDATE`,
          [sourceId, scopedWorkspaceId]
        );
        if (!source) throw documentError('SOURCE_NOT_FOUND', 'Knowledge source was not found in this workspace.');
        const lockedGeneration = await tx.queryOne(
          `SELECT status
           FROM knowledge_source_generations
           WHERE source_id = $1 AND workspace_id = $2 AND generation = $3
           FOR UPDATE`,
          [sourceId, scopedWorkspaceId, generationNumber]
        );
        if (!lockedGeneration || lockedGeneration.status !== 'processing') {
          throw documentError('GENERATION_STATE_CHANGED', 'Knowledge generation changed while it was being processed.');
        }

        await tx.execute(
          `DELETE FROM knowledge_chunks
           WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
          [sourceId, scopedWorkspaceId, generationNumber]
        );
        await tx.execute(
          `INSERT INTO knowledge_chunks (
             workspace_id, source_id, generation, chunk_index, source_title,
             content, page_number, heading, metadata
           )
           SELECT $1, $2, $3, chunk_index, $5, content, page_number, heading, metadata
           FROM jsonb_to_recordset($4::jsonb) AS chunk_rows(
             chunk_index INTEGER,
             content TEXT,
             page_number INTEGER,
             heading TEXT,
             metadata JSONB
           )`,
          [
            scopedWorkspaceId,
            sourceId,
            generationNumber,
            JSON.stringify(chunks.map((chunk) => ({
              chunk_index: chunk.chunkIndex,
              content: chunk.content,
              page_number: chunk.pageNumber,
              heading: chunk.heading,
              metadata: chunk.metadata
            }))),
            candidate.sourceName
          ]
        );
        await tx.execute(
          `UPDATE knowledge_source_generations
           SET expected_chunk_count = $4,
               metadata = metadata || jsonb_build_object(
                 'extractionType', $5::text,
                 'chunkCount', $4::integer,
                 'untrustedContent', TRUE
               ),
               updated_at = NOW()
           WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
          [sourceId, scopedWorkspaceId, generationNumber, chunks.length, extracted.type]
        );
        await tx.execute(
          `UPDATE knowledge_source_generations
           SET status = 'ready', updated_at = NOW()
           WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
          [sourceId, scopedWorkspaceId, generationNumber]
        );
        await tx.execute(
          `UPDATE knowledge_sources
           SET ingestion_status = CASE
                 WHEN active_generation IS NULL AND ingestion_status = 'processing' THEN 'pending'
                 ELSE ingestion_status
               END,
               updated_at = NOW()
           WHERE id = $1 AND workspace_id = $2`,
          [sourceId, scopedWorkspaceId]
        );
      });
      generationReady = true;
    }

    await activateKnowledgeGeneration({
      workspaceId: scopedWorkspaceId,
      sourceId,
      generation: generationNumber
    });
    await updateBatchStatus(scopedWorkspaceId, candidate.batchId);
    return { status: 'ready', sourceId, generation: generationNumber };
  } catch (error) {
    const errorCode = normalizeErrorCode(error);
    logger.error('knowledge_ingestion_failed', {
      workspaceId: scopedWorkspaceId,
      sourceId,
      generation: generationNumber,
      errorCode
    });
    await markGenerationFailure({
      workspaceId: scopedWorkspaceId,
      sourceId,
      generation: generationNumber,
      errorCode
    }).catch(() => {
      logger.error('knowledge_ingestion_failure_status_update_failed', {
        workspaceId: scopedWorkspaceId,
        sourceId,
        generation: generationNumber,
        errorCode
      });
    });
    if (generationReady) {
      await updateBatchStatus(scopedWorkspaceId, candidate.batchId).catch(() => {
        logger.warn('knowledge_batch_status_update_failed', {
          workspaceId: scopedWorkspaceId,
          sourceId,
          errorCode: 'BATCH_STATUS_UPDATE_FAILED'
        });
      });
    }
    throw documentError(errorCode, 'Knowledge document processing failed.');
  }
}

async function getKnowledgeBatch({ workspaceId, batchId }) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  if (typeof batchId !== 'string' || !UUID_PATTERN.test(batchId)) {
    throw documentError('INVALID_BATCH', 'Knowledge batch is invalid.');
  }
  const batch = await queryOne(
    `SELECT id, status, metadata, created_at, started_at, completed_at, updated_at
     FROM knowledge_ingestion_batches
     WHERE id = $1 AND workspace_id = $2`,
    [batchId, scopedWorkspaceId]
  );
  if (!batch) return null;
  const sources = await query(
    `SELECT s.id, s.source_name, s.source_type, s.ingestion_status, s.is_active,
            s.active_generation, s.created_at, s.updated_at,
            g.generation, g.status AS generation_status,
            g.expected_chunk_count,
            COALESCE(chunks.chunk_count, 0)::INTEGER AS actual_chunk_count,
            g.metadata AS generation_metadata
     FROM knowledge_sources s
     LEFT JOIN LATERAL (
       SELECT generation, status, expected_chunk_count, metadata
       FROM knowledge_source_generations
       WHERE source_id = s.id AND workspace_id = s.workspace_id
       ORDER BY generation DESC
       LIMIT 1
     ) g ON TRUE
     LEFT JOIN LATERAL (
       SELECT COUNT(*) AS chunk_count
       FROM knowledge_chunks c
       WHERE c.source_id = s.id AND c.workspace_id = s.workspace_id
         AND c.generation = g.generation
     ) chunks ON TRUE
     WHERE s.workspace_id = $1 AND s.batch_id = $2
     ORDER BY s.created_at, s.id`,
    [scopedWorkspaceId, batchId]
  );
  return { ...batch, sources };
}

async function listKnowledgeSources({ workspaceId, limit = 50, offset = 0 }) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  const requestedLimit = Number(limit);
  const requestedOffset = Number(offset);
  if (
    !Number.isInteger(requestedLimit)
    || requestedLimit < 1
    || !Number.isInteger(requestedOffset)
    || requestedOffset < 0
    || requestedOffset > 1000000
  ) {
    throw documentError('INVALID_PAGINATION', 'Knowledge source pagination is invalid.');
  }

  const boundedLimit = Math.min(requestedLimit, 100);
  const [summary, sources] = await Promise.all([
    queryOne(
      `WITH source_states AS (
         SELECT CASE
           WHEN s.ingestion_status = 'inactive' THEN 'inactive'
           WHEN latest.status = 'failed' THEN 'failed'
           WHEN latest.status = 'processing' THEN 'processing'
           WHEN latest.status = 'pending' THEN 'pending'
           WHEN s.ingestion_status = 'failed' THEN 'failed'
           WHEN s.ingestion_status = 'processing' THEN 'processing'
           WHEN s.ingestion_status = 'pending' THEN 'pending'
           ELSE s.ingestion_status
         END AS display_status,
         active.status AS active_generation_status
         FROM knowledge_sources s
         LEFT JOIN LATERAL (
           SELECT status
           FROM knowledge_source_generations
           WHERE source_id = s.id AND workspace_id = s.workspace_id
           ORDER BY generation DESC
           LIMIT 1
         ) latest ON TRUE
         LEFT JOIN knowledge_source_generations active
           ON active.source_id = s.id
          AND active.workspace_id = s.workspace_id
          AND active.generation = s.active_generation
         WHERE s.workspace_id = $1
       )
       SELECT COUNT(*)::INTEGER AS total,
              COUNT(*) FILTER (
                WHERE active_generation_status = 'ready'
              )::INTEGER AS processed,
              COUNT(*) FILTER (
                WHERE display_status IN ('pending', 'processing')
              )::INTEGER AS processing,
              COUNT(*) FILTER (WHERE display_status = 'failed')::INTEGER AS failed
       FROM source_states`,
      [scopedWorkspaceId]
    ),
    query(
      `SELECT s.id, s.batch_id, s.source_name, s.source_type, s.source_uri,
              s.metadata, s.account_scope_id, account.integration AS account_integration,
              account.external_account_id, s.channel_id,
              channel.display_name AS channel_name,
              channel.platform AS channel_platform,
              s.integration_scope,
              s.ingestion_status, s.is_active, s.active_generation,
              s.source_checksum, s.created_at, s.updated_at,
              latest.generation AS latest_generation,
              latest.status AS generation_status,
              latest.expected_chunk_count,
              latest.metadata AS generation_metadata,
              COALESCE(chunks.chunk_count, 0)::INTEGER AS actual_chunk_count,
              COALESCE(
                latest.metadata->>'errorCode',
                s.metadata->>'ingestionErrorCode'
              ) AS ingestion_error_code,
              CASE
                WHEN s.ingestion_status = 'inactive' THEN 'inactive'
                WHEN latest.status = 'failed' THEN 'failed'
                WHEN latest.status = 'processing' THEN 'processing'
                WHEN latest.status = 'pending' THEN 'pending'
                WHEN s.ingestion_status = 'failed' THEN 'failed'
                WHEN s.ingestion_status = 'processing' THEN 'processing'
                WHEN s.ingestion_status = 'pending' THEN 'pending'
                ELSE s.ingestion_status
              END AS display_status
       FROM knowledge_sources s
       LEFT JOIN knowledge_account_scopes account
         ON account.id = s.account_scope_id AND account.workspace_id = s.workspace_id
       LEFT JOIN channels channel
         ON channel.id = s.channel_id AND channel.workspace_id = s.workspace_id
       LEFT JOIN LATERAL (
         SELECT generation, status, expected_chunk_count, metadata
         FROM knowledge_source_generations
         WHERE source_id = s.id AND workspace_id = s.workspace_id
         ORDER BY generation DESC
         LIMIT 1
       ) latest ON TRUE
       LEFT JOIN LATERAL (
         SELECT COUNT(*) AS chunk_count
         FROM knowledge_chunks
         WHERE source_id = s.id AND workspace_id = s.workspace_id
           AND generation = s.active_generation
       ) chunks ON TRUE
       WHERE s.workspace_id = $1
       ORDER BY s.created_at DESC, s.id ASC
       LIMIT $2 OFFSET $3`,
      [scopedWorkspaceId, boundedLimit, requestedOffset]
    )
  ]);

  return {
    sources,
    summary: {
      total: Number(summary?.total || 0),
      processed: Number(summary?.processed || 0),
      processing: Number(summary?.processing || 0),
      failed: Number(summary?.failed || 0)
    },
    pagination: {
      limit: boundedLimit,
      offset: requestedOffset,
      hasMore: requestedOffset + sources.length < Number(summary?.total || 0)
    }
  };
}

async function getKnowledgeSource({ workspaceId, sourceId, limit = 50, offset = 0 }) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  if (typeof sourceId !== 'string' || !UUID_PATTERN.test(sourceId)) {
    throw documentError('INVALID_SOURCE', 'Knowledge source is invalid.');
  }
  const requestedLimit = Number(limit);
  const requestedOffset = Number(offset);
  if (
    !Number.isInteger(requestedLimit)
    || requestedLimit < 1
    || !Number.isInteger(requestedOffset)
    || requestedOffset < 0
    || requestedOffset > 1000000
  ) {
    throw documentError('INVALID_PAGINATION', 'Knowledge source pagination is invalid.');
  }

  const source = await queryOne(
    `SELECT s.id, s.source_name, s.source_type, s.source_uri, s.metadata,
            s.account_scope_id, account.integration AS account_integration,
            account.external_account_id, s.channel_id,
            channel.display_name AS channel_name,
            channel.platform AS channel_platform,
            s.integration_scope, s.ingestion_status, s.is_active,
            s.active_generation, s.source_checksum, s.created_at, s.updated_at,
            latest.generation AS latest_generation,
            latest.status AS latest_generation_status,
            latest.expected_chunk_count AS latest_expected_chunk_count,
            latest.metadata AS latest_generation_metadata,
            COALESCE(
              latest.metadata->>'errorCode',
              s.metadata->>'ingestionErrorCode'
            ) AS ingestion_error_code,
            CASE
              WHEN s.ingestion_status = 'inactive' THEN 'inactive'
              WHEN latest.status = 'failed' THEN 'failed'
              WHEN latest.status = 'processing' THEN 'processing'
              WHEN latest.status = 'pending' THEN 'pending'
              ELSE s.ingestion_status
            END AS display_status
     FROM knowledge_sources s
     LEFT JOIN knowledge_account_scopes account
       ON account.id = s.account_scope_id AND account.workspace_id = s.workspace_id
     LEFT JOIN channels channel
       ON channel.id = s.channel_id AND channel.workspace_id = s.workspace_id
     LEFT JOIN LATERAL (
       SELECT generation, status, expected_chunk_count, metadata
       FROM knowledge_source_generations
       WHERE source_id = s.id AND workspace_id = s.workspace_id
       ORDER BY generation DESC
       LIMIT 1
     ) latest ON TRUE
     WHERE s.id = $1 AND s.workspace_id = $2`,
    [sourceId, scopedWorkspaceId]
  );
  if (!source) return null;

  const activeGeneration = source.active_generation === null
    ? null
    : Number(source.active_generation);
  if (activeGeneration === null) {
    return {
      ...source,
      chunks: [],
      totalChunks: 0,
      hasMore: false,
      contextTrust: 'untrusted'
    };
  }

  const [generation, chunkCount, chunks] = await Promise.all([
    queryOne(
      `SELECT generation, status, expected_chunk_count, created_at, completed_at
       FROM knowledge_source_generations
       WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
      [sourceId, scopedWorkspaceId, activeGeneration]
    ),
    queryOne(
      `SELECT COUNT(*)::INTEGER AS count
       FROM knowledge_chunks
       WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
      [sourceId, scopedWorkspaceId, activeGeneration]
    ),
    query(
      `SELECT id, chunk_index, content, page_number, heading, metadata
       FROM knowledge_chunks
       WHERE source_id = $1 AND workspace_id = $2 AND generation = $3
       ORDER BY chunk_index
       LIMIT $4 OFFSET $5`,
      [sourceId, scopedWorkspaceId, activeGeneration, Math.min(requestedLimit, 100), requestedOffset]
    )
  ]);
  const totalChunks = Number(chunkCount?.count || 0);
  return {
    ...source,
    generation,
    latestGeneration: source.latest_generation === null
      ? null
      : {
          generation: Number(source.latest_generation),
          status: source.latest_generation_status,
          expectedChunkCount: Number(source.latest_expected_chunk_count || 0),
          metadata: source.latest_generation_metadata || {}
        },
    chunks: chunks.map((chunk) => ({ ...chunk, contextTrust: 'untrusted' })),
    totalChunks,
    hasMore: requestedOffset + chunks.length < totalChunks,
    contextTrust: 'untrusted'
  };
}

async function retryKnowledgeSource({ workspaceId, sourceId }) {
  const scopedWorkspaceId = requireWorkspaceId(workspaceId);
  if (typeof sourceId !== 'string' || !UUID_PATTERN.test(sourceId)) {
    throw documentError('INVALID_SOURCE', 'Knowledge source is invalid.');
  }

  const source = await withTransaction(async (tx) => {
    const row = await tx.queryOne(
      `SELECT s.id, s.batch_id, s.active_generation, s.ingestion_status, s.is_active
       FROM knowledge_sources s
       WHERE s.id = $1 AND s.workspace_id = $2
       FOR UPDATE`,
      [sourceId, scopedWorkspaceId]
    );
    if (!row) return null;
    const generation = await tx.queryOne(
      `SELECT generation, status AS generation_status
       FROM knowledge_source_generations
       WHERE source_id = $1 AND workspace_id = $2
       ORDER BY generation DESC
       LIMIT 1
       FOR UPDATE`,
      [sourceId, scopedWorkspaceId]
    );
    if (!generation) return null;
    row.generation = generation.generation;
    row.generation_status = generation.generation_status;
    if (row.ingestion_status === 'inactive') {
      throw documentError('SOURCE_INACTIVE', 'Inactive sources cannot be retried.');
    }
    const generationNumber = Number(row.generation);
    if (row.generation_status === 'ready' && Number(row.active_generation) === generationNumber) {
      return { ...row, alreadyReady: true };
    }
    if (!['failed', 'pending', 'ready'].includes(row.generation_status)) {
      throw documentError('SOURCE_NOT_RETRYABLE', 'The source is already being processed or cannot be retried.');
    }

    if (row.generation_status === 'failed') {
      await tx.execute(
        `DELETE FROM knowledge_chunks
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [sourceId, scopedWorkspaceId, generationNumber]
      );
      await tx.execute(
        `UPDATE knowledge_source_generations
         SET status = 'pending', expected_chunk_count = 1,
             metadata = metadata - 'errorCode' - 'failedAt' - 'chunkCount',
             updated_at = NOW()
         WHERE source_id = $1 AND workspace_id = $2 AND generation = $3`,
        [sourceId, scopedWorkspaceId, generationNumber]
      );
    }
    await tx.execute(
      `UPDATE knowledge_sources
       SET ingestion_status = CASE
             WHEN active_generation IS NULL AND ingestion_status = 'failed' THEN 'pending'
             ELSE ingestion_status
           END,
           metadata = metadata - 'ingestionErrorCode',
           updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2`,
      [sourceId, scopedWorkspaceId]
    );
    if (row.batch_id) {
      await tx.execute(
        `UPDATE knowledge_ingestion_batches
         SET status = 'pending', completed_at = NULL, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [row.batch_id, scopedWorkspaceId]
      );
    }
    return { ...row, generation: generationNumber };
  });

  if (!source) return null;
  if (source.alreadyReady) return { sourceId, generation: Number(source.generation), status: 'ready' };

  try {
    await enqueueJob(QUEUES.KNOWLEDGE_INGESTION, {
      workspaceId: scopedWorkspaceId,
      sourceId,
      generation: Number(source.generation)
    });
  } catch {
    await markGenerationFailure({
      workspaceId: scopedWorkspaceId,
      sourceId,
      generation: Number(source.generation),
      errorCode: 'QUEUE_UNAVAILABLE'
    }).catch(() => {
      logger.error('knowledge_retry_failure_status_update_failed', {
        workspaceId: scopedWorkspaceId,
        sourceId,
        errorCode: 'QUEUE_UNAVAILABLE'
      });
    });
    logger.error('knowledge_retry_enqueue_failed', {
      workspaceId: scopedWorkspaceId,
      sourceId,
      errorCode: 'QUEUE_UNAVAILABLE'
    });
    throw documentError('QUEUE_UNAVAILABLE', 'The ingestion queue is temporarily unavailable.');
  }
  return { sourceId, generation: Number(source.generation), status: 'pending' };
}

async function handleKnowledgeIngestionJob(job) {
  const data = job?.data || {};
  return await processKnowledgeGeneration({
    workspaceId: data.workspaceId,
    sourceId: data.sourceId,
    generation: data.generation
  });
}

module.exports = {
  MAX_UPLOAD_FILES,
  createKnowledgeBatch,
  processKnowledgeGeneration,
  getKnowledgeBatch,
  listKnowledgeSources,
  retryKnowledgeSource,
  getKnowledgeSource,
  handleKnowledgeIngestionJob,
  updateBatchStatus
};
