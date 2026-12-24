/**
 * Facebook Page service: connecting Pages, publishing to them and reading/answering comments.
 *
 * Two providers, the same as Instagram:
 *  - "uplika": the Page is linked inside Uplika and reached with the Uplika API key.
 *  - "meta":   the Page was connected with Facebook Login using the user's own Meta app.
 *
 * Publishing errors carry `outcomeUnknown` when the post may already be live, so callers never
 * retry a post that could have gone out.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getSetting, parseJsonField } = require('../db');
const ssrfGuard = require('./ssrfGuard');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const {
  createInstagramStageError,
  safeFetchForStage,
  uploadMediaToUplika,
  UPLIKA_API_BASE,
  UPLIKA_API_TIMEOUT_MS,
  UPLIKA_PUBLISH_TIMEOUT_MS
} = require('./uplika');

const GRAPH_BASE = 'https://graph.facebook.com/v21.0';
const PLATFORM = 'Facebook';
const FACEBOOK_TEXT_MAX = 63206;
const FACEBOOK_MAX_IMAGES = 10;
const FACEBOOK_IMAGE_MAX_BYTES = 4 * 1024 * 1024;
const FACEBOOK_IMAGE_MIN_WIDTH = 200;
const FACEBOOK_IMAGE_MAX_WIDTH = 2048;
const FACEBOOK_IMAGE_EXTENSIONS = ['.jpg', '.jpeg', '.png', '.webp'];
const FACEBOOK_VIDEO_EXTENSIONS = ['.mp4', '.mov'];
const META_UPLOAD_TIMEOUT_MS = 300_000;
const META_PAGE_SCOPES = [
  'pages_show_list',
  'pages_manage_posts',
  'pages_read_engagement',
  'pages_read_user_content',
  'pages_manage_engagement'
];
const BLOCKED_ACCOUNT_STATES = ['inactive', 'disconnected', 'expired', 'error', 'unauthorized', 'revoked'];
const FAILED_TARGET_STATES = ['failed', 'cancelled', 'canceled', 'error', 'rejected'];
const PUBLISHED_TARGET_STATES = ['published', 'success', 'succeeded', 'completed'];

// Uplika answers 202 while Facebook is still processing; the post is then polled until it settles.
const polling = { intervalMs: 3000, imageTimeoutMs: 90_000, videoTimeoutMs: 240_000 };

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function stageError(stage, cause, options = {}) {
  return createInstagramStageError(stage, cause, { ...options, platform: PLATFORM });
}

function rejectBeforeSending(message) {
  return stageError('validation', new Error(message), { retryable: false });
}

function describeProviderError(error, fallback) {
  if (!error) return fallback;
  if (typeof error === 'string') return error;
  return error.message || error.detail || error.code || fallback;
}

// ---------------------------------------------------------------------------
// Post content
// ---------------------------------------------------------------------------

function isFacebookLink(url) {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return /(^|\.)(facebook\.com|fb\.com|fb\.watch|fb\.me)$/.test(host);
  } catch {
    return false;
  }
}

/**
 * Text and link of a Page post. A link on a text post becomes a Facebook preview card; Facebook
 * does not allow a card next to photos or video, so there the link stays in the text.
 */
function buildFacebookPostContent({ content, hashtags, linkUrl, hasMedia = false }) {
  let text = String(content || '').trim();
  const tags = String(hashtags || '')
    .split(/[\s,]+/)
    .filter(Boolean)
    .map((tag) => `#${tag.replace(/^#+/, '')}`)
    .filter((tag) => tag.length > 1 && !text.toLowerCase().includes(tag.toLowerCase()));
  if (tags.length > 0) text = text ? `${text}\n\n${tags.join(' ')}` : tags.join(' ');

  const link = String(linkUrl || '').trim();
  if (!link) return { message: text, link: null };
  if (!hasMedia && /^https?:\/\//i.test(link) && !isFacebookLink(link)) return { message: text, link };
  if (!text.includes(link)) text = text ? `${text}\n\n${link}` : link;
  return { message: text, link: null };
}

/** Problems that would make Facebook refuse the post. Empty array = OK to publish or schedule. */
function validateFacebookPost({ message = '', link = null, mediaItems = [] }) {
  const errors = [];
  const videos = mediaItems.filter((m) => m.media_type === 'video');
  const images = mediaItems.filter((m) => m.media_type === 'image');
  const others = mediaItems.length - videos.length - images.length;

  if (!message && !link && mediaItems.length === 0) errors.push('needs text, a link, photos or a video.');
  if (message.length > FACEBOOK_TEXT_MAX) errors.push(`text exceeds ${FACEBOOK_TEXT_MAX} chars.`);
  if (others > 0) errors.push('supports only photos or a video (documents cannot be posted).');
  if (videos.length > 0 && images.length > 0) errors.push('cannot mix photos and a video in one post.');
  if (videos.length > 1) errors.push(`supports only 1 video per post (${videos.length} selected).`);
  if (images.length > FACEBOOK_MAX_IMAGES) errors.push(`supports at most ${FACEBOOK_MAX_IMAGES} photos per post (${images.length} selected).`);

  for (const item of mediaItems) {
    // Asset links (/api/upload/assets/<id>) may carry no extension; those are checked when publishing.
    const ext = path.extname(String(item.name || '')).toLowerCase()
      || path.extname(String(item.url || '').split(/[?#]/)[0]).toLowerCase();
    if (!ext) continue;
    if (item.media_type === 'image' && !FACEBOOK_IMAGE_EXTENSIONS.includes(ext)) {
      errors.push(`photos must be JPG, PNG or WebP ("${item.name || ext}" is not).`);
    }
    if (item.media_type === 'video' && !FACEBOOK_VIDEO_EXTENSIONS.includes(ext)) {
      errors.push(`video must be MP4 or MOV ("${item.name || ext}" is not).`);
    }
  }
  return errors;
}

/**
 * Facebook (through Uplika) takes JPEG/PNG up to 4 MB and 2048 px wide. Larger photos and WebP
 * files are converted to a temporary JPEG; the original file is never changed.
 */
async function prepareFacebookImage(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (!FACEBOOK_IMAGE_EXTENSIONS.includes(ext)) {
    throw rejectBeforeSending(`Photos must be JPG, PNG or WebP ("${ext || 'unknown'}" is not supported).`);
  }
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  let image;
  try {
    image = await loadImage(fs.readFileSync(filePath));
  } catch {
    throw rejectBeforeSending(`The photo "${path.basename(filePath)}" could not be read. Upload it again.`);
  }
  if (image.width < FACEBOOK_IMAGE_MIN_WIDTH) {
    throw rejectBeforeSending(`The photo is ${image.width} px wide; Facebook needs at least ${FACEBOOK_IMAGE_MIN_WIDTH} px.`);
  }
  const fits = ext !== '.webp'
    && image.width <= FACEBOOK_IMAGE_MAX_WIDTH
    && fs.statSync(filePath).size <= FACEBOOK_IMAGE_MAX_BYTES;
  if (fits) return { filePath, cleanup: () => {} };

  const scale = Math.min(1, FACEBOOK_IMAGE_MAX_WIDTH / image.width);
  const canvas = createCanvas(Math.round(image.width * scale), Math.max(1, Math.round(image.height * scale)));
  const context = canvas.getContext('2d');
  context.fillStyle = '#ffffff';
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  let buffer = null;
  for (const quality of [92, 85, 75, 60]) {
    buffer = canvas.toBuffer('image/jpeg', quality);
    if (buffer.length <= FACEBOOK_IMAGE_MAX_BYTES) break;
  }
  if (buffer.length > FACEBOOK_IMAGE_MAX_BYTES) {
    throw rejectBeforeSending('The photo is still over 4 MB after resizing. Use a smaller photo.');
  }
  const tempPath = path.join(os.tmpdir(), `sm-facebook-${crypto.randomUUID()}.jpg`);
  fs.writeFileSync(tempPath, buffer);
  return { filePath: tempPath, cleanup: () => fs.rmSync(tempPath, { force: true }) };
}

async function resolveFacebookMedia(mediaItems, workspaceId) {
  const resolved = [];
  for (const item of mediaItems) {
    const media = await resolveWorkspaceMediaFile({ mediaUrl: item.url, workspaceId });
    resolved.push({
      kind: item.media_type === 'video' ? 'video' : 'image',
      filePath: media?.filePath || null,
      remoteUrl: media?.isRemoteUrl ? media.url : null
    });
  }
  return resolved;
}

// ---------------------------------------------------------------------------
// Uplika
// ---------------------------------------------------------------------------

async function uplikaGet(apiKey, stage, requestPath) {
  const res = await safeFetchForStage(stage, `${UPLIKA_API_BASE}${requestPath}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${apiKey}` }
  }, UPLIKA_API_TIMEOUT_MS, PLATFORM);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const error = stageError(stage, new Error(describeProviderError(data.error, `Uplika returned HTTP ${res.status}`)), {
      retryable: res.status === 429 || res.status >= 500
    });
    error.statusCode = res.status;
    throw error;
  }
  return data;
}

/** Facebook Pages linked in the Uplika workspace that owns this API key (read-only call). */
async function getUplikaFacebookPages(apiKey) {
  if (!apiKey) throw new Error('Uplika API Key is required');
  const data = await uplikaGet(apiKey, 'account verification', '/v1/accounts');
  const pages = (Array.isArray(data.data) ? data.data : [])
    .filter((account) => String(account.platform || '').toLowerCase() === 'facebook');
  if (pages.length === 0) {
    throw stageError(
      'account verification',
      new Error('No Facebook Page is connected in your Uplika workspace. Connect the Page in Uplika first, then try again.'),
      { retryable: false }
    );
  }
  return pages.map((page) => ({
    connectionId: String(page.id),
    handle: String(page.handle || page.displayName || 'facebook_page').replace(/^@/, ''),
    displayName: page.displayName || page.handle || 'Facebook Page',
    avatarUrl: page.avatarUrl || null,
    status: page.status || 'active',
    publishMissing: Array.isArray(page.publishMissing) ? page.publishMissing : [],
    replyMissing: Array.isArray(page.replyMissing) ? page.replyMissing : []
  }));
}

async function getUsableUplikaPage(apiKey, connectionId) {
  const pages = await getUplikaFacebookPages(apiKey);
  const page = connectionId ? pages.find((p) => p.connectionId === String(connectionId)) : pages[0];
  if (!page) {
    throw stageError('account verification', new Error('The selected Facebook Page is no longer connected in Uplika.'), { retryable: false });
  }
  if (BLOCKED_ACCOUNT_STATES.includes(String(page.status).toLowerCase())) {
    throw stageError('account authorization', new Error(`The Facebook Page connection is ${page.status}. Reconnect it in Uplika.`), { retryable: false });
  }
  return page;
}

function readTargetState(post, connectionId) {
  const targets = Array.isArray(post?.targets) ? post.targets : [];
  const target = targets.find((t) => String(t.connectionId || t.accountId || '') === String(connectionId)) || targets[0] || null;
  const status = String(target?.status || post?.status || '').toLowerCase();
  return {
    status,
    published: PUBLISHED_TARGET_STATES.includes(status),
    failed: FAILED_TARGET_STATES.includes(status),
    url: target?.url || target?.permalink || null,
    externalId: target?.externalId || null,
    error: describeProviderError(target?.error || post?.error, `Uplika reports status "${status || 'unknown'}".`)
  };
}

async function waitForUplikaPost(apiKey, post, connectionId, timeoutMs) {
  let state = readTargetState(post, connectionId);
  const deadline = Date.now() + timeoutMs;
  while (!state.published && !state.failed && post?.id && Date.now() < deadline) {
    await wait(polling.intervalMs);
    try {
      const data = await uplikaGet(apiKey, 'provider status', `/v1/posts/${encodeURIComponent(post.id)}`);
      state = readTargetState(data.data && !data.id ? data.data : data, connectionId);
    } catch (err) {
      // The post was already accepted, so a failed status check never means "not published".
      console.warn('[Facebook] Status check failed, trying again:', err.message);
    }
  }
  return state;
}

async function publishFacebookViaUplika(apiKey, { connectionId, message, link, title, media }) {
  if (!apiKey) throw rejectBeforeSending('The Uplika API key is missing for this Page. Reconnect it.');
  const page = await getUsableUplikaPage(apiKey, connectionId);
  if (page.publishMissing.length > 0) {
    throw stageError(
      'account authorization',
      new Error(`Uplika is missing publishing permission (${page.publishMissing.join(', ')}). Reconnect the Page in Uplika.`),
      { retryable: false }
    );
  }

  const mediaIds = [];
  for (const item of media) {
    if (!item.filePath) throw rejectBeforeSending('Upload the photo or video to SocialManager first; outside links cannot be attached.');
    const prepared = item.kind === 'image' ? await prepareFacebookImage(item.filePath) : { filePath: item.filePath, cleanup: () => {} };
    try {
      const uploaded = await uploadMediaToUplika(apiKey, prepared.filePath, { platform: PLATFORM });
      mediaIds.push(uploaded.mediaId);
    } finally {
      prepared.cleanup();
    }
  }

  const hasVideo = media.some((m) => m.kind === 'video');
  const facebook = {};
  if (link) facebook.link = link;
  if (hasVideo && title) facebook.title = String(title).slice(0, 255);

  const payload = { accountIds: [page.connectionId], content: message, wait: true };
  if (mediaIds.length > 0) payload.mediaIds = mediaIds;
  if (Object.keys(facebook).length > 0) payload.options = { facebook };

  let res;
  let data;
  try {
    res = await ssrfGuard.safeFetch(`${UPLIKA_API_BASE}/v1/posts`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }, { timeoutMs: UPLIKA_PUBLISH_TIMEOUT_MS });
    data = await res.json();
  } catch (err) {
    throw stageError('provider publish', err, { outcomeUnknown: true });
  }
  const post = data?.data && !data.id ? data.data : data;
  const operationId = post?.id || null;
  if (!res.ok) {
    throw stageError('provider publish', new Error(describeProviderError(data?.error, `Uplika returned HTTP ${res.status}`)), {
      outcomeUnknown: res.status >= 500,
      providerOperationId: operationId,
      retryable: res.status === 429
    });
  }

  const state = await waitForUplikaPost(apiKey, post, page.connectionId, hasVideo ? polling.videoTimeoutMs : polling.imageTimeoutMs);
  if (state.failed) {
    throw stageError('provider publish', new Error(state.error), { providerOperationId: operationId, retryable: false });
  }
  if (!state.published) {
    throw stageError('provider processing', new Error(state.error), { outcomeUnknown: true, providerOperationId: operationId });
  }
  return {
    success: true,
    postId: operationId,
    externalId: state.externalId,
    postUrl: state.url || (state.externalId ? `https://www.facebook.com/${state.externalId}` : null),
    status: 'published',
    mediaIds,
    connectionId: page.connectionId
  };
}

// ---------------------------------------------------------------------------
// Meta Graph API (Facebook Login)
// ---------------------------------------------------------------------------

async function graphPost(stage, requestPath, accessToken, fields, { filePath = null, timeoutMs = 60_000, mayPublish = true } = {}) {
  const headers = { Authorization: `Bearer ${accessToken}` };
  let body;
  if (filePath) {
    body = new FormData();
    for (const [key, value] of Object.entries(fields)) body.append(key, String(value));
    body.append('source', await fs.openAsBlob(filePath), path.basename(filePath));
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(fields);
  }

  let res;
  let data;
  try {
    res = await fetch(`${GRAPH_BASE}${requestPath}`, { method: 'POST', headers, body, signal: AbortSignal.timeout(timeoutMs) });
    data = await res.json();
  } catch (err) {
    throw stageError(stage, err, { outcomeUnknown: mayPublish });
  }
  if (!res.ok || data.error) {
    const rateLimited = [4, 17, 32, 613].includes(Number(data.error?.code));
    throw stageError(stage, new Error(describeProviderError(data.error, `Facebook returned HTTP ${res.status}`)), {
      outcomeUnknown: mayPublish && res.status >= 500,
      retryable: rateLimited || (!mayPublish && res.status >= 500)
    });
  }
  return data;
}

async function publishFacebookViaMeta(accessToken, pageId, { message, link, title, media }) {
  if (!accessToken || !pageId) throw rejectBeforeSending('The Page access token is missing. Reconnect the Page.');
  const page = encodeURIComponent(pageId);
  const mediaIds = [];
  let result;

  const sendPhoto = async (item, fields, mayPublish) => {
    if (item.remoteUrl) {
      return await graphPost('photo upload', `/${page}/photos`, accessToken, { ...fields, url: item.remoteUrl }, { mayPublish });
    }
    if (!item.filePath) throw rejectBeforeSending('A photo in this post could not be found.');
    const prepared = await prepareFacebookImage(item.filePath);
    try {
      return await graphPost('photo upload', `/${page}/photos`, accessToken, fields, {
        filePath: prepared.filePath,
        mayPublish,
        timeoutMs: META_UPLOAD_TIMEOUT_MS
      });
    } finally {
      prepared.cleanup();
    }
  };

  if (media.length === 0) {
    result = await graphPost('provider publish', `/${page}/feed`, accessToken, { message, ...(link ? { link } : {}) });
  } else if (media[0].kind === 'video') {
    const video = media[0];
    if (!video.filePath && !video.remoteUrl) throw rejectBeforeSending('The video in this post could not be found.');
    const fields = { description: message, ...(title ? { title: String(title).slice(0, 255) } : {}) };
    if (video.remoteUrl) fields.file_url = video.remoteUrl;
    result = await graphPost('video publish', `/${page}/videos`, accessToken, fields, {
      filePath: video.filePath,
      timeoutMs: META_UPLOAD_TIMEOUT_MS
    });
  } else if (media.length === 1) {
    result = await sendPhoto(media[0], { message }, true);
  } else {
    // Several photos: each is uploaded unpublished, then one feed post attaches them all.
    for (const item of media) {
      const photo = await sendPhoto(item, { published: false }, false);
      if (!photo.id) throw stageError('photo upload', new Error('Facebook did not return a photo ID.'), { retryable: false });
      mediaIds.push(String(photo.id));
    }
    result = await graphPost('provider publish', `/${page}/feed`, accessToken, {
      message,
      attached_media: mediaIds.map((id) => ({ media_fbid: id }))
    });
  }

  const externalId = result.post_id || result.id || null;
  if (!externalId) {
    throw stageError('provider publish response', new Error('Facebook did not return a post ID.'), { outcomeUnknown: true });
  }
  return {
    success: true,
    postId: String(externalId),
    externalId: String(externalId),
    postUrl: `https://www.facebook.com/${externalId}`,
    status: 'published',
    mediaIds,
    connectionId: String(pageId)
  };
}

/** The one entry point used by both "publish now" and the scheduler. `channel` is decrypted. */
async function publishFacebookPost(channel, { content, hashtags, linkUrl, title, mediaItems = [], workspaceId = null }) {
  const meta = parseJsonField(channel.metadata, {});
  const { message, link } = buildFacebookPostContent({ content, hashtags, linkUrl, hasMedia: mediaItems.length > 0 });
  const problems = validateFacebookPost({ message, link, mediaItems });
  if (problems.length > 0) throw rejectBeforeSending(`Facebook ${problems[0]}`);

  const media = await resolveFacebookMedia(mediaItems, workspaceId || channel.workspace_id);
  if (meta.provider === 'uplika') {
    return await publishFacebookViaUplika(channel.access_token, { connectionId: meta.connectionId, message, link, title, media });
  }
  return await publishFacebookViaMeta(channel.access_token, meta.pageId || channel.platform_id, { message, link, title, media });
}

/** Read-only connection check for the "Test" button. */
async function verifyFacebookChannel(channel) {
  const meta = parseJsonField(channel.metadata, {});
  if (meta.provider === 'uplika') {
    const page = await getUsableUplikaPage(channel.access_token, meta.connectionId);
    const missing = [...new Set([...page.publishMissing, ...page.replyMissing])];
    if (missing.length > 0) throw new Error(`Uplika is missing permissions for this Page (${missing.join(', ')}). Reconnect the Page in Uplika.`);
    return `Verified Facebook Page "${page.displayName}" via Uplika.`;
  }
  const pageId = meta.pageId || channel.platform_id;
  const res = await fetch(`${GRAPH_BASE}/${encodeURIComponent(pageId)}?fields=id,name`, {
    headers: { Authorization: `Bearer ${channel.access_token}` },
    signal: AbortSignal.timeout(UPLIKA_API_TIMEOUT_MS)
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.error) throw new Error(describeProviderError(data.error, `Facebook check failed (HTTP ${res.status}).`));
  return `Verified Facebook Page "${data.name}" via Meta Graph API.`;
}

async function getFacebookAuthUrl(redirectUri, state, workspaceId = null) {
  const appId = await getSetting('META_APP_ID', workspaceId);
  if (!appId) throw new Error('META_APP_ID is not configured in Settings');
  const params = new URLSearchParams({
    client_id: appId,
    redirect_uri: redirectUri,
    response_type: 'code',
    scope: META_PAGE_SCOPES.join(','),
    state
  });
  return `https://www.facebook.com/v21.0/dialog/oauth?${params.toString()}`;
}

/** Exchanges the login code and returns the Pages the person allowed, each with its own token. */
async function exchangeFacebookCode(code, redirectUri, workspaceId = null) {
  const appId = await getSetting('META_APP_ID', workspaceId);
  const appSecret = await getSetting('META_APP_SECRET', workspaceId);
  if (!appId || !appSecret) throw new Error('META_APP_ID and META_APP_SECRET must be configured in Settings');

  const graphGet = async (requestPath, params) => {
    const res = await fetch(`${GRAPH_BASE}${requestPath}?${new URLSearchParams(params)}`, {
      signal: AbortSignal.timeout(UPLIKA_API_TIMEOUT_MS)
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.error) throw new Error(describeProviderError(data.error, `Facebook returned HTTP ${res.status}`));
    return data;
  };

  const shortLived = await graphGet('/oauth/access_token', {
    client_id: appId, client_secret: appSecret, redirect_uri: redirectUri, code
  });
  // Page tokens issued from a long-lived user token do not expire on a timer.
  const longLived = await graphGet('/oauth/access_token', {
    grant_type: 'fb_exchange_token', client_id: appId, client_secret: appSecret, fb_exchange_token: shortLived.access_token
  });
  const [pages, permissions] = await Promise.all([
    graphGet('/me/accounts', { fields: 'id,name,username,access_token,picture{url}', limit: '100', access_token: longLived.access_token }),
    graphGet('/me/permissions', { access_token: longLived.access_token }).catch(() => ({ data: [] }))
  ]);

  return {
    grantedScopes: (permissions.data || []).filter((p) => p.status === 'granted').map((p) => p.permission),
    pages: (pages.data || []).filter((page) => page.access_token).map((page) => ({
      pageId: String(page.id),
      name: page.name || 'Facebook Page',
      username: page.username || null,
      avatarUrl: page.picture?.data?.url || null,
      pageAccessToken: page.access_token
    }))
  };
}

// ---------------------------------------------------------------------------
// Comments through Uplika
// ---------------------------------------------------------------------------

function firstText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number') return String(value);
  }
  return null;
}

/**
 * Normalizes one Uplika thread entry. Uplika does not document the field names of a reply, so the
 * likely spellings are accepted; an entry without an id or text is skipped.
 */
function normalizeUplikaReply(item, { channel, post, parentId = null }) {
  const id = firstText(item?.externalId, item?.id, item?.replyId, item?.commentId);
  const text = firstText(item?.text, item?.content, item?.message, item?.body);
  if (!id || !text) return null;

  const author = item.author && typeof item.author === 'object' ? item.author : {};
  const handle = firstText(author.handle, author.username, item.authorHandle, item.handle, item.username);
  const name = firstText(
    author.displayName, author.name, item.authorName, item.displayName,
    typeof item.author === 'string' ? item.author : null, handle
  );
  const authorId = firstText(author.id, author.externalId, item.authorId);
  const parent = firstText(item.parentId, item.replyTo, item.parentExternalId) || parentId;
  const isNested = Boolean(parent) && String(parent) !== String(post.externalId);
  const written = new Date(item.publishedAt || item.createdAt || item.timestamp || Date.now());

  const pageNames = [channel.display_name, parseJsonField(channel.metadata, {}).pageName]
    .filter(Boolean)
    .map((n) => String(n).trim().toLowerCase());
  const flaggedOwn = [item.isOwn, item.isMine, item.mine, item.own, item.fromMe, item.byMe, author.isOwn, author.isMe]
    .some((flag) => flag === true);
  const isOwnReply = flaggedOwn
    || Boolean(name && pageNames.includes(name.toLowerCase()))
    // An unnamed entry inside a thread may be the Page's own answer; never auto-reply to it.
    || (isNested && !name && !authorId);

  return {
    accountId: String(channel.platform_id || ''),
    platform: 'facebook',
    platformCommentId: id,
    parentCommentId: isNested ? String(parent) : null,
    rootCommentId: isNested ? String(parent) : id,
    postId: String(post.externalId),
    postTitle: post.text ? String(post.text).slice(0, 80) : 'Facebook Page Post',
    postCaption: post.text || '',
    authorId,
    authorUsername: handle ? handle.replace(/^@/, '') : null,
    authorName: name || 'Facebook User',
    commentText: text,
    commentedAt: Number.isNaN(written.getTime()) ? new Date().toISOString() : written.toISOString(),
    isOwnReply,
    rawMetadata: { source: 'facebook_uplika_poll', postId: post.externalId, permalink: post.permalink || null }
  };
}

function flattenUplikaReplies(items, context, parentId = null) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    const normalized = normalizeUplikaReply(item, { ...context, parentId });
    if (normalized) out.push(normalized);
    const children = Array.isArray(item?.replies) ? item.replies : item?.replies?.data || item?.children;
    if (children) out.push(...flattenUplikaReplies(children, context, normalized?.platformCommentId || parentId));
  }
  return out;
}

async function listFacebookCommentsViaUplika(channel, { limitPosts = 5 } = {}) {
  const meta = parseJsonField(channel.metadata, {});
  const account = encodeURIComponent(meta.connectionId || channel.platform_id);
  const posts = await uplikaGet(channel.access_token, 'post listing', `/v1/channels/posts?accountId=${account}&limit=${limitPosts}`);
  const comments = [];
  for (const post of posts.data || []) {
    if (!post.externalId) continue;
    try {
      const thread = await uplikaGet(
        channel.access_token,
        'comment reading',
        `/v1/posts/${encodeURIComponent(post.externalId)}/replies?accountId=${account}`
      );
      comments.push(...flattenUplikaReplies(thread.data, { channel, post }));
    } catch (err) {
      if (err.statusCode !== 404) throw err; // 404 = the post was deleted meanwhile
    }
  }
  return comments;
}

/** Publicly answers a comment. Status codes follow what commentReplyWorker treats as confirmed or not. */
async function replyToFacebookCommentViaUplika(channel, { postId, platformCommentId, replyText }) {
  const meta = parseJsonField(channel.metadata, {});
  if (!postId) {
    throw Object.assign(new Error('The Facebook post of this comment is unknown, so the reply cannot be sent.'), { statusCode: 400 });
  }
  const connectionId = meta.connectionId || channel.platform_id;
  const res = await ssrfGuard.safeFetch(`${UPLIKA_API_BASE}/v1/posts/${encodeURIComponent(postId)}/replies`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${channel.access_token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ content: replyText, replyTo: String(platformCommentId), accountId: connectionId, wait: true })
  }, { timeoutMs: 18_000 });
  const data = await res.json().catch(() => ({}));
  const reply = data.data && !data.id ? data.data : data;

  if (!res.ok) {
    const passThrough = [401, 403, 404, 429].includes(res.status) || res.status >= 500;
    throw Object.assign(new Error(describeProviderError(data.error, `Facebook reply failed (HTTP ${res.status})`)), {
      statusCode: passThrough ? res.status : 400
    });
  }
  const state = readTargetState(reply, connectionId);
  if (state.failed) throw Object.assign(new Error(state.error), { statusCode: 400 });
  // Still on its way (202): no ID is returned, so the caller records it as unconfirmed, not as sent.
  const confirmed = state.published || (res.status === 200 && !state.status);
  const replyId = confirmed ? state.externalId || reply.externalId || reply.id || null : null;
  return { replyId: replyId ? String(replyId) : null, platform: 'facebook', replied: Boolean(replyId), raw: data };
}

module.exports = {
  FACEBOOK_TEXT_MAX,
  FACEBOOK_MAX_IMAGES,
  META_PAGE_SCOPES,
  polling,
  buildFacebookPostContent,
  validateFacebookPost,
  prepareFacebookImage,
  getUplikaFacebookPages,
  publishFacebookPost,
  verifyFacebookChannel,
  getFacebookAuthUrl,
  exchangeFacebookCode,
  flattenUplikaReplies,
  listFacebookCommentsViaUplika,
  replyToFacebookCommentViaUplika
};
