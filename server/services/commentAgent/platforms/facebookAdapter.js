/**
 * Facebook Page Comment Adapter for SocialManager Comment Engagement Agent (Stage B).
 *
 * Adapted from Meta YouTube Comment MCP (`comment_bot.py` `fetch_fb` - MIT License)
 * using official Meta Graph API v21.0 Page posts & comments endpoints.
 */

const { queryOne, parseJsonField, decryptChannelRow } = require('../../../db');
const { getCurrentWorkspaceId } = require('../../requestContext');

/**
 * Resolves an active Facebook Page channel by Meta Page ID across workspaces.
 */
async function resolveFacebookChannelByPageId(pageId) {
  if (!pageId) return null;
  const cleanId = String(pageId).trim();
  const row = await queryOne(
    `SELECT * FROM channels
     WHERE platform = 'facebook'
       AND status = 'active'
       AND (
         platform_id = $1
         OR metadata->>'pageId' = $1
       )
     ORDER BY updated_at DESC NULLS LAST, created_at DESC
     LIMIT 1`,
    [cleanId]
  );
  return row ? decryptChannelRow(row) : null;
}

/**
 * Extracts normalized Facebook comments from Meta Page webhook (`object === 'page'`) payloads.
 * Supports `field === 'feed'` (item: 'comment', verb: 'add') and `field === 'comments'`.
 */
function extractFacebookWebhookComments(payload) {
  const out = [];
  for (const entry of payload?.entry || []) {
    const pageId = entry?.id ? String(entry.id) : null;
    for (const change of entry?.changes || []) {
      const field = String(change?.field || '').toLowerCase();
      const val = change?.value || {};
      const isFeedComment = field === 'feed' && val.item === 'comment' && (!val.verb || val.verb === 'add');
      const isDirectComment = field === 'comments';
      if (!isFeedComment && !isDirectComment) continue;

      const commentId = val.comment_id || val.id;
      const text = val.message !== undefined ? val.message : val.text;
      if (!commentId || typeof text !== 'string') continue;

      const from = val.from || {};
      const authorName = from.name || val.sender_name || 'Facebook User';
      out.push({
        accountId: pageId,
        platform: 'facebook',
        platformCommentId: String(commentId),
        parentCommentId: val.parent_id && String(val.parent_id) !== String(val.post_id) ? String(val.parent_id) : null,
        rootCommentId: val.parent_id && String(val.parent_id) !== String(val.post_id) ? String(val.parent_id) : String(commentId),
        postId: String(val.post_id || val.post?.id || ''),
        postTitle: 'Facebook Page Post',
        postCaption: val.post?.message || '',
        authorId: from.id ? String(from.id) : null,
        authorUsername: null,
        authorName: String(authorName),
        commentText: String(text),
        commentedAt: val.created_time
          ? new Date(Number(val.created_time) > 1e12 ? Number(val.created_time) : Number(val.created_time) * 1000 || val.created_time).toISOString()
          : new Date().toISOString(),
        rawMetadata: { source: 'facebook_webhook', field, value: val }
      });
    }
  }
  return out;
}

/**
 * Fetches recent posts & top-level comments on an authorized Facebook Page via Graph API v21.0.
 */
async function syncFacebookChannelComments({ workspaceId, channel, limitPosts = 5 }) {
  getCurrentWorkspaceId(workspaceId || channel.workspace_id);
  const decrypted = decryptChannelRow(channel);
  const meta = parseJsonField(decrypted.metadata, {});
  if (meta.provider === 'uplika') {
    const { listFacebookCommentsViaUplika } = require('../../facebook');
    return await listFacebookCommentsViaUplika(decrypted, { limitPosts });
  }
  const pageId = meta.pageId || decrypted.platform_id;
  if (!decrypted.access_token || !pageId) {
    throw new Error('Facebook channel is missing Page access token or Page ID.');
  }

  const postsUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/posts?fields=id,message,created_time&limit=${limitPosts}&access_token=${encodeURIComponent(decrypted.access_token)}`;
  const postsRes = await fetch(postsUrl);
  const postsData = await postsRes.json();
  if (!postsRes.ok || postsData.error) {
    throw Object.assign(new Error(postsData?.error?.message || `Facebook API error ${postsRes.status}`), {
      statusCode: postsRes.status
    });
  }

  const normalized = [];
  for (const post of postsData.data || []) {
    const commentsUrl = `https://graph.facebook.com/v21.0/${encodeURIComponent(post.id)}/comments?fields=id,message,created_time,from{id,name},parent{id}&limit=50&access_token=${encodeURIComponent(decrypted.access_token)}`;
    const cmtsRes = await fetch(commentsUrl);
    const cmtsData = await cmtsRes.json();
    if (!cmtsRes.ok || cmtsData.error) {
      throw Object.assign(new Error(cmtsData?.error?.message || `Facebook comments API error ${cmtsRes.status}`), {
        statusCode: cmtsRes.status
      });
    }

    for (const c of cmtsData.data || []) {
      if (!c.id || typeof c.message !== 'string') continue;
      normalized.push({
        accountId: String(pageId),
        platform: 'facebook',
        platformCommentId: String(c.id),
        parentCommentId: c.parent?.id ? String(c.parent.id) : null,
        rootCommentId: c.parent?.id ? String(c.parent.id) : String(c.id),
        postId: String(post.id),
        postTitle: post.message ? String(post.message).slice(0, 80) : 'Facebook Page Post',
        postCaption: post.message || '',
        authorId: c.from?.id ? String(c.from.id) : null,
        authorUsername: null,
        authorName: c.from?.name || 'Facebook User',
        commentText: String(c.message),
        commentedAt: c.created_time ? new Date(c.created_time).toISOString() : new Date().toISOString(),
        rawMetadata: { source: 'facebook_poll', postId: post.id }
      });
    }
  }

  return normalized;
}

/**
 * Posts a public reply to a Facebook Page comment (`POST /{commentId}/comments`).
 */
async function postFacebookCommentReply({ accessToken, platformCommentId, replyText }) {
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(platformCommentId)}/comments?access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: replyText })
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw Object.assign(new Error(data?.error?.message || `Facebook comment reply failed (${res.status})`), {
      statusCode: res.status || 400
    });
  }
  return {
    replyId: data?.id ? String(data.id) : null,
    platform: 'facebook',
    replied: Boolean(data?.id),
    raw: data
  };
}

/** Answers a comment with whichever provider the Page is connected through. `channel` is decrypted. */
async function replyToFacebookComment({ channel, postId, platformCommentId, replyText }) {
  if (parseJsonField(channel.metadata, {}).provider === 'uplika') {
    const { replyToFacebookCommentViaUplika } = require('../../facebook');
    return await replyToFacebookCommentViaUplika(channel, { postId, platformCommentId, replyText });
  }
  return await postFacebookCommentReply({ accessToken: channel.access_token, platformCommentId, replyText });
}

/**
 * Sends a Private Reply DM to a Facebook Page commenter (`POST /{pageId}/messages`).
 * Requires `pages_messaging` permission.
 */
async function sendFacebookPrivateReply({ accessToken, pageId, platformCommentId, replyText }) {
  if (!accessToken || !pageId) {
    throw Object.assign(new Error('Facebook channel is missing Page access token or Page ID for private reply.'), {
      statusCode: 400
    });
  }
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(pageId)}/messages?access_token=${encodeURIComponent(accessToken)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      recipient: { comment_id: String(platformCommentId) },
      message: { text: String(replyText) }
    })
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw Object.assign(
      new Error(data?.error?.message || `Facebook private DM failed (${res.status})`),
      { statusCode: res.status || 400 }
    );
  }
  return {
    replyId: data?.message_id || data?.recipient_id ? String(data.message_id || data.recipient_id) : null,
    platform: 'facebook',
    replied: Boolean(data?.message_id || data?.recipient_id),
    deliveryChannel: 'private_dm',
    raw: data
  };
}

module.exports = {
  resolveFacebookChannelByPageId,
  extractFacebookWebhookComments,
  syncFacebookChannelComments,
  postFacebookCommentReply,
  replyToFacebookComment,
  sendFacebookPrivateReply
};
