const express = require('express');
const router = express.Router();
const path = require('path');
const fs = require('fs');
const { db, getSetting, logActivity, createNotification, encryptChannelToken, decryptChannelRow } = require('../db');
const { ensureExtendedSchema } = require('../services/schemaUpgrades');
const { resolvePublishingTarget } = require('../services/targetResolver');
const { publishInstagramPost } = require('../services/instagram');
const { uploadYouTubeVideo, refreshYouTubeAccessToken } = require('../services/youtube');
const { publishPostViaUplika } = require('../services/uplika');
const { publishToTelegram } = require('../services/telegram');

ensureExtendedSchema();

const PLATFORM_LIMITS = {
  youtube: { titleMax: 100, contentMax: 5000, requiresMedia: 'video' },
  instagram: { titleMax: 0, contentMax: 2200, maxHashtags: 30, requiresMedia: 'media' },
  telegram: { titleMax: 200, contentMax: 4096, mediaCaptionMax: 1024, requiresMedia: 'none' }
};

function normalizeHashtags(raw) {
  if (!raw) return [];
  const items = Array.isArray(raw)
    ? raw
    : String(raw)
        .split(/[\s,]+/)
        .map(s => s.trim())
        .filter(Boolean);
  return items.map(tag => (tag.startsWith('#') ? tag : `#${tag.replace(/^#+/, '')}`));
}

function composeFinalText(content, hashtags, linkUrl) {
  let out = String(content || '').trim();
  const cleanLink = linkUrl ? String(linkUrl).trim() : '';
  if (cleanLink && !out.includes(cleanLink)) {
    out = out ? `${out}\n\n${cleanLink}` : cleanLink;
  }
  const tags = normalizeHashtags(hashtags);
  if (tags.length > 0) {
    const missingTags = tags.filter(t => !out.toLowerCase().includes(t.toLowerCase()));
    if (missingTags.length > 0) {
      out = out ? `${out}\n\n${missingTags.join(' ')}` : missingTags.join(' ');
    }
  }
  return out.trim();
}

function resolveChannelPayload(ch, body) {
  const overrides = body.platform_overrides || body.channel_overrides || {};
  const override = overrides[String(ch.id)] || overrides[ch.platform] || {};

  const title = override.title !== undefined ? override.title : body.title;
  const content = override.content !== undefined ? override.content : body.content;
  const media_url = override.media_url !== undefined ? override.media_url : body.media_url;
  const media_type = override.media_type !== undefined ? override.media_type : body.media_type;
  const privacy_status = override.privacy_status !== undefined ? override.privacy_status : body.privacy_status;
  const hashtags = override.hashtags !== undefined ? override.hashtags : body.hashtags;
  const link_url = override.link_url !== undefined ? override.link_url : body.link_url;
  const scheduled_at = override.scheduled_at !== undefined ? override.scheduled_at : body.scheduled_at;
  const platform_meta = override.platform_meta !== undefined ? override.platform_meta : body.platform_meta;

  const inferredMediaType =
    media_type ||
    (media_url
      ? ch.platform === 'youtube' || /\.(mp4|mov|avi|mkv|webm|m4v)$/i.test(String(media_url))
        ? 'video'
        : 'image'
      : 'text');

  return {
    title: title ? String(title).trim() : (ch.platform === 'youtube' ? 'Untitled Video' : null),
    content: content ? String(content).trim() : '',
    media_url: media_url ? String(media_url).trim() : null,
    media_type: inferredMediaType,
    privacy_status: privacy_status || 'public',
    hashtags: hashtags ? String(hashtags).trim() : null,
    link_url: link_url ? String(link_url).trim() : null,
    scheduled_at: scheduled_at || body.scheduled_at || null,
    platform_meta_json: platform_meta ? JSON.stringify(platform_meta) : null
  };
}

function validateChannelPayload(ch, payload, isDraft = false) {
  const errors = [];
  const label = `${ch.platform.toUpperCase()} (${ch.display_name})`;
  if (!payload.content && !payload.title && !payload.media_url) {
    errors.push(`${label}: Post content, title, or media is required.`);
    return errors;
  }
  if (isDraft) return errors;

  const fullCaption = composeFinalText(payload.content, payload.hashtags, payload.link_url);
  if (ch.platform === 'youtube') {
    if (!payload.media_url || payload.media_type !== 'video') {
      errors.push(`${label} requires an uploaded video file.`);
    }
    if (!payload.title) {
      errors.push(`${label} requires a video title.`);
    } else if (payload.title.length > PLATFORM_LIMITS.youtube.titleMax) {
      errors.push(`${label} title exceeds ${PLATFORM_LIMITS.youtube.titleMax} characters (${payload.title.length}).`);
    }
    if (fullCaption.length > PLATFORM_LIMITS.youtube.contentMax) {
      errors.push(`${label} description exceeds ${PLATFORM_LIMITS.youtube.contentMax} characters (${fullCaption.length}).`);
    }
  } else if (ch.platform === 'instagram') {
    if (!payload.media_url) {
      errors.push(`${label} requires an image or video file.`);
    }
    if (fullCaption.length > PLATFORM_LIMITS.instagram.contentMax) {
      errors.push(`${label} caption exceeds ${PLATFORM_LIMITS.instagram.contentMax} characters (${fullCaption.length}).`);
    }
    const tagCount = normalizeHashtags(payload.hashtags || fullCaption.match(/#[\w]+/g)).length;
    if (tagCount > PLATFORM_LIMITS.instagram.maxHashtags) {
      errors.push(`${label} supports at most ${PLATFORM_LIMITS.instagram.maxHashtags} hashtags (${tagCount} used).`);
    }
  } else if (ch.platform === 'telegram') {
    const targetChatId = ch.platform_id || getSetting('TELEGRAM_CHANNEL_ID');
    if (!targetChatId) {
      errors.push(`${label} is missing a target channel ID. Verify your channel in Telegram Bot settings.`);
    }
    const maxLen = payload.media_url ? PLATFORM_LIMITS.telegram.mediaCaptionMax : PLATFORM_LIMITS.telegram.contentMax;
    const totalLen = (payload.title ? payload.title.length + 2 : 0) + fullCaption.length;
    if (totalLen > maxLen) {
      errors.push(`${label} ${payload.media_url ? 'media caption' : 'message'} exceeds ${maxLen} characters (${totalLen}).`);
    }
  }
  return errors;
}

function emitPostNotificationEvent(eventType, payload) {
  try {
    const { triggerNotificationEvent } = require('../services/notificationsEngine');
    triggerNotificationEvent(eventType, payload).catch((err) => {
      console.error(`[NotificationsEngine] ${eventType} error:`, err.message);
    });
  } catch {
    // Notifications engine optional until initialized
  }
}

/**
 * Helper: Publish a single post record to its designated channel
 */
async function publishSinglePost(rawChannelPost, rawChannel) {
  const post = rawChannelPost;
  const channel = decryptChannelRow(rawChannel);
  let publishedUrl = null;
  let metaObj = {};
  try { metaObj = JSON.parse(post.platform_meta_json || '{}'); } catch {}

  const composedCaption = composeFinalText(post.content, post.hashtags, post.link_url);
  const parsedTags = normalizeHashtags(post.hashtags).map(t => t.replace(/^#/, ''));

  if (channel.platform === 'instagram') {
    let meta = {};
    try { meta = JSON.parse(channel.metadata || '{}'); } catch {}

    if (meta.provider === 'uplika') {
      const result = await publishPostViaUplika(channel.access_token, {
        caption: composedCaption,
        mediaUrl: post.media_url,
        connectionId: meta.connectionId
      });
      publishedUrl = result.postUrl;
    } else {
      if (!post.media_url) {
        throw new Error('Instagram posts require an image or video URL.');
      }
      await publishInstagramPost(channel.access_token, channel.platform_id, post.media_url, composedCaption);
    }
  } else if (channel.platform === 'youtube') {
    if (!post.media_url) {
      throw new Error('YouTube upload requires a video file. Please upload a video file first.');
    }

    let filePath = post.media_url;
    if (filePath.startsWith('/uploads/')) {
      filePath = path.join(__dirname, '../../uploads', filePath.replace('/uploads/', ''));
    }

    if (!fs.existsSync(filePath)) {
      throw new Error(`Video file not found at: ${filePath}`);
    }

    let accessToken = channel.access_token;
    if (channel.refresh_token && channel.token_expires_at && Date.now() > (channel.token_expires_at - 60000)) {
      const refreshed = await refreshYouTubeAccessToken(channel.refresh_token);
      accessToken = refreshed.accessToken;
      db.prepare('UPDATE channels SET access_token = ?, token_expires_at = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
        .run(encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, channel.id);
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
      title: post.title,
      content: composeFinalText(post.content, post.hashtags, post.link_url),
      mediaUrl: post.media_url,
      mediaType: post.media_type,
      disableLinkPreview: Boolean(metaObj.disableLinkPreview),
      replyMarkup: metaObj.replyMarkup || null
    }, channel.access_token);
    publishedUrl = result.postUrl;
  }

  // Update DB to published
  db.prepare(`
    UPDATE scheduled_posts 
    SET status = 'published', published_at = CURRENT_TIMESTAMP, published_url = ?, error_message = NULL 
    WHERE id = ?
  `).run(publishedUrl, post.id);

  logActivity(
    channel.platform, 
    'post_published', 
    'success', 
    `Published "${post.title || (post.content || '').slice(0, 30)}"${publishedUrl ? ` [${publishedUrl}]` : ''} on ${channel.display_name}`
  );

  createNotification(
    `Post Published to ${channel.platform.toUpperCase()}`,
    `"${post.title || (post.content || '').slice(0, 40)}..." was successfully published on ${channel.display_name}.`,
    'publishing',
    'success',
    'scheduler',
    post.id
  );

  emitPostNotificationEvent('post_published', {
    platform: channel.platform.toUpperCase(),
    channel: channel.display_name,
    title: post.title || (post.content || '').slice(0, 60),
    url: publishedUrl || 'Published'
  });

  return { success: true, publishedUrl };
}

// 1. List all posts (with optional batch filter)
router.get('/', (req, res) => {
  try {
    const { batch_id } = req.query;
    let query = `
      SELECT p.*,
             COALESCE(NULLIF(c.custom_label, ''), c.display_name, td.label, td.title) as channel_name,
             c.avatar_url as channel_avatar
      FROM scheduled_posts p
      LEFT JOIN channels c ON p.channel_id = c.id
      LEFT JOIN telegram_destinations td ON p.channel_id = ('tg_dest_' || td.id)
    `;
    const params = [];

    if (batch_id) {
      query += ' WHERE p.batch_id = ?';
      params.push(batch_id);
    }

    query += ' ORDER BY p.scheduled_at DESC';

    const posts = db.prepare(query).all(...params);
    res.json({ success: true, posts });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2. Schedule or draft a single post
router.post('/', (req, res) => {
  try {
    const {
      platform,
      channel_id,
      title,
      content,
      media_url,
      scheduled_at,
      privacy_status,
      media_type,
      hashtags,
      link_url,
      platform_meta,
      is_draft
    } = req.body;

    if (!channel_id || (!content && !media_url && !is_draft) || (!scheduled_at && !is_draft)) {
      return res.status(400).json({
        success: false,
        error: 'Channel, content, and scheduled date/time (or draft flag) are required.'
      });
    }

    const channel = resolvePublishingTarget(channel_id);
    if (!channel) {
      return res.status(404).json({ success: false, error: 'Selected channel or destination not found' });
    }

    const targetPlatform = platform || channel.platform;
    const payload = resolveChannelPayload(channel, req.body);
    const validationErrors = validateChannelPayload({ ...channel, platform: targetPlatform }, payload, Boolean(is_draft));
    if (validationErrors.length > 0) {
      return res.status(400).json({ success: false, error: validationErrors[0], details: validationErrors });
    }

    const stmt = db.prepare(`
      INSERT INTO scheduled_posts (
        platform, channel_id, title, content, media_url, privacy_status, media_type,
        hashtags, link_url, platform_meta_json, scheduled_at, status, is_draft
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?), ?, ?)
    `);

    const result = stmt.run(
      targetPlatform,
      channel_id,
      payload.title,
      payload.content,
      payload.media_url,
      payload.privacy_status,
      media_type || payload.media_type,
      hashtags ? String(hashtags).trim() : null,
      link_url ? String(link_url).trim() : null,
      platform_meta ? JSON.stringify(platform_meta) : null,
      scheduled_at || new Date().toISOString(),
      is_draft ? 'draft' : 'pending',
      is_draft ? 1 : 0
    );

    const postId = Number(result.lastInsertRowid);

    if (!is_draft) {
      createNotification(
        `Post Scheduled (${targetPlatform.toUpperCase()})`,
        `Scheduled for ${new Date(scheduled_at).toLocaleString()} on ${channel.display_name}`,
        'scheduler',
        'info',
        'scheduler',
        postId
      );
    }

    res.json({ success: true, postId });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 2b. Update an existing draft, pending, or failed post
router.put('/:id', (req, res) => {
  try {
    const { id } = req.params;
    const existing = db.prepare('SELECT * FROM scheduled_posts WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Post not found' });
    }

    const channel = resolvePublishingTarget(existing.channel_id);
    const {
      title,
      content,
      media_url,
      media_type,
      privacy_status,
      hashtags,
      link_url,
      platform_meta,
      scheduled_at,
      status,
      is_draft
    } = req.body;

    const nextDraft = is_draft !== undefined ? (is_draft ? 1 : 0) : existing.is_draft;
    const nextStatus = status || (nextDraft ? 'draft' : (existing.status === 'draft' ? 'pending' : existing.status));

    const updatedPayload = {
      title: title !== undefined ? (title ? String(title).trim() : null) : existing.title,
      content: content !== undefined ? String(content || '').trim() : existing.content,
      media_url: media_url !== undefined ? (media_url ? String(media_url).trim() : null) : existing.media_url,
      media_type: media_type !== undefined ? media_type : existing.media_type,
      privacy_status: privacy_status !== undefined ? privacy_status : existing.privacy_status,
      hashtags: hashtags !== undefined ? (hashtags ? String(hashtags).trim() : null) : existing.hashtags,
      link_url: link_url !== undefined ? (link_url ? String(link_url).trim() : null) : existing.link_url,
      platform_meta_json: platform_meta !== undefined ? (platform_meta ? JSON.stringify(platform_meta) : null) : existing.platform_meta_json,
      scheduled_at: scheduled_at !== undefined ? scheduled_at : existing.scheduled_at
    };

    if (channel && nextStatus !== 'draft') {
      const errs = validateChannelPayload(channel, updatedPayload, false);
      if (errs.length > 0) {
        return res.status(400).json({ success: false, error: errs[0], details: errs });
      }
    }

    db.prepare(`
      UPDATE scheduled_posts
      SET title = ?,
          content = ?,
          media_url = ?,
          media_type = ?,
          privacy_status = ?,
          hashtags = ?,
          link_url = ?,
          platform_meta_json = ?,
          scheduled_at = datetime(?),
          status = ?,
          is_draft = ?,
          error_message = NULL
      WHERE id = ?
    `).run(
      updatedPayload.title,
      updatedPayload.content,
      updatedPayload.media_url,
      updatedPayload.media_type,
      updatedPayload.privacy_status,
      updatedPayload.hashtags,
      updatedPayload.link_url,
      updatedPayload.platform_meta_json,
      updatedPayload.scheduled_at,
      nextStatus,
      nextDraft,
      id
    );

    const post = db.prepare('SELECT * FROM scheduled_posts WHERE id = ?').get(id);
    res.json({ success: true, post });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 3. MULTI-PLATFORM PUBLISHING — Upload once or customize per platform tab, publish/schedule/draft
router.post('/multi', async (req, res) => {
  try {
    const {
      channel_ids,
      scheduled_at,
      action = 'schedule', // 'publish_now' | 'schedule'
      is_draft = false
    } = req.body;

    if (!channel_ids || !Array.isArray(channel_ids) || channel_ids.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one connected channel to publish.' });
    }

    if (action === 'schedule' && !scheduled_at && !is_draft) {
      return res.status(400).json({ success: false, error: 'A scheduled date and time is required to schedule posts.' });
    }

    const cleanIds = channel_ids
      .map(id => String(id || '').trim())
      .filter(id => id && id !== 'null' && id !== 'undefined' && id !== 'NaN');

    if (cleanIds.length === 0) {
      return res.status(400).json({ success: false, error: 'Please select at least one valid connected channel to publish.' });
    }

    const channels = [];
    const seenTargetIds = new Set();
    for (const cid of cleanIds) {
      const target = resolvePublishingTarget(cid);
      if (target && !seenTargetIds.has(String(target.id))) {
        seenTargetIds.add(String(target.id));
        channels.push(target);
      }
    }

    if (channels.length === 0) {
      return res.status(404).json({
        success: false,
        error: `None of the selected accounts (${cleanIds.join(', ')}) were found in the connected accounts database.`
      });
    }

    const resolvedItems = channels.map((ch) => ({
      channel: ch,
      payload: resolveChannelPayload(ch, req.body)
    }));

    const validationErrors = [];
    for (const item of resolvedItems) {
      validationErrors.push(...validateChannelPayload(item.channel, item.payload, Boolean(is_draft)));
    }

    if (validationErrors.length > 0 && !is_draft) {
      return res.status(400).json({
        success: false,
        error: validationErrors[0] || 'Validation failed for some selected platforms',
        details: validationErrors
      });
    }

    const batchId = 'batch_' + Date.now() + '_' + Math.random().toString(36).substring(2, 7);

    const insertStmt = db.prepare(`
      INSERT INTO scheduled_posts (
        platform, channel_id, title, content, media_url, privacy_status, media_type,
        hashtags, link_url, platform_meta_json, scheduled_at, status, is_draft, batch_id
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime(?), ?, ?, ?)
    `);

    const createdPosts = [];
    for (const { channel: ch, payload } of resolvedItems) {
      const postScheduledAt = payload.scheduled_at || scheduled_at || new Date().toISOString();
      const initialStatus = is_draft ? 'draft' : (action === 'publish_now' ? 'publishing' : 'pending');

      const result = insertStmt.run(
        ch.platform,
        ch.id,
        payload.title,
        payload.content,
        payload.media_url,
        payload.privacy_status,
        payload.media_type,
        payload.hashtags,
        payload.link_url,
        payload.platform_meta_json,
        postScheduledAt,
        initialStatus,
        is_draft ? 1 : 0,
        batchId
      );

      const postId = Number(result.lastInsertRowid);
      const postRow = db.prepare('SELECT * FROM scheduled_posts WHERE id = ?').get(postId);
      createdPosts.push({ post: postRow, channel: ch });
    }

    if (action === 'schedule' || is_draft) {
      createNotification(
        `Multi-Platform Post ${is_draft ? 'Drafted' : 'Scheduled'}`,
        `Content queued for ${channels.length} platform(s) (${channels.map(c => c.platform.toUpperCase()).join(', ')}).`,
        'scheduler',
        'info',
        'scheduler',
        batchId
      );

      return res.json({
        success: true,
        batchId,
        action,
        totalCreated: createdPosts.length,
        posts: createdPosts.map(p => ({
          id: p.post.id,
          platform: p.channel.platform,
          channel_name: p.channel.display_name,
          channel_id: p.channel.id,
          status: p.post.status
        }))
      });
    }

    const results = await Promise.allSettled(
      createdPosts.map(async ({ post, channel }) => {
        try {
          const resPub = await publishSinglePost(post, channel);
          return {
            id: post.id,
            platform: channel.platform,
            channel_name: channel.display_name,
            channel_id: channel.id,
            status: 'published',
            published_url: resPub.publishedUrl
          };
        } catch (err) {
          db.prepare(`
            UPDATE scheduled_posts 
            SET status = 'failed', error_message = ? 
            WHERE id = ?
          `).run(err.message, post.id);

          logActivity(channel.platform, 'post_published', 'failed', `Publish failed on ${channel.display_name}: ${err.message}`);

          createNotification(
            `Publishing Failed on ${channel.platform.toUpperCase()}`,
            `"${post.title || (post.content || '').slice(0, 30)}": ${err.message}`,
            'publishing',
            'error',
            'scheduler',
            post.id
          );

          emitPostNotificationEvent('post_failed', {
            platform: channel.platform.toUpperCase(),
            channel: channel.display_name,
            title: post.title || (post.content || '').slice(0, 60),
            error: err.message
          });

          return {
            id: post.id,
            platform: channel.platform,
            channel_name: channel.display_name,
            channel_id: channel.id,
            status: 'failed',
            error: err.message
          };
        }
      })
    );

    const formattedResults = results.map(r => r.value);
    const successCount = formattedResults.filter(r => r.status === 'published').length;
    const failCount = formattedResults.filter(r => r.status === 'failed').length;

    createNotification(
      `Multi-Platform Publishing Finished`,
      `Published to ${successCount}/${formattedResults.length} platform(s). ${failCount > 0 ? `${failCount} platform(s) failed.` : 'All platforms succeeded!'}`,
      'publishing',
      failCount === 0 ? 'success' : (successCount > 0 ? 'warning' : 'error'),
      'scheduler',
      batchId
    );

    res.json({
      success: true,
      batchId,
      action: 'publish_now',
      summary: {
        total: formattedResults.length,
        successful: successCount,
        failed: failCount
      },
      results: formattedResults
    });
  } catch (err) {
    console.error('Multi-platform publish error:', err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// 4. RETRY FAILED PLATFORMS IN A MULTI-PLATFORM BATCH (without republishing successful ones)
router.post('/retry-batch/:batchId', async (req, res) => {
  try {
    const { batchId } = req.params;
    const failedPosts = db.prepare(`
      SELECT p.*
      FROM scheduled_posts p
      WHERE p.batch_id = ? AND p.status = 'failed'
    `).all(batchId);

    if (failedPosts.length === 0) {
      return res.json({ success: true, message: 'No failed posts found in this batch to retry.' });
    }

    const retryResults = [];
    for (const post of failedPosts) {
      const channel = resolvePublishingTarget(post.channel_id);
      if (!channel) {
        retryResults.push({
          id: post.id,
          platform: post.platform,
          channel_name: post.channel_id,
          status: 'failed',
          error: 'Target account or destination no longer exists.'
        });
        continue;
      }
      try {
        db.prepare('UPDATE scheduled_posts SET retry_count = COALESCE(retry_count, 0) + 1 WHERE id = ?').run(post.id);
        const pubRes = await publishSinglePost(post, channel);
        retryResults.push({
          id: post.id,
          platform: channel.platform,
          channel_name: channel.display_name,
          status: 'published',
          published_url: pubRes.publishedUrl
        });
      } catch (err) {
        db.prepare("UPDATE scheduled_posts SET status = 'failed', error_message = ? WHERE id = ?").run(err.message, post.id);
        emitPostNotificationEvent('post_failed', {
          platform: channel.platform.toUpperCase(),
          channel: channel.display_name,
          title: post.title || (post.content || '').slice(0, 60),
          error: err.message
        });
        retryResults.push({
          id: post.id,
          platform: channel.platform,
          channel_name: channel.display_name,
          status: 'failed',
          error: err.message
        });
      }
    }

    const successCount = retryResults.filter(r => r.status === 'published').length;
    res.json({
      success: true,
      batchId,
      retried: retryResults.length,
      successCount,
      results: retryResults
    });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 5. Publish single post on demand
router.post('/:id/publish-now', async (req, res) => {
  try {
    const { id } = req.params;
    const post = db.prepare('SELECT * FROM scheduled_posts WHERE id = ?').get(id);

    if (!post) {
      return res.status(404).json({ success: false, error: 'Post not found' });
    }

    const channel = resolvePublishingTarget(post.channel_id);
    if (!channel) {
      return res.status(404).json({ success: false, error: 'Channel or destination not found' });
    }

    try {
      const pubRes = await publishSinglePost(post, channel);
      res.json({ success: true, message: 'Published successfully', publishedUrl: pubRes.publishedUrl });
    } catch (err) {
      db.prepare("UPDATE scheduled_posts SET status = 'failed', error_message = ? WHERE id = ?").run(err.message, id);
      createNotification(
        `Publishing Failed on ${channel.platform.toUpperCase()}`,
        `"${post.title || (post.content || '').slice(0, 30)}": ${err.message}`,
        'publishing',
        'error',
        'scheduler',
        id
      );
      emitPostNotificationEvent('post_failed', {
        platform: channel.platform.toUpperCase(),
        channel: channel.display_name,
        title: post.title || (post.content || '').slice(0, 60),
        error: err.message
      });
      res.status(500).json({ success: false, error: err.message });
    }
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// 6. Delete or cancel a scheduled post
router.delete('/:id', (req, res) => {
  try {
    const { id } = req.params;
    db.prepare('DELETE FROM scheduled_posts WHERE id = ?').run(id);
    res.json({ success: true, message: 'Scheduled post removed' });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

module.exports = router;
