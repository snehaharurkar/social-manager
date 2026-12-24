const path = require('node:path');
const fs = require('node:fs');
const {
  query,
  queryOne,
  execute,
  parseJsonField,
  logActivity,
  createNotification,
  encryptChannelToken,
  decryptChannelRow
} = require('../db');
const { resolvePublishingTarget } = require('./targetResolver');
const { getChannelComments, replyToYouTubeComment, refreshYouTubeAccessToken, uploadYouTubeVideo } = require('./youtube');
const { replyToInstagramComment, publishInstagramPost, publishInstagramReelFromFile } = require('./instagram');
const { publishPostViaUplika } = require('./uplika');
const facebook = require('./facebook');
const { normalizePostMediaItems } = require('./postMedia');
const { publishToTelegram } = require('./telegram');
const { polishReplyWithAi } = require('./ai');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');
const { getContext } = require('./requestContext');
const {
  buildPublishingEventPayload,
  getPublishingFailureStatus,
  buildInstagramPublishMetadata,
  buildInstagramFailureMetadata
} = require('./publishingEvents');
const { QUEUE_DEFINITIONS, QUEUES } = require('../jobs/queues');

/**
 * Check if a comment matches a given rule
 */
function matchRule(commentText, rule) {
  if (!rule.is_active) return false;

  const text = (commentText || '').trim().toLowerCase();
  const keywords = (rule.keywords || '')
    .split(',')
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean);

  if (keywords.length === 0) return false;

  switch (rule.trigger_type) {
    case 'exact':
      return keywords.some((k) => text === k);
    case 'starts_with':
      return keywords.some((k) => text.startsWith(k));
    case 'regex':
      return keywords.some((k) => {
        try {
          return new RegExp(k, 'i').test(text);
        } catch {
          return false;
        }
      });
    case 'contains':
    default:
      return keywords.some((k) => text.includes(k));
  }
}

/**
 * Process a single incoming comment against active rules (workspace-scoped)
 */
async function processComment(comment, channel) {
  if (comment.replied) return false;
  const wsId = channel.workspace_id || comment.workspace_id;

  // When the AI Comment Agent is in Mode 4 for this channel it owns the replies; legacy keyword
  // rules would otherwise post a second, ungoverned reply to the same comment.
  const agentSetting = await queryOne(
    'SELECT autonomy_mode FROM comment_agent_settings WHERE workspace_id = $1 AND channel_id = $2',
    [wsId, channel.id]
  ).catch(() => null);
  if (agentSetting?.autonomy_mode === 'autonomous') {
    return false;
  }

  const rules = await query(
    `SELECT * FROM rules
     WHERE workspace_id = $1 AND is_active = 1 AND (platform = 'all' OR platform = $2)
     ORDER BY id ASC`,
    [wsId, channel.platform]
  );

  for (const rule of rules) {
    if (matchRule(comment.text, rule)) {
      let reply = rule.reply_template.replace(/\{name\}/gi, comment.author_name || 'friend');

      if (rule.use_ai_polish) {
        reply = await polishReplyWithAi(reply, comment.text, rule.ai_prompt, wsId);
      }

      try {
        if (channel.platform === 'youtube') {
          await replyToYouTubeComment(channel.access_token, comment.id, reply);
        } else if (channel.platform === 'instagram') {
          await replyToInstagramComment(channel.access_token, comment.id, reply);
        }

        await execute(
          `UPDATE comments SET replied = 1, reply_text = $1 WHERE id = $2 AND workspace_id = $3`,
          [reply, comment.id, wsId]
        );

        await execute('UPDATE rules SET match_count = match_count + 1 WHERE id = $1', [rule.id]);

        await logActivity(
          channel.platform,
          'comment_reply',
          'success',
          `Replied to @${comment.author_name}: "${reply.slice(0, 50)}..." [Rule: ${rule.name}]`,
          wsId
        );

        return true;
      } catch (err) {
        console.error(`[AutoReply Error] ${channel.platform}:`, err.message);
        await logActivity(
          channel.platform,
          'comment_reply',
          'failed',
          `Failed replying to @${comment.author_name}: ${err.message}`,
          wsId
        );
      }
    }
  }

  return false;
}

/**
 * Poll YouTube comments for a channel
 */
async function pollYouTubeChannel(rawChannel) {
  const channel = decryptChannelRow(rawChannel);
  const wsId = channel.workspace_id;
  try {
    let accessToken = channel.access_token;

    if (channel.refresh_token && channel.token_expires_at && Date.now() > Number(channel.token_expires_at) - 60000) {
      const refreshed = await refreshYouTubeAccessToken(channel.refresh_token, wsId);
      accessToken = refreshed.accessToken;
      await execute(
        `UPDATE channels
         SET access_token = $1, token_expires_at = $2, updated_at = NOW()
         WHERE id = $3`,
        [encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, channel.id]
      );
    }

    const comments = await getChannelComments(accessToken, channel.platform_id, 20);

    for (const c of comments) {
      const existing = await queryOne('SELECT id, replied FROM comments WHERE id = $1', [c.commentId]);

      if (!existing) {
        await execute(
          `INSERT INTO comments (
             id, workspace_id, platform, channel_id, video_or_post_id, post_title, author_name, author_avatar, text, published_at
           ) VALUES ($1, $2, 'youtube', $3, $4, $5, $6, $7, $8, $9)
           ON CONFLICT (id) DO NOTHING`,
          [
            c.commentId,
            wsId,
            channel.id,
            c.videoId || '',
            c.postTitle || '',
            c.authorName,
            c.authorAvatar || '',
            c.text,
            c.publishedAt || new Date().toISOString()
          ]
        );

        const freshComment = {
          id: c.commentId,
          workspace_id: wsId,
          text: c.text,
          author_name: c.authorName,
          replied: 0
        };
        await processComment(freshComment, { ...channel, access_token: accessToken });
      }
    }
  } catch (err) {
    console.error(`[Poll YouTube] Error for channel ${channel.display_name}:`, err.message);
  }
}

/**
 * Resolve media file on local filesystem for YouTube uploads
 */
async function resolveVideoFilePath(mediaUrl, workspaceId) {
  if (!mediaUrl) return null;
  const resolved = await resolveWorkspaceMediaFile({ mediaUrl, workspaceId });
  return resolved?.filePath || null;
}

/**
 * Publish a single scheduled post row by ID (used by pg-boss social.publish worker & batch sweep)
 */
async function publishScheduledPostById(postId, workspaceId = null, jobMeta = null) {
  const post = workspaceId
    ? await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [postId, workspaceId])
    : await queryOne('SELECT * FROM scheduled_posts WHERE id = $1', [postId]);

  if (!post) {
    return { skipped: true, reason: 'Scheduled post not found' };
  }
  if (post.status === 'published') {
    return { skipped: true, reason: 'Already published', publishedUrl: post.published_url };
  }
  if (post.status === 'unknown') {
    return { skipped: true, reason: 'Provider outcome is unknown; verify before retrying' };
  }

  const wsId = post.workspace_id;
  const channel = await resolvePublishingTarget(post.channel_id, wsId);
  if (!channel) {
    const error = 'Target account or destination not found';
    await execute(
      "UPDATE scheduled_posts SET status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3",
      [error, post.id, wsId]
    );
    await createNotification('Publishing Failed', `Could not publish "${post.title || ''}": ${error}`, 'publishing', 'error', 'scheduler', post.id, null, wsId);
    try {
      const { triggerNotificationEvent } = require('./notificationsEngine');
      triggerNotificationEvent('post_failed', {
        workspaceId: wsId,
        postId: post.id,
        platform: String(post.platform || '').toUpperCase(),
        accountId: post.channel_id,
        jobId: getContext().jobId || null,
        eventType: 'post_failed',
        error
      }, wsId).catch((notificationError) => {
        console.error('[NotificationsEngine] post_failed error:', notificationError.message);
      });
    } catch (err) {
      console.error('[NotificationsEngine] Could not dispatch post_failed:', err.message);
    }
    return { success: false, status: 'failed', error };
  }

  // Optimistic transition so duplicate jobs don't double-publish
  const claimed = await execute(
    `UPDATE scheduled_posts SET status = 'publishing', updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2 AND status IN ('pending', 'queued', 'failed')`,
    [post.id, post.workspace_id]
  );
  if (claimed.rowCount === 0) {
    return { skipped: true, reason: `Post status is ${post.status}` };
  }

  try {
    let publishedUrl = null;
    let providerResult = null;
    const composedCaption = [
      post.content || '',
      post.link_url && !(post.content || '').includes(post.link_url) ? post.link_url : '',
      post.hashtags && !(post.content || '').includes(post.hashtags) ? post.hashtags : ''
    ]
      .filter(Boolean)
      .join('\n\n')
      .trim();

    if (channel.platform === 'instagram') {
      const meta = parseJsonField(channel.metadata, {});

      if (meta.provider === 'uplika') {
        const result = await publishPostViaUplika(channel.access_token, {
          caption: composedCaption,
          mediaUrl: post.media_url,
          connectionId: meta.connectionId,
          workspaceId: wsId
        });
        providerResult = result;
        publishedUrl = result.postUrl;
      } else {
        if (!post.media_url) {
          throw new Error('Instagram posts require an image URL (media_url)');
        }
        const videoFile = post.media_type === 'video' ? await resolveVideoFilePath(post.media_url, wsId) : null;
        providerResult = videoFile
          ? await publishInstagramReelFromFile(channel.access_token, channel.platform_id, videoFile, composedCaption)
          : await publishInstagramPost(channel.access_token, channel.platform_id, post.media_url, composedCaption);
      }
    } else if (channel.platform === 'youtube') {
      if (!post.media_url) {
        throw new Error('YouTube posts require an uploaded video file');
      }

      const filePath = await resolveVideoFilePath(post.media_url, wsId);
      if (!filePath || !fs.existsSync(filePath)) {
        throw new Error(`Video file not found at: ${filePath || post.media_url}`);
      }

      let accessToken = channel.access_token;
      if (channel.refresh_token && channel.token_expires_at && Date.now() > Number(channel.token_expires_at) - 60000) {
        const refreshed = await refreshYouTubeAccessToken(channel.refresh_token, wsId);
        accessToken = refreshed.accessToken;
        await execute(
          'UPDATE channels SET access_token = $1, token_expires_at = $2, updated_at = NOW() WHERE id = $3',
          [encryptChannelToken(refreshed.accessToken), refreshed.expiresAt, channel.id]
        );
      }

      const uploadResult = await uploadYouTubeVideo(accessToken, filePath, {
        title: post.title || 'New Video Upload',
        description: post.content || '',
        privacyStatus: post.privacy_status || 'public'
      });

      publishedUrl = uploadResult.videoUrl;
    } else if (channel.platform === 'telegram') {
      const metaObj = parseJsonField(post.platform_meta_json, {});
      let tgContent = post.content || '';
      if (post.link_url && !tgContent.includes(post.link_url)) tgContent = `${tgContent}\n\n${post.link_url}`.trim();
      if (post.hashtags && !tgContent.includes(post.hashtags)) tgContent = `${tgContent}\n\n${post.hashtags}`.trim();
      const result = await publishToTelegram(
        channel.platform_id,
        {
          title: post.title,
          content: tgContent,
          mediaUrl: post.media_url,
          mediaType: post.media_type,
          disableLinkPreview: Boolean(metaObj.disableLinkPreview),
          replyMarkup: metaObj.replyMarkup || null
        },
        channel.access_token,
        wsId
      );
      publishedUrl = result.postUrl;
    } else if (channel.platform === 'facebook') {
      providerResult = await facebook.publishFacebookPost(channel, {
        content: post.content,
        hashtags: post.hashtags,
        linkUrl: post.link_url,
        title: post.title,
        mediaItems: normalizePostMediaItems(parseJsonField(post.media_items_json, []), post.media_url, post.media_type),
        workspaceId: wsId
      });
      publishedUrl = providerResult.postUrl;
    } else {
      throw Object.assign(new Error(`Publishing to "${channel.platform}" is not supported.`), { retryable: false });
    }

    const publishMetadata = buildInstagramPublishMetadata(channel, providerResult);
    let statusUpdate;
    try {
      statusUpdate = await execute(
        `UPDATE scheduled_posts
         SET status = 'published', published_at = NOW(), published_url = $1, error_message = NULL,
             platform_meta_json = CASE
               WHEN $4::jsonb IS NULL THEN platform_meta_json
               ELSE COALESCE(platform_meta_json, '{}'::jsonb) || $4::jsonb
             END,
             updated_at = NOW()
         WHERE id = $2 AND workspace_id = $3 AND platform = $5`,
        [publishedUrl, post.id, wsId, publishMetadata ? JSON.stringify(publishMetadata) : null, channel.platform]
      );
    } catch (err) {
      err.outcomeUnknown = true;
      err.stage = 'status persistence';
      throw err;
    }
    if (statusUpdate.rowCount === 0) {
      const error = new Error(`${channel.platform} may have published post ${post.id}, but SocialManager could not update its status. Verify it before retrying.`);
      error.outcomeUnknown = true;
      error.stage = 'status persistence';
      throw error;
    }

    try {
      await logActivity(
        channel.platform,
        'scheduled_publish',
        'success',
        `Published scheduled post "${post.title || (post.content || '').slice(0, 30)}"${publishedUrl ? ` [${publishedUrl}]` : ''} to ${channel.display_name}`,
        wsId
      );
    } catch (err) {
      console.error(`[Scheduler] Published post ${post.id}, but activity logging failed:`, err.message);
    }

    await createNotification(
      `Post Published to ${channel.platform.toUpperCase()}`,
      `"${post.title || (post.content || '').slice(0, 40)}..." was published on ${channel.display_name}.`,
      'publishing',
      'success',
      'scheduler',
      post.id,
      null,
      wsId
    );

    try {
      const { triggerNotificationEvent } = require('./notificationsEngine');
      triggerNotificationEvent(
        'post_published',
        {
          ...buildPublishingEventPayload(channel, post, wsId),
          channel: channel.display_name,
          title: post.title || (post.content || '').slice(0, 60),
          url: publishedUrl || 'Published'
        },
        wsId
      ).catch((err) => {
        console.error('[NotificationsEngine] post_published error:', err.message);
      });
    } catch (err) {
      console.error('[NotificationsEngine] Could not dispatch post_published:', err.message);
    }

    return { success: true, publishedUrl };
  } catch (err) {
    console.error('[Scheduled Publish Failed]:', err.message);
    const failureStatus = getPublishingFailureStatus(err);
    const diagnostic = buildInstagramFailureMetadata(channel, err);
    await execute(
      `UPDATE scheduled_posts
       SET status = $1,
           error_message = $2,
           platform_meta_json = CASE
             WHEN $3::jsonb IS NULL THEN platform_meta_json
             ELSE COALESCE(platform_meta_json, '{}'::jsonb) || $3::jsonb
           END,
           updated_at = NOW()
       WHERE id = $4 AND workspace_id = $5 AND platform = $6`,
      [
        failureStatus,
        err.message,
        diagnostic ? JSON.stringify(diagnostic) : null,
        post.id,
        wsId,
        channel.platform
      ]
    );

    await logActivity(channel.platform, 'scheduled_publish', 'failed', `Failed to publish post: ${err.message}`, wsId);

    const retryOptions = QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.SOCIAL_PUBLISH)?.options || {};
    const willRetry = Boolean(
      err.retryable !== false
      && !err.outcomeUnknown
      && jobMeta
      && Number(jobMeta.retryCount || 0) < Number(jobMeta.retryLimit ?? retryOptions.retryLimit ?? 0)
    );
    if (!willRetry) {
      await createNotification(
        failureStatus === 'unknown'
          ? `${channel.platform.toUpperCase()} Publishing Outcome Unknown`
          : `Publishing Failed on ${channel.platform.toUpperCase()}`,
        failureStatus === 'unknown'
          ? `The provider may have published "${post.title || (post.content || '').slice(0, 40)}...". Verify the post before retrying.`
          : `Could not publish "${post.title || (post.content || '').slice(0, 40)}...": ${err.message}`,
        'publishing',
        failureStatus === 'unknown' ? 'warning' : 'error',
        'scheduler',
        post.id,
        null,
        wsId
      );

      try {
        const { triggerNotificationEvent } = require('./notificationsEngine');
        triggerNotificationEvent(
          'post_failed',
          {
          ...buildPublishingEventPayload(channel, post, wsId, err),
          channel: channel.display_name,
          title: post.title || (post.content || '').slice(0, 60),
          error: err.message
          },
          wsId
        ).catch((notificationError) => {
          console.error('[NotificationsEngine] post_failed error:', notificationError.message);
        });
      } catch (notificationError) {
        console.error('[NotificationsEngine] Could not dispatch post_failed:', notificationError.message);
      }
    }

    if (err.outcomeUnknown || err.retryable === false) {
      return { success: false, status: failureStatus, error: err.message, stage: err.stage || null };
    }
    throw err;
  }
}

/**
 * Check and publish due scheduled posts
 */
async function processScheduledPosts() {
  const pendingPosts = await query(`
    SELECT id, workspace_id FROM scheduled_posts
    WHERE status = 'pending' AND scheduled_at IS NOT NULL AND scheduled_at <= NOW()
    ORDER BY scheduled_at ASC
    LIMIT 25
  `);

  for (const post of pendingPosts) {
    try {
      await publishScheduledPostById(post.id, post.workspace_id);
    } catch (err) {
      console.error(`[Scheduler] Post ${post.id} error:`, err.message);
    }
  }
  return pendingPosts.length;
}

/**
 * Poll active social channels for new comments via legacy rules & AI Comment Agent.
 */
async function pollAllActiveSocialChannels() {
  const channels = (await query("SELECT * FROM channels WHERE status = 'active'")).map(decryptChannelRow);
  const { syncCommentsForChannel } = require('../jobs/handlers/commentJobsHandler');
  const { getPlatformCommentCapabilities } = require('./commentAgent/platformCapabilities');

  let polled = 0;
  for (const ch of channels) {
    if (ch.platform === 'youtube') {
      await pollYouTubeChannel(ch);
      polled++;
    }
    const caps = getPlatformCommentCapabilities(ch);
    if (caps.monitoring) {
      try {
        const setting = await queryOne(
          `SELECT autonomy_mode, emergency_paused FROM comment_agent_settings WHERE workspace_id = $1 AND channel_id = $2`,
          [ch.workspace_id, ch.id]
        ).catch(() => null);
        const hasRules = await queryOne(
          `SELECT id FROM comment_automation_rules WHERE workspace_id = $1 AND enabled = TRUE LIMIT 1`,
          [ch.workspace_id]
        ).catch(() => null);
        if ((setting && setting.autonomy_mode !== 'disabled' && !setting.emergency_paused) || hasRules) {
          await syncCommentsForChannel({ workspaceId: ch.workspace_id, channel: ch, autoExecute: true });
        }
      } catch (err) {
        console.warn(`[Scheduler] AI Comment Agent sync skipped for ${ch.id}:`, err.message);
      }
    }
  }
  return polled;
}

let schedulerTickCount = 0;
async function runFullSync() {
  await processScheduledPosts();

  try {
    const { processScheduledTelegramMessages } = require('./telegram');
    await processScheduledTelegramMessages();
  } catch (err) {
    console.error('[Scheduler] Scheduled Telegram error:', err.message);
  }

  try {
    const { processDueScheduledEmails, syncAllActiveEmailAccounts } = require('./emailService');
    const { processDueEmailCampaigns } = require('./emailCampaigns');
    const { processDueAutomationRuns, processDueSequenceEnrollments, processSmartFollowUpRules } = require('./emailAutomationEngine');

    await processDueScheduledEmails();
    await processDueEmailCampaigns();
    await processDueAutomationRuns();
    await processDueSequenceEnrollments();
    await processSmartFollowUpRules();

    schedulerTickCount++;
    if (schedulerTickCount % 5 === 0) {
      await syncAllActiveEmailAccounts();
    }
  } catch (err) {
    console.error('[Scheduler] Email automation tick error:', err.message);
  }

  try {
    const { processDueScheduledWhatsAppMessages } = require('./whatsappCampaigns');
    const { processDueFollowups } = require('./whatsappAutomationEngine');
    await processDueScheduledWhatsAppMessages();
    await processDueFollowups();
  } catch (err) {
    console.error('[Scheduler] WhatsApp automation tick error:', err.message);
  }

  await pollAllActiveSocialChannels();
}

module.exports = {
  runFullSync,
  processScheduledPosts,
  publishScheduledPostById,
  pollYouTubeChannel,
  pollAllActiveSocialChannels,
  processComment,
  matchRule
};
