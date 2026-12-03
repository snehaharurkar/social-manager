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
const { replyToInstagramComment, publishInstagramPost } = require('./instagram');
const { publishPostViaUplika } = require('./uplika');
const { publishToTelegram } = require('./telegram');
const { polishReplyWithAi } = require('./ai');
const { resolveWorkspaceMediaFile } = require('./pathSecurity');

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
async function publishScheduledPostById(postId, workspaceId = null) {
  const post = workspaceId
    ? await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [postId, workspaceId])
    : await queryOne('SELECT * FROM scheduled_posts WHERE id = $1', [postId]);

  if (!post) {
    return { skipped: true, reason: 'Scheduled post not found' };
  }
  if (post.status === 'published') {
    return { skipped: true, reason: 'Already published', publishedUrl: post.published_url };
  }

  // Optimistic transition so duplicate jobs don't double-publish
  const claimed = await execute(
    `UPDATE scheduled_posts SET status = 'publishing', updated_at = NOW()
     WHERE id = $1 AND status IN ('pending', 'queued', 'publishing', 'failed')`,
    [post.id]
  );
  if (claimed.rowCount === 0) {
    return { skipped: true, reason: `Post status is ${post.status}` };
  }

  const wsId = post.workspace_id;
  const channel = await resolvePublishingTarget(post.channel_id, wsId);

  if (!channel) {
    await execute(
      "UPDATE scheduled_posts SET status = 'failed', error_message = 'Target account or destination not found', updated_at = NOW() WHERE id = $1",
      [post.id]
    );
    return { success: false, error: 'Target account or destination not found' };
  }

  try {
    let publishedUrl = null;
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
        publishedUrl = result.postUrl;
      } else {
        if (!post.media_url) {
          throw new Error('Instagram posts require an image URL (media_url)');
        }
        await publishInstagramPost(channel.access_token, channel.platform_id, post.media_url, composedCaption);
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
    }

    await execute(
      `UPDATE scheduled_posts
       SET status = 'published', published_at = NOW(), published_url = $1, error_message = NULL, updated_at = NOW()
       WHERE id = $2`,
      [publishedUrl, post.id]
    );

    await logActivity(
      channel.platform,
      'scheduled_publish',
      'success',
      `Published scheduled post "${post.title || (post.content || '').slice(0, 30)}"${publishedUrl ? ` [${publishedUrl}]` : ''} to ${channel.display_name}`,
      wsId
    );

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
          platform: channel.platform.toUpperCase(),
          channel: channel.display_name,
          title: post.title || (post.content || '').slice(0, 60),
          url: publishedUrl || 'Published'
        },
        wsId
      ).catch(() => {});
    } catch {}

    return { success: true, publishedUrl };
  } catch (err) {
    console.error('[Scheduled Publish Failed]:', err.message);
    await execute(
      "UPDATE scheduled_posts SET status = 'failed', error_message = $1, updated_at = NOW() WHERE id = $2",
      [err.message, post.id]
    );

    await logActivity(channel.platform, 'scheduled_publish', 'failed', `Failed to publish post: ${err.message}`, wsId);

    await createNotification(
      `Publishing Failed on ${channel.platform.toUpperCase()}`,
      `Could not publish "${post.title || (post.content || '').slice(0, 40)}...": ${err.message}`,
      'publishing',
      'error',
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
          platform: channel.platform.toUpperCase(),
          channel: channel.display_name,
          title: post.title || (post.content || '').slice(0, 60),
          error: err.message
        },
        wsId
      ).catch(() => {});
    } catch {}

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
 * Poll active YouTube channels for new comments
 */
async function pollAllActiveSocialChannels() {
  const channels = (await query("SELECT * FROM channels WHERE status = 'active'")).map(decryptChannelRow);
  let polled = 0;
  for (const ch of channels) {
    if (ch.platform === 'youtube') {
      await pollYouTubeChannel(ch);
      polled++;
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
