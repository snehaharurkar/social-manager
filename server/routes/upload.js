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
const { createSignedAssetUrl, verifySignedAssetQuery } = require('../services/pathSecurity');

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    cb(null, LOCAL_UPLOADS_DIR);
  },
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname).toLowerCase();
    const cleanBase = path.basename(file.originalname, ext).replace(/[^a-zA-Z0-9_-]/g, '_');
    cb(null, `tmp_${Date.now()}_${cleanBase}${ext}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    const allowed = /\.(mp4|mov|avi|mkv|webm|m4v|jpg|jpeg|png|webp|gif|pdf|csv|xlsx|xls)$/i;
    if (allowed.test(file.originalname)) {
      cb(null, true);
    } else {
      cb(new Error('Unsupported file format. Please upload video, image, or allowed document.'));
    }
  }
});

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
      file: {
        id: asset.id,
        filename: path.basename(asset.storage_key),
        originalName: asset.original_name,
        size: Number(asset.size_bytes),
        mimeType: asset.mime_type,
        mediaType: asset.media_type,
        storageDriver: asset.storage_driver,
        url: asset.public_url,
        signedUrl: createSignedAssetUrl(asset.id, req.user.workspaceId, 900)
      }
    });
  } catch (err) {
    if (req.file?.path && fs.existsSync(req.file.path)) {
      try { fs.unlinkSync(req.file.path); } catch {}
    }
    res.status(400).json({ success: false, error: err.message });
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
