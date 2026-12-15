/**
 * Conversation Context Builder for SocialManager Comment Engagement Agent.
 *
 * Adapted from OpenSetter (`lib/ai-setter/voice-context.ts` - MIT License) and
 * Meta YouTube Comment MCP (`comment_bot.py` thread tracking - MIT License).
 */

const { query, queryOne, getSetting, parseJsonField } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');

const DEFAULT_COMMENT_AGENT_SETTINGS = {
  autonomy_mode: 'approval_required',
  confidence_threshold: 0.85,
  max_daily_replies: 50,
  reply_cooldown_seconds: 30,
  max_comment_age_hours: 72,
  allowed_intents: [
    'link_request',
    'pricing_enquiry',
    'product_enquiry',
    'course_enquiry',
    'curriculum_enquiry',
    'eligibility_enquiry',
    'enrolment_intent',
    'purchase_intent',
    'general_question',
    'positive_feedback'
  ],
  blocked_topics: ['refund', 'lawsuit', 'medical', 'bank_details', 'password', 'otp'],
  supported_languages: ['en', 'es', 'de', 'fr', 'hi', 'ta'],
  brand_voice: null,
  quiet_hours: { enabled: false, startHour: 22, endHour: 7, timezone: 'UTC' },
  emergency_paused: false,
  escalation_rules: {
    alwaysEscalateRefunds: true,
    alwaysEscalateComplaints: true,
    alwaysEscalateMissingKnowledge: true
  }
};

async function getChannelAgentSettings(workspaceId, channelId) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await queryOne(
    `SELECT * FROM comment_agent_settings WHERE workspace_id = $1 AND channel_id = $2`,
    [wsId, channelId]
  ).catch(() => null);

  if (!row) {
    return {
      ...DEFAULT_COMMENT_AGENT_SETTINGS,
      workspace_id: wsId,
      channel_id: channelId
    };
  }

  return {
    ...DEFAULT_COMMENT_AGENT_SETTINGS,
    ...row,
    confidence_threshold: Number(row.confidence_threshold ?? DEFAULT_COMMENT_AGENT_SETTINGS.confidence_threshold),
    max_daily_replies: Number(row.max_daily_replies ?? DEFAULT_COMMENT_AGENT_SETTINGS.max_daily_replies),
    reply_cooldown_seconds: Number(row.reply_cooldown_seconds ?? DEFAULT_COMMENT_AGENT_SETTINGS.reply_cooldown_seconds),
    max_comment_age_hours: Number(row.max_comment_age_hours ?? DEFAULT_COMMENT_AGENT_SETTINGS.max_comment_age_hours),
    last_sync_stats: parseJsonField(row.last_sync_stats, {}),
    allowed_intents: parseJsonField(row.allowed_intents, DEFAULT_COMMENT_AGENT_SETTINGS.allowed_intents),
    blocked_topics: parseJsonField(row.blocked_topics, DEFAULT_COMMENT_AGENT_SETTINGS.blocked_topics),
    supported_languages: parseJsonField(row.supported_languages, DEFAULT_COMMENT_AGENT_SETTINGS.supported_languages),
    quiet_hours: parseJsonField(row.quiet_hours, DEFAULT_COMMENT_AGENT_SETTINGS.quiet_hours),
    escalation_rules: parseJsonField(row.escalation_rules, DEFAULT_COMMENT_AGENT_SETTINGS.escalation_rules),
    emergency_paused: Boolean(row.emergency_paused)
  };
}

/**
 * Loads thread history, original post/video context, recent channel AI replies
 * (for anti-repetition variance checking), daily reply usage, and brand voice.
 */
async function buildCommentConversationContext({
  workspaceId,
  socialComment,
  channel
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const [
    settings,
    brandName,
    brandDesc,
    brandTone,
    escalationName,
    escalationEmail,
    escalationPhone,
    priorThreadComments,
    parentCommentRow,
    recentPublishedDrafts,
    dailyRepliesRow,
    participantCooldownRow,
    ownerReplyRow
  ] = await Promise.all([
    getChannelAgentSettings(wsId, channel.id),
    getSetting('BRAND_NAME', wsId),
    getSetting('BRAND_DESCRIPTION', wsId),
    getSetting('BRAND_TONE', wsId),
    getSetting('BRAND_ESCALATION_NAME', wsId),
    getSetting('BRAND_ESCALATION_EMAIL', wsId),
    getSetting('BRAND_ESCALATION_PHONE', wsId),
    socialComment.conversation_id
      ? query(
          `SELECT sc.id, sc.author_name, sc.author_username, sc.comment_text, sc.is_own_reply,
                  sc.commented_at, sc.created_at,
                  crd.final_text, crd.draft_text, crd.status AS draft_status
           FROM social_comments sc
           LEFT JOIN comment_reply_drafts crd ON crd.social_comment_id = sc.id AND crd.status = 'published'
           WHERE sc.workspace_id = $1 AND sc.conversation_id = $2 AND sc.id <> $3
           ORDER BY sc.created_at DESC
           LIMIT 8`,
          [wsId, socialComment.conversation_id, socialComment.id]
        ).catch(() => [])
      : Promise.resolve([]),
    socialComment.parent_comment_id
      ? queryOne(
          `SELECT id, platform_comment_id, author_name, comment_text, created_at
           FROM social_comments
           WHERE workspace_id = $1 AND platform_comment_id = $2
           LIMIT 1`,
          [wsId, socialComment.parent_comment_id]
        ).catch(() => null)
      : Promise.resolve(null),
    query(
      `SELECT COALESCE(final_text, draft_text) AS reply_text
       FROM comment_reply_drafts
       WHERE workspace_id = $1 AND channel_id = $2 AND status IN ('published', 'pending_approval', 'approved')
       ORDER BY created_at DESC
       LIMIT 12`,
      [wsId, channel.id]
    ).catch(() => []),
    queryOne(
      `SELECT COUNT(*)::int AS count
       FROM comment_reply_drafts
       WHERE workspace_id = $1 AND channel_id = $2
         AND status IN ('publishing', 'published')
         AND created_at >= DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
      [wsId, channel.id]
    ).catch(() => ({ count: 0 })),
    socialComment.author_username || socialComment.author_id
      ? queryOne(
          `SELECT MAX(crd.verified_at) AS last_replied_at
           FROM comment_reply_drafts crd
           JOIN social_comments sc ON sc.id = crd.social_comment_id
           WHERE crd.workspace_id = $1
             AND crd.channel_id = $2
             AND crd.status = 'published'
             AND (
               ($3 <> '' AND LOWER(sc.author_username) = LOWER($3))
               OR ($4 <> '' AND sc.author_id = $4)
             )`,
          [wsId, channel.id, socialComment.author_username || '', socialComment.author_id || '']
        ).catch(() => null)
      : Promise.resolve(null),
    // Has the account owner (manually, or a previous agent reply) already answered this comment?
    queryOne(
      `SELECT 1 AS found
       FROM social_comments
       WHERE workspace_id = $1 AND channel_id = $2 AND is_own_reply = TRUE
         AND parent_comment_id = $3
       LIMIT 1`,
      [wsId, channel.id, socialComment.platform_comment_id || '']
    ).catch(() => null)
  ]);

  const rawMeta = parseJsonField(socialComment.raw_metadata, {});
  const commentedAtMs = socialComment.commented_at ? new Date(socialComment.commented_at).getTime() : NaN;
  const commentAgeHours = Number.isFinite(commentedAtMs) ? Math.max(0, (Date.now() - commentedAtMs) / 3600000) : null;

  // Also enrich post caption from scheduled_posts if post_caption isn't yet present
  let postTitle = socialComment.post_title || '';
  let postCaption = socialComment.post_caption || '';
  if (!postCaption && socialComment.post_id) {
    const matchedPost = await queryOne(
      `SELECT title, content FROM scheduled_posts
       WHERE workspace_id = $1 AND channel_id = $2
         AND (published_url ILIKE $3 OR title ILIKE $4)
       ORDER BY id DESC LIMIT 1`,
      [wsId, channel.id, `%${socialComment.post_id}%`, `%${postTitle || socialComment.post_id}%`]
    ).catch(() => null);
    if (matchedPost) {
      if (!postTitle && matchedPost.title) postTitle = matchedPost.title;
      if (!postCaption && matchedPost.content) postCaption = matchedPost.content;
    }
  }

  return {
    workspaceId: wsId,
    settings,
    account: {
      id: channel.id,
      platform: channel.platform,
      displayName: channel.display_name || channel.username || channel.id,
      username: channel.username || ''
    },
    brand: {
      name: brandName || 'SocialManager Business',
      description: brandDesc || '',
      voice: settings.brand_voice || brandTone || 'friendly, helpful, concise, professional',
      escalationContact: {
        name: escalationName || 'Support Team',
        email: escalationEmail || '',
        phone: escalationPhone || ''
      }
    },
    postContext: {
      postId: socialComment.post_id || '',
      postTitle,
      postCaption
    },
    parentComment: parentCommentRow,
    conversationHistory: priorThreadComments.reverse().map((r) => ({
      author: r.author_username || r.author_name,
      commentText: r.comment_text,
      ourReply: r.final_text || r.draft_text || null,
      at: r.commented_at || r.created_at
    })),
    recentAiReplies: recentPublishedDrafts.map((r) => r.reply_text).filter(Boolean),
    dailyRepliesSent: Number(dailyRepliesRow?.count || 0),
    lastRepliedToUserAt: participantCooldownRow?.last_replied_at || null,
    commentAgeHours,
    ownerAlreadyReplied: Boolean(ownerReplyRow?.found) || rawMeta.ownerReplied === true
  };
}

module.exports = {
  DEFAULT_COMMENT_AGENT_SETTINGS,
  getChannelAgentSettings,
  buildCommentConversationContext
};
