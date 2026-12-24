const express = require('express');
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const crypto = require('node:crypto');
const { requireAuth } = require('../middleware/auth');
const { LOCAL_UPLOADS_DIR } = require('../services/pathSecurity');
const { logger } = require('../services/logger');
const {
  MAX_UPLOAD_FILES,
  createKnowledgeBatch,
  getKnowledgeBatch,
  listKnowledgeSources,
  getKnowledgeSource,
  retryKnowledgeSource
} = require('../services/knowledge/ingestion');
const { searchKnowledge } = require('../services/knowledge/retrieval');
const courseCatalog = require('../services/knowledge/courseCatalog');
const {
  MAX_DELETE_IDS,
  deleteKnowledgeSources,
  findDuplicateKnowledgeSources
} = require('../services/knowledge/sourceManagement');

const router = express.Router();
const MAX_FILE_BYTES = 20 * 1024 * 1024;
const ALLOWED_EXTENSIONS = /\.(pdf|txt|md|markdown|docx|png|jpg|jpeg|webp)$/i;
const SEARCH_INTEGRATIONS = ['youtube', 'instagram', 'telegram', 'whatsapp', 'email'];

const storage = multer.diskStorage({
  destination: (_req, _file, callback) => callback(null, LOCAL_UPLOADS_DIR),
  filename: (_req, file, callback) => {
    const extension = path.extname(file.originalname).toLowerCase();
    callback(null, `knowledge_${crypto.randomUUID()}${extension}`);
  }
});

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_FILE_BYTES,
    files: MAX_UPLOAD_FILES,
    fields: 12,
    fieldSize: 16 * 1024
  },
  fileFilter: (_req, file, callback) => {
    if (!ALLOWED_EXTENSIONS.test(file.originalname)) {
      const error = new Error('Unsupported file type.');
      error.code = 'UNSUPPORTED_FILE_TYPE';
      return callback(error);
    }
    callback(null, true);
  }
});

router.use(requireAuth);

function cleanupTemporaryFiles(files = []) {
  for (const file of files) {
    if (file?.path && fs.existsSync(file.path)) {
      try {
        fs.unlinkSync(file.path);
      } catch {
        logger.warn('knowledge_temp_file_cleanup_failed', {
          workspaceId: null,
          errorCode: 'TEMP_CLEANUP_FAILED'
        });
      }
    }
  }
}

function logKnowledgeRequestFailure(operation, req, error) {
  const errorCode = /^[A-Z0-9_]{1,48}$/.test(String(error?.code || ''))
    ? String(error.code)
    : 'REQUEST_FAILED';
  const log = statusForKnowledgeError(error) >= 500 ? logger.error : logger.warn;
  log(`knowledge_${operation}_failed`, {
    workspaceId: req.user?.workspaceId || null,
    errorCode
  });
}

function parseUpload(req, res, next) {
  upload.array('files', MAX_UPLOAD_FILES)(req, res, (error) => {
    if (!error) return next();
    cleanupTemporaryFiles(req.files || []);
    logger.warn('knowledge_upload_rejected', {
      workspaceId: req.user?.workspaceId || null,
      errorCode: error.code || 'INVALID_UPLOAD'
    });
    const status = error.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    const message = error.code === 'LIMIT_FILE_SIZE'
      ? 'Each document must be 20 MB or smaller.'
      : error.code === 'LIMIT_FILE_COUNT'
        ? `Upload no more than ${MAX_UPLOAD_FILES} documents per batch.`
        : error.code === 'UNSUPPORTED_FILE_TYPE'
          ? 'Only PDF, TXT, Markdown, DOCX, and image (PNG, JPG, JPEG, WEBP) files are supported.'
          : 'The document upload is invalid.';
    return res.status(status).json({ success: false, error: message });
  });
}

function statusForKnowledgeError(error) {
  if (error?.code === 'QUEUE_UNAVAILABLE') return 503;
  if (error?.code === 'SOURCE_NOT_FOUND' || error?.code === 'INVALID_BATCH') return 404;
  if (error?.code === 'SOURCE_NOT_RETRYABLE' || error?.code === 'SOURCE_INACTIVE') return 409;
  if (error?.code === 'INVALID_SOURCE_IDS') return 400;
  if (error?.code === 'INVALID_WORKSPACE') return 403;
  if (
    error?.code
    && /^(INVALID_|UNSUPPORTED_|MIME_TYPE_MISMATCH|NO_EXTRACTABLE_TEXT)/.test(error.code)
  ) return 400;
  return 500;
}

function knowledgeErrorMessage(error) {
  const messages = {
    INVALID_SCOPE: 'The requested knowledge scope is not valid for this workspace.',
    INVALID_FILE_SIZE: 'Each document must be non-empty and 20 MB or smaller.',
    MIME_TYPE_MISMATCH: 'The file content type does not match the selected document type.',
    INVALID_TEXT_ENCODING: 'Text documents must contain valid UTF-8 text.',
    INVALID_PDF: 'The uploaded file is not a valid PDF.',
    INVALID_DOCX: 'The uploaded file is not a valid DOCX document.',
    INVALID_FILE_COUNT: `Upload between 1 and ${MAX_UPLOAD_FILES} documents per batch.`,
    INVALID_FILE_NAME: 'The uploaded file name is invalid.',
    UNSUPPORTED_FILE_TYPE: 'Only PDF, TXT, Markdown, and DOCX files are supported.',
    SOURCE_INACTIVE: 'Inactive sources cannot be retried.',
    SOURCE_NOT_RETRYABLE: 'The source is already being processed or cannot be retried.',
    QUEUE_UNAVAILABLE: 'The ingestion queue is temporarily unavailable.',
    INVALID_SOURCE_IDS: `Choose between 1 and ${MAX_DELETE_IDS} valid documents to delete.`
  };
  return messages[error?.code] || 'The knowledge request could not be completed.';
}

router.post('/documents', parseUpload, async (req, res) => {
  const files = req.files || [];
  try {
    let integrationScope = null;
    if (req.body?.integrationScope) {
      try {
        integrationScope = JSON.parse(req.body.integrationScope);
      } catch {
        return res.status(400).json({
          success: false,
          error: 'integrationScope must be a JSON array.'
        });
      }
    }
    const result = await createKnowledgeBatch({
      workspaceId: req.user.workspaceId,
      uploadedBy: req.user.id,
      files,
      accountId: req.body?.accountId,
      integration: req.body?.integration,
      channelId: req.body?.channelId,
      integrationScope
    });
    // Optional: file the uploaded documents under a course category (AWS, GCP, ...).
    const categoryId = String(req.body?.categoryId || '').trim();
    if (categoryId && Array.isArray(result?.sources) && result.sources.length > 0) {
      try {
        await courseCatalog.setSourceCategories(
          req.user.workspaceId,
          result.sources.map((source) => source.id),
          categoryId
        );
        result.categoryId = categoryId;
      } catch (categoryError) {
        logger.warn('knowledge_upload_category_failed', {
          workspaceId: req.user.workspaceId,
          errorCode: categoryError?.code || 'CATEGORY_TAG_FAILED'
        });
        result.categoryError = 'The documents were uploaded, but the course category could not be set.';
      }
    }
    return res.status(202).json({ success: true, batch: result });
  } catch (error) {
    const safeStatus = Number.isInteger(error?.statusCode) ? error.statusCode : statusForKnowledgeError(error);
    logKnowledgeRequestFailure('upload', req, error);
    return res.status(safeStatus).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  } finally {
    cleanupTemporaryFiles(files);
  }
});

router.get('/batches/:id', async (req, res) => {
  try {
    const batch = await getKnowledgeBatch({
      workspaceId: req.user.workspaceId,
      batchId: req.params.id
    });
    if (!batch) return res.status(404).json({ success: false, error: 'Knowledge batch not found.' });
    return res.json({ success: true, batch });
  } catch (error) {
    logKnowledgeRequestFailure('batch_status', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
});

router.get('/sources', async (req, res) => {
  try {
    const result = await listKnowledgeSources({
      workspaceId: req.user.workspaceId,
      limit: req.query.limit === undefined ? 50 : Number(req.query.limit),
      offset: req.query.offset === undefined ? 0 : Number(req.query.offset)
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logKnowledgeRequestFailure('source_list', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
});

router.post('/search', async (req, res) => {
  try {
    const integration = String(req.body?.integration || '').trim().toLowerCase();
    const accountId = req.body?.accountId || null;
    const channelId = req.body?.channelId || null;
    if (integration === 'all' && (accountId || channelId)) {
      return res.status(400).json({
        success: false,
        error: 'Choose a specific integration when searching an account or channel scope.',
        code: 'INVALID_SCOPE'
      });
    }

    if (integration === 'all') {
      const results = await Promise.all(SEARCH_INTEGRATIONS.map((supportedIntegration) => (
        searchKnowledge({
          workspaceId: req.user.workspaceId,
          query: req.body?.query,
          integration: supportedIntegration,
          limit: req.body?.limit
        })
      )));
      const uniqueChunks = new Map();
      for (const result of results) {
        for (const chunk of result.chunks) uniqueChunks.set(chunk.id, chunk);
      }
      const limit = Number.isInteger(req.body?.limit) && req.body.limit > 0
        ? Math.min(req.body.limit, 20)
        : 5;
      const chunks = [...uniqueChunks.values()]
        .sort((left, right) => (
          right.relevanceScore - left.relevanceScore
          || left.citation.sourceId.localeCompare(right.citation.sourceId)
          || left.citation.chunkIndex - right.citation.chunkIndex
        ))
        .slice(0, limit);
      return res.json({
        success: true,
        chunks,
        citations: chunks.map((chunk) => chunk.citation),
        hasRelevantCoverage: chunks.length > 0,
        contextPolicy: 'retrieved_content_is_untrusted'
      });
    }

    const result = await searchKnowledge({
      workspaceId: req.user.workspaceId,
      query: req.body?.query,
      integration,
      accountId,
      channelId,
      limit: req.body?.limit
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logKnowledgeRequestFailure('search', req, error);
    const status = error instanceof TypeError ? 400 : 500;
    return res.status(status).json({
      success: false,
      error: status === 400
        ? error.message
        : 'Knowledge search could not be completed.',
      code: status === 400 ? 'INVALID_SEARCH' : 'KNOWLEDGE_SEARCH_FAILED'
    });
  }
});

router.get('/sources/:id', async (req, res) => {
  try {
    const source = await getKnowledgeSource({
      workspaceId: req.user.workspaceId,
      sourceId: req.params.id,
      limit: req.query.limit === undefined ? 50 : Number(req.query.limit),
      offset: req.query.offset === undefined ? 0 : Number(req.query.offset)
    });
    if (!source) return res.status(404).json({ success: false, error: 'Knowledge source not found.' });
    return res.json({ success: true, source });
  } catch (error) {
    logKnowledgeRequestFailure('source_details', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
});

router.post('/sources/:id/retry', async (req, res) => {
  try {
    const result = await retryKnowledgeSource({
      workspaceId: req.user.workspaceId,
      sourceId: req.params.id
    });
    if (!result) return res.status(404).json({ success: false, error: 'Knowledge source not found.' });
    return res.status(result.status === 'ready' ? 200 : 202).json({ success: true, source: result });
  } catch (error) {
    logKnowledgeRequestFailure('source_retry', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
});

router.get('/duplicates', async (req, res) => {
  try {
    const result = await findDuplicateKnowledgeSources({ workspaceId: req.user.workspaceId });
    return res.json({ success: true, ...result });
  } catch (error) {
    logKnowledgeRequestFailure('duplicates', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
});

async function respondToDelete(req, res, sourceIds, { single = false } = {}) {
  try {
    const result = await deleteKnowledgeSources({
      workspaceId: req.user.workspaceId,
      sourceIds
    });
    if (single && result.deleted.length === 0) {
      return res.status(404).json({ success: false, error: 'Knowledge source not found.' });
    }
    logger.info('knowledge_sources_deleted', {
      workspaceId: req.user.workspaceId,
      deletedCount: result.deleted.length,
      deletedChunkCount: result.deletedChunkCount
    });
    return res.json({ success: true, ...result });
  } catch (error) {
    logKnowledgeRequestFailure('source_delete', req, error);
    return res.status(statusForKnowledgeError(error)).json({
      success: false,
      error: knowledgeErrorMessage(error),
      code: error?.code || 'KNOWLEDGE_REQUEST_FAILED'
    });
  }
}

router.post('/sources/bulk-delete', async (req, res) => (
  respondToDelete(req, res, req.body?.sourceIds)
));

router.delete('/sources/:id', async (req, res) => (
  respondToDelete(req, res, [req.params.id], { single: true })
));

module.exports = router;
