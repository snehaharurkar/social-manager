/**
 * YouTube Comment Adapter for SocialManager Comment Engagement Agent (Stage C).
 *
 * Adapted from Meta YouTube Comment MCP (`youtube_comments.py` `fetch`, `fetch_replies`, `reply`, `_video_titles` - MIT License)
 * and reuses existing `server/services/youtube.js` (`replyToYouTubeComment`, `refreshYouTubeAccessToken`)
 * with quota protection and safe multi-channel handling.
 */

const { execute, parseJsonField, decryptChannelRow, encryptChannelToken } = require('../../../db');
const { getCurrentWorkspaceId } = require('../../requestContext');
const { replyToYouTubeComment, refreshYouTubeAccessToken } = require('../../youtube');

function isQuotaExceededError(statusCode, errorBody) {
  const reason = String(errorBody?.error?.errors?.[0]?.reason || '').toLowerCase();
  const msg = String(errorBody?.error?.message || '').toLowerCase();
  return (
    statusCode === 403 &&
    (reason.includes('quota') ||
      reason.includes('dailylimit') ||
      reason.includes('ratelimit') ||
      msg.includes('quota') ||
      msg.includes('limit exceeded'))
  );
}

/**
 * Batch-fetches video titles and descriptions for YouTube video IDs (adapted from `_video_titles`).
 */
async function fetchYouTubeVideoTitles(accessToken, videoIds = []) {
  const cleanIds = Array.from(new Set(videoIds.filter(Boolean))).slice(0, 50);
  if (cleanIds.length === 0) return {};
  try {
    const url = `https://www.googleapis.com/youtube/v3/videos?part=snippet&id=${encodeURIComponent(cleanIds.join(','))}`;
    const res = await fetch(url, { headers: { Authorization: `Bearer ${accessToken}` } });
    if (!res.ok) return {};
    const data = await res.json();
    const map = {};
    for (const item of data.items || []) {
      map[item.id] = {
        title: item.snippet?.title || '',
        description: item.snippet?.description || ''
      };
    }
    return map;
  } catch {
    return {};
  }
}

/**
 * Fetches recent YouTube commentThreads (plus video titles and inline reply threads)
 * for an active YouTube channel. Refreshes expired tokens if refresh_token is available.
 */
async function syncYouTubeChannelComments({ workspaceId, channel, maxResults = 50 }) {
  const wsId = getCurrentWorkspaceId(workspaceId || channel.workspace_id);
  const decrypted = decryptChannelRow(channel);
  const meta = parseJsonField(decrypted.metadata, {});
  const ytChannelId = decrypted.platform_id || meta.channelId;

  if (!decrypted.access_token || !ytChannelId) {
    throw new Error('YouTube channel is missing OAuth access token or channel ID.');
  }

  let activeToken = decrypted.access_token;
  const fetchThreads = async (token) => {
    const url = `https://www.googleapis.com/youtube/v3/commentThreads?part=snippet,replies&allThreadsRelatedToChannelId=${encodeURIComponent(ytChannelId)}&maxResults=${Math.min(100, Math.max(1, Number(maxResults) || 50))}&order=time`;
    return await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  };

  let res = await fetchThreads(activeToken);
  if (res.status === 401 && decrypted.refresh_token) {
    const refreshed = await refreshYouTubeAccessToken(decrypted.refresh_token);
    activeToken = refreshed.accessToken;
    await execute(
      `UPDATE channels SET access_token = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3`,
      [encryptChannelToken(activeToken), decrypted.id, wsId]
    ).catch(() => {});
    res = await fetchThreads(activeToken);
  }

  const data = await res.json();
  if (!res.ok) {
    if (isQuotaExceededError(res.status, data)) {
      throw Object.assign(new Error(data?.error?.message || 'YouTube Data API quota exceeded'), {
        statusCode: 403,
        code: 'YOUTUBE_QUOTA_EXCEEDED'
      });
    }
    if (data?.error?.message?.includes('disabled comments')) {
      return [];
    }
    throw Object.assign(new Error(data?.error?.message || `YouTube commentThreads API error (${res.status})`), {
      statusCode: res.status || 502
    });
  }

  const items = data.items || [];
  const videoIds = items.map((it) => it.snippet?.videoId).filter(Boolean);
  const videoMeta = await fetchYouTubeVideoTitles(activeToken, videoIds);

  const normalized = [];
  for (const item of items) {
    const topComment = item.snippet?.topLevelComment;
    const top = topComment?.snippet;
    if (!topComment?.id || !top) continue;

    const vid = item.snippet?.videoId || '';
    const vInfo = videoMeta[vid] || {};
    const topAuthorChannelId = top.authorChannelId?.value || null;

    normalized.push({
      accountId: String(ytChannelId),
      platform: 'youtube',
      platformCommentId: String(topComment.id),
      parentCommentId: null,
      rootCommentId: String(topComment.id),
      postId: String(vid),
      postTitle: vInfo.title || `YouTube Video ${vid}`,
      postCaption: vInfo.description || '',
      authorId: topAuthorChannelId ? String(topAuthorChannelId) : null,
      authorUsername: null,
      authorName: top.authorDisplayName || 'YouTube User',
      commentText: String(top.textOriginal || top.textDisplay || ''),
      commentedAt: top.publishedAt ? new Date(top.publishedAt).toISOString() : new Date().toISOString(),
      rawMetadata: {
        source: 'youtube_poll',
        threadId: item.id,
        videoId: vid,
        authorChannelUrl: top.authorChannelUrl || null,
        totalReplyCount: item.snippet?.totalReplyCount || 0
      }
    });

    // Include inline replies so multi-turn YouTube threads retain context and self-reply protection
    for (const rep of item.replies?.comments || []) {
      const repSnip = rep.snippet;
      if (!rep.id || !repSnip) continue;
      normalized.push({
        accountId: String(ytChannelId),
        platform: 'youtube',
        platformCommentId: String(rep.id),
        parentCommentId: String(topComment.id),
        rootCommentId: String(topComment.id),
        postId: String(vid),
        postTitle: vInfo.title || `YouTube Video ${vid}`,
        postCaption: vInfo.description || '',
        authorId: repSnip.authorChannelId?.value ? String(repSnip.authorChannelId.value) : null,
        authorUsername: null,
        authorName: repSnip.authorDisplayName || 'YouTube User',
        commentText: String(repSnip.textOriginal || repSnip.textDisplay || ''),
        commentedAt: repSnip.publishedAt ? new Date(repSnip.publishedAt).toISOString() : new Date().toISOString(),
        rawMetadata: {
          source: 'youtube_poll_reply',
          parentId: topComment.id,
          videoId: vid
        }
      });
    }
  }

  return normalized;
}

/**
 * Posts a reply under a YouTube top-level comment via existing `youtube.js` helper.
 */
async function postYouTubeCommentReply({ accessToken, platformCommentId, replyText }) {
  const res = await replyToYouTubeComment(accessToken, platformCommentId, replyText);
  return {
    replyId: res?.replyId ? String(res.replyId) : null,
    platform: 'youtube',
    replied: Boolean(res?.replyId),
    publishedAt: res?.publishedAt || null
  };
}

module.exports = {
  isQuotaExceededError,
  fetchYouTubeVideoTitles,
  syncYouTubeChannelComments,
  postYouTubeCommentReply
};
