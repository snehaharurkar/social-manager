const express = require('express');
const router = express.Router();
const path = require('node:path');
const fs = require('node:fs');
const {
  query, queryOne, execute, getSetting, logActivity, createNotification,
  encryptChannelToken, decryptChannelRow, parseJsonField
} = require('../db');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { resolvePublishingTarget } = require('../services/targetResolver');
const { publishInstagramPost, publishInstagramCarouselPost } = require('../services/instagram');
const { uploadYouTubeVideo, refreshYouTubeAccessToken } = require('../services/youtube');
const { publishPostViaUplika } = require('../services/uplika');
const { publishToTelegram } = require('../services/telegram');
const { QUEUES, enqueueJob } = require('../jobs/boss');
const { resolveWorkspaceMediaFile } = require('../services/pathSecurity');
const {
  buildPublishingEventPayload,
  getPublishingFailureStatus,
  buildInstagramPublishMetadata,
  buildInstagramFailureMetadata
} = require('../services/publishingEvents');

const PLATFORM_LIMITS = {
  youtube: { titleMax: 100, contentMax: 5000, requiresMedia: 'video' },
  instagram: { titleMax: 0, contentMax: 2200, maxHashtags: 30, requiresMedia: 'media' },
  telegram: { titleMax: 200, contentMax: 4096, mediaCaptionMax: 1024, requiresMedia: 'none' }
};

function normalizeHashtags(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw) ? raw : String(raw).split(/[\s,]+/).map(s => s.trim()).filter(Boolean);
  return items.map(tag => (tag.startsWith('#') ? tag : `#${tag.replace(/^#+/, '')}`));
}

function composeFinalText(content, hashtags, linkUrl) {
  let text = (content || '').trim();
  const tags = normalizeHashtags(hashtags);
  if (tags.length > 0) {
    const missing = tags.filter(t => !text.toLowerCase().includes(t.toLowerCase()));
    if (missing.length > 0) text = text ? `${text}\n\n${missing.join(' ')}` : missing.join(' ');
  }
  if (linkUrl && linkUrl.trim() && !text.includes(linkUrl.trim())) {
    text = text ? `${text}\n\n${linkUrl.trim()}` : linkUrl.trim();
  }
  return text;
}

function inferMediaKindFromUrl(url, explicitType = '') {
  const cleanType = String(explicitType || '').toLowerCase();
  if (cleanType === 'video') return 'video';
  if (cleanType === 'image' || cleanType === 'photo') return 'image';
  if (cleanType === 'document') return 'document';
  const cleanUrl = String(url || '').toLowerCase();
  if (/\.(mp4|mov|avi|mkv|webm|m4v)(\?|#|$)/i.test(cleanUrl)) return 'video';
  if (/\.(pdf|csv|xlsx|xls|doc|docx|ppt|pptx|txt|md|json|zip)(\?|#|$)/i.test(cleanUrl)) return 'document';
  return 'image';
}

function normalizePostMediaItems(rawItems, fallbackUrl = null, fallbackType = null) {
  const list = [];
  if (Array.isArray(rawItems)) {
    for (const raw of rawItems) {
      if (!raw) continue;
      const item = typeof raw === 'string' ? { url: raw } : raw;
      const url = String(item.url || item.media_url || '').trim();
      if (!url || url === 'null' || url === 'undefined') continue;
      list.push({
        url,
        media_type: inferMediaKindFromUrl(url, item.media_type || item.type || fallbackType),
        name: item.name || item.originalName || path.basename(url.split('?')[0]) || 'media',
        mime_type: item.mime_type || item.mimeType || undefined,
        size: Number.isFinite(Number(item.size)) ? Number(item.size) : undefined
      });
    }
  }
  const cleanFallback = fallbackUrl ? String(fallbackUrl).trim() : '';
  if (list.length === 0 && cleanFallback && cleanFallback !== 'null' && cleanFallback !== 'undefined') {
    list.push({
      url: cleanFallback,
      media_type: inferMediaKindFromUrl(cleanFallback, fallbackType),
      name: path.basename(cleanFallback.split('?')[0]) || 'media'
    });
  }
  return list;
}

function resolveChannelPayload(ch, body) {
  const platformOverrides = body.platform_overrides || body.overrides || {};
  const override = platformOverrides[ch.id] || platformOverrides[ch.platform] || {};
  const title = override.title !== undefined ? override.title : body.title;
  const content = override.content !== undefined ? override.content : body.content;
  const media_url = override.media_url !== undefined ? override.media_url : body.media_url;
  const media_type = override.media_type !== undefined ? override.media_type : body.media_type;
  const raw_media_items = override.media_items !== undefined ? override.media_items : body.media_items;
  const privacy_status = override.privacy_status !== undefined ? override.privacy_status : body.privacy_status;
  const hashtags = override.hashtags !== undefined ? override.hashtags : body.hashtags;
  const link_url = override.link_url !== undefined ? override.link_url : body.link_url;
  const scheduled_at = override.scheduled_at !== undefined ? override.scheduled_at : body.scheduled_at;
  const platform_meta = override.platform_meta !== undefined ? override.platform_meta : body.platform_meta;

  const media_items = normalizePostMediaItems(raw_media_items, media_url, media_type);
  const resolvedPrimaryUrl = media_items[0]?.url || (media_url ? String(media_url).trim() : null);

  const inferredMediaType =
    media_items.length > 1
      ? (ch.platform === 'instagram' ? 'carousel' : ch.platform === 'telegram' ? 'media_group' : media_items[0].media_type)
      : (media_type ||
        (resolvedPrimaryUrl
          ? ch.platform === 'youtube' || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(String(resolvedPrimaryUrl)) ? 'video' : 'image'
          : 'text'));

  return {
    title: title ? String(title).trim() : (ch.platform === 'youtube' ? 'Untitled Video' : null),
    content: content ? String(content).trim() : '',
    media_url: resolvedPrimaryUrl,
    media_items,
    media_items_json: JSON.stringify(media_items),
    media_type: inferredMediaType,
    privacy_status: privacy_status || 'public',
    hashtags: hashtags ? String(hashtags).trim() : null,
    link_url: link_url ? String(link_url).trim() : null,
    scheduled_at: scheduled_at || body.scheduled_at || null,
    platform_meta_json: platform_meta ? JSON.stringify(platform_meta) : null
  };
}

async function validateChannelPayload(ch, payload, isDraft = false, workspaceId = null) {
  const errors = [];
  const label = `${ch.platform.toUpperCase()} (${ch.display_name})`;
  const mediaItems = normalizePostMediaItems(payload.media_items, payload.media_url, payload.media_type);
  if (!payload.content && !payload.title && !payload.media_url && mediaItems.length === 0) {
    errors.push(`${label}: Post content, title, or media is required.`);
    return errors;
  }
  if (isDraft) return errors;

  const fullCaption = composeFinalText(payload.content, payload.hashtags, payload.link_url);
  if (ch.platform === 'youtube') {
    if (mediaItems.length > 1) {
      errors.push(`${label} supports only 1 video file per post (${mediaItems.length} files selected).`);
    }
    if (!payload.media_url || (mediaItems[0]?.media_type !== 'video' && payload.media_type !== 'video')) {
      errors.push(`${label} requires an uploaded video file.`);
    }
    if (!payload.title) errors.push(`${label} requires a video title.`);
    else if (payload.title.length > PLATFORM_LIMITS.youtube.titleMax) errors.push(`${label} title exceeds ${PLATFORM_LIMITS.youtube.titleMax} chars.`);
    if (fullCaption.length > PLATFORM_LIMITS.youtube.contentMax) errors.push(`${label} description exceeds ${PLATFORM_LIMITS.youtube.contentMax} chars.`);
  } else if (ch.platform === 'instagram') {
    const chMeta = parseJsonField(ch.metadata, {});
    if (mediaItems.length === 0 && !payload.media_url) errors.push(`${label} requires an image or video file.`);
    if (mediaItems.some((m) => m.media_type === 'document')) {
      errors.push(`${label} supports only images or videos (documents cannot be posted to Instagram).`);
    }
    if (chMeta.provider === 'uplika' && mediaItems.length > 1) {
      errors.push(`${label} via Uplika supports 1 media file per post. Connect Instagram Business API for multi-item Carousels.`);
    }
    if (mediaItems.length > 10) {
      errors.push(`${label} Carousels support at most 10 images/videos.`);
    }
    if (fullCaption.length > PLATFORM_LIMITS.instagram.contentMax) errors.push(`${label} caption exceeds ${PLATFORM_LIMITS.instagram.contentMax} chars.`);
    const tagCount = normalizeHashtags(payload.hashtags || fullCaption.match(/#[\w]+/g)).length;
    if (tagCount > PLATFORM_LIMITS.instagram.maxHashtags) errors.push(`${label} supports at most ${PLATFORM_LIMITS.instagram.maxHashtags} hashtags.`);
  } else if (ch.platform === 'telegram') {
    const targetChatId = ch.platform_id || (await getSetting('TELEGRAM_CHANNEL_ID', workspaceId));
    if (!targetChatId) errors.push(`${label} is missing a target channel ID.`);
    const hasMedia = mediaItems.length > 0 || Boolean(payload.media_url);
    const maxLen = hasMedia ? PLATFORM_LIMITS.telegram.mediaCaptionMax : PLATFORM_LIMITS.telegram.contentMax;
    const totalLen = (payload.title ? payload.title.length + 2 : 0) + fullCaption.length;
    if (totalLen > maxLen) errors.push(`${label} exceeds ${maxLen} chars.`);
  }
  return errors;
}

function emitPostNotificationEvent(eventType, payload, workspaceId) {
  try {
    const { triggerNotificationEvent } = require('../services/notificationsEngine');
    triggerNotificationEvent(eventType, { ...payload, eventType, workspaceId }, { workspaceId }).catch((err) => {
      console.error(`[NotificationsEngine] ${eventType} error:`, err.message);
    });
  } catch (err) {
    console.error(`[NotificationsEngine] Could not dispatch ${eventType}:`, err.message);
  }
}

async function persistPostPublishFailure(post, channel, error, workspaceId) {
  const diagnostic = buildInstagramFailureMetadata(channel, error);
  const result = await execute(
    `UPDATE scheduled_posts
     SET status = $1,
         error_message = $2,
         platform_meta_json = CASE
           WHEN $3::jsonb IS NULL THEN platform_meta_json
           ELSE COALESCE(platform_meta_json, '{}'::jsonb) || $3::jsonb
         END
     WHERE id = $4 AND workspace_id = $5 AND platform = $6`,
    [
      getPublishingFailureStatus(error),
      error.message,
      diagnostic ? JSON.stringify(diagnostic) : null,
      post.id,
      workspaceId,
      channel.platform
    ]
  );
  if (result.rowCount === 0) {
    throw new Error(`Could not persist ${channel.platform} publishing outcome for post ${post.id}.`);
  }
}

async function publishSinglePost(rawChannelPost, rawChannel) {
  const post = rawChannelPost;
  const channel = decryptChannelRow(rawChannel);
  const wsId = post.workspace_id || channel.workspace_id;
  let publishedUrl = null;
  let instagramResult = null;
  const metaObj = parseJsonField(post.platform_meta_json, {});

  const composedCaption = composeFinalText(post.content, post.hashtags, post.link_url);
  const parsedTags = normalizeHashtags(post.hashtags).map(t => t.replace(/^#/, ''));
  const postMediaItems = normalizePostMediaItems(parseJsonField(post.media_items_json, []), post.media_url, post.media_type);

  if (channel.platform === 'instagram') {
    const meta = parseJsonField(channel.metadata, {});
    if (meta.provider === 'uplika') {
      if (postMediaItems.length > 1) {
        throw new Error('Instagram Uplika provider supports only 1 media item per post.');
      }
      const result = await publishPostViaUplika(channel.access_token, {
        caption: composedCaption,
        mediaUrl: postMediaItems[0]?.url || post.media_url,
        connectionId: meta.connectionId,
        workspaceId: wsId
      });
      instagramResult = result;
      publishedUrl = result.postUrl;
    } else if (postMediaItems.length > 1) {
      instagramResult = await publishInstagramCarouselPost(channel.access_token, channel.platform_id, postMediaItems, composedCaption);
    } else {
      const singleMediaUrl = postMediaItems[0]?.url || post.media_url;
      if (!singleMediaUrl) throw new Error('Instagram posts require an image or video URL.');
      instagramResult = await publishInstagramPost(channel.access_token, channel.platform_id, singleMediaUrl, composedCaption);
    }
  } else if (channel.platform === 'youtube') {
    if (postMediaItems.length > 1) throw new Error('YouTube supports only one video file per upload.');
    const ytMediaUrl = postMediaItems[0]?.url || post.media_url;
    if (!ytMediaUrl) throw new Error('YouTube upload requires a video file.');
    const resolvedMedia = await resolveWorkspaceMediaFile({ mediaUrl: ytMediaUrl, workspaceId: wsId });
    const filePath = resolvedMedia?.filePath || null;
    if (!filePath || !fs.existsSync(filePath)) throw new Error('Video file not found or access denied for this workspace.');

    let accessToken = channel.access_token;
    if (channel.refresh_token && channel.token_expires_at && Date.now() > (Number(channel.token_expires_at) - 60000)) {
      const refreshed = await refreshYouTubeAccessToken(channel.refresh_token, wsId);
      accessToken = refreshed.accessToken;
      await execute(
        'UPDATE channels SET access_token = $1, token_expires_at = $2, updated_at = NOW() WHERE id = $3 AND workspace_id = $4',
        [encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, channel.id, wsId]
      );
    }

    const uploadResult = await uploadYouTubeVideo(accessToken, filePath, {
      title: (post.title || 'New Video Upload').slice(0, 100),
      description: composedCaption.slice(0, 5000),
      privacyStatus: post.privacy_status || 'public',
      tags: parsedTags
    });
    publishedUrl = uploadResult.videoUrl;
  } else if (channel.platform === 'telegram') {
    const result = await publishToTelegram(channel.platform_id, {
      workspaceId: wsId,
      title: post.title,
      content: composedCaption,
      mediaUrl: postMediaItems[0]?.url || post.media_url,
      mediaType: post.media_type,
      mediaItems: postMediaItems,
      disableLinkPreview: Boolean(metaObj.disableLinkPreview),
      replyMarkup: metaObj.replyMarkup || null
    }, channel.access_token);
    publishedUrl = result.postUrl;
  }

  const instagramMetadata = buildInstagramPublishMetadata(channel, instagramResult);
  let publishStatusUpdate;
  try {
    publishStatusUpdate = await execute(
      `UPDATE scheduled_posts
       SET status = 'published', published_at = NOW(), published_url = $1, error_message = NULL,
           platform_meta_json = CASE
             WHEN $4::jsonb IS NULL THEN platform_meta_json
             ELSE COALESCE(platform_meta_json, '{}'::jsonb) || $4::jsonb
           END
       WHERE id = $2 AND workspace_id = $3 AND platform = $5`,
      [publishedUrl, post.id, wsId, instagramMetadata ? JSON.stringify(instagramMetadata) : null, channel.platform]
    );
  } catch (err) {
    err.outcomeUnknown = true;
    err.stage = 'status persistence';
    throw err;
  }
  if (publishStatusUpdate.rowCount === 0) {
    const error = new Error(`${channel.platform} may have published post ${post.id}, but SocialManager could not update its status. Verify it before retrying.`);
    error.outcomeUnknown = true;
    error.stage = 'status persistence';
    throw error;
  }

  try {
    await logActivity(channel.platform, 'post_published', 'success', `Published "${post.title || (post.content || '').slice(0, 30)}" on ${channel.display_name}`, wsId);
  } catch (err) {
    console.error(`[Posts] Published post ${post.id}, but activity logging failed:`, err.message);
  }
  await createNotification(
    `Post Published to ${channel.platform.toUpperCase()}`,
    `"${post.title || (post.content || '').slice(0, 40)}..." was published on ${channel.display_name}.`,
    'publishing', 'success', 'scheduler', post.id, null, wsId
  );

  emitPostNotificationEvent('post_published', {
    ...buildPublishingEventPayload(channel, post, wsId),
    channel: channel.display_name,
    title: post.title || (post.content || '').slice(0, 60),
    url: publishedUrl || 'Published'
  }, wsId);

  return { success: true, publishedUrl };
}

async function schedulePostInBoss(postId, workspaceId, scheduledAtIso) {
  try {
    const startDate = scheduledAtIso ? new Date(scheduledAtIso) : new Date();
    const opts = { singletonKey: `social_post_${postId}` };
    if (!Number.isNaN(startDate.getTime()) && startDate.getTime() > Date.now() + 2000) {
      opts.startAfter = startDate;
    }
    await enqueueJob(QUEUES.SOCIAL_PUBLISH, { postId, workspaceId }, opts);
  } catch (err) {
    console.warn('[Posts] pg-boss schedule warning (cron sweep remains active):', err.message);
  }
}

router.get('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { batch_id } = req.query;
    const params = [wsId];
    let sql = `
      SELECT p.*,
             COALESCE(NULLIF(c.custom_label, ''), c.display_name, td.label, td.title) AS channel_name,
             c.avatar_url AS channel_avatar
      FROM scheduled_posts p
      LEFT JOIN channels c ON p.channel_id = c.id AND c.workspace_id = p.workspace_id
      LEFT JOIN telegram_destinations td ON p.channel_id = ('tg_dest_' || td.id::text) AND td.workspace_id = p.workspace_id
      WHERE p.workspace_id = $1
    `;
    if (batch_id) {
      params.push(batch_id);
      sql += ` AND p.batch_id = $${params.length}`;
    }
    sql += ' ORDER BY p.scheduled_at DESC';
    const posts = await query(sql, params);
    res.json({ success: true, posts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await ensureExtendedSchema(wsId);
    const { platform, channel_id, scheduled_at, media_type, hashtags, link_url, platform_meta, is_draft } = req.body;

    if (!channel_id || (!req.body.content && !req.body.media_url && (!Array.isArray(req.body.media_items) || req.body.media_items.length === 0) && !is_draft) || (!scheduled_at && !is_draft)) {
      return res.status(400).json({ success: false, error: 'Channel, content, and scheduled date/time (or draft flag) are required.' });
    }

    const channel = await resolvePublishingTarget(channel_id, wsId);
    if (!channel) return res.status(404).json({ success: false, error: 'Selected channel or destination not found' });

    const targetPlatform = platform || channel.platform;
    const payload = resolveChannelPayload(channel, req.body);
    const validationErrors = await validateChannelPayload({ ...channel, platform: targetPlatform }, payload, Boolean(is_draft), wsId);
    if (validationErrors.length > 0) {
      return res.status(400).json({ success: false, error: validationErrors[0], details: validationErrors });
    }

    const inserted = await queryOne(
      `INSERT INTO scheduled_posts (
        workspace_id, platform, channel_id, title, content, media_url, media_items_json, privacy_status, media_type,
        hashtags, link_url, platform_meta_json, scheduled_at, status, is_draft
      ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13,$14,$15)
      RETURNING id, scheduled_at`,
      [
        wsId,
        targetPlatform,
        channel_id,
        payload.title,
        payload.content,
        payload.media_url,
        payload.media_items_json,
        payload.privacy_status,
        media_type || payload.media_type,
        hashtags ? String(hashtags).trim() : null,
        link_url ? String(link_url).trim() : null,
        platform_meta ? JSON.stringify(platform_meta) : null,
        scheduled_at || new Date().toISOString(),
        is_draft ? 'draft' : 'pending',
        is_draft ? 1 : 0
      ]
    );

    const postId = Number(inserted.id);
    if (!is_draft) {
      await schedulePostInBoss(postId, wsId, inserted.scheduled_at);
      await createNotification(
        `Post Scheduled (${targetPlatform.toUpperCase()})`,
        `Scheduled for ${new Date(scheduled_at).toLocaleString()} on ${channel.display_name}`,
        'scheduler', 'info', 'scheduler', postId, null, wsId
      );
    }

    res.json({ success: true, postId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const existing = await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!existing) return res.status(404).json({ success: false, error: 'Post not found' });
    if (existing.status === 'unknown') {
      return res.status(409).json({
        success: false,
        status: 'unknown',
        error: 'Verify whether the provider published this post before editing or retrying it.'
      });
    }

    const channel = await resolvePublishingTarget(existing.channel_id, wsId);
    const { title, content, media_url, media_items, media_type, privacy_status, hashtags, link_url, platform_meta, scheduled_at, status, is_draft } = req.body;

    const nextDraft = is_draft !== undefined ? (is_draft ? 1 : 0) : existing.is_draft;
    const nextStatus = status || (nextDraft ? 'draft' : (existing.status === 'draft' ? 'pending' : existing.status));
    const existingMediaItems = parseJsonField(existing.media_items_json, []);
    const nextMediaItems = media_items !== undefined
      ? normalizePostMediaItems(media_items, media_url !== undefined ? media_url : null, media_type !== undefined ? media_type : existing.media_type)
      : (media_url !== undefined
          ? normalizePostMediaItems(null, media_url, media_type !== undefined ? media_type : existing.media_type)
          : existingMediaItems);
    const resolvedMediaUrl = nextMediaItems[0]?.url || (media_url !== undefined ? (media_url ? String(media_url).trim() : null) : existing.media_url);

    const updatedPayload = {
      title: title !== undefined ? (title ? String(title).trim() : null) : existing.title,
      content: content !== undefined ? String(content || '').trim() : existing.content,
      media_url: resolvedMediaUrl,
      media_items: nextMediaItems,
      media_items_json: JSON.stringify(nextMediaItems),
      media_type: media_type !== undefined ? media_type : (nextMediaItems.length > 1 && channel?.platform === 'instagram' ? 'carousel' : nextMediaItems.length > 1 && channel?.platform === 'telegram' ? 'media_group' : existing.media_type),
      privacy_status: privacy_status !== undefined ? privacy_status : existing.privacy_status,
      hashtags: hashtags !== undefined ? (hashtags ? String(hashtags).trim() : null) : existing.hashtags,
      link_url: link_url !== undefined ? (link_url ? String(link_url).trim() : null) : existing.link_url,
      platform_meta_json: platform_meta !== undefined ? (platform_meta ? JSON.stringify(platform_meta) : null) : (existing.platform_meta_json ? JSON.stringify(existing.platform_meta_json) : null),
      scheduled_at: scheduled_at !== undefined ? scheduled_at : existing.scheduled_at
    };

    if (channel && nextStatus !== 'draft') {
      const errs = await validateChannelPayload(channel, updatedPayload, false, wsId);
      if (errs.length > 0) return res.status(400).json({ success: false, error: errs[0], details: errs });
    }

    const post = await queryOne(
      `UPDATE scheduled_posts
       SET title=$1, content=$2, media_url=$3, media_items_json=$4::jsonb, media_type=$5, privacy_status=$6, hashtags=$7, link_url=$8,
           platform_meta_json=$9::jsonb, scheduled_at=$10, status=$11, is_draft=$12, error_message=NULL
       WHERE id=$13 AND workspace_id=$14
       RETURNING *`,
      [
        updatedPayload.title, updatedPayload.content, updatedPayload.media_url, updatedPayload.media_items_json, updatedPayload.media_type,
        updatedPayload.privacy_status, updatedPayload.hashtags, updatedPayload.link_url,
        updatedPayload.platform_meta_json, updatedPayload.scheduled_at, nextStatus, nextDraft, id, wsId
      ]
    );
    if (nextStatus === 'pending' && nextDraft === 0) {
      await schedulePostInBoss(id, wsId, post.scheduled_at);
    }

    res.json({ success: true, post });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/multi', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    await ensureExtendedSchema(wsId);
    const { channel_ids, scheduled_at, action = 'schedule', is_draft = false } = req.body;

    if (!channel_ids || !Array.isArray(channel_ids) || channel_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one connected channel to publish.' });
    }
    if (action === 'schedule' && !scheduled_at && !is_draft) {
      return res.status(400).json({ success: false, error: 'A scheduled date and time is required to schedule posts.' });
    }

    const cleanIds = channel_ids.map(id => String(id || '').trim()).filter(id => id && !['null', 'undefined', 'NaN'].includes(id));
    if (cleanIds.length === 0) return res.status(400).json({ success: false, error: 'Please select at least one valid connected channel.' });

    const channels = [];
    const seen = new Set();
    for (const cid of cleanIds) {
      const target = await resolvePublishingTarget(cid, wsId);
      if (target && !seen.has(String(target.id))) {
        seen.add(String(target.id));
        channels.push(target);
      }
    }
    if (channels.length === 0) return res.status(404).json({ success: false, error: 'None of the selected accounts were found.' });

    const resolvedItems = channels.map(ch => ({ channel: ch, payload: resolveChannelPayload(ch, req.body) }));
    const validationErrors = [];
    for (const item of resolvedItems) {
      validationErrors.push(...(await validateChannelPayload(item.channel, item.payload, Boolean(is_draft), wsId)));
    }
    if (validationErrors.length > 0 && !is_draft) {
      return res.status(400).json({ success: false, error: validationErrors[0], details: validationErrors });
    }

    const batchId = 'batch_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);
    const createdPosts = [];

    for (const { channel: ch, payload } of resolvedItems) {
      const postScheduledAt = payload.scheduled_at || scheduled_at || new Date().toISOString();
      const initialStatus = is_draft ? 'draft' : (action === 'publish_now' ? 'publishing' : 'pending');

      const postRow = await queryOne(
        `INSERT INTO scheduled_posts (
          workspace_id, platform, channel_id, title, content, media_url, media_items_json, privacy_status, media_type,
          hashtags, link_url, platform_meta_json, scheduled_at, status, is_draft, batch_id
        ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12::jsonb,$13,$14,$15,$16)
        RETURNING *`,
        [
          wsId, ch.platform, ch.id, payload.title, payload.content, payload.media_url, payload.media_items_json, payload.privacy_status,
          payload.media_type, payload.hashtags, payload.link_url, payload.platform_meta_json,
          postScheduledAt, initialStatus, is_draft ? 1 : 0, batchId
        ]
      );
      createdPosts.push({ post: postRow, channel: ch });
    }

    if (action === 'schedule' || is_draft) {
      if (!is_draft) {
        for (const { post } of createdPosts) {
          await schedulePostInBoss(post.id, wsId, post.scheduled_at);
        }
      }
      await createNotification(
        `Multi-Platform Post ${is_draft ? 'Drafted' : 'Scheduled'}`,
        `Content queued for ${channels.length} platform(s).`,
        'scheduler', 'info', 'scheduler', batchId, null, wsId
      );
      return res.json({
        success: true,
        batchId,
        action,
        totalCreated: createdPosts.length,
        posts: createdPosts.map(p => ({ id: p.post.id, platform: p.channel.platform, channel_name: p.channel.display_name, channel_id: p.channel.id, status: p.post.status }))
      });
    }

    const results = await Promise.allSettled(
      createdPosts.map(async ({ post, channel }) => {
        try {
          const resPub = await publishSinglePost(post, channel);
          return { id: post.id, platform: channel.platform, channel_name: channel.display_name, channel_id: channel.id, status: 'published', published_url: resPub.publishedUrl };
        } catch (err) {
          const failureStatus = getPublishingFailureStatus(err);
          await persistPostPublishFailure(post, channel, err, wsId);
          await logActivity(channel.platform, 'post_published', 'failed', `Publish failed on ${channel.display_name}: ${err.message}`, wsId);
          await createNotification(
            failureStatus === 'unknown' ? `${channel.platform.toUpperCase()} Publishing Outcome Unknown` : `Publishing Failed on ${channel.platform.toUpperCase()}`,
            failureStatus === 'unknown'
              ? `"${post.title || ''}" may have been published. Verify it before retrying.`
              : `"${post.title || ''}": ${err.message}`,
            'publishing',
            failureStatus === 'unknown' ? 'warning' : 'error',
            'scheduler',
            post.id,
            null,
            wsId
          );
          emitPostNotificationEvent('post_failed', {
            ...buildPublishingEventPayload(channel, post, wsId, err),
            channel: channel.display_name,
            title: post.title || '',
            error: err.message
          }, wsId);
          return { id: post.id, platform: channel.platform, channel_name: channel.display_name, channel_id: channel.id, status: failureStatus, error: err.message };
        }
      })
    );

    const formattedResults = results.map(r => r.value);
    const successCount = formattedResults.filter(r => r.status === 'published').length;
    const failCount = formattedResults.filter(r => r.status === 'failed').length;
    const unknownCount = formattedResults.filter(r => r.status === 'unknown').length;

    await createNotification(
      `Multi-Platform Publishing Finished`,
      `Published to ${successCount}/${formattedResults.length} platform(s); ${unknownCount} outcome(s) need verification.`,
      'publishing', failCount === 0 && unknownCount === 0 ? 'success' : (successCount > 0 ? 'warning' : 'error'), 'scheduler', batchId, null, wsId
    );

    res.json({ success: true, batchId, action: 'publish_now', summary: { total: formattedResults.length, successful: successCount, failed: failCount, unknown: unknownCount }, results: formattedResults });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/retry-batch/:batchId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { batchId } = req.params;
    const failedPosts = await query("SELECT * FROM scheduled_posts WHERE batch_id = $1 AND workspace_id = $2 AND status = 'failed'", [batchId, wsId]);
    if (failedPosts.length === 0) return res.json({ success: true, message: 'No failed posts found in this batch to retry.' });

    const retryResults = [];
    for (const post of failedPosts) {
      const channel = await resolvePublishingTarget(post.channel_id, wsId);
      if (!channel) {
        retryResults.push({ id: post.id, platform: post.platform, channel_name: post.channel_id, status: 'failed', error: 'Target account no longer exists.' });
        continue;
      }
      try {
        const claimed = await execute(
          "UPDATE scheduled_posts SET status = 'publishing', retry_count = COALESCE(retry_count, 0) + 1 WHERE id = $1 AND workspace_id = $2 AND status = 'failed'",
          [post.id, wsId]
        );
        if (claimed.rowCount === 0) {
          retryResults.push({ id: post.id, platform: post.platform, channel_name: channel.display_name, status: 'publishing', error: 'Post is already being processed or its status changed.' });
          continue;
        }
        const pubRes = await publishSinglePost(post, channel);
        retryResults.push({ id: post.id, platform: channel.platform, channel_name: channel.display_name, status: 'published', published_url: pubRes.publishedUrl });
      } catch (err) {
        const failureStatus = getPublishingFailureStatus(err);
        await persistPostPublishFailure(post, channel, err, wsId);
        emitPostNotificationEvent('post_failed', {
          ...buildPublishingEventPayload(channel, post, wsId, err),
          channel: channel.display_name,
          title: post.title || '',
          error: err.message
        }, wsId);
        retryResults.push({ id: post.id, platform: channel.platform, channel_name: channel.display_name, status: failureStatus, error: err.message });
      }
    }

    res.json({ success: true, batchId, retried: retryResults.length, successCount: retryResults.filter(r => r.status === 'published').length, results: retryResults });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/:id/publish-now', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const id = Number(req.params.id);
    const post = await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [id, wsId]);
    if (!post) return res.status(404).json({ success: false, error: 'Post not found' });
    if (post.status === 'unknown') {
      return res.status(409).json({
        success: false,
        status: 'unknown',
        error: 'The provider may have published this post, but SocialManager did not receive confirmation. Verify it before retrying.'
      });
    }

    const channel = await resolvePublishingTarget(post.channel_id, wsId);
    if (!channel) return res.status(404).json({ success: false, error: 'Channel or destination not found' });

    const claimed = await execute(
      "UPDATE scheduled_posts SET status = 'publishing' WHERE id = $1 AND workspace_id = $2 AND status IN ('pending', 'failed', 'draft', 'queued')",
      [id, wsId]
    );
    if (claimed.rowCount === 0) {
      return res.status(409).json({ success: false, error: `Post is already being processed or cannot be published from status "${post.status}".` });
    }

    try {
      const pubRes = await publishSinglePost(post, channel);
      res.json({ success: true, message: 'Published successfully', publishedUrl: pubRes.publishedUrl });
    } catch (err) {
      await persistPostPublishFailure(post, channel, err, wsId);
      const failureStatus = getPublishingFailureStatus(err);
      if (post.status !== 'failed') {
        await createNotification(
          failureStatus === 'unknown' ? `${channel.platform.toUpperCase()} Publishing Outcome Unknown` : `Publishing Failed on ${channel.platform.toUpperCase()}`,
          failureStatus === 'unknown'
            ? `"${post.title || ''}" may have been published. Verify it before retrying.`
            : `"${post.title || ''}": ${err.message}`,
          'publishing',
          failureStatus === 'unknown' ? 'warning' : 'error',
          'scheduler',
          id,
          null,
          wsId
        );
      }
      emitPostNotificationEvent('post_failed', {
        ...buildPublishingEventPayload(channel, post, wsId, err),
        channel: channel.display_name,
        title: post.title || '',
        error: err.message
      }, wsId);
      res.status(500).json({ success: false, error: err.message });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/:id', async (req, res) => {
  try {
    const info = await execute('DELETE FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [Number(req.params.id), req.user.workspaceId]);
    if (info.rowCount === 0) return res.status(404).json({ success: false, error: 'Scheduled post not found' });
    res.json({ success: true, message: 'Scheduled post removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
module.exports.publishSinglePost = publishSinglePost;
module.exports.composeFinalText = composeFinalText;
module.exports.normalizeHashtags = normalizeHashtags;
