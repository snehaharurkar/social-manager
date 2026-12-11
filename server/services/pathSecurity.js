const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { queryOne } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');

const LOCAL_UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads');
if (!fs.existsSync(LOCAL_UPLOADS_DIR)) {
  fs.mkdirSync(LOCAL_UPLOADS_DIR, { recursive: true });
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ALLOWED_MEDIA_EXTENSIONS = /\.(mp4|mov|avi|mkv|webm|m4v|jpg|jpeg|png|webp|gif|pdf|csv|xlsx|xls|doc|docx|ppt|pptx|txt|md|markdown|json|ics|zip|mp3|ogg|wav)$/i;
const ALLOWED_SPREADSHEET_EXTENSIONS = /\.(xlsx|xls|csv)$/i;

/**
 * Resolves canonical path containment and blocks null bytes, "..", and symlink escapes.
 */
function resolveSafeContainedPath(candidatePath, baseDir = LOCAL_UPLOADS_DIR, { mustExist = true, allowedExtensions = null } = {}) {
  if (!candidatePath || typeof candidatePath !== 'string') {
    throw new Error('File path must be a non-empty string.');
  }
  if (candidatePath.includes('\0')) {
    throw new Error('Invalid null byte in file path.');
  }

  const canonicalBase = fs.realpathSync(path.resolve(baseDir));
  const resolvedCandidate = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(canonicalBase, candidatePath);

  // Quick syntactic prefix check before touching filesystem
  const relRaw = path.relative(canonicalBase, resolvedCandidate);
  if (!relRaw || relRaw.startsWith('..') || path.isAbsolute(relRaw)) {
    throw new Error('Access denied: path escapes authorized storage directory.');
  }

  if (mustExist) {
    if (!fs.existsSync(resolvedCandidate)) {
      throw new Error('Requested file does not exist.');
    }
    const canonicalTarget = fs.realpathSync(resolvedCandidate);
    const relReal = path.relative(canonicalBase, canonicalTarget);
    if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal)) {
      throw new Error('Access denied: symlink escapes authorized storage directory.');
    }
    const stat = fs.lstatSync(resolvedCandidate);
    if (stat.isSymbolicLink()) {
      throw new Error('Access denied: symbolic links are not permitted in storage.');
    }
    if (allowedExtensions && !allowedExtensions.test(canonicalTarget)) {
      throw new Error('Unsupported or disallowed file extension.');
    }
    return canonicalTarget;
  }

  if (allowedExtensions && !allowedExtensions.test(resolvedCandidate)) {
    throw new Error('Unsupported or disallowed file extension.');
  }
  return resolvedCandidate;
}

function getWorkspaceScopedUploadDir(workspaceId, subdir = 'sheets') {
  const wsId = String(getCurrentWorkspaceId(workspaceId) || '').replace(/[^a-zA-Z0-9-]/g, '');
  if (!wsId) throw new Error('Invalid workspace identifier.');
  const dir = path.join(LOCAL_UPLOADS_DIR, subdir, wsId);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function extractAssetIdFromReference(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const trimmed = ref.trim();
  if (UUID_REGEX.test(trimmed)) return trimmed;
  const match = trimmed.match(/\/api\/upload\/assets\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
  return match ? match[1] : null;
}

function getAssetSigningSecret() {
  return (
    process.env.OAUTH_STATE_SECRET ||
    process.env.AUTH_JWT_SECRET ||
    process.env.SOCIALMANAGER_MASTER_KEY ||
    crypto.createHash('sha256').update(LOCAL_UPLOADS_DIR).digest('hex')
  );
}

function createSignedAssetUrl(assetId, workspaceId, ttlSeconds = 900) {
  const exp = Math.floor(Date.now() / 1000) + Math.max(30, Number(ttlSeconds || 900));
  const data = `${assetId}:${workspaceId}:${exp}`;
  const sig = crypto.createHmac('sha256', getAssetSigningSecret()).update(data).digest('hex');
  return `/api/upload/assets/${encodeURIComponent(assetId)}?ws=${encodeURIComponent(workspaceId)}&exp=${exp}&sig=${sig}`;
}

function verifySignedAssetQuery(assetId, { ws, exp, sig } = {}) {
  if (!assetId || !ws || !exp || !sig) return false;
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || Math.floor(Date.now() / 1000) > expNum) return false;
  if (!/^[0-9a-f]{64}$/i.test(String(sig))) return false;
  const data = `${assetId}:${ws}:${expNum}`;
  const expected = crypto.createHmac('sha256', getAssetSigningSecret()).update(data).digest('hex');
  const a = Buffer.from(String(sig), 'hex');
  const b = Buffer.from(expected, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Resolves a workspace-owned local file strictly from PostgreSQL `media_assets`
 * (by assetId or matching workspace public_url/storage_key).
 * Never resolves unowned host filesystem paths.
 */
async function resolveWorkspaceMediaFile({
  assetId = null,
  mediaUrl = null,
  workspaceId = null,
  allowedExtensions = ALLOWED_MEDIA_EXTENSIONS
} = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const resolvedId = assetId || extractAssetIdFromReference(mediaUrl);

  let asset = null;
  if (resolvedId) {
    asset = await queryOne(
      'SELECT * FROM media_assets WHERE id = $1 AND workspace_id = $2',
      [resolvedId, wsId]
    );
    if (!asset) {
      throw new Error('Access denied: media asset does not exist in your workspace.');
    }
  } else if (mediaUrl && typeof mediaUrl === 'string') {
    const trimmed = mediaUrl.trim();
    if (/^https?:\/\//i.test(trimmed)) {
      return { isRemoteUrl: true, url: trimmed, asset: null, filePath: null };
    }

    // Legacy /uploads/... or uploads/... lookup must STILL be owned by this workspace in media_assets
    let relPath = trimmed;
    if (relPath.startsWith('/uploads/')) relPath = relPath.replace(/^\/uploads\//, '');
    else if (relPath.startsWith('uploads/')) relPath = relPath.replace(/^uploads\//, '');
    else {
      throw new Error('Unauthorized local filesystem path rejected. Use a workspace media asset ID or HTTPS URL.');
    }

    if (!relPath || relPath.includes('..') || path.isAbsolute(relPath)) {
      throw new Error('Invalid media path.');
    }

    const storageKey = `uploads/${relPath.replace(/\\/g, '/')}`;
    const publicUrl = `/uploads/${relPath.replace(/\\/g, '/')}`;
    asset = await queryOne(
      `SELECT * FROM media_assets
       WHERE workspace_id = $1 AND (storage_key = $2 OR public_url = $3)
       LIMIT 1`,
      [wsId, storageKey, publicUrl]
    );
    if (!asset) {
      throw new Error('Access denied: media file is not registered in your workspace.');
    }
  } else {
    return null;
  }

  if (asset.storage_driver === 'local') {
    const rel = String(asset.storage_key || '').replace(/\\/g, '/').replace(/^uploads\//, '').replace(/^\/+/, '');
    const safePath = resolveSafeContainedPath(rel, LOCAL_UPLOADS_DIR, {
      mustExist: true,
      allowedExtensions
    });
    return { isRemoteUrl: false, asset, filePath: safePath };
  }

  return { isRemoteUrl: false, asset, filePath: null };
}

module.exports = {
  LOCAL_UPLOADS_DIR,
  UUID_REGEX,
  ALLOWED_MEDIA_EXTENSIONS,
  ALLOWED_SPREADSHEET_EXTENSIONS,
  resolveSafeContainedPath,
  getWorkspaceScopedUploadDir,
  extractAssetIdFromReference,
  createSignedAssetUrl,
  verifySignedAssetQuery,
  resolveWorkspaceMediaFile
};
