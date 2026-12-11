const express = require('express');
const router = express.Router();
const multer = require('multer');
const path = require('node:path');
const fs = require('node:fs');
const {
  LOCAL_UPLOADS_DIR,
  MAX_UPLOAD_BYTES,
  saveUploadedMedia,
  listWorkspaceMedia,
  getWorkspaceMediaById,
  resolveMediaStreamOrUrl,
  deleteWorkspaceMedia,
  syncOrMigrateWorkspaceMedia
} = require('../services/mediaStorage');
const { createSignedAssetUrl, verifySignedAssetQuery, ALLOWED_MEDIA_EXTENSIONS } = require('../services/pathSecurity');

const MAX_BATCH_FILES = 20;
const MAX_BATCH_TOTAL_BYTES = 1024 * 1024 * 1024; // 1 GB combined batch cap

function cleanupTempFiles(files = []) {
  for (const f of files) {
    if (f?.path && fs.existsSync(f.path)) {
      try { fs.unlinkSync(f.path); } catch {}
    }
  }
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, LOCAL_UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `tmp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${cleanBase}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES, files: MAX_BATCH_FILES },
  fileFilter: (req, file, cb) => {
    if (ALLOWED_MEDIA_EXTENSIONS.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file format. Please upload video, image, or allowed document.'));
    }
  }
});

function formatAssetResponse(asset, workspaceId) {
  return {
    id: asset.id,
    filename: path.basename(asset.storage_key),
    originalName: asset.original_name,
    size: Number(asset.size_bytes),
    mimeType: asset.mime_type,
    mediaType: asset.media_type,
    storageDriver: asset.storage_driver,
    url: asset.public_url,
    signedUrl: createSignedAssetUrl(asset.id, workspaceId, 900)
  };
}

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const assets = await listWorkspaceMedia(wsId, { limit: req.query.limit });
    res.json({ success: true, assets });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/', upload.single('media'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ success: false, error: 'No media file provided.' });
    }

    const asset = await saveUploadedMedia({
      workspaceId: req.user.workspaceId,
      uploadedBy: req.user.id,
      localFilePath: req.file.path,
      originalName: req.file.originalname,
      mimeType: req.file.mimetype,
      sizeBytes: req.file.size
    });

    res.json({
      success: true,
      file: formatAssetResponse(asset, req.user.workspaceId)
    });
  } catch (err) {
    cleanupTempFiles(req.file ? [req.file] : []);
    res.status(400).json({ success: false, error: err.message });
  }
});

router.post('/batch', (req, res, next) => {
  upload.fields([{ name: 'files', maxCount: MAX_BATCH_FILES }, { name: 'media', maxCount: MAX_BATCH_FILES }])(req, res, (err) => {
    if (err) {
      cleanupTempFiles([
        ...(req.files?.files || []),
        ...(req.files?.media || [])
      ]);
      const status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
      return res.status(status).json({
        success: false,
        error: err.code === 'LIMIT_FILE_COUNT'
          ? `Maximum ${MAX_BATCH_FILES} files allowed per batch upload.`
          : err.message || 'Invalid batch upload.'
      });
    }
    next();
  });
}, async (req, res) => {
  const uploadedFiles = [
    ...(req.files?.files || []),
    ...(req.files?.media || [])
  ];
  try {
    if (uploadedFiles.length === 0) {
      return res.status(400).json({ success: false, error: 'Provide at least one file to upload.' });
    }

    const totalSize = uploadedFiles.reduce((sum, f) => sum + Number(f.size || 0), 0);
    if (totalSize > MAX_BATCH_TOTAL_BYTES) {
      cleanupTempFiles(uploadedFiles);
      return res.status(413).json({
        success: false,
        error: `Combined upload size exceeds limit (${Math.round(MAX_BATCH_TOTAL_BYTES / (1024 * 1024))} MB max).`
      });
    }

    const savedFiles = [];
    const errors = [];
    for (const f of uploadedFiles) {
      try {
        const asset = await saveUploadedMedia({
          workspaceId: req.user.workspaceId,
          uploadedBy: req.user.id,
          localFilePath: f.path,
          originalName: f.originalname,
          mimeType: f.mimetype,
          sizeBytes: f.size
        });
        savedFiles.push(formatAssetResponse(asset, req.user.workspaceId));
      } catch (fileErr) {
        if (f.path && fs.existsSync(f.path)) {
          try { fs.unlinkSync(f.path); } catch {}
        }
        errors.push({
          originalName: f.originalname,
          size: Number(f.size || 0),
          error: fileErr.message || 'Upload failed'
        });
      }
    }

    const status = savedFiles.length === 0 && errors.length > 0 ? 400 : errors.length > 0 ? 207 : 200;
    return res.status(status).json({
      success: savedFiles.length > 0,
      files: savedFiles,
      errors,
      summary: {
        total: uploadedFiles.length,
        succeeded: savedFiles.length,
        failed: errors.length
      }
    });
  } catch (err) {
    cleanupTempFiles(uploadedFiles);
    return res.status(500).json({ success: false, error: err.message });
  }
});

// Workspace-scoped authenticated asset access (or HMAC signed URL with valid signature & expiry)
router.get('/assets/:id', async (req, res) => {
  try {
    let targetWsId = req.user?.workspaceId || null;
    if (!targetWsId && req.query?.sig && req.query?.ws && req.query?.exp) {
      if (!verifySignedAssetQuery(req.params.id, req.query)) {
        return res.status(401).json({ success: false, error: 'Invalid or expired signed media URL.' });
      }
      targetWsId = String(req.query.ws);
    }
    if (!targetWsId) {
      return res.status(401).json({ success: false, error: 'Authentication required.' });
    }

    const asset = await getWorkspaceMediaById(req.params.id, targetWsId);
    if (!asset) {
      return res.status(404).json({ success: false, error: 'Media asset not found in your workspace' });
    }
    const resolved = await resolveMediaStreamOrUrl(asset);
    if (!resolved) {
      return res.status(404).json({ success: false, error: 'Media file unavailable' });
    }
    if (resolved.driver === 's3') {
      return res.redirect(resolved.signedUrl);
    }
    if (!resolved.exists) {
      return res.status(404).json({ success: false, error: 'Local file missing on disk' });
    }
    res.setHeader('Content-Type', asset.mime_type || 'application/octet-stream');
    return res.sendFile(resolved.filePath);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/assets/:id', async (req, res) => {
  try {
    const deleted = await deleteWorkspaceMedia(req.params.id, req.user.workspaceId);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Media asset not found' });
    }
    res.json({ success: true, deletedId: deleted.id });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/migrate-storage', async (req, res) => {
  try {
    if (req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Admin privileges required.' });
    }
    const result = await syncOrMigrateWorkspaceMedia({
      workspaceId: req.user.workspaceId,
      targetDriver: req.body?.targetDriver
    });
    res.json({ success: true, ...result });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
