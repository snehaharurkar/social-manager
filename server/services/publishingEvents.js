const { getContext } = require('./requestContext');
const { parseJsonField } = require('../db');

function buildPublishingEventPayload(channel, post, workspaceId, error = null) {
  const channelId = String(channel.id || '');
  const destinationMatch = channelId.match(/^tg_dest_(\d+)$/);
  const metadata = parseJsonField(channel.metadata, {});
  const payload = {
    workspaceId,
    postId: post.id,
    platform: String(channel.platform || post.platform || '').toUpperCase(),
    accountId: channelId || null,
    platformAccountId: channel.platform_id || null,
    destinationId: destinationMatch ? Number(destinationMatch[1]) : null,
    platformDestinationId: channel.platform === 'telegram' ? channel.platform_id || null : null,
    provider: metadata.provider || null,
    jobId: getContext().jobId || null,
    eventType: error ? 'post_failed' : 'post_published'
  };
  if (error) {
    payload.error = error.message;
    payload.outcomeUnknown = Boolean(error.outcomeUnknown);
    if (error.stage) payload.stage = error.stage;
    if (error.providerOperationId) payload.providerOperationId = error.providerOperationId;
  }
  return payload;
}

function getPublishingFailureStatus(error) {
  return error?.outcomeUnknown ? 'unknown' : 'failed';
}

function buildInstagramPublishMetadata(channel, result) {
  if (channel.platform !== 'instagram') return null;
  const channelMeta = parseJsonField(channel.metadata, {});
  return {
    instagram_publish: {
      provider: channelMeta.provider || 'meta',
      status: result.status || 'published',
      providerPostId: result.postId || result.id || null,
      providerOperationId: result.providerOperationId || null,
      mediaId: result.mediaId || null,
      connectionId: result.connectionId || channel.platform_id || null
    }
  };
}

function buildInstagramFailureMetadata(channel, error) {
  if (channel.platform !== 'instagram' || !error?.stage) return null;
  const channelMeta = parseJsonField(channel.metadata, {});
  return {
    instagram_publish: {
      provider: channelMeta.provider || 'meta',
      status: getPublishingFailureStatus(error),
      stage: error.stage,
      error: error.message,
      providerOperationId: error.providerOperationId || null
    }
  };
}

module.exports = {
  buildPublishingEventPayload,
  getPublishingFailureStatus,
  buildInstagramPublishMetadata,
  buildInstagramFailureMetadata
};
