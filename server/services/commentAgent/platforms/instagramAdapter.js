/**
 * Instagram Comment Adapter for SocialManager Comment Engagement Agent (Stage A).
 *
 * Reuses existing `server/services/instagram.js` (`getInstagramMedia`, `getInstagramComments`, `replyToInstagramComment`)
 * and adapts patterns from MIT `openreply/lib/instagram/read-content.ts` and
 * MIT `meta-youtube-comment-mcp/comment_bot.py` (`fetch_ig`).
 */

const { query, queryOne, parseJsonField, decryptChannelRow } = require('../../../db');
const { getCurrentWorkspaceId } = require('../../requestContext');
const { getInstagramMedia, getInstagramComments, replyToInstagramComment } = require('../../instagram');

/**
 * Resolves the owning Instagram channel across workspaces by Meta account/page ID.
 */
async function resolveInstagramChannelByAccountId(accountId) {
  if (!accountId) return null;
  const cleanId = String(accountId).trim();
  const row = await queryOne(
    `SELECT * FROM channels
     WHERE platform = 'instagram'
       AND status = 'active'
       AND (
         platform_id = $1
         OR metadata->>'igUserId' = $1
         OR metadata->>'pageId' = $1
       )
     ORDER BY updated_at DESC NULLS LAST, created_at DESC
     LIMIT 1`,
    [cleanId]
  );
  return row ? decryptChannelRow(row) : null;
}

/**
 * Extracts normalized comment objects from Meta Instagram Webhook `entry[].changes[]` payloads.
 */
function extractInstagramWebhookComments(payload) {
  const out = [];
  for (const entry of payload?.entry || []) {
    const accountId = entry?.id ? String(entry.id) : null;
    for (const change of entry?.changes || []) {
      const field = String(change?.field || '').toLowerCase();
      if (field !== 'comments' && field !== 'live_comments') continue;
      const val = change?.value || {};
      const commentId = val.id || val.comment_id;
      const text = val.text;
      if (!commentId || typeof text !== 'string') continue;

      const media = val.media || {};
      const from = val.from || {};
      out.push({
        accountId,
        platform: 'instagram',
        platformCommentId: String(commentId),
        parentCommentId: val.parent_id ? String(val.parent_id) : null,
        rootCommentId: val.parent_id ? String(val.parent_id) : String(commentId),
        postId: String(media.id || val.media_id || ''),
        postTitle: media.media_product_type ? `Instagram ${media.media_product_type}` : 'Instagram Post',
        postCaption: media.caption || val.media_caption || '',
        authorId: from.id ? String(from.id) : null,
        authorUsername: from.username ? String(from.username).replace(/^@/, '') : null,
        authorName: from.name || (from.username ? `@${from.username}` : 'Instagram User'),
        commentText: String(text),
        commentedAt: val.timestamp
          ? new Date(val.timestamp).toISOString()
          : entry.time
          ? new Date(Number(entry.time) * 1000).toISOString()
          : new Date().toISOString(),
        rawMetadata: { source: 'instagram_webhook', field, value: val }
      });
    }
  }
  return out;
}

/**
 * Fetches recent comments across recent media items on an active Instagram channel.
 */
async function syncInstagramChannelComments({ workspaceId, channel, limitMedia = 5 }) {
  const wsId = getCurrentWorkspaceId(workspaceId || channel.workspace_id);
  const decrypted = decryptChannelRow(channel);
  const meta = parseJsonField(decrypted.metadata, {});
  if (String(meta.provider || '').toLowerCase() === 'uplika') {
    const error = new Error(
      'Instagram comment sync is unavailable for Uplika connections because no Uplika comment retrieval adapter is configured.'
    );
    error.name = 'UnsupportedCommentSyncProviderError';
    error.code = 'UNSUPPORTED_COMMENT_SYNC_PROVIDER';
    error.stage = 'provider_selection';
    error.statusCode = 501;
    throw error;
  }

  const igUserId = meta.igUserId || decrypted.platform_id;
  if (!decrypted.access_token || !igUserId) {
    throw new Error('Instagram channel is missing access token or IG User ID.');
  }

  const mediaItems = await getInstagramMedia(decrypted.access_token, igUserId);
  const normalized = [];

  for (const media of (mediaItems || []).slice(0, limitMedia)) {
    const comments = await getInstagramComments(decrypted.access_token, media.id);
    for (const c of comments || []) {
      const cid = c.commentId || c.id;
      if (!cid || !c.text) continue;
      const fromUser = c.from?.username || c.username || (c.authorName && c.authorName !== 'User' ? c.authorName : null);
      normalized.push({
        accountId: String(igUserId),
        platform: 'instagram',
        platformCommentId: String(cid),
        parentCommentId: null,
        rootCommentId: String(cid),
        postId: String(media.id),
        postTitle: media.media_type ? `Instagram ${media.media_type}` : 'Instagram Post',
        postCaption: media.caption || '',
        authorId: c.authorId || c.from?.id ? String(c.authorId || c.from.id) : null,
        authorUsername: fromUser ? String(fromUser).replace(/^@/, '') : null,
        authorName: fromUser ? `@${String(fromUser).replace(/^@/, '')}` : (c.authorName || 'Instagram User'),
        commentText: String(c.text || ''),
        commentedAt: (c.publishedAt || c.timestamp) ? new Date(c.publishedAt || c.timestamp).toISOString() : new Date().toISOString(),
        rawMetadata: { source: 'instagram_poll', mediaId: media.id, permalink: media.permalink || null }
      });

      // Also include top-level replies inside thread if raw replies data present
      for (const reply of c.replies?.data || []) {
        const repId = reply.id || reply.commentId;
        if (!repId || !reply.text) continue;
        const repUser = reply.from?.username || reply.username || null;
        normalized.push({
          accountId: String(igUserId),
          platform: 'instagram',
          platformCommentId: String(repId),
          parentCommentId: String(cid),
          rootCommentId: String(cid),
          postId: String(media.id),
          postTitle: media.media_type ? `Instagram ${media.media_type}` : 'Instagram Post',
          postCaption: media.caption || '',
          authorId: reply.from?.id ? String(reply.from.id) : null,
          authorUsername: repUser ? String(repUser).replace(/^@/, '') : null,
          authorName: repUser ? `@${repUser}` : 'Instagram User',
          commentText: String(reply.text || ''),
          commentedAt: reply.timestamp ? new Date(reply.timestamp).toISOString() : new Date().toISOString(),
          rawMetadata: { source: 'instagram_poll_reply', mediaId: media.id, parentId: cid }
        });
      }
    }
  }

  return normalized;
}

/**
 * Posts an Instagram public comment reply using the existing official Meta Graph API helper.
 */
async function postInstagramCommentReply({ accessToken, platformCommentId, replyText }) {
  const data = await replyToInstagramComment(accessToken, platformCommentId, replyText);
  return {
    replyId: data?.id ? String(data.id) : null,
    platform: 'instagram',
    replied: Boolean(data?.id),
    raw: data
  };
}

/**
 * Sends a Private Reply DM to an Instagram commenter via official Meta Graph API
 * (`POST /{igUserId}/messages` with `recipient: { comment_id }`).
 * Requires `instagram_manage_messages` permission and active messaging window.
 */
async function sendInstagramPrivateReply({ accessToken, igUserId, platformCommentId, replyText }) {
  if (!accessToken || !igUserId) {
    throw Object.assign(new Error('Instagram channel is missing access token or IG User ID for private reply.'), {
      statusCode: 400
    });
  }
  const url = `https://graph.facebook.com/v21.0/${encodeURIComponent(igUserId)}/messages?access_token=${encodeURIComponent(accessToken)}`;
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
      new Error(data?.error?.message || `Instagram private DM failed (${res.status})`),
      { statusCode: res.status || 400 }
    );
  }
  return {
    replyId: data?.message_id || data?.recipient_id ? String(data.message_id || data.recipient_id) : null,
    platform: 'instagram',
    replied: Boolean(data?.message_id || data?.recipient_id),
    deliveryChannel: 'private_dm',
    raw: data
  };
}

module.exports = {
  resolveInstagramChannelByAccountId,
  extractInstagramWebhookComments,
  syncInstagramChannelComments,
  postInstagramCommentReply,
  sendInstagramPrivateReply
};
