const { query, queryOne, execute } = require('../config/postgres');
const { parseJsonField, logActivity, decryptChannelRow } = require('../db');
const { QUEUES, enqueueJob } = require('../jobs/boss');
const { resolvePublishingTarget } = require('./targetResolver');
const { replyToYouTubeComment } = require('./youtube');
const { replyToInstagramComment } = require('./instagram');
const { resolveWhatsAppAccount } = require('./whatsappAccounts');
const { sendRichWhatsAppMessage, isWithinCustomerServiceWindow, renderWhatsAppTemplate, formatPhoneNumber } = require('./whatsapp');
const { suggestReplyForConversation } = require('./whatsappAi');
const { syncTemplatesFromMeta } = require('./whatsappCampaigns');
const { sendEmailMessage, resolveEmailAccount } = require('./emailService');
const { generateOrTransformEmail } = require('./emailAi');
const { upsertEmailContact } = require('./emailContacts');
const { prepareCampaignRecipients, runCampaignDispatch } = require('./emailCampaigns');
const { sendRichTelegramMessage, resolveBotChannelRow } = require('./telegram');
const providerManager = require('./calling/providerManager');
const { isNumberSuppressed } = require('./vapi');
const { updateWorkspaceAiBudget } = require('./ai');
const {
  z,
  nonEmptyId,
  optionalLimit,
  schemaToJsonSchema
} = require('./toolSchemas');
const { isActorAuthorizedForTool } = require('./toolPolicy');

function registerToolDef(def) {
  return {
    ...def,
    inputJsonSchema: schemaToJsonSchema(def.inputSchema),
    outputJsonSchema: schemaToJsonSchema(def.outputSchema)
  };
}

function resolvePublishSinglePost() {
  const postsRouter = require('../routes/posts');
  return postsRouter.publishSinglePost;
}

function resolveCampaignRunner() {
  return require('./campaignRunner');
}

const RAW_TOOLS = [
  // ========================================================================
  // 1. SOCIAL MEDIA
  // ========================================================================
  {
    id: 'social.channels.list',
    name: 'List Social Media Channels',
    category: 'social',
    description: 'Lists connected YouTube, Instagram, Facebook, and Telegram channels in the active workspace without exposing OAuth tokens.',
    riskLevel: 'READ',
    requiredPermissions: ['read:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['all', 'youtube', 'instagram', 'facebook', 'telegram']).optional().default('all'),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      channels: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = `SELECT id, platform, platform_id, display_name, custom_label, username, avatar_url, status, created_at
                 FROM channels WHERE workspace_id = $1`;
      if (input.platform && input.platform !== 'all') {
        params.push(input.platform);
        sql += ` AND platform = $${params.length}`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY created_at DESC LIMIT $${params.length}`;
      const rows = await query(sql, params);
      return { channels: rows, total: rows.length };
    }
  },
  {
    id: 'social.posts.list',
    name: 'List Scheduled & Published Posts',
    category: 'social',
    description: 'Retrieves post performance, publishing statuses, scheduled timestamps, and errors in the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['all', 'youtube', 'instagram', 'facebook', 'telegram']).optional().default('all'),
      status: z.enum(['all', 'draft', 'pending', 'publishing', 'published', 'failed']).optional().default('all'),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      posts: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = `SELECT id, platform, channel_id, title, content, media_type, scheduled_at, status, published_at, published_url, error_message, is_draft, created_at
                 FROM scheduled_posts WHERE workspace_id = $1`;
      if (input.platform !== 'all') {
        params.push(input.platform);
        sql += ` AND platform = $${params.length}`;
      }
      if (input.status !== 'all') {
        params.push(input.status);
        sql += ` AND status = $${params.length}`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY scheduled_at DESC LIMIT $${params.length}`;
      const posts = await query(sql, params);
      return { posts, total: posts.length };
    }
  },
  {
    id: 'social.posts.create_draft',
    name: 'Create Social Post Draft',
    category: 'social',
    description: 'Creates a workspace post draft without publishing or scheduling external delivery.',
    riskLevel: 'DRAFT',
    requiredPermissions: ['write:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      channelId: z.string().trim().min(1).max(160),
      title: z.string().trim().max(200).optional(),
      content: z.string().trim().min(1).max(5000),
      mediaUrl: z.string().trim().max(1000).optional(),
      hashtags: z.string().trim().max(1000).optional(),
      linkUrl: z.string().trim().max(1000).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      postId: z.number().int().nullable(),
      platform: z.string(),
      channelId: z.string(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      const target = await resolvePublishingTarget(input.channelId, ctx.workspaceId);
      if (!target) throw new Error(`Target channel "${input.channelId}" not found in workspace.`);
      if (ctx.dryRun) {
        return { dryRun: true, postId: null, platform: target.platform, channelId: target.id, status: 'draft_simulated' };
      }
      const inserted = await queryOne(
        `INSERT INTO scheduled_posts (
          workspace_id, platform, channel_id, title, content, media_url, hashtags, link_url, scheduled_at, status, is_draft
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,NOW(),'draft',1)
        RETURNING id, platform, channel_id, status`,
        [
          ctx.workspaceId,
          target.platform,
          target.id,
          input.title || null,
          input.content,
          input.mediaUrl || null,
          input.hashtags || null,
          input.linkUrl || null
        ]
      );
      return { postId: Number(inserted.id), platform: inserted.platform, channelId: inserted.channel_id, status: inserted.status };
    }
  },
  {
    id: 'social.posts.schedule',
    name: 'Schedule Social Post',
    category: 'social',
    description: 'Schedules an existing draft or creates a scheduled post in pg-boss queue.',
    riskLevel: 'INTERNAL_MUTATION',
    requiredPermissions: ['write:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 15000,
    inputSchema: z.object({
      postId: z.number().int().positive().optional(),
      channelId: z.string().trim().min(1).max(160).optional(),
      title: z.string().trim().max(200).optional(),
      content: z.string().trim().max(5000).optional(),
      mediaUrl: z.string().trim().max(1000).optional(),
      scheduledAt: z.string().trim().min(10).max(64)
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      postId: z.number().int().nullable(),
      scheduledAt: z.string(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      const ts = new Date(input.scheduledAt);
      if (Number.isNaN(ts.getTime())) throw new Error('Invalid scheduledAt ISO timestamp.');

      if (input.postId) {
        const existing = await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [input.postId, ctx.workspaceId]);
        if (!existing) throw new Error(`Post #${input.postId} not found in workspace.`);
        if (ctx.dryRun) {
          return { dryRun: true, postId: existing.id, scheduledAt: ts.toISOString(), status: 'pending_simulated' };
        }
        await execute(
          "UPDATE scheduled_posts SET scheduled_at = $1, status = 'pending', is_draft = 0 WHERE id = $2 AND workspace_id = $3",
          [ts.toISOString(), existing.id, ctx.workspaceId]
        );
        await enqueueJob(QUEUES.SOCIAL_PUBLISH, { postId: existing.id, workspaceId: ctx.workspaceId }, {
          singletonKey: `social_post_${existing.id}`,
          startAfter: ts
        }).catch(() => {});
        return { postId: Number(existing.id), scheduledAt: ts.toISOString(), status: 'pending' };
      }

      if (!input.channelId || (!input.content && !input.mediaUrl)) {
        throw new Error('Provide either postId or (channelId + content/mediaUrl).');
      }
      const target = await resolvePublishingTarget(input.channelId, ctx.workspaceId);
      if (!target) throw new Error(`Channel "${input.channelId}" not found.`);
      if (ctx.dryRun) {
        return { dryRun: true, postId: null, scheduledAt: ts.toISOString(), status: 'pending_simulated' };
      }
      const row = await queryOne(
        `INSERT INTO scheduled_posts (workspace_id, platform, channel_id, title, content, media_url, scheduled_at, status, is_draft)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'pending',0)
         RETURNING id`,
        [ctx.workspaceId, target.platform, target.id, input.title || null, input.content || '', input.mediaUrl || null, ts.toISOString()]
      );
      await enqueueJob(QUEUES.SOCIAL_PUBLISH, { postId: row.id, workspaceId: ctx.workspaceId }, {
        singletonKey: `social_post_${row.id}`,
        startAfter: ts
      }).catch(() => {});
      return { postId: Number(row.id), scheduledAt: ts.toISOString(), status: 'pending' };
    }
  },
  {
    id: 'social.posts.publish',
    name: 'Publish Approved Social Post',
    category: 'social',
    description: 'Publishes an approved workspace post immediately to YouTube, Instagram, Facebook, or Telegram.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 30000,
    inputSchema: z.object({
      postId: z.number().int().positive()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      postId: z.number().int(),
      platform: z.string(),
      publishedUrl: z.string().nullable(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      const post = await queryOne('SELECT * FROM scheduled_posts WHERE id = $1 AND workspace_id = $2', [input.postId, ctx.workspaceId]);
      if (!post) throw new Error(`Post #${input.postId} not found in workspace.`);
      const channel = await resolvePublishingTarget(post.channel_id, ctx.workspaceId);
      if (!channel) throw new Error(`Target channel "${post.channel_id}" not found.`);
      if (ctx.dryRun) {
        return { dryRun: true, postId: Number(post.id), platform: channel.platform, publishedUrl: null, status: 'dry_run_validated' };
      }
      const publishSinglePost = resolvePublishSinglePost();
      const res = await publishSinglePost(post, channel);
      return { postId: Number(post.id), platform: channel.platform, publishedUrl: res.publishedUrl || null, status: 'published' };
    }
  },
  {
    id: 'social.comments.list',
    name: 'Retrieve Social Comments',
    category: 'social',
    description: 'Retrieves workspace YouTube and Instagram comments filterable by platform and reply status.',
    riskLevel: 'READ',
    requiredPermissions: ['read:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['all', 'youtube', 'instagram', 'facebook']).optional().default('all'),
      filter: z.enum(['all', 'unreplied', 'replied']).optional().default('all'),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      comments: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = 'SELECT id, platform, channel_id, post_title, author_name, text, replied, reply_text, published_at FROM comments WHERE workspace_id = $1';
      if (input.platform !== 'all') {
        params.push(input.platform);
        sql += ` AND platform = $${params.length}`;
      }
      if (input.filter === 'unreplied') sql += ' AND replied = 0';
      else if (input.filter === 'replied') sql += ' AND replied = 1';
      params.push(input.limit || 50);
      sql += ` ORDER BY published_at DESC NULLS LAST LIMIT $${params.length}`;
      const comments = await query(sql, params);
      return { comments, total: comments.length };
    }
  },
  {
    id: 'social.comments.reply',
    name: 'Reply to Social Comment',
    category: 'social',
    description: 'Posts a public reply to an authorized YouTube, Instagram, or Facebook comment via official platform API.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      commentId: z.string().trim().min(1).max(160),
      replyText: z.string().trim().min(1).max(2000)
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      commentId: z.string(),
      platform: z.string(),
      replied: z.boolean(),
      replyId: z.string().nullable().optional()
    }),
    execute: async (input, ctx) => {
      let comment = await queryOne('SELECT * FROM comments WHERE id = $1 AND workspace_id = $2', [input.commentId, ctx.workspaceId]);
      let platformCommentId = comment?.id || null;
      let channelId = comment?.channel_id || null;

      if (!comment) {
        const sc = await queryOne(
          'SELECT * FROM social_comments WHERE (platform_comment_id = $1 OR id::text = $1) AND workspace_id = $2 LIMIT 1',
          [input.commentId, ctx.workspaceId]
        );
        if (sc) {
          platformCommentId = sc.platform_comment_id;
          channelId = sc.channel_id;
          comment = sc;
        }
      }

      if (!comment) throw new Error(`Comment "${input.commentId}" not found in workspace.`);
      const rawChannel = await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [channelId, ctx.workspaceId]);
      const channel = decryptChannelRow(rawChannel);
      if (!channel) throw new Error('Connected channel not found.');
      if (!['youtube', 'instagram', 'facebook'].includes(channel.platform)) {
        throw new Error(`Unsupported comment reply platform: ${channel.platform}`);
      }
      if (ctx.dryRun) {
        return { dryRun: true, commentId: platformCommentId, platform: channel.platform, replied: false, replyId: null };
      }

      let replyId = null;
      if (channel.platform === 'youtube') {
        // YouTube only accepts replies under a TOP-LEVEL comment: for a reply-to-a-reply, answer in
        // the same thread (root comment), which is how YouTube Studio replies as well.
        const threadRow = comment.root_comment_id !== undefined
          ? comment
          : await queryOne(
              'SELECT parent_comment_id, root_comment_id FROM social_comments WHERE platform_comment_id = $1 AND workspace_id = $2 LIMIT 1',
              [platformCommentId, ctx.workspaceId]
            );
        const ytParentId = threadRow?.root_comment_id && threadRow?.parent_comment_id
          ? String(threadRow.root_comment_id)
          : platformCommentId;
        const { getValidYouTubeAccessToken } = require('./commentAgent/platforms/youtubeAdapter');
        let ytToken = await getValidYouTubeAccessToken(rawChannel);
        let ytRes;
        try {
          ytRes = await replyToYouTubeComment(ytToken, ytParentId, input.replyText);
        } catch (err) {
          // 401 = access token expired/revoked; nothing was published, so refresh once and retry.
          if (Number(err.statusCode) !== 401) throw err;
          ytToken = await getValidYouTubeAccessToken(rawChannel, { force: true });
          ytRes = await replyToYouTubeComment(ytToken, ytParentId, input.replyText);
        }
        replyId = ytRes?.replyId ? String(ytRes.replyId) : null;
      } else if (channel.platform === 'instagram') {
        const { postInstagramCommentReply } = require('./commentAgent/platforms/instagramAdapter');
        const igRes = await postInstagramCommentReply({
          accessToken: channel.access_token,
          platformCommentId,
          replyText: input.replyText
        });
        replyId = igRes?.replyId || null;
      } else if (channel.platform === 'facebook') {
        const { replyToFacebookComment } = require('./commentAgent/platforms/facebookAdapter');
        const fbRes = await replyToFacebookComment({
          channel,
          postId: comment.post_id || comment.video_or_post_id,
          platformCommentId,
          replyText: input.replyText
        });
        replyId = fbRes?.replyId || null;
        if (!replyId) {
          throw Object.assign(new Error('Facebook has not confirmed the reply yet. Check the post before replying again.'), {
            statusCode: 502,
            code: 'DELIVERY_UNCONFIRMED'
          });
        }
      }

      await execute('UPDATE comments SET replied = 1, reply_text = $1 WHERE id = $2 AND workspace_id = $3', [
        input.replyText,
        platformCommentId,
        ctx.workspaceId
      ]);
      await logActivity(channel.platform, 'tool_comment_reply', 'success', `Replied to comment ${platformCommentId}`, ctx.workspaceId);
      return { commentId: platformCommentId, platform: channel.platform, replied: true, replyId };
    }
  },
  {
    id: 'social.comments.private_dm',
    name: 'Send Private DM to Commenter',
    category: 'social',
    description: 'Sends a one-time Private Reply DM to an authorized Instagram or Facebook commenter when DM permissions are granted.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      commentId: z.string().trim().min(1).max(160),
      replyText: z.string().trim().min(1).max(2000)
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      commentId: z.string(),
      platform: z.string(),
      replied: z.boolean(),
      replyId: z.string().nullable().optional(),
      deliveryChannel: z.string().optional()
    }),
    execute: async (input, ctx) => {
      const { getPlatformCommentCapabilities } = require('./commentAgent/platformCapabilities');
      let comment = await queryOne(
        'SELECT * FROM social_comments WHERE (platform_comment_id = $1 OR id::text = $1) AND workspace_id = $2 LIMIT 1',
        [input.commentId, ctx.workspaceId]
      );
      if (!comment) {
        comment = await queryOne('SELECT * FROM comments WHERE id = $1 AND workspace_id = $2', [input.commentId, ctx.workspaceId]);
      }
      if (!comment) throw new Error(`Comment "${input.commentId}" not found in workspace.`);

      const platformCommentId = comment.platform_comment_id || comment.id;
      const rawChannel = await queryOne('SELECT * FROM channels WHERE id = $1 AND workspace_id = $2', [comment.channel_id, ctx.workspaceId]);
      const channel = decryptChannelRow(rawChannel);
      if (!channel) throw new Error('Connected channel not found.');

      const caps = getPlatformCommentCapabilities(channel);
      if (!caps.privateDm) {
        throw Object.assign(
          new Error(caps.privateDmReason || `Private DM is not supported for ${channel.platform}.`),
          { statusCode: 400, code: 'PRIVATE_DM_UNSUPPORTED' }
        );
      }
      if (ctx.dryRun) {
        return { dryRun: true, commentId: platformCommentId, platform: channel.platform, replied: false, replyId: null, deliveryChannel: 'private_dm' };
      }

      const meta = parseJsonField(channel.metadata, {});
      let replyId = null;
      if (channel.platform === 'instagram') {
        const { sendInstagramPrivateReply } = require('./commentAgent/platforms/instagramAdapter');
        const igUserId = meta.igUserId || channel.platform_id;
        const igRes = await sendInstagramPrivateReply({
          accessToken: channel.access_token,
          igUserId,
          platformCommentId,
          replyText: input.replyText
        });
        replyId = igRes?.replyId || null;
      } else if (channel.platform === 'facebook') {
        const { sendFacebookPrivateReply } = require('./commentAgent/platforms/facebookAdapter');
        const pageId = meta.pageId || channel.platform_id;
        const fbRes = await sendFacebookPrivateReply({
          accessToken: channel.access_token,
          pageId,
          platformCommentId,
          replyText: input.replyText
        });
        replyId = fbRes?.replyId || null;
      }

      await execute('UPDATE comments SET replied = 1, reply_text = $1 WHERE id = $2 AND workspace_id = $3', [
        input.replyText,
        platformCommentId,
        ctx.workspaceId
      ]).catch(() => {});
      await logActivity(channel.platform, 'tool_comment_private_dm', 'success', `Sent private DM for comment ${platformCommentId}`, ctx.workspaceId);
      return { commentId: platformCommentId, platform: channel.platform, replied: Boolean(replyId), replyId, deliveryChannel: 'private_dm' };
    }
  },

  // ========================================================================
  // 2. WHATSAPP
  // ========================================================================
  {
    id: 'whatsapp.conversations.list',
    name: 'List WhatsApp Conversations',
    category: 'whatsapp',
    description: 'Retrieves recent WhatsApp messages and conversation summaries in the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      accountId: z.string().trim().optional(),
      phoneNumber: z.string().trim().optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      messages: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = `SELECT id, account_id, phone_number, direction, sender_name, message_text, status, message_type, ai_generated, created_at
                 FROM whatsapp_messages WHERE workspace_id = $1`;
      if (input.accountId) {
        params.push(input.accountId);
        sql += ` AND account_id = $${params.length}`;
      }
      if (input.phoneNumber) {
        params.push(formatPhoneNumber(input.phoneNumber));
        sql += ` AND phone_number = $${params.length}`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY created_at DESC LIMIT $${params.length}`;
      const messages = await query(sql, params);
      return { messages, total: messages.length };
    }
  },
  {
    id: 'whatsapp.contacts.get',
    name: 'Get WhatsApp Contact Details',
    category: 'whatsapp',
    description: 'Retrieves WhatsApp contact metadata, opt-in status, and 24-hour customer service window eligibility.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      phoneNumber: z.string().trim().min(5).max(32),
      accountId: z.string().trim().optional()
    }).strict(),
    outputSchema: z.object({
      found: z.boolean(),
      contact: z.any().nullable(),
      within24hWindow: z.boolean()
    }),
    execute: async (input, ctx) => {
      const cleanPhone = formatPhoneNumber(input.phoneNumber);
      const params = [ctx.workspaceId, cleanPhone];
      let sql = 'SELECT id, account_id, phone_number, name, email, status, lead_quality, lead_score, tags, opt_in_status, last_inbound_at, updated_at FROM whatsapp_contacts WHERE workspace_id = $1 AND phone_number = $2';
      if (input.accountId) {
        params.push(input.accountId);
        sql += ` AND account_id = $${params.length}`;
      }
      sql += ' LIMIT 1';
      const contact = await queryOne(sql, params);
      return {
        found: Boolean(contact),
        contact: contact || null,
        within24hWindow: isWithinCustomerServiceWindow(contact)
      };
    }
  },
  {
    id: 'whatsapp.messages.draft',
    name: 'Draft WhatsApp Message',
    category: 'whatsapp',
    description: 'Prepares and validates a WhatsApp draft reply or template preview without dispatching.',
    riskLevel: 'DRAFT',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      phoneNumber: z.string().trim().min(5).max(32),
      accountId: z.string().trim().optional(),
      text: z.string().trim().max(4096).optional(),
      useAi: z.boolean().optional().default(false)
    }).strict(),
    outputSchema: z.object({
      draftText: z.string(),
      suggestions: z.array(z.any()),
      within24hWindow: z.boolean(),
      requiresTemplate: z.boolean()
    }),
    execute: async (input, ctx) => {
      const cleanPhone = formatPhoneNumber(input.phoneNumber);
      const account = await resolveWhatsAppAccount(input.accountId || null, null, ctx.workspaceId);
      const contact = await queryOne(
        'SELECT * FROM whatsapp_contacts WHERE workspace_id = $1 AND phone_number = $2 LIMIT 1',
        [ctx.workspaceId, cleanPhone]
      );
      const withinWindow = isWithinCustomerServiceWindow(contact);

      if (input.useAi && account) {
        const history = await query(
          'SELECT direction, message_text FROM whatsapp_messages WHERE workspace_id = $1 AND phone_number = $2 ORDER BY created_at DESC LIMIT 12',
          [ctx.workspaceId, cleanPhone]
        );
        const aiOut = await suggestReplyForConversation({
          account,
          contact,
          conversationHistory: history.reverse(),
          workspaceId: ctx.workspaceId
        });
        const firstText = aiOut.suggestions?.[0]?.text || '';
        return {
          draftText: firstText,
          suggestions: aiOut.suggestions || [],
          within24hWindow: withinWindow,
          requiresTemplate: !withinWindow
        };
      }

      const rendered = renderWhatsAppTemplate(input.text || 'Hello {{name}}!', {
        name: contact?.name,
        phone: cleanPhone,
        email: contact?.email
      });
      return {
        draftText: rendered,
        suggestions: [{ label: 'Draft', text: rendered }],
        within24hWindow: withinWindow,
        requiresTemplate: !withinWindow
      };
    }
  },
  {
    id: 'whatsapp.messages.send',
    name: 'Send Approved WhatsApp Message',
    category: 'whatsapp',
    description: 'Sends an approved WhatsApp message through the configured WhatsApp Cloud API or Baileys session.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 25000,
    inputSchema: z.object({
      accountId: z.string().trim().optional(),
      toPhone: z.string().trim().min(5).max(32),
      messageType: z.enum(['text', 'template', 'image', 'document', 'video']).optional().default('text'),
      content: z.string().trim().max(4096).optional(),
      mediaUrl: z.string().trim().max(1000).optional(),
      templateName: z.string().trim().max(120).optional(),
      templateLanguage: z.string().trim().max(24).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      toPhone: z.string(),
      status: z.string(),
      externalMessageId: z.string().nullable().optional()
    }),
    execute: async (input, ctx) => {
      const cleanPhone = formatPhoneNumber(input.toPhone);
      const acct = await resolveWhatsAppAccount(input.accountId || null, null, ctx.workspaceId);
      if (!acct) throw new Error('No connected WhatsApp Business account found in workspace.');
      if (ctx.dryRun) {
        return { dryRun: true, toPhone: cleanPhone, status: 'dry_run_validated', externalMessageId: null };
      }
      const res = await sendRichWhatsAppMessage({
        accountId: acct.id,
        toPhone: cleanPhone,
        messageType: input.messageType,
        content: input.content || '',
        mediaUrl: input.mediaUrl || null,
        template: input.templateName ? { name: input.templateName, language: input.templateLanguage || 'en_US' } : null,
        enforce24hWindow: true,
        workspaceId: ctx.workspaceId
      });
      return {
        toPhone: cleanPhone,
        status: res?.status || 'sent',
        externalMessageId: res?.externalMessageId || null
      };
    }
  },
  {
    id: 'whatsapp.templates.list',
    name: 'List WhatsApp Templates',
    category: 'whatsapp',
    description: 'Lists WhatsApp message templates saved or synced in the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      accountId: z.string().trim().optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      templates: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = 'SELECT id, account_id, name, category, language, status, body_text, updated_at FROM whatsapp_templates WHERE workspace_id = $1';
      if (input.accountId) {
        params.push(input.accountId);
        sql += ` AND account_id = $${params.length}`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY updated_at DESC LIMIT $${params.length}`;
      const templates = await query(sql, params);
      return { templates, total: templates.length };
    }
  },
  {
    id: 'whatsapp.templates.sync',
    name: 'Sync WhatsApp Templates from Meta',
    category: 'whatsapp',
    description: 'Synchronizes approved WhatsApp templates from Meta WABA API into the workspace database.',
    riskLevel: 'INTERNAL_MUTATION',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      accountId: z.string().trim().min(1)
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      syncedCount: z.number().int()
    }),
    execute: async (input, ctx) => {
      const acct = await resolveWhatsAppAccount(input.accountId, null, ctx.workspaceId);
      if (!acct) throw new Error(`WhatsApp account "${input.accountId}" not found.`);
      if (ctx.dryRun) return { dryRun: true, syncedCount: 0 };
      const out = await syncTemplatesFromMeta(acct.id, ctx.workspaceId);
      return { syncedCount: Number(out?.syncedCount || 0) };
    }
  },
  {
    id: 'whatsapp.campaigns.status',
    name: 'Get WhatsApp Campaign Status',
    category: 'whatsapp',
    description: 'Retrieves WhatsApp broadcast campaigns and delivery statistics in the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      campaigns: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const campaigns = await query(
        `SELECT id, account_id, name, status, message_type, total_recipients, sent_count, delivered_count, read_count, failed_count, scheduled_at, created_at
         FROM whatsapp_campaigns WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [ctx.workspaceId, input.limit || 50]
      );
      return { campaigns, total: campaigns.length };
    }
  },

  // ========================================================================
  // 3. EMAIL
  // ========================================================================
  {
    id: 'email.messages.search',
    name: 'Search Authorized Workspace Emails',
    category: 'email',
    description: 'Searches synchronized emails inside the active workspace without returning OAuth/SMTP credentials.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      folder: z.enum(['all', 'inbox', 'sent', 'drafts', 'archive', 'spam']).optional().default('inbox'),
      search: z.string().trim().max(200).optional(),
      unreadOnly: z.boolean().optional().default(false),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      messages: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = `SELECT id, account_id, thread_id, folder, direction, from_name, from_email, subject, snippet, is_read, is_urgent, ai_category, created_at
                 FROM email_messages WHERE workspace_id = $1`;
      if (input.folder !== 'all') {
        params.push(input.folder);
        sql += ` AND folder = $${params.length}`;
      }
      if (input.unreadOnly) sql += ' AND is_read = 0';
      if (input.search) {
        params.push(`%${input.search}%`);
        sql += ` AND (subject ILIKE $${params.length} OR from_email ILIKE $${params.length} OR snippet ILIKE $${params.length})`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY created_at DESC LIMIT $${params.length}`;
      const messages = await query(sql, params);
      return { messages, total: messages.length };
    }
  },
  {
    id: 'email.threads.get',
    name: 'Get Email Thread',
    category: 'email',
    description: 'Retrieves all messages belonging to a specific authorized thread ID in the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      threadId: z.string().trim().min(1).max(200)
    }).strict(),
    outputSchema: z.object({
      threadId: z.string(),
      messages: z.array(z.any())
    }),
    execute: async (input, ctx) => {
      const rows = await query(
        `SELECT id, account_id, thread_id, folder, direction, from_name, from_email, to_json, subject, snippet, body_text, is_read, created_at
         FROM email_messages WHERE workspace_id = $1 AND thread_id = $2 ORDER BY created_at ASC`,
        [ctx.workspaceId, input.threadId]
      );
      if (rows.length === 0) throw new Error(`Thread "${input.threadId}" not found in workspace.`);
      return { threadId: input.threadId, messages: rows };
    }
  },
  {
    id: 'email.drafts.create',
    name: 'Create Email Draft',
    category: 'email',
    description: 'Creates an email draft in the workspace (optionally AI-assisted) without sending.',
    riskLevel: 'DRAFT',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 25000,
    inputSchema: z.object({
      accountId: z.string().trim().optional(),
      to: z.array(z.string().email()).min(1).max(20),
      subject: z.string().trim().max(300).optional(),
      bodyText: z.string().trim().max(20000).optional(),
      bodyHtml: z.string().trim().max(50000).optional(),
      aiPrompt: z.string().trim().max(2000).optional(),
      tone: z.string().trim().max(40).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      draftId: z.number().int().nullable(),
      subject: z.string(),
      bodyText: z.string()
    }),
    execute: async (input, ctx) => {
      const acct = await resolveEmailAccount(input.accountId || null, ctx.workspaceId);
      let subject = input.subject || '';
      let bodyText = input.bodyText || '';
      let bodyHtml = input.bodyHtml || '';

      if (input.aiPrompt && (!bodyText || !subject)) {
        const aiOut = await generateOrTransformEmail({
          mode: 'generate',
          prompt: input.aiPrompt,
          subject,
          tone: input.tone || 'professional',
          workspaceId: ctx.workspaceId
        });
        subject = subject || aiOut.subject;
        bodyHtml = bodyHtml || aiOut.bodyHtml;
        bodyText = bodyText || aiOut.bodyText;
      }

      if (!subject) subject = 'Draft Email';
      if (!bodyHtml && bodyText) bodyHtml = `<p>${bodyText.replace(/\n/g, '</p><p>')}</p>`;

      if (ctx.dryRun) {
        return { dryRun: true, draftId: null, subject, bodyText };
      }
      if (!acct) throw new Error('No email account connected to store draft.');

      const row = await queryOne(
        `INSERT INTO email_messages (
          workspace_id, account_id, folder, direction, from_email, to_json, subject, body_html, body_text, snippet, status
        ) VALUES ($1,$2,'drafts','outbound',$3,$4::jsonb,$5,$6,$7,$8,'draft')
        RETURNING id`,
        [
          ctx.workspaceId,
          acct.id,
          acct.email_address,
          JSON.stringify(input.to.map((e) => ({ email: e }))),
          subject,
          bodyHtml,
          bodyText,
          bodyText.slice(0, 160)
        ]
      );
      return { draftId: Number(row.id), subject, bodyText };
    }
  },
  {
    id: 'email.messages.send',
    name: 'Send Approved Email',
    category: 'email',
    description: 'Sends an approved email through the workspace Gmail, Microsoft Graph, or SMTP provider.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 30000,
    inputSchema: z.object({
      accountId: z.string().trim().optional(),
      to: z.array(z.string().email()).min(1).max(20),
      subject: z.string().trim().min(1).max(300),
      bodyHtml: z.string().trim().max(50000).optional(),
      bodyText: z.string().trim().max(20000).optional(),
      threadId: z.string().trim().optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      messageId: z.number().int().nullable(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      if (!input.bodyHtml && !input.bodyText) {
        throw new Error('Either bodyHtml or bodyText is required to send an email.');
      }
      const acct = await resolveEmailAccount(input.accountId || null, ctx.workspaceId);
      if (!acct) throw new Error('No connected email account found in workspace.');
      if (ctx.dryRun) {
        return { dryRun: true, messageId: null, status: 'dry_run_validated' };
      }
      const res = await sendEmailMessage({
        accountId: acct.id,
        to: input.to,
        subject: input.subject,
        bodyHtml: input.bodyHtml || '',
        bodyText: input.bodyText || '',
        threadId: input.threadId || null,
        workspaceId: ctx.workspaceId
      });
      return { messageId: Number(res?.message?.id || 0) || null, status: 'sent' };
    }
  },
  {
    id: 'email.contacts.upsert',
    name: 'Upsert Email Contact',
    category: 'email',
    description: 'Creates or updates an authorized email contact in workspace CRM.',
    riskLevel: 'INTERNAL_MUTATION',
    requiredPermissions: ['write:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      email: z.string().email(),
      name: z.string().trim().max(120).optional(),
      company: z.string().trim().max(120).optional(),
      lead_status: z.string().trim().max(40).optional(),
      tags: z.array(z.string().trim().max(40)).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      contactId: z.number().int().nullable(),
      email: z.string()
    }),
    execute: async (input, ctx) => {
      if (ctx.dryRun) return { dryRun: true, contactId: null, email: input.email.toLowerCase() };
      const out = await upsertEmailContact(input, ctx.workspaceId);
      return { contactId: Number(out?.contact?.id || 0) || null, email: out?.contact?.email || input.email };
    }
  },
  {
    id: 'email.campaigns.list',
    name: 'List Email Campaigns',
    category: 'email',
    description: 'Lists email campaigns and open/click/sent counts for the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      campaigns: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const campaigns = await query(
        `SELECT id, name, campaign_type, status, total_recipients, sent_count, delivered_count, open_count, click_count, failed_count, scheduled_at, created_at
         FROM email_campaigns WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2`,
        [ctx.workspaceId, input.limit || 50]
      );
      return { campaigns, total: campaigns.length };
    }
  },
  {
    id: 'email.campaigns.launch',
    name: 'Launch Bulk Email Campaign',
    category: 'email',
    description: 'Prepares recipients and launches bulk dispatch for a workspace email campaign.',
    riskLevel: 'BULK_CAMPAIGN',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 30000,
    inputSchema: z.object({
      campaignId: z.number().int().positive()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      campaignId: z.number().int(),
      recipientCount: z.number().int(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      const camp = await queryOne('SELECT * FROM email_campaigns WHERE id = $1 AND workspace_id = $2', [input.campaignId, ctx.workspaceId]);
      if (!camp) throw new Error(`Email campaign #${input.campaignId} not found.`);
      if (ctx.dryRun) {
        return { dryRun: true, campaignId: Number(camp.id), recipientCount: Number(camp.total_recipients || 0), status: 'dry_run_validated' };
      }
      const prep = await prepareCampaignRecipients(camp.id, ctx.workspaceId);
      await runCampaignDispatch(camp.id, ctx.workspaceId);
      return { campaignId: Number(camp.id), recipientCount: Number(prep?.count || camp.total_recipients || 0), status: 'dispatched' };
    }
  },

  // ========================================================================
  // 4. TELEGRAM
  // ========================================================================
  {
    id: 'telegram.channels.list',
    name: 'List Telegram Bots & Destinations',
    category: 'telegram',
    description: 'Lists connected Telegram bots, channels, and groups inside the workspace without exposing bot tokens.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      bots: z.array(z.any()),
      destinations: z.array(z.any())
    }),
    execute: async (input, ctx) => {
      const bots = await query(
        "SELECT id, display_name, custom_label, username, status, created_at FROM channels WHERE workspace_id = $1 AND platform = 'telegram' LIMIT $2",
        [ctx.workspaceId, input.limit || 50]
      );
      const destinations = await query(
        'SELECT id, bot_channel_id, chat_id, title, label, chat_type, status FROM telegram_destinations WHERE workspace_id = $1 LIMIT $2',
        [ctx.workspaceId, input.limit || 50]
      );
      return { bots, destinations };
    }
  },
  {
    id: 'telegram.messages.draft',
    name: 'Draft Telegram Message',
    category: 'telegram',
    description: 'Validates character limits and previews formatted Telegram message payload without publishing.',
    riskLevel: 'DRAFT',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      title: z.string().trim().max(200).optional(),
      content: z.string().trim().min(1).max(4096),
      messageType: z.enum(['text', 'photo', 'video', 'document']).optional().default('text'),
      linkUrl: z.string().trim().max(1000).optional()
    }).strict(),
    outputSchema: z.object({
      valid: z.boolean(),
      previewText: z.string(),
      charCount: z.number().int(),
      maxAllowedChars: z.number().int()
    }),
    execute: async (input) => {
      const hasMedia = input.messageType !== 'text';
      const maxChars = hasMedia ? 1024 : 4096;
      const preview = [input.title, input.content, input.linkUrl].filter(Boolean).join('\n\n').slice(0, maxChars);
      return {
        valid: preview.length <= maxChars,
        previewText: preview,
        charCount: preview.length,
        maxAllowedChars: maxChars
      };
    }
  },
  {
    id: 'telegram.messages.publish',
    name: 'Publish Approved Telegram Message',
    category: 'telegram',
    description: 'Sends an approved message via connected workspace Telegram bot or destination.',
    riskLevel: 'OUTBOUND_MESSAGE',
    requiredPermissions: ['write:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      chatId: z.string().trim().optional(),
      destinationId: nonEmptyId.optional(),
      botChannelId: z.string().trim().optional(),
      messageType: z.enum(['text', 'photo', 'video', 'document']).optional().default('text'),
      title: z.string().trim().max(200).optional(),
      content: z.string().trim().min(1).max(4096),
      mediaUrl: z.string().trim().max(1000).optional(),
      linkUrl: z.string().trim().max(1000).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      sent: z.boolean(),
      messageId: z.any().nullable()
    }),
    execute: async (input, ctx) => {
      if (!input.chatId && !input.destinationId) {
        throw new Error('Provide either chatId or destinationId.');
      }
      const resolved = await resolveBotChannelRow({
        botChannelId: input.botChannelId || null,
        destinationId: input.destinationId || null,
        workspaceId: ctx.workspaceId
      });
      if (!resolved?.bot && !input.chatId) {
        throw new Error('Telegram bot/destination not found in workspace.');
      }
      if (ctx.dryRun) {
        return { dryRun: true, sent: false, messageId: null };
      }
      const res = await sendRichTelegramMessage({
        chatId: input.chatId || null,
        destinationId: input.destinationId || null,
        botChannelId: input.botChannelId || null,
        messageType: input.messageType,
        title: input.title || '',
        content: input.content,
        mediaUrl: input.mediaUrl || '',
        linkUrl: input.linkUrl || '',
        workspaceId: ctx.workspaceId
      });
      return { sent: true, messageId: res?.messageId || null };
    }
  },
  {
    id: 'telegram.analytics.get',
    name: 'Get Telegram Channel Analytics',
    category: 'telegram',
    description: 'Retrieves workspace Telegram message volume, leads captured, and broadcast counts.',
    riskLevel: 'READ',
    requiredPermissions: ['read:messaging'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      totalMessages: z.number().int(),
      inboundMessages: z.number().int(),
      outboundMessages: z.number().int(),
      totalLeads: z.number().int(),
      totalBroadcasts: z.number().int()
    }),
    execute: async (_input, ctx) => {
      const msgRow = await queryOne(
        `SELECT COUNT(*)::int AS total,
                SUM(CASE WHEN direction = 'inbound' THEN 1 ELSE 0 END)::int AS inbound,
                SUM(CASE WHEN direction = 'outbound' THEN 1 ELSE 0 END)::int AS outbound
         FROM telegram_messages WHERE workspace_id = $1`,
        [ctx.workspaceId]
      );
      const leadRow = await queryOne('SELECT COUNT(*)::int AS c FROM telegram_leads WHERE workspace_id = $1', [ctx.workspaceId]);
      const bcRow = await queryOne('SELECT COUNT(*)::int AS c FROM telegram_broadcasts WHERE workspace_id = $1', [ctx.workspaceId]);
      return {
        totalMessages: Number(msgRow?.total || 0),
        inboundMessages: Number(msgRow?.inbound || 0),
        outboundMessages: Number(msgRow?.outbound || 0),
        totalLeads: Number(leadRow?.c || 0),
        totalBroadcasts: Number(bcRow?.c || 0)
      };
    }
  },

  // ========================================================================
  // 5. CALLING
  // ========================================================================
  {
    id: 'calling.campaigns.status',
    name: 'Get Calling Campaign Status',
    category: 'calling',
    description: 'Retrieves outbound voice campaign status and lead progress metrics.',
    riskLevel: 'READ',
    requiredPermissions: ['read:calling'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      campaignId: z.number().int().positive().optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      campaigns: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      if (input.campaignId) {
        const c = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [input.campaignId, ctx.workspaceId]);
        if (!c) throw new Error(`Calling campaign #${input.campaignId} not found.`);
        return { campaigns: [c], total: 1 };
      }
      const campaigns = await query(
        'SELECT * FROM calling_campaigns WHERE workspace_id = $1 ORDER BY created_at DESC LIMIT $2',
        [ctx.workspaceId, input.limit || 50]
      );
      return { campaigns, total: campaigns.length };
    }
  },
  {
    id: 'calling.campaigns.prepare',
    name: 'Prepare Calling Campaign & Leads',
    category: 'calling',
    description: 'Stages a new calling campaign and validated leads (filtering DNC numbers) without dialing.',
    riskLevel: 'INTERNAL_MUTATION',
    requiredPermissions: ['write:calling'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 15000,
    inputSchema: z.object({
      title: z.string().trim().min(1).max(160),
      callScript: z.string().trim().max(4000).optional(),
      provider: z.enum(['vapi', 'retell', 'omnidimension']).optional().default('vapi'),
      leads: z.array(z.object({
        name: z.string().trim().min(1).max(120),
        phoneNumber: z.string().trim().min(5).max(32),
        interest: z.string().trim().max(200).optional()
      })).min(1).max(100)
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      campaignId: z.number().int().nullable(),
      queuedLeadsCount: z.number().int(),
      skippedDncCount: z.number().int()
    }),
    execute: async (input, ctx) => {
      let allowedLeads = [];
      let skippedDnc = 0;
      for (const l of input.leads) {
        const suppressed = await isNumberSuppressed(l.phoneNumber, ctx.workspaceId);
        if (suppressed) skippedDnc += 1;
        else allowedLeads.push(l);
      }

      if (ctx.dryRun) {
        return { dryRun: true, campaignId: null, queuedLeadsCount: allowedLeads.length, skippedDncCount: skippedDnc };
      }

      const camp = await queryOne(
        `INSERT INTO calling_campaigns (workspace_id, title, total_leads, status, call_script, provider)
         VALUES ($1,$2,$3,'idle',$4,$5) RETURNING id`,
        [ctx.workspaceId, input.title, allowedLeads.length, input.callScript || '', input.provider]
      );
      for (const l of allowedLeads) {
        await execute(
          `INSERT INTO calling_leads (workspace_id, campaign_id, name, phone_number, interest, call_status)
           VALUES ($1,$2,$3,$4,$5,'pending')`,
          [ctx.workspaceId, camp.id, l.name, l.phoneNumber, l.interest || '']
        );
      }
      return { campaignId: Number(camp.id), queuedLeadsCount: allowedLeads.length, skippedDncCount: skippedDnc };
    }
  },
  {
    id: 'calling.campaigns.start',
    name: 'Start Bulk Calling Campaign',
    category: 'calling',
    description: 'Starts outbound queue execution for a prepared calling campaign.',
    riskLevel: 'BULK_CAMPAIGN',
    requiredPermissions: ['write:calling'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 20000,
    inputSchema: z.object({
      campaignId: z.number().int().positive()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      campaignId: z.number().int(),
      started: z.boolean()
    }),
    execute: async (input, ctx) => {
      const camp = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [input.campaignId, ctx.workspaceId]);
      if (!camp) throw new Error(`Calling campaign #${input.campaignId} not found.`);
      if (ctx.dryRun) return { dryRun: true, campaignId: Number(camp.id), started: false };
      const runner = resolveCampaignRunner();
      await runner.startCampaign(camp.id, ctx.workspaceId);
      return { campaignId: Number(camp.id), started: true };
    }
  },
  {
    id: 'calling.calls.results',
    name: 'Retrieve Call Results & Transcripts',
    category: 'calling',
    description: 'Retrieves workspace call statuses, durations, summaries, and outcomes.',
    riskLevel: 'READ',
    requiredPermissions: ['read:calling'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      campaignId: z.number().int().positive().optional(),
      status: z.string().trim().optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      results: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = `SELECT id, campaign_id, name, phone_number, interest, call_status, call_attempts, call_duration, call_transcript, external_call_id, last_called_at
                 FROM calling_leads WHERE workspace_id = $1`;
      if (input.campaignId) {
        params.push(input.campaignId);
        sql += ` AND campaign_id = $${params.length}`;
      }
      if (input.status) {
        params.push(input.status);
        sql += ` AND call_status = $${params.length}`;
      }
      params.push(input.limit || 50);
      sql += ` ORDER BY updated_at DESC LIMIT $${params.length}`;
      const results = await query(sql, params);
      return { results, total: results.length };
    }
  },
  {
    id: 'calling.calls.initiate',
    name: 'Initiate Approved Outbound Voice Call',
    category: 'calling',
    description: 'Places a single approved outbound voice call to a consented workspace lead.',
    riskLevel: 'VOICE_CALL',
    requiredPermissions: ['write:calling'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 30000,
    inputSchema: z.object({
      leadId: z.number().int().positive(),
      provider: z.enum(['vapi', 'retell', 'omnidimension']).optional(),
      customOpeningMessage: z.string().trim().max(1000).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      leadId: z.number().int(),
      callId: z.string().nullable(),
      provider: z.string().nullable(),
      status: z.string()
    }),
    execute: async (input, ctx) => {
      const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [input.leadId, ctx.workspaceId]);
      if (!lead) throw new Error(`Calling lead #${input.leadId} not found in workspace.`);
      const dnc = await isNumberSuppressed(lead.phone_number, ctx.workspaceId);
      if (dnc || lead.call_status === 'dnc' || lead.do_not_contact === 1) {
        throw new Error('Cannot call suppressed/DNC lead.');
      }
      if (ctx.dryRun) {
        return {
          dryRun: true,
          leadId: Number(lead.id),
          callId: null,
          provider: input.provider || 'vapi',
          status: 'dry_run_validated'
        };
      }
      const res = await providerManager.dispatchCall({
        leadId: lead.id,
        providerId: input.provider,
        customOpeningMessage: input.customOpeningMessage,
        workspaceId: ctx.workspaceId
      });
      return {
        leadId: Number(lead.id),
        callId: res.callId || null,
        provider: res.provider || input.provider || null,
        status: res.status || 'queued'
      };
    }
  },

  // ========================================================================
  // 6. CRM, BRAND KNOWLEDGE, ANALYTICS & GOVERNANCE
  // ========================================================================
  {
    id: 'crm.leads.search',
    name: 'Search Unified CRM Leads',
    category: 'crm',
    description: 'Searches workspace leads across calling, WhatsApp, Instagram, and Telegram.',
    riskLevel: 'READ',
    requiredPermissions: ['read:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['all', 'calling', 'whatsapp', 'instagram', 'telegram']).optional().default('all'),
      search: z.string().trim().max(120).optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      leads: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const lim = input.limit || 50;
      const leads = [];
      const qLike = input.search ? `%${input.search}%` : null;

      if (input.platform === 'all' || input.platform === 'calling') {
        const rows = await query(
          `SELECT id, name, phone_number AS contact, email, call_status AS status, interest, created_at
           FROM calling_leads WHERE workspace_id = $1 ${qLike ? 'AND (name ILIKE $2 OR phone_number ILIKE $2 OR interest ILIKE $2)' : ''}
           ORDER BY created_at DESC LIMIT $${qLike ? 3 : 2}`,
          qLike ? [ctx.workspaceId, qLike, lim] : [ctx.workspaceId, lim]
        );
        leads.push(...rows.map((r) => ({ ...r, platform: 'calling' })));
      }
      if (input.platform === 'all' || input.platform === 'whatsapp') {
        const rows = await query(
          `SELECT id, name, phone_number AS contact, email, status, lead_quality, created_at
           FROM whatsapp_contacts WHERE workspace_id = $1 ${qLike ? 'AND (name ILIKE $2 OR phone_number ILIKE $2)' : ''}
           ORDER BY created_at DESC LIMIT $${qLike ? 3 : 2}`,
          qLike ? [ctx.workspaceId, qLike, lim] : [ctx.workspaceId, lim]
        );
        leads.push(...rows.map((r) => ({ ...r, platform: 'whatsapp' })));
      }
      if (input.platform === 'all' || input.platform === 'instagram') {
        const rows = await query(
          `SELECT id, COALESCE(full_name, ig_username) AS name, ig_username AS contact, status, tags, created_at
           FROM instagram_leads WHERE workspace_id = $1 ${qLike ? 'AND (full_name ILIKE $2 OR ig_username ILIKE $2)' : ''}
           ORDER BY created_at DESC LIMIT $${qLike ? 3 : 2}`,
          qLike ? [ctx.workspaceId, qLike, lim] : [ctx.workspaceId, lim]
        );
        leads.push(...rows.map((r) => ({ ...r, platform: 'instagram' })));
      }
      if (input.platform === 'all' || input.platform === 'telegram') {
        const rows = await query(
          `SELECT id, COALESCE(first_name, username, chat_id) AS name, chat_id AS contact, status, created_at
           FROM telegram_leads WHERE workspace_id = $1 ${qLike ? 'AND (first_name ILIKE $2 OR username ILIKE $2 OR chat_id ILIKE $2)' : ''}
           ORDER BY created_at DESC LIMIT $${qLike ? 3 : 2}`,
          qLike ? [ctx.workspaceId, qLike, lim] : [ctx.workspaceId, lim]
        );
        leads.push(...rows.map((r) => ({ ...r, platform: 'telegram' })));
      }
      return { leads: leads.slice(0, lim), total: leads.length };
    }
  },
  {
    id: 'crm.customers.get',
    name: 'Retrieve Customer Record',
    category: 'crm',
    description: 'Fetches a specific workspace customer/lead record by platform and ID.',
    riskLevel: 'READ',
    requiredPermissions: ['read:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['calling', 'whatsapp', 'instagram', 'telegram', 'email']),
      id: nonEmptyId
    }).strict(),
    outputSchema: z.object({
      platform: z.string(),
      customer: z.any()
    }),
    execute: async (input, ctx) => {
      const tableMap = {
        calling: 'calling_leads',
        whatsapp: 'whatsapp_contacts',
        instagram: 'instagram_leads',
        telegram: 'telegram_leads',
        email: 'email_contacts'
      };
      const row = await queryOne(`SELECT * FROM ${tableMap[input.platform]} WHERE id = $1 AND workspace_id = $2`, [Number(input.id), ctx.workspaceId]);
      if (!row) throw new Error(`Customer #${input.id} on "${input.platform}" not found.`);
      return { platform: input.platform, customer: row };
    }
  },
  {
    id: 'crm.leads.upsert_or_update',
    name: 'Create or Update CRM Lead',
    category: 'crm',
    description: 'Creates a calling CRM lead or updates status, notes, or tags on an existing workspace CRM record.',
    riskLevel: 'INTERNAL_MUTATION',
    requiredPermissions: ['write:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: false,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['calling', 'whatsapp', 'instagram', 'telegram']).optional().default('calling'),
      id: z.number().int().positive().optional(),
      name: z.string().trim().max(120).optional(),
      phoneNumber: z.string().trim().max(32).optional(),
      status: z.string().trim().max(40).optional(),
      notes: z.string().trim().max(2000).optional(),
      tags: z.string().trim().max(200).optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      platform: z.string(),
      leadId: z.number().int().nullable(),
      updated: z.boolean()
    }),
    execute: async (input, ctx) => {
      if (input.id) {
        if (ctx.dryRun) return { dryRun: true, platform: input.platform, leadId: input.id, updated: false };
        if (input.platform === 'calling') {
          const r = await execute(
            'UPDATE calling_leads SET call_status = COALESCE($1, call_status), notes = COALESCE($2, notes), updated_at = NOW() WHERE id = $3 AND workspace_id = $4',
            [input.status ?? null, input.notes ?? null, input.id, ctx.workspaceId]
          );
          if (r.rowCount === 0) throw new Error(`Calling lead #${input.id} not found.`);
        } else if (input.platform === 'whatsapp') {
          const r = await execute(
            'UPDATE whatsapp_contacts SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5',
            [input.status ?? null, input.notes ?? null, input.tags ?? null, input.id, ctx.workspaceId]
          );
          if (r.rowCount === 0) throw new Error(`WhatsApp contact #${input.id} not found.`);
        } else if (input.platform === 'instagram') {
          const r = await execute(
            'UPDATE instagram_leads SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5',
            [input.status ?? null, input.notes ?? null, input.tags ?? null, input.id, ctx.workspaceId]
          );
          if (r.rowCount === 0) throw new Error(`Instagram lead #${input.id} not found.`);
        } else {
          const r = await execute(
            'UPDATE telegram_leads SET status = COALESCE($1, status), notes = COALESCE($2, notes), tags = COALESCE($3, tags), updated_at = NOW() WHERE id = $4 AND workspace_id = $5',
            [input.status ?? null, input.notes ?? null, input.tags ?? null, input.id, ctx.workspaceId]
          );
          if (r.rowCount === 0) throw new Error(`Telegram lead #${input.id} not found.`);
        }
        return { platform: input.platform, leadId: input.id, updated: true };
      }

      if (!input.name || !input.phoneNumber) {
        throw new Error('Provide either id to update or name + phoneNumber to create a lead.');
      }
      if (ctx.dryRun) return { dryRun: true, platform: 'calling', leadId: null, updated: false };
      const inserted = await queryOne(
        `INSERT INTO calling_leads (workspace_id, name, phone_number, call_status, notes, lead_source)
         VALUES ($1,$2,$3,$4,$5,'tool_gateway') RETURNING id`,
        [ctx.workspaceId, input.name, input.phoneNumber, input.status || 'new', input.notes || '']
      );
      return { platform: 'calling', leadId: Number(inserted.id), updated: true };
    }
  },
  {
    id: 'crm.leads.delete',
    name: 'Delete CRM Lead (Destructive)',
    category: 'crm',
    description: 'Irreversibly deletes an authorized CRM lead record in the workspace.',
    riskLevel: 'DESTRUCTIVE',
    requiredPermissions: ['delete:crm'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      platform: z.enum(['calling', 'whatsapp', 'instagram', 'telegram', 'email']),
      id: z.number().int().positive()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      deleted: z.boolean(),
      id: z.number().int()
    }),
    execute: async (input, ctx) => {
      const tableMap = {
        calling: 'calling_leads',
        whatsapp: 'whatsapp_contacts',
        instagram: 'instagram_leads',
        telegram: 'telegram_leads',
        email: 'email_contacts'
      };
      const tbl = tableMap[input.platform];
      const existing = await queryOne(`SELECT id FROM ${tbl} WHERE id = $1 AND workspace_id = $2`, [input.id, ctx.workspaceId]);
      if (!existing) throw new Error(`Lead #${input.id} on "${input.platform}" not found in workspace.`);
      if (ctx.dryRun) return { dryRun: true, deleted: false, id: input.id };
      await execute(`DELETE FROM ${tbl} WHERE id = $1 AND workspace_id = $2`, [input.id, ctx.workspaceId]);
      await logActivity('crm', 'tool_lead_deleted', 'success', `Deleted ${input.platform} lead #${input.id}`, ctx.workspaceId);
      return { deleted: true, id: input.id };
    }
  },
  {
    id: 'knowledge.search',
    name: 'Search Business Knowledge Base',
    category: 'knowledge',
    description: 'Searches active workspace Brand Knowledge and WhatsApp Knowledge documents.',
    riskLevel: 'READ',
    requiredPermissions: ['read:content'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      queryText: z.string().trim().max(200).optional(),
      category: z.string().trim().max(60).optional(),
      limit: optionalLimit
    }).strict(),
    outputSchema: z.object({
      entries: z.array(z.any()),
      total: z.number().int()
    }),
    execute: async (input, ctx) => {
      const params = [ctx.workspaceId];
      let sql = 'SELECT id, title, category, content, tags, updated_at FROM brand_knowledge WHERE workspace_id = $1 AND is_active = 1';
      if (input.category) {
        params.push(input.category);
        sql += ` AND category = $${params.length}`;
      }
      if (input.queryText) {
        params.push(`%${input.queryText}%`);
        sql += ` AND (title ILIKE $${params.length} OR content ILIKE $${params.length} OR tags ILIKE $${params.length})`;
      }
      params.push(input.limit || 25);
      sql += ` ORDER BY updated_at DESC LIMIT $${params.length}`;
      const brandRows = await query(sql, params);
      return { entries: brandRows, total: brandRows.length };
    }
  },
  {
    id: 'analytics.overview',
    name: 'Retrieve Workspace Analytics Overview',
    category: 'analytics',
    description: 'Aggregates verified post, comment, automation, calling, and messaging metrics for the workspace.',
    riskLevel: 'READ',
    requiredPermissions: ['read:analytics'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: false,
    approvalRequired: false,
    retryable: true,
    timeoutMs: 10000,
    inputSchema: z.object({
      days: z.number().int().min(1).max(365).optional().default(30)
    }).strict(),
    outputSchema: z.object({
      days: z.number().int(),
      activeChannels: z.number().int(),
      totalPosts: z.number().int(),
      publishedPosts: z.number().int(),
      totalComments: z.number().int(),
      callingLeads: z.number().int(),
      whatsappMessages: z.number().int(),
      telegramMessages: z.number().int(),
      emailMessages: z.number().int()
    }),
    execute: async (input, ctx) => {
      const days = input.days || 30;
      const [ch, po, co, ca, wa, tg, em] = await Promise.all([
        queryOne("SELECT COUNT(*)::int AS c FROM channels WHERE workspace_id = $1 AND status = 'active'", [ctx.workspaceId]),
        queryOne("SELECT COUNT(*)::int AS total, SUM(CASE WHEN status = 'published' THEN 1 ELSE 0 END)::int AS published FROM scheduled_posts WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days]),
        queryOne("SELECT COUNT(*)::int AS c FROM comments WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days]),
        queryOne("SELECT COUNT(*)::int AS c FROM calling_leads WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days]),
        queryOne("SELECT COUNT(*)::int AS c FROM whatsapp_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days]),
        queryOne("SELECT COUNT(*)::int AS c FROM telegram_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days]),
        queryOne("SELECT COUNT(*)::int AS c FROM email_messages WHERE workspace_id = $1 AND created_at >= NOW() - ($2::int * INTERVAL '1 day')", [ctx.workspaceId, days])
      ]);
      return {
        days,
        activeChannels: Number(ch?.c || 0),
        totalPosts: Number(po?.total || 0),
        publishedPosts: Number(po?.published || 0),
        totalComments: Number(co?.c || 0),
        callingLeads: Number(ca?.c || 0),
        whatsappMessages: Number(wa?.c || 0),
        telegramMessages: Number(tg?.c || 0),
        emailMessages: Number(em?.c || 0)
      };
    }
  },
  {
    id: 'admin.ai_budget.update',
    name: 'Update Workspace AI Budget Policy',
    category: 'admin',
    description: 'Administrator tool to configure daily/monthly AI spending caps and hard enforcement policy.',
    riskLevel: 'ADMIN_CONFIGURATION',
    requiredPermissions: ['admin:settings'],
    supportedModes: ['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS'],
    idempotencyRequired: true,
    approvalRequired: true,
    retryable: false,
    timeoutMs: 10000,
    inputSchema: z.object({
      dailyLimitUsd: z.number().min(0).max(10000).optional(),
      monthlyLimitUsd: z.number().min(0).max(100000).optional(),
      enforceHardLimit: z.boolean().optional()
    }).strict(),
    outputSchema: z.object({
      dryRun: z.boolean().optional(),
      dailyLimitUsd: z.number(),
      monthlyLimitUsd: z.number(),
      enforceHardLimit: z.boolean()
    }),
    execute: async (input, ctx) => {
      if (ctx.dryRun) {
        return {
          dryRun: true,
          dailyLimitUsd: Number(input.dailyLimitUsd ?? 10),
          monthlyLimitUsd: Number(input.monthlyLimitUsd ?? 200),
          enforceHardLimit: input.enforceHardLimit !== undefined ? input.enforceHardLimit : true
        };
      }
      const updated = await updateWorkspaceAiBudget(ctx.workspaceId, input);
      return {
        dailyLimitUsd: updated.dailyLimitUsd,
        monthlyLimitUsd: updated.monthlyLimitUsd,
        enforceHardLimit: updated.enforceHardLimit
      };
    }
  }
];

const TOOL_MAP = new Map();
for (const raw of RAW_TOOLS) {
  const def = registerToolDef(raw);
  if (TOOL_MAP.has(def.id)) {
    throw new Error(`Duplicate tool ID: ${def.id}`);
  }
  TOOL_MAP.set(def.id, def);
}

function getToolById(toolId) {
  return TOOL_MAP.get(String(toolId || '').trim()) || null;
}

function serializeToolMetadata(tool) {
  return {
    id: tool.id,
    name: tool.name,
    category: tool.category,
    description: tool.description,
    riskLevel: tool.riskLevel,
    requiredPermissions: tool.requiredPermissions,
    supportedModes: tool.supportedModes,
    idempotencyRequired: Boolean(tool.idempotencyRequired),
    approvalRequired: Boolean(tool.approvalRequired),
    retryable: Boolean(tool.retryable),
    timeoutMs: tool.timeoutMs || 15000,
    inputSchema: tool.inputJsonSchema,
    outputSchema: tool.outputJsonSchema
  };
}

function getVisibleToolsForActor(actor, { category = null, riskLevel = null } = {}) {
  const out = [];
  for (const tool of TOOL_MAP.values()) {
    if (!isActorAuthorizedForTool(actor, tool)) continue;
    if (category && category !== 'all' && tool.category !== category) continue;
    if (riskLevel && riskLevel !== 'all' && tool.riskLevel !== riskLevel) continue;
    out.push(serializeToolMetadata(tool));
  }
  return out;
}

function listAllRegisteredToolMetadata() {
  return Array.from(TOOL_MAP.values()).map(serializeToolMetadata);
}

module.exports = {
  getToolById,
  serializeToolMetadata,
  getVisibleToolsForActor,
  listAllRegisteredToolMetadata
};
