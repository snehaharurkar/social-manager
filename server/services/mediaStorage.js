const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { S3Client, PutObjectCommand, GetObjectCommand, DeleteObjectCommand, HeadBucketCommand } = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const { query, queryOne, execute } = require('../config/postgres');
const { DEFAULT_WORKSPACE_ID } = require('./requestContext');
const { logger } = require('./logger');
const {
  LOCAL_UPLOADS_DIR,
  ALLOWED_MEDIA_EXTENSIONS,
  resolveSafeContainedPath,
  createSignedAssetUrl
} = require('./pathSecurity');

const MAX_UPLOAD_BYTES = 500 * 1024 * 1024;
const ALLOWED_EXTENSIONS = ALLOWED_MEDIA_EXTENSIONS;

function getStorageDriver() {
  const configured = String(process.env.MEDIA_STORAGE_DRIVER || 'local').trim().toLowerCase();
  if (configured === 's3' && process.env.S3_BUCKET) {
    return 's3';
  }
  return 'local';
}

let s3ClientInstance = null;
function getS3Client() {
  if (!process.env.S3_BUCKET) return null;
  if (s3ClientInstance) return s3ClientInstance;
  s3ClientInstance = new S3Client({
    region: process.env.S3_REGION || 'us-east-1',
    endpoint: process.env.S3_ENDPOINT || undefined,
    forcePathStyle: String(process.env.S3_FORCE_PATH_STYLE || 'false').toLowerCase() === 'true',
    credentials: process.env.S3_ACCESS_KEY_ID && process.env.S3_SECRET_ACCESS_KEY
      ? {
          accessKeyId: process.env.S3_ACCESS_KEY_ID,
          secretAccessKey: process.env.S3_SECRET_ACCESS_KEY
        }
      : undefined
  });
  return s3ClientInstance;
}

function inferMediaType(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (['.mp4', '.mov', '.avi', '.mkv', '.webm', '.m4v'].includes(ext)) return 'video';
  if (['.jpg', '.jpeg', '.png', '.webp', '.gif'].includes(ext)) return 'image';
  if (['.xlsx', '.xls', '.csv', '.pdf', '.doc', '.docx', '.txt', '.md', '.markdown'].includes(ext)) return 'document';
  return 'other';
}

function sanitizeStorageKey(rawKey) {
  const clean = String(rawKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..')) {
    throw new Error('Invalid storage key');
  }
  return clean;
}

function validateMediaFile({ originalname, size }) {
  if (!originalname || !ALLOWED_EXTENSIONS.test(originalname)) {
    throw new Error('Unsupported file format.');
  }
  if (Number(size || 0) > MAX_UPLOAD_BYTES) {
    throw new Error(`File exceeds maximum allowed size (${MAX_UPLOAD_BYTES} bytes).`);
  }
}

async function computeFileSha256(filePath) {
  return await new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (d) => hash.update(d));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

/**
 * Persists a newly uploaded local temp/multer file into active storage ('local' or 's3')
 * and records workspace-owned metadata in PostgreSQL `media_assets`.
 */
async function saveUploadedMedia({
  workspaceId = DEFAULT_WORKSPACE_ID,
  uploadedBy = null,
  localFilePath,
  originalName,
  mimeType = 'application/octet-stream',
  sizeBytes = null
}) {
  const size = sizeBytes ?? fs.statSync(localFilePath).size;
  validateMediaFile({ originalname: originalName, size });

  const ext = path.extname(originalName).toLowerCase();
  const cleanBase = path.basename(originalName, ext).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'file';
  const storedFileName = `${Date.now()}_${crypto.randomBytes(4).toString('hex')}_${cleanBase}${ext}`;
  const driver = getStorageDriver();
  const sha256 = await computeFileSha256(localFilePath);
  const mediaType = inferMediaType(originalName);

  const assetId = crypto.randomUUID();
  let storageKey = `uploads/${storedFileName}`;
  let publicUrl = `/api/upload/assets/${assetId}`;

  if (driver === 's3') {
    const s3 = getS3Client();
    const bucket = process.env.S3_BUCKET;
    storageKey = `workspaces/${workspaceId}/${storedFileName}`;
    await s3.send(new PutObjectCommand({
      Bucket: bucket,
      Key: storageKey,
      Body: fs.createReadStream(localFilePath),
      ContentType: mimeType
    }));
    if (fs.existsSync(localFilePath)) {
      fs.unlinkSync(localFilePath);
    }
    const cdnBase = (process.env.S3_PUBLIC_BASE_URL || '').trim().replace(/\/+$/, '');
    publicUrl = cdnBase ? `${cdnBase}/${storageKey}` : `/api/upload/assets/${assetId}`;
  } else {
    const targetPath = resolveSafeContainedPath(storedFileName, LOCAL_UPLOADS_DIR, { mustExist: false, allowedExtensions: ALLOWED_EXTENSIONS });
    if (path.resolve(localFilePath) !== path.resolve(targetPath)) {
      fs.renameSync(localFilePath, targetPath);
    }
    storageKey = `uploads/${storedFileName}`;
    publicUrl = `/api/upload/assets/${assetId}`;
  }

  const asset = await queryOne(
    `INSERT INTO media_assets (
      id, workspace_id, uploaded_by, storage_driver, storage_key, public_url,
      original_name, mime_type, media_type, size_bytes, sha256
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    RETURNING *`,
    [
      assetId,
      workspaceId,
      uploadedBy && /^[0-9a-f-]{36}$/i.test(String(uploadedBy)) ? uploadedBy : null,
      driver,
      storageKey,
      publicUrl,
      originalName,
      mimeType,
      mediaType,
      size,
      sha256
    ]
  );

  logger.info('media_asset_saved', { workspaceId, assetId: asset.id, driver, mediaType, sizeBytes: size });
  return asset;
}

async function listWorkspaceMedia(workspaceId, { limit = 100 } = {}) {
  return await query(
    `SELECT * FROM media_assets WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2`,
    [workspaceId, Math.min(250, Math.max(1, Number(limit) || 100))]
  );
}

async function getWorkspaceMediaById(assetId, workspaceId) {
  return await queryOne(
    `SELECT * FROM media_assets WHERE id = $1 AND workspace_id = $2`,
    [assetId, workspaceId]
  );
}

async function getWorkspaceMediaByUrl(publicUrl, workspaceId) {
  return await queryOne(
    `SELECT * FROM media_assets WHERE public_url = $1 AND workspace_id = $2`,
    [publicUrl, workspaceId]
  );
}

/**
 * Resolves a local filesystem path for uploaders (e.g. YouTube multipart upload)
 * or opens a readable stream for secure workspace downloads.
 */
async function resolveMediaStreamOrUrl(asset) {
  if (!asset) return null;
  if (asset.storage_driver === 's3') {
    const s3 = getS3Client();
    const bucket = process.env.S3_BUCKET;
    const cmd = new GetObjectCommand({ Bucket: bucket, Key: sanitizeStorageKey(asset.storage_key) });
    const signedUrl = await getSignedUrl(s3, cmd, { expiresIn: 900 });
    return { driver: 's3', signedUrl, key: asset.storage_key };
  }
  const rel = sanitizeStorageKey(asset.storage_key).replace(/^uploads\//, '');
  try {
    const absPath = resolveSafeContainedPath(rel, LOCAL_UPLOADS_DIR, { mustExist: true });
    return { driver: 'local', filePath: absPath, exists: true };
  } catch {
    return { driver: 'local', filePath: null, exists: false };
  }
}

async function deleteWorkspaceMedia(assetId, workspaceId) {
  const asset = await getWorkspaceMediaById(assetId, workspaceId);
  if (!asset) return null;

  if (asset.storage_driver === 's3') {
    const s3 = getS3Client();
    if (s3 && process.env.S3_BUCKET) {
      await s3.send(new DeleteObjectCommand({ Bucket: process.env.S3_BUCKET, Key: sanitizeStorageKey(asset.storage_key) }));
    }
  } else {
    const rel = sanitizeStorageKey(asset.storage_key).replace(/^uploads\//, '');
    try {
      const absPath = resolveSafeContainedPath(rel, LOCAL_UPLOADS_DIR, { mustExist: true });
      fs.unlinkSync(absPath);
    } catch {}
  }

  await execute('DELETE FROM media_assets WHERE id = $1 AND workspace_id = $2', [assetId, workspaceId]);
  return asset;
}

/**
 * Registers any local files in uploads/ that are not yet tracked in media_assets,
 * or migrates local assets to S3 when MEDIA_STORAGE_DRIVER='s3'.
 */
async function syncOrMigrateWorkspaceMedia({ workspaceId = DEFAULT_WORKSPACE_ID, targetDriver = getStorageDriver() } = {}) {
  let registered = 0;
  let migratedToS3 = 0;

  if (fs.existsSync(LOCAL_UPLOADS_DIR)) {
    const walk = (dirPath, prefix = '') => {
      const files = [];
      for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        if (entry.name === '.gitkeep') continue;
        const full = path.join(dirPath, entry.name);
        const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) files.push(...walk(full, rel));
        else files.push({ full, rel, name: entry.name });
      }
      return files;
    };

    for (const mf of walk(LOCAL_UPLOADS_DIR)) {
      const storageKey = `uploads/${mf.rel}`;
      const existing = await queryOne('SELECT id FROM media_assets WHERE storage_key = $1', [storageKey]);
      if (!existing) {
        const assetId = crypto.randomUUID();
        const stat = fs.statSync(mf.full);
        const sha = await computeFileSha256(mf.full);
        await execute(
          `INSERT INTO media_assets (
            id, workspace_id, storage_driver, storage_key, public_url, original_name, mime_type, media_type, size_bytes, sha256
          ) VALUES ($1,$2,'local',$3,$4,$5,'application/octet-stream',$6,$7,$8)
          ON CONFLICT (storage_key) DO NOTHING`,
          [assetId, workspaceId, storageKey, `/api/upload/assets/${assetId}`, mf.name, inferMediaType(mf.name), stat.size, sha]
        );
        registered++;
      }
    }
  }

  if (targetDriver === 's3' && process.env.S3_BUCKET) {
    const s3 = getS3Client();
    const localRows = await query(
      `SELECT * FROM media_assets WHERE workspace_id = $1 AND storage_driver = 'local'`,
      [workspaceId]
    );
    for (const row of localRows) {
      const rel = sanitizeStorageKey(row.storage_key).replace(/^uploads\//, '');
      const absPath = path.join(LOCAL_UPLOADS_DIR, rel);
      if (!fs.existsSync(absPath)) continue;
      const newKey = `workspaces/${workspaceId}/${path.basename(rel)}`;
      await s3.send(new PutObjectCommand({
        Bucket: process.env.S3_BUCKET,
        Key: newKey,
        Body: fs.createReadStream(absPath),
        ContentType: row.mime_type || 'application/octet-stream'
      }));
      await execute(
        `UPDATE media_assets SET storage_driver = 's3', storage_key = $1, updated_at = NOW() WHERE id = $2`,
        [newKey, row.id]
      );
      migratedToS3++;
    }
  }

  return { registered, migratedToS3, activeDriver: targetDriver };
}

async function storageHealthCheck() {
  const driver = getStorageDriver();
  if (driver === 's3') {
    try {
      const s3 = getS3Client();
      await s3.send(new HeadBucketCommand({ Bucket: process.env.S3_BUCKET }));
      return { ok: true, driver: 's3', bucket: process.env.S3_BUCKET };
    } catch (err) {
      return { ok: false, driver: 's3', error: err.message };
    }
  }
  return { ok: fs.existsSync(LOCAL_UPLOADS_DIR), driver: 'local', path: LOCAL_UPLOADS_DIR };
}

module.exports = {
  LOCAL_UPLOADS_DIR,
  MAX_UPLOAD_BYTES,
  getStorageDriver,
  validateMediaFile,
  saveUploadedMedia,
  listWorkspaceMedia,
  getWorkspaceMediaById,
  getWorkspaceMediaByUrl,
  resolveMediaStreamOrUrl,
  deleteWorkspaceMedia,
  syncOrMigrateWorkspaceMedia,
  storageHealthCheck
};
