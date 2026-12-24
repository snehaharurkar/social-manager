/**
 * Accurate Platform Comment & Private DM Capability Inspector.
 *
 * Ensures automation never claims private DM or public reply support unless
 * the connected platform and granted permissions genuinely support it.
 */

const { parseJsonField } = require('../../db');

function collectGrantedScopes(meta) {
  const scopes = new Set();
  const candidates = []
    .concat(Array.isArray(meta?.grantedScopes) ? meta.grantedScopes : [])
    .concat(Array.isArray(meta?.scopes) ? meta.scopes : [])
    .concat(
      typeof meta?.scope === 'string'
        ? meta.scope.split(/[\s,]+/).filter(Boolean)
        : []
    );

  for (const s of candidates) {
    scopes.add(String(s).trim().toLowerCase());
  }
  return scopes;
}

function getPlatformCommentCapabilities(channelRow) {
  if (!channelRow) {
    return {
      platform: 'unknown',
      provider: 'unknown',
      monitoring: false,
      publicReply: false,
      privateDm: false,
      monitoringReason: 'Connected channel not found.',
      publicReplyReason: 'Connected channel not found.',
      privateDmReason: 'Connected channel not found.'
    };
  }

  const platform = String(channelRow.platform || '').toLowerCase();
  const meta = parseJsonField(channelRow.metadata, {});
  const provider = String(meta.provider || platform).toLowerCase();
  const scopes = collectGrantedScopes(meta);
  const explicitCapabilities = meta.capabilities && typeof meta.capabilities === 'object' ? meta.capabilities : {};

  if (platform === 'youtube') {
    return {
      platform,
      provider: 'youtube',
      monitoring: true,
      publicReply: true,
      privateDm: false,
      monitoringReason: null,
      publicReplyReason: null,
      privateDmReason: 'YouTube Data API v3 only supports public comment replies; private DMs to commenters are unavailable.'
    };
  }

  if (platform === 'instagram') {
    if (provider === 'uplika') {
      return {
        platform,
        provider: 'uplika',
        monitoring: false,
        publicReply: false,
        privateDm: false,
        monitoringReason: 'Instagram comment polling and replies are unavailable on Uplika connections; connect via Meta Graph OAuth.',
        publicReplyReason: 'Instagram public comment reply is unavailable on Uplika connections.',
        privateDmReason: 'Instagram private DM from comments is unavailable on Uplika connections.'
      };
    }

    const hasCommentsScope =
      scopes.size === 0 ||
      scopes.has('instagram_manage_comments') ||
      explicitCapabilities.publicReply === true;
    const hasDmScope =
      scopes.has('instagram_manage_messages') ||
      explicitCapabilities.privateDm === true;

    return {
      platform,
      provider,
      monitoring: Boolean(hasCommentsScope),
      publicReply: Boolean(hasCommentsScope),
      privateDm: Boolean(hasDmScope),
      monitoringReason: hasCommentsScope ? null : 'Missing instagram_manage_comments permission on Instagram connection.',
      publicReplyReason: hasCommentsScope ? null : 'Missing instagram_manage_comments permission on Instagram connection.',
      privateDmReason: hasDmScope
        ? null
        : 'Private DM from Instagram comments requires the instagram_manage_messages permission.'
    };
  }

  if (platform === 'facebook') {
    if (provider === 'uplika') {
      const missing = Array.isArray(meta.replyMissing) ? meta.replyMissing : [];
      const allowed = missing.length === 0;
      const reason = allowed ? null : `Uplika is missing comment permission for this Page (${missing.join(', ')}). Reconnect the Page in Uplika.`;
      return {
        platform,
        provider: 'uplika',
        monitoring: allowed,
        publicReply: allowed,
        privateDm: false,
        monitoringReason: reason,
        publicReplyReason: reason,
        privateDmReason: 'Private DMs from comments are not available for Pages connected through Uplika; public replies are used.'
      };
    }

    const hasCommentsScope =
      scopes.size === 0 ||
      scopes.has('pages_read_engagement') ||
      scopes.has('pages_manage_engagement') ||
      explicitCapabilities.publicReply === true;
    const hasDmScope =
      scopes.has('pages_messaging') ||
      explicitCapabilities.privateDm === true;

    return {
      platform,
      provider,
      monitoring: Boolean(hasCommentsScope),
      publicReply: Boolean(hasCommentsScope),
      privateDm: Boolean(hasDmScope),
      monitoringReason: hasCommentsScope ? null : 'Missing pages_read_engagement permission on Facebook Page connection.',
      publicReplyReason: hasCommentsScope ? null : 'Missing Facebook Page comment reply permission.',
      privateDmReason: hasDmScope
        ? null
        : 'Private DM from Facebook comments requires the pages_messaging permission.'
    };
  }

  return {
    platform,
    provider,
    monitoring: false,
    publicReply: false,
    privateDm: false,
    monitoringReason: `Comment automation is not supported on ${platform}.`,
    publicReplyReason: `Public comment replies are not supported on ${platform}.`,
    privateDmReason: `Private DMs from comments are not supported on ${platform}.`
  };
}

module.exports = {
  getPlatformCommentCapabilities
};
