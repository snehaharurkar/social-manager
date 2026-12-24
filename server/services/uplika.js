const fs = require('fs');
const path = require('path');
const { getSetting, logActivity } = require('../db');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const { safeFetch } = require('./ssrfGuard');

const UPLIKA_API_BASE = 'https://api.uplika.com';
const UPLIKA_API_TIMEOUT_MS = 30_000;
const UPLIKA_PUBLISH_TIMEOUT_MS = 120_000;
const MEDIA_UPLOAD_MIN_TIMEOUT_MS = 30_000;
const MEDIA_UPLOAD_MAX_TIMEOUT_MS = 300_000;
const MEDIA_UPLOAD_MS_PER_MEGABYTE = 1_500;

function isTimeoutError(err) {
  return err?.name === 'TimeoutError'
    || err?.name === 'AbortError'
    || /timed?\s*out|timeout|aborted/i.test(err?.message || '');
}

function isTransientError(err) {
  return isTimeoutError(err) || /ECONNRESET|ECONNREFUSED|EAI_AGAIN|ENETUNREACH|429|\b5\d\d\b/i.test(err?.code || err?.message || '');
}

function createInstagramStageError(stage, cause, {
  outcomeUnknown = false,
  providerOperationId = null,
  retryable = isTransientError(cause),
  platform = 'Instagram'
} = {}) {
  const timedOut = isTimeoutError(cause);
  const details = String(cause?.message || cause || 'Unknown provider error');
  const message = outcomeUnknown
    ? `${platform} ${stage} outcome is unknown${timedOut ? ' after a timeout' : ''}. The provider may have completed the post; verify it before retrying.`
    : timedOut
      ? `${platform} ${stage} timed out. Retry after checking the operation status.`
      : `${platform} ${stage} failed: ${details}`;
  const error = new Error(message);
  error.name = `${platform}PublishError`;
  error.code = `${platform.toUpperCase()}_PUBLISH_STAGE_FAILED`;
  error.stage = stage;
  error.outcomeUnknown = outcomeUnknown;
  error.retryable = !outcomeUnknown && Boolean(retryable);
  error.providerOperationId = providerOperationId;
  error.cause = cause;
  return error;
}

async function safeFetchForStage(stage, url, options, timeoutMs, platform = 'Instagram') {
  try {
    return await safeFetch(url, options, { timeoutMs });
  } catch (err) {
    throw createInstagramStageError(stage, err, { retryable: isTransientError(err), platform });
  }
}

// Fetch ALL Instagram connection candidates from Uplika workspace
async function getUplikaInstagramAccounts(apiKey) {
  if (!apiKey) {
    throw new Error('Uplika API Key is required');
  }

  const res = await safeFetchForStage('account verification', `${UPLIKA_API_BASE}/v1/posts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      content: '',
      platforms: ['instagram']
    })
  }, UPLIKA_API_TIMEOUT_MS);

  const data = await res.json().catch(() => ({}));
  if (!res.ok && !data.error?.candidates && !data.candidates) {
    throw createInstagramStageError('account verification', new Error(
      data.error?.message || data.message || `Uplika returned HTTP ${res.status}`
    ));
  }
  const candidates = data.error?.candidates || data.candidates || [];
  const igAccounts = candidates.filter(c => (c.platform || '').toLowerCase() === 'instagram');
  const list = igAccounts.length > 0 ? igAccounts : candidates;

  if (!list || list.length === 0) {
    throw new Error(data.error?.message || 'No connected Instagram account found in your Uplika workspace.');
  }

  return list.map(igAccount => ({
    connectionId: igAccount.id,
    handle: igAccount.handle || igAccount.username || 'instagram_user',
    displayName: igAccount.displayName || igAccount.handle || 'Instagram Account',
    avatarUrl: igAccount.avatarUrl || 'https://images.unsplash.com/photo-1611262588024-d12430b98920?w=120&auto=format&fit=crop&q=80',
    status: igAccount.status || 'active'
  }));
}

// Fetch the primary Instagram connection candidate from Uplika
async function getUplikaInstagramAccount(apiKey) {
  const accounts = await getUplikaInstagramAccounts(apiKey);
  return accounts[0];
}

// Upload a local file to Uplika Media Storage
async function uploadMediaToUplika(apiKey, localFilePath, { platform = 'Instagram' } = {}) {
  if (!fs.existsSync(localFilePath)) {
    throw new Error(`Media file not found at: ${localFilePath}`);
  }

  const stat = fs.statSync(localFilePath);
  const bytes = stat.size;
  const fileName = path.basename(localFilePath);
  const ext = path.extname(localFilePath).toLowerCase();

  const contentTypes = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
    '.mp4': 'video/mp4',
    '.mov': 'video/quicktime'
  };
  const contentType = contentTypes[ext];
  if (!contentType) {
    throw new Error(`${platform} media format "${ext || 'unknown'}" is not supported. Use JPG, PNG, WebP, MP4, or MOV.`);
  }
  if (bytes <= 0) {
    throw new Error(`${platform} media file is empty.`);
  }
  const uploadTimeoutMs = Math.max(
    MEDIA_UPLOAD_MIN_TIMEOUT_MS,
    Math.min(
      MEDIA_UPLOAD_MAX_TIMEOUT_MS,
      MEDIA_UPLOAD_MIN_TIMEOUT_MS + Math.ceil(bytes / (1024 * 1024)) * MEDIA_UPLOAD_MS_PER_MEGABYTE
    )
  );

  console.log(`[Uplika Upload] Requesting presigned URL for ${fileName} (${(bytes / (1024 * 1024)).toFixed(2)} MB)...`);

  // Step 1: Request presigned slot
  const presignRes = await safeFetchForStage('media presign', `${UPLIKA_API_BASE}/v1/media/presign`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      fileName,
      contentType,
      bytes
    })
  }, UPLIKA_API_TIMEOUT_MS, platform);

  const presignData = await presignRes.json().catch(() => ({}));
  if (!presignRes.ok) {
    throw createInstagramStageError('media presign', new Error(
      presignData.error?.message || `Uplika returned HTTP ${presignRes.status}`
    ), { platform, retryable: presignRes.status === 429 || presignRes.status >= 500 });
  }

  const mediaId = presignData.id;
  const uploadUrl = presignData.uploadUrl;
  if (!mediaId || !uploadUrl) {
    throw createInstagramStageError('media presign', new Error('Uplika did not return a media ID and upload URL.'), { platform });
  }

  console.log(`[Uplika Upload] Uploading bytes to S3/B2 storage...`);

  // Step 2: PUT file buffer to uploadUrl
  const fileBuffer = fs.readFileSync(localFilePath);
  const uploadRes = await safeFetchForStage('media upload', uploadUrl, {
    method: 'PUT',
    headers: {
      'Content-Type': contentType,
      'Content-Length': bytes.toString()
    },
    body: fileBuffer
  }, uploadTimeoutMs, platform);

  if (!uploadRes.ok) {
    throw createInstagramStageError('media upload', new Error(`Storage returned HTTP ${uploadRes.status}`), {
      platform,
      retryable: uploadRes.status === 429 || uploadRes.status >= 500
    });
  }

  // Step 3: Complete upload
  console.log(`[Uplika Upload] Confirming upload completion for ${mediaId}...`);
  const completeRes = await safeFetchForStage('media completion', `${UPLIKA_API_BASE}/v1/media/${encodeURIComponent(mediaId)}/complete`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    }
  }, UPLIKA_API_TIMEOUT_MS, platform);

  const completeData = await completeRes.json().catch(() => ({}));
  if (!completeRes.ok) {
    throw createInstagramStageError('media completion', new Error(
      completeData.error?.message || `Uplika returned HTTP ${completeRes.status}`
    ), { platform, retryable: completeRes.status === 429 || completeRes.status >= 500 });
  }

  console.log(`[Uplika Upload] Media ready: ${mediaId}`);
  return {
    mediaId,
    publicUrl: presignData.publicUrl || null
  };
}

// Publish post to a specific Instagram account via Uplika
async function publishPostViaUplika(apiKey, { caption, mediaUrl, connectionId, workspaceId = null }) {
  if (!apiKey) {
    throw new Error('Uplika API Key is not configured for this channel.');
  }

  // 1. Validate local media path / workspace ownership before making outbound calls
  let resolvedLocalFilePath = null;
  if (mediaUrl) {
    const resolved = await resolveWorkspaceMediaFile({ mediaUrl, workspaceId });
    resolvedLocalFilePath = resolved?.filePath || null;
  }

  // 2. Resolve target Uplika connection (exact connectionId if stored, or fallback to workspace list)
  const accounts = await getUplikaInstagramAccounts(apiKey);
  const account = connectionId
    ? accounts.find(a => String(a.connectionId) === String(connectionId))
    : accounts[0];
  if (!account) {
    throw createInstagramStageError('account verification', new Error('The selected Instagram connection is no longer available in Uplika.'));
  }
  if (['inactive', 'disconnected', 'expired', 'error', 'unauthorized'].includes(String(account.status || '').toLowerCase())) {
    throw createInstagramStageError('account authorization', new Error(
      `The selected Instagram connection is ${String(account.status).toLowerCase()}. Reconnect only after confirming its authorization has expired.`
    ));
  }

  // 3. Upload validated local media file
  let mediaIds = [];
  if (resolvedLocalFilePath && fs.existsSync(resolvedLocalFilePath)) {
    const uploadResult = await uploadMediaToUplika(apiKey, resolvedLocalFilePath);
    mediaIds.push(uploadResult.mediaId);
  }

  if (mediaIds.length === 0) {
    throw new Error('Instagram requires an image or video file to publish.');
  }

  console.log(`[Uplika Publish] Publishing post to Instagram @${account.handle}...`);

  const payload = {
    accountIds: [account.connectionId],
    content: caption || '',
    mediaIds,
    wait: true
  };

  let res;
  try {
    res = await safeFetch(`${UPLIKA_API_BASE}/v1/posts`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(payload)
    }, { timeoutMs: UPLIKA_PUBLISH_TIMEOUT_MS });
  } catch (err) {
    throw createInstagramStageError('provider publish', err, { outcomeUnknown: true });
  }

  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw createInstagramStageError('provider publish response', err, { outcomeUnknown: true });
  }
  if (!res.ok || data.error) {
    const errorMsg = data.error?.message || data.message || `Uplika publishing failed (HTTP ${res.status})`;
    throw createInstagramStageError('provider publish', new Error(errorMsg), {
      outcomeUnknown: res.status >= 500,
      providerOperationId: data.id || data.operationId || null,
      retryable: res.status === 429
    });
  }

  const providerStatus = String(data.status || '').toLowerCase();
  if (['pending', 'processing', 'queued', 'in_progress'].includes(providerStatus)) {
    throw createInstagramStageError('provider processing', new Error(`Uplika reports status "${providerStatus}".`), {
      outcomeUnknown: true,
      providerOperationId: data.id || data.operationId || null
    });
  }

  const postId = data.id || data.postId || data.post_id || null;
  if (!postId && !data.permalink && !data.url) {
    throw createInstagramStageError('provider publish response', new Error('Uplika did not return a post ID or permalink.'), {
      outcomeUnknown: true,
      providerOperationId: data.operationId || null
    });
  }
  const postUrl = data.permalink || data.url || `https://www.instagram.com/${account.handle}/`;
  console.log(`[Uplika Publish] Post published successfully: ${postUrl}`);

  return {
    success: true,
    postId,
    postUrl,
    status: providerStatus || 'published',
    mediaId: mediaIds[0] || null,
    connectionId: account.connectionId
  };
}

// Reply to an Instagram comment via Uplika
async function replyCommentViaUplika(apiKey, commentId, replyText) {
  if (!apiKey) {
    throw new Error('Uplika API Key is not configured.');
  }

  const res = await safeFetch(`${UPLIKA_API_BASE}/v1/comments/${commentId}/reply`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ text: replyText })
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error?.message || 'Failed to reply via Uplika');
  }

  return {
    success: true,
    replyId: data.id
  };
}

module.exports = {
  getUplikaInstagramAccount,
  getUplikaInstagramAccounts,
  uploadMediaToUplika,
  publishPostViaUplika,
  replyCommentViaUplika,
  createInstagramStageError,
  safeFetchForStage,
  UPLIKA_API_BASE,
  UPLIKA_API_TIMEOUT_MS,
  UPLIKA_PUBLISH_TIMEOUT_MS
};
