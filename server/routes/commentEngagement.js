/**
 * HTTP Routes for SocialManager AI Comment Engagement Agent (`/api/comment-engagement`).
 */

const crypto = require('node:crypto');
const express = require('express');
const router = express.Router();
const { query, queryOne, execute, getSetting, parseJsonField, decryptChannelRow } = require('../db');
const { verifyMetaHmacSignature, persistWebhookOutboxEvent, computeBodyHash } = require('../middleware/webhookSecurity');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { sanitizeForLogs } = require('../services/cryptoVault');
const { logger } = require('../services/logger');
const { hasPermission } = require('../middleware/auth');
const {
  DEFAULT_COMMENT_AGENT_SETTINGS,
  getChannelAgentSettings
} = require('../services/commentAgent/conversationContext');
const { ingestAndProcessComment } = require('../services/commentAgent/commentProcessor');
const { executeCommentReplyDraft } = require('../services/commentAgent/commentReplyWorker');
const { approveToolExecution } = require('../services/toolGateway');
const { syncCommentsForChannel } = require('../jobs/handlers/commentJobsHandler');
const { getPlatformCommentCapabilities } = require('../services/commentAgent/platformCapabilities');
const { parseRuleRow, matchAutomationRules, getMatchingRulesForComment } = require('../services/commentAgent/ruleMatcher');
const { retrieveBusinessKnowledge } = require('../services/commentAgent/knowledgeRetriever');
const { analyzeAndDraftCommentReply } = require('../services/commentAgent/conversationEngine');
const { runReplyGroundingAndSafetyGuards } = require('../services/commentAgent/responseGenerator');
const { evaluateCommentEngagementPolicy } = require('../services/commentAgent/responsePolicy');

const VALID_MODES = new Set(['disabled', 'suggestions_only', 'approval_required', 'autonomous']);
const VALID_RULE_TYPES = new Set(['link_automation', 'ai_reply']);
const VALID_DELIVERY_MODES = new Set(['public_reply', 'private_dm', 'dm_with_public_fallback']);
const VALID_RULE_AUTONOMY = new Set(['approval_required', 'autonomous']);

function isValidHttpUrl(raw) {
  try {
    const parsed = new URL(String(raw || '').trim());
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

async function handleMetaCommentWebhook(req, res) {
  try {
    const body = req.body || {};

    // Reject explicit client-supplied tenant/workspace overrides cleanly
    if (req.query?.workspaceId || body?.workspaceId) {
      return res.status(403).json({
        success: false,
        error: 'Client-supplied workspaceId override is not permitted on Meta webhooks.'
      });
    }

    const objType = String(body?.object || '').toLowerCase();
    const entry = body.entry?.[0];
    const entryAccountId = entry?.id ? String(entry.id).trim() : null;

    let channel = null;
    if (objType === 'instagram' && entryAccountId) {
      const { resolveInstagramChannelByAccountId } = require('../services/commentAgent/platforms/instagramAdapter');
      channel = await resolveInstagramChannelByAccountId(entryAccountId);
    } else if (objType === 'page' && entryAccountId) {
      try {
        const { resolveFacebookChannelByPageId } = require('../services/commentAgent/platforms/facebookAdapter');
        channel = await resolveFacebookChannelByPageId(entryAccountId);
      } catch {
        channel = null;
      }
    }

    const targetWsId = channel?.workspace_id || DEFAULT_WORKSPACE_ID;
    const wsAppSecret = await getSetting('META_APP_SECRET', targetWsId);
    const candidateSecrets = channel
      ? targetWsId === DEFAULT_WORKSPACE_ID
        ? [wsAppSecret, process.env.META_APP_SECRET]
        : [wsAppSecret]
      : [wsAppSecret, process.env.META_APP_SECRET];

    const sigCheck = verifyMetaHmacSignature(req, candidateSecrets);
    if (!sigCheck.valid) {
      return res.status(sigCheck.status || 401).json({ success: false, error: sigCheck.reason });
    }

    // Reject / ignore unauthorized or unregistered platform accounts without polluting DB
    if (!channel) {
      return res.status(200).json({
        success: true,
        received: true,
        ignored: true,
        reason: 'unregistered_or_unauthorized_account'
      });
    }

    const firstChange = entry?.changes?.[0];
    const commentId = firstChange?.value?.id || firstChange?.value?.comment_id || '';
    const replayKey = commentId
      ? `${objType}_comment_${channel.workspace_id}_${commentId}`
      : `${objType}_body_${computeBodyHash(req.rawBody, body)}`;

    const providerName = objType === 'page' ? 'facebook_comment' : 'instagram_comment';
    const outbox = await persistWebhookOutboxEvent({
      workspaceId: channel.workspace_id,
      provider: providerName,
      eventType: firstChange?.field || 'comments',
      eventKey: replayKey,
      accountId: entryAccountId,
      headers: req.headers,
      payload: body
    });

    if (outbox.duplicate) {
      return res.status(200).json({ received: true, duplicate: true });
    }
    return res.status(200).json({ received: true, outboxId: outbox.outboxId, workspaceId: channel.workspace_id });
  } catch (err) {
    console.error('[CommentAgent Meta Webhook Error]:', err.message);
    return res.status(500).json({ success: false, error: 'Webhook processing error' });
  }
}

router.get('/webhook/meta', async (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  const configuredToken = (await getSetting('INSTAGRAM_VERIFY_TOKEN', DEFAULT_WORKSPACE_ID)) || 'social_manager_ig_token';

  if (mode && token && mode === 'subscribe' && token === configuredToken) {
    return res.status(200).send(challenge);
  }
  return res.sendStatus(403);
});

router.post('/webhook/meta', handleMetaCommentWebhook);

/**
 * GET /api/comment-engagement/comments
 * Lists comments with semantic analysis, latest reply draft, CRM lead link, and connected channel info.
 */
router.get('/comments', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const {
      platform = 'all',
      channelId = '',
      intent = 'all',
      sentiment = 'all',
      status = 'all',
      search = '',
      limit = 100,
      offset = 0
    } = req.query;

    const params = [wsId];
    const where = ['sc.workspace_id = $1', 'sc.is_own_reply = FALSE'];

    if (platform && platform !== 'all') {
      params.push(String(platform).toLowerCase());
      where.push(`sc.platform = $${params.length}`);
    }
    if (channelId) {
      params.push(String(channelId));
      where.push(`sc.channel_id = $${params.length}`);
    }
    if (status && status !== 'all') {
      params.push(String(status));
      where.push(`sc.status = $${params.length}`);
    }
    if (intent && intent !== 'all') {
      params.push(String(intent));
      where.push(`ca.intent = $${params.length}`);
    }
    if (sentiment && sentiment !== 'all') {
      params.push(String(sentiment));
      where.push(`ca.sentiment = $${params.length}`);
    }
    if (search && String(search).trim()) {
      params.push(`%${String(search).trim()}%`);
      where.push(`(sc.comment_text ILIKE $${params.length} OR sc.author_name ILIKE $${params.length} OR COALESCE(sc.author_username,'') ILIKE $${params.length} OR COALESCE(sc.post_title,'') ILIKE $${params.length})`);
    }

    const lim = Math.min(250, Math.max(1, Number(limit) || 100));
    const off = Math.max(0, Number(offset) || 0);
    params.push(lim, off);

    const rows = await query(
      `SELECT
         sc.*,
         ch.display_name AS channel_name,
         ch.username AS channel_username,
         ca.intent,
         ca.sentiment,
         ca.language,
         ca.confidence,
         ca.risk_level,
         ca.recommended_action,
         ca.requires_approval,
         ca.escalation_reason,
         ca.knowledge_sources,
         ca.knowledge_gaps,
         ca.guard_findings,
         ca.provider AS ai_provider,
         ca.model AS ai_model,
         crd.id AS draft_id,
         crd.draft_text,
         crd.edited_text,
         crd.final_text,
         crd.status AS draft_status,
         crd.tool_execution_id,
         crd.approval_ref,
         crd.provider_reply_id,
         crd.verified_at,
         crd.failure_reason,
         cll.id AS lead_link_id,
         cll.crm_table,
         cll.crm_record_id,
         cll.qualification_status AS lead_status,
         cll.lead_score
       FROM social_comments sc
       LEFT JOIN channels ch ON ch.id = sc.channel_id AND ch.workspace_id = sc.workspace_id
       LEFT JOIN comment_analysis ca ON ca.social_comment_id = sc.id AND ca.workspace_id = sc.workspace_id
       LEFT JOIN LATERAL (
         SELECT * FROM comment_reply_drafts d
         WHERE d.social_comment_id = sc.id AND d.workspace_id = sc.workspace_id
         ORDER BY d.created_at DESC
         LIMIT 1
       ) crd ON TRUE
       LEFT JOIN comment_lead_links cll ON cll.conversation_id = sc.conversation_id AND cll.workspace_id = sc.workspace_id
       WHERE ${where.join(' AND ')}
       ORDER BY COALESCE(sc.commented_at, sc.created_at) DESC
       LIMIT $${params.length - 1} OFFSET $${params.length}`,
      params
    );

    const formatted = rows.map((r) => ({
      ...r,
      confidence: r.confidence !== null && r.confidence !== undefined ? Number(r.confidence) : null,
      knowledge_sources: parseJsonField(r.knowledge_sources, []),
      knowledge_gaps: parseJsonField(r.knowledge_gaps, []),
      guard_findings: parseJsonField(r.guard_findings, {})
    }));

    return res.json({ success: true, comments: formatted, total: formatted.length });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * GET /api/comment-engagement/comments/:id
 * Full inspection view for a single comment (thread history, events, draft, CRM lead, KB sources).
 */
router.get('/comments/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const comment = await queryOne(
      `SELECT sc.*, ch.display_name AS channel_name, ch.username AS channel_username
       FROM social_comments sc
       LEFT JOIN channels ch ON ch.id = sc.channel_id AND ch.workspace_id = sc.workspace_id
       WHERE sc.id = $1 AND sc.workspace_id = $2`,
      [req.params.id, wsId]
    );
    if (!comment) {
      return res.status(404).json({ success: false, error: 'Comment not found in workspace.' });
    }

    const [analysis, draft, events, leadLink, thread] = await Promise.all([
      queryOne(`SELECT * FROM comment_analysis WHERE social_comment_id = $1 AND workspace_id = $2`, [comment.id, wsId]),
      queryOne(
        `SELECT * FROM comment_reply_drafts WHERE social_comment_id = $1 AND workspace_id = $2 ORDER BY created_at DESC LIMIT 1`,
        [comment.id, wsId]
      ),
      query(
        `SELECT * FROM comment_events WHERE social_comment_id = $1 AND workspace_id = $2 ORDER BY created_at ASC`,
        [comment.id, wsId]
      ),
      comment.conversation_id
        ? queryOne(`SELECT * FROM comment_lead_links WHERE conversation_id = $1 AND workspace_id = $2 LIMIT 1`, [comment.conversation_id, wsId])
        : Promise.resolve(null),
      comment.conversation_id
        ? query(
            `SELECT sc.id, sc.author_name, sc.author_username, sc.comment_text, sc.is_own_reply, sc.commented_at,
                    crd.final_text, crd.status AS draft_status, crd.provider_reply_id
             FROM social_comments sc
             LEFT JOIN comment_reply_drafts crd ON crd.social_comment_id = sc.id
             WHERE sc.conversation_id = $1 AND sc.workspace_id = $2
             ORDER BY COALESCE(sc.commented_at, sc.created_at) ASC`,
            [comment.conversation_id, wsId]
          )
        : Promise.resolve([])
    ]);

    return res.json({
      success: true,
      comment,
      analysis: analysis
        ? {
            ...analysis,
            confidence: Number(analysis.confidence || 0),
            knowledge_sources: parseJsonField(analysis.knowledge_sources, []),
            knowledge_gaps: parseJsonField(analysis.knowledge_gaps, []),
            guard_findings: parseJsonField(analysis.guard_findings, {})
          }
        : null,
      draft,
      events,
      leadLink,
      thread
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

/**
 * POST /api/comment-engagement/comments/ingest
 * Authenticated comment ingestion endpoint (enforces channel ownership in workspace).
 */
router.post('/comments/ingest', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const body = req.body || {};
    if (body.workspaceId && String(body.workspaceId) !== String(wsId)) {
      return res.status(403).json({ success: false, error: 'Cross-workspace ingestion denied.' });
    }
    const { channelId, comment } = body;
    if (!channelId || !comment?.commentText) {
      return res.status(400).json({ success: false, error: 'channelId and comment.commentText are required.' });
    }

    const channelRow = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [channelId, wsId]);
    if (!channelRow) {
      return res.status(404).json({ success: false, error: 'Connected channel not found in your workspace.' });
    }
    const channel = decryptChannelRow(channelRow);

    const normalized = {
      platform: channel.platform,
      platformCommentId: String(comment.platformCommentId || `c_${crypto.randomUUID()}`),
      parentCommentId: comment.parentCommentId ? String(comment.parentCommentId) : null,
      rootCommentId: comment.rootCommentId ? String(comment.rootCommentId) : null,
      postId: String(comment.postId || ''),
      postTitle: comment.postTitle || null,
      postCaption: comment.postCaption || null,
      authorId: comment.authorId ? String(comment.authorId) : null,
      authorUsername: comment.authorUsername ? String(comment.authorUsername).replace(/^@/, '') : null,
      authorName: String(comment.authorName || comment.authorUsername || 'User'),
      commentText: String(comment.commentText),
      commentedAt: comment.commentedAt || new Date().toISOString(),
      rawMetadata: { source: 'authenticated_ingest', ...(comment.rawMetadata || {}) }
    };

    const result = await ingestAndProcessComment({
      workspaceId: wsId,
      channel,
      normalizedComment: normalized,
      autoExecute: body.autoExecute !== false,
      actor: req.user
    });

    return res.status(result.deduplicated ? 200 : 201).json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

router.post('/comments/:id/retry-analysis', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const comment = await queryOne(
      'SELECT * FROM social_comments WHERE id = $1 AND workspace_id = $2',
      [req.params.id, wsId]
    );
    if (!comment) return res.status(404).json({ success: false, error: 'Comment not found in your workspace.' });
    const latestAnalysisEvent = await queryOne(
      `SELECT event_type FROM comment_events
       WHERE workspace_id = $1 AND social_comment_id = $2
         AND event_type IN ('analysis_failed', 'analysis_completed')
       ORDER BY created_at DESC LIMIT 1`,
      [wsId, comment.id]
    );
    if (comment.status !== 'failed' || latestAnalysisEvent?.event_type !== 'analysis_failed') {
      return res.status(409).json({ success: false, error: 'Only comments with a failed analysis can be retried.' });
    }

    const channelRow = await queryOne(
      'SELECT * FROM channels WHERE id = $1 AND workspace_id = $2',
      [comment.channel_id, wsId]
    );
    if (!channelRow) return res.status(404).json({ success: false, error: 'Connected account not found in your workspace.' });

    const result = await ingestAndProcessComment({
      workspaceId: wsId,
      channel: decryptChannelRow(channelRow),
      autoExecute: false,
      actor: req.user,
      normalizedComment: {
        platform: comment.platform,
        platformCommentId: comment.platform_comment_id,
        parentCommentId: comment.parent_comment_id,
        rootCommentId: comment.root_comment_id,
        postId: comment.post_id,
        postTitle: comment.post_title,
        postCaption: comment.post_caption,
        authorId: comment.author_id,
        authorUsername: comment.author_username,
        authorName: comment.author_name,
        commentText: comment.comment_text,
        commentedAt: comment.commented_at,
        rawMetadata: comment.raw_metadata
      }
    });

    return res.json({ success: true, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
});

router.post('/drafts/:id/edit', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { text } = req.body || {};
    if (!text || !String(text).trim()) {
      return res.status(400).json({ success: false, error: 'Draft reply text is required.' });
    }
    const updated = await queryOne(
      `UPDATE comment_reply_drafts
       SET edited_text = $1, updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3 AND status NOT IN ('published', 'publishing')
       RETURNING *`,
      [String(text).trim(), req.params.id, wsId]
    );
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Editable draft not found in workspace.' });
    }
    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message)
       VALUES ($1, $2, $3, 'draft_edited', $4, 'Human reviewer edited reply text.')`,
      [wsId, updated.social_comment_id, updated.id, req.user.id]
    ).catch(() => {});
    return res.json({ success: true, draft: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/drafts/:id/reject', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const reason = String(req.body?.reason || 'Rejected by reviewer').trim();
    const updated = await queryOne(
      `UPDATE comment_reply_drafts
       SET status = 'rejected', rejected_by = $1, rejection_reason = $2, updated_at = NOW()
       WHERE id = $3 AND workspace_id = $4 AND status <> 'published'
       RETURNING *`,
      [req.user.id, reason, req.params.id, wsId]
    );
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Draft not found or already published.' });
    }
    await execute(
      `UPDATE social_comments SET status = 'rejected', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [updated.social_comment_id, wsId]
    );
    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message)
       VALUES ($1, $2, $3, 'draft_rejected', $4, $5)`,
      [wsId, updated.social_comment_id, updated.id, req.user.id, `Rejected: ${reason}`]
    ).catch(() => {});
    return res.json({ success: true, draft: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/drafts/:id/escalate', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const reason = String(req.body?.reason || 'Escalated for human handling').trim();
    const updated = await queryOne(
      `UPDATE comment_reply_drafts
       SET status = 'escalated', failure_reason = $1, updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3 AND status <> 'published'
       RETURNING *`,
      [reason, req.params.id, wsId]
    );
    if (!updated) {
      return res.status(404).json({ success: false, error: 'Draft not found in workspace.' });
    }
    await execute(
      `UPDATE social_comments SET status = 'escalated', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [updated.social_comment_id, wsId]
    );
    await execute(
      `UPDATE comment_analysis SET escalation_reason = $1 WHERE social_comment_id = $2 AND workspace_id = $3`,
      [reason, updated.social_comment_id, wsId]
    );
    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message)
       VALUES ($1, $2, $3, 'draft_escalated', $4, $5)`,
      [wsId, updated.social_comment_id, updated.id, req.user.id, `Escalated: ${reason}`]
    ).catch(() => {});
    return res.json({ success: true, draft: updated });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

async function handleApproveAndPublish(req, res) {
  try {
    const wsId = req.user.workspaceId;
    if (!hasPermission(req.user, 'approve:tools') && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Approval permission (approve:tools) required.' });
    }

    const draft = await queryOne(`SELECT * FROM comment_reply_drafts WHERE id = $1 AND workspace_id = $2`, [
      req.params.id,
      wsId
    ]);
    if (!draft) {
      return res.status(404).json({ success: false, error: 'Draft not found in workspace.' });
    }

    const editedText = req.body?.editedText ? String(req.body.editedText).trim() : null;
    const publishImmediately = req.body?.publish !== false;

    let approvalRef = draft.approval_ref || null;
    if (draft.tool_execution_id && !editedText) {
      try {
        const appr = await approveToolExecution(draft.tool_execution_id, req.user);
        approvalRef = appr.approvalRef || approvalRef;
      } catch {}
    }

    const updated = await queryOne(
      `UPDATE comment_reply_drafts
       SET status = 'approved',
           edited_text = COALESCE($1, edited_text),
           approved_by = $2,
           approved_at = NOW(),
           approval_ref = COALESCE($3, approval_ref),
           updated_at = NOW()
       WHERE id = $4 AND workspace_id = $5
       RETURNING *`,
      [editedText, req.user.id, approvalRef, draft.id, wsId]
    );

    if (!publishImmediately) {
      await execute(
        `UPDATE social_comments SET status = 'approved', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
        [draft.social_comment_id, wsId]
      );
      return res.json({ success: true, draft: updated, published: false });
    }

    const result = await executeCommentReplyDraft({
      workspaceId: wsId,
      draftId: draft.id,
      actor: req.user,
      mode: 'MANUAL',
      manualText: editedText,
      approvalRef
    });

    const statusCode = result.ok ? 200 : result.status === 'pending_approval' ? 202 : 502;
    return res.status(statusCode).json({ success: result.ok, ...result });
  } catch (err) {
    return res.status(err.statusCode || 500).json({ success: false, error: err.message });
  }
}

router.post('/drafts/:id/approve', handleApproveAndPublish);
router.post('/drafts/:id/publish', handleApproveAndPublish);

router.get('/settings', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const channels = await query(
      `SELECT id, platform, platform_id, display_name, username, status, metadata
       FROM channels
       WHERE workspace_id = $1 AND platform IN ('instagram', 'facebook', 'youtube')
       ORDER BY platform ASC, display_name ASC`,
      [wsId]
    );
    const items = await Promise.all(
      channels.map(async (ch) => {
        const capabilities = getPlatformCommentCapabilities(ch);
        const { metadata: _ignored, ...safeChannel } = ch;
        return {
          channel: safeChannel,
          settings: await getChannelAgentSettings(wsId, ch.id),
          capabilities
        };
      })
    );
    return res.json({ success: true, channels: items });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/capabilities', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const [channels, posts] = await Promise.all([
      query(
        `SELECT id, platform, platform_id, display_name, username, status, metadata
         FROM channels
         WHERE workspace_id = $1 AND platform IN ('instagram', 'facebook', 'youtube')
         ORDER BY platform ASC, display_name ASC`,
        [wsId]
      ),
      query(
        `SELECT id::text AS id, channel_id, platform, title, content, published_url, status, published_at, scheduled_at
         FROM scheduled_posts
         WHERE workspace_id = $1 AND platform IN ('instagram', 'facebook', 'youtube')
         ORDER BY COALESCE(published_at, scheduled_at, created_at) DESC
         LIMIT 60`,
        [wsId]
      ).catch(() => [])
    ]);

    return res.json({
      success: true,
      channels: channels.map((ch) => {
        const { metadata: _ignored, ...safeChannel } = ch;
        return {
          ...safeChannel,
          capabilities: getPlatformCommentCapabilities(ch)
        };
      }),
      posts
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/rules', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const rows = await query(
      `SELECT * FROM comment_automation_rules WHERE workspace_id = $1 ORDER BY created_at DESC`,
      [wsId]
    );
    return res.json({ success: true, rules: rows.map(parseRuleRow) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/rules', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const body = req.body || {};
    const name = String(body.name || '').trim();
    if (!name) {
      return res.status(400).json({ success: false, error: 'Rule name is required.' });
    }

    const ruleType = String(body.rule_type || 'link_automation').toLowerCase();
    if (!VALID_RULE_TYPES.has(ruleType)) {
      return res.status(400).json({ success: false, error: `Invalid rule_type "${ruleType}".` });
    }

    const deliveryMode = String(body.delivery_mode || 'public_reply').toLowerCase();
    if (!VALID_DELIVERY_MODES.has(deliveryMode)) {
      return res.status(400).json({ success: false, error: `Invalid delivery_mode "${deliveryMode}".` });
    }

    const autonomyMode = String(body.autonomy_mode || 'approval_required').toLowerCase();
    if (!VALID_RULE_AUTONOMY.has(autonomyMode)) {
      return res.status(400).json({ success: false, error: `Invalid autonomy_mode "${autonomyMode}".` });
    }
    if (autonomyMode === 'autonomous' && !hasPermission(req.user, 'approve:tools') && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Enabling autonomous comment reply rules requires approve:tools / admin authorization.'
      });
    }

    const destinationUrl = body.destination_url ? String(body.destination_url).trim() : null;
    if (ruleType === 'link_automation' && !isValidHttpUrl(destinationUrl)) {
      return res.status(400).json({ success: false, error: 'A valid http:// or https:// destination URL is required for link automation rules.' });
    }

    const postScope = String(body.post_scope || 'all') === 'specific' ? 'specific' : 'all';
    const row = await queryOne(
      `INSERT INTO comment_automation_rules (
        workspace_id, name, enabled, rule_type, channel_ids, post_scope, post_ids,
        trigger_phrases, trigger_intents, destination_url, reply_template,
        delivery_mode, autonomy_mode, knowledge_source_ids
      ) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7::jsonb,$8::jsonb,$9::jsonb,$10,$11,$12,$13,$14::jsonb)
      RETURNING *`,
      [
        wsId,
        name,
        body.enabled !== false,
        ruleType,
        JSON.stringify(Array.isArray(body.channel_ids) ? body.channel_ids.map(String) : []),
        postScope,
        JSON.stringify(Array.isArray(body.post_ids) ? body.post_ids.map(String) : []),
        JSON.stringify(Array.isArray(body.trigger_phrases) ? body.trigger_phrases.map(String) : []),
        JSON.stringify(Array.isArray(body.trigger_intents) ? body.trigger_intents.map(String) : (ruleType === 'link_automation' ? ['link_request'] : [])),
        destinationUrl,
        body.reply_template ? String(body.reply_template).trim() : null,
        deliveryMode,
        autonomyMode,
        JSON.stringify(Array.isArray(body.knowledge_source_ids) ? body.knowledge_source_ids.map(String) : [])
      ]
    );

    return res.status(201).json({ success: true, rule: parseRuleRow(row) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/rules/:ruleId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const existing = await queryOne(
      `SELECT * FROM comment_automation_rules WHERE id = $1 AND workspace_id = $2`,
      [req.params.ruleId, wsId]
    );
    if (!existing) {
      return res.status(404).json({ success: false, error: 'Comment automation rule not found in workspace.' });
    }

    const parsedExisting = parseRuleRow(existing);
    const body = req.body || {};
    const ruleType = String(body.rule_type || parsedExisting.rule_type).toLowerCase();
    const deliveryMode = String(body.delivery_mode || parsedExisting.delivery_mode).toLowerCase();
    const autonomyMode = String(body.autonomy_mode || parsedExisting.autonomy_mode).toLowerCase();

    if (!VALID_RULE_TYPES.has(ruleType) || !VALID_DELIVERY_MODES.has(deliveryMode) || !VALID_RULE_AUTONOMY.has(autonomyMode)) {
      return res.status(400).json({ success: false, error: 'Invalid rule_type, delivery_mode, or autonomy_mode.' });
    }
    if (autonomyMode === 'autonomous' && !hasPermission(req.user, 'approve:tools') && req.user.role !== 'admin') {
      return res.status(403).json({ success: false, error: 'Enabling autonomous mode requires approve:tools / admin authorization.' });
    }

    const destinationUrl = body.destination_url !== undefined
      ? (body.destination_url ? String(body.destination_url).trim() : null)
      : parsedExisting.destination_url;
    if (ruleType === 'link_automation' && !isValidHttpUrl(destinationUrl)) {
      return res.status(400).json({ success: false, error: 'A valid http:// or https:// destination URL is required for link automation rules.' });
    }

    const updated = await queryOne(
      `UPDATE comment_automation_rules SET
         name = $3,
         enabled = $4,
         rule_type = $5,
         channel_ids = $6::jsonb,
         post_scope = $7,
         post_ids = $8::jsonb,
         trigger_phrases = $9::jsonb,
         trigger_intents = $10::jsonb,
         destination_url = $11,
         reply_template = $12,
         delivery_mode = $13,
         autonomy_mode = $14,
         knowledge_source_ids = $15::jsonb,
         updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2
       RETURNING *`,
      [
        req.params.ruleId,
        wsId,
        body.name !== undefined ? String(body.name).trim() || parsedExisting.name : parsedExisting.name,
        body.enabled !== undefined ? Boolean(body.enabled) : parsedExisting.enabled,
        ruleType,
        JSON.stringify(Array.isArray(body.channel_ids) ? body.channel_ids.map(String) : parsedExisting.channel_ids),
        body.post_scope !== undefined ? (body.post_scope === 'specific' ? 'specific' : 'all') : parsedExisting.post_scope,
        JSON.stringify(Array.isArray(body.post_ids) ? body.post_ids.map(String) : parsedExisting.post_ids),
        JSON.stringify(Array.isArray(body.trigger_phrases) ? body.trigger_phrases.map(String) : parsedExisting.trigger_phrases),
        JSON.stringify(Array.isArray(body.trigger_intents) ? body.trigger_intents.map(String) : parsedExisting.trigger_intents),
        destinationUrl,
        body.reply_template !== undefined ? (body.reply_template ? String(body.reply_template).trim() : null) : parsedExisting.reply_template,
        deliveryMode,
        autonomyMode,
        JSON.stringify(Array.isArray(body.knowledge_source_ids) ? body.knowledge_source_ids.map(String) : parsedExisting.knowledge_source_ids)
      ]
    );

    return res.json({ success: true, rule: parseRuleRow(updated) });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.delete('/rules/:ruleId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const deleted = await queryOne(
      `DELETE FROM comment_automation_rules WHERE id = $1 AND workspace_id = $2 RETURNING id`,
      [req.params.ruleId, wsId]
    );
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Comment automation rule not found in workspace.' });
    }
    return res.json({ success: true, deletedId: deleted.id });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/rules/test', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const body = req.body || {};
    const commentText = String(body.comment_text || '').trim();
    if (!commentText) {
      return res.status(400).json({ success: false, error: 'Sample comment text is required to test a rule.' });
    }

    const channel = body.channel_id
      ? await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [String(body.channel_id), wsId])
      : await queryOne(
          `SELECT * FROM channels WHERE workspace_id = $1 AND platform IN ('instagram', 'facebook', 'youtube') ORDER BY created_at DESC LIMIT 1`,
          [wsId]
        );
    const safeChannel = channel || { id: 'preview-channel', platform: String(body.platform || 'youtube'), metadata: '{}' };
    const settings = channel ? await getChannelAgentSettings(wsId, channel.id) : { ...DEFAULT_COMMENT_AGENT_SETTINGS };

    const candidateRule = body.rule && typeof body.rule === 'object'
      ? parseRuleRow({ id: body.rule.id || 'preview-rule', enabled: true, ...body.rule })
      : null;

    const workspaceRules = await getMatchingRulesForComment({
      workspaceId: wsId,
      channelId: safeChannel.id,
      postId: String(body.post_id || '')
    });
    const rulesToTest = candidateRule ? [candidateRule, ...workspaceRules] : workspaceRules;

    const configuredSourceIds = Array.from(
      new Set(rulesToTest.flatMap((r) => (Array.isArray(r.knowledge_source_ids) ? r.knowledge_source_ids : [])))
    );
    const postTitle = String(body.post_title || '').trim();
    const postCaption = String(body.post_caption || '').trim();
    const kb = await retrieveBusinessKnowledge({
      workspaceId: wsId,
      queryText: `${commentText} ${postTitle} ${postCaption}`,
      sourceIds: configuredSourceIds.length > 0 ? configuredSourceIds : null
    });

    const aiOut = await analyzeAndDraftCommentReply({
      workspaceId: wsId,
      comment: {
        id: 'preview',
        platform: safeChannel.platform,
        comment_text: commentText,
        author_name: String(body.author_name || 'Sample Commenter')
      },
      context: {
        account: { platform: safeChannel.platform, displayName: safeChannel.display_name || safeChannel.platform },
        brand: { voice: settings.brand_voice || '' },
        postContext: { postTitle, postCaption },
        conversationHistory: [],
        recentAiReplies: [],
        settings
      },
      knowledgeResult: kb
    });

    if (!aiOut.ok && !aiOut.blockedByGuard) {
      return res.status(502).json({
        success: false,
        error: aiOut.error || 'AI model unavailable for comment analysis.'
      });
    }

    const analysis = { ...aiOut.analysis };
    const ruleMatch = matchAutomationRules({
      rules: rulesToTest,
      commentText,
      analysis,
      authorName: String(body.author_name || 'Sample Commenter'),
      channel: safeChannel
    });

    const allowedUrls = [];
    if (ruleMatch.matchedRule && ruleMatch.ruleType === 'link_automation' && ruleMatch.renderedReply) {
      analysis.suggested_response = ruleMatch.renderedReply;
      analysis.knowledge_gaps = [];
      analysis.escalation_reason = null;
      if (ruleMatch.matchedRule.destination_url) allowedUrls.push(ruleMatch.matchedRule.destination_url);
    }

    const guards = runReplyGroundingAndSafetyGuards({
      replyText: analysis.suggested_response,
      factsBlock: kb.factsBlock,
      postContextText: `${postTitle}\n${postCaption}`,
      allowedUrls
    });

    const policy = evaluateCommentEngagementPolicy({
      commentText,
      analysis,
      guards,
      knowledgeResult: kb,
      context: {
        settings,
        dailyRepliesSent: 0,
        lastRepliedToUserAt: null,
        isOwnReply: false,
        ruleOverride: ruleMatch.matchedRule,
        deliveryCheck: ruleMatch.delivery
      }
    });

    return res.json({
      success: true,
      dryRun: true,
      analysis: {
        intent: analysis.intent,
        sentiment: analysis.sentiment,
        language: analysis.language,
        confidence: analysis.confidence,
        knowledge_gaps: analysis.knowledge_gaps
      },
      matchedRule: ruleMatch.matchedRule
        ? {
            id: ruleMatch.matchedRule.id,
            name: ruleMatch.matchedRule.name,
            rule_type: ruleMatch.ruleType,
            matchReason: ruleMatch.matchReason,
            destination_url: ruleMatch.matchedRule.destination_url || null
          }
        : null,
      replyText: guards.sanitizedReply || analysis.suggested_response,
      knowledgeSources: kb.sources.map((s) => ({ id: s.id, title: s.title, category: s.category })),
      delivery: ruleMatch.delivery,
      policy,
      guards
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/settings/:channelId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const ch = await queryOne(`SELECT id, platform, display_name, username, status FROM channels WHERE id = $1 AND workspace_id = $2`, [
      req.params.channelId,
      wsId
    ]);
    if (!ch) return res.status(404).json({ success: false, error: 'Channel not found in workspace.' });
    const settings = await getChannelAgentSettings(wsId, ch.id);
    return res.json({ success: true, channel: ch, settings });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.put('/settings/:channelId', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const ch = await queryOne(`SELECT id, platform, display_name FROM channels WHERE id = $1 AND workspace_id = $2`, [
      req.params.channelId,
      wsId
    ]);
    if (!ch) return res.status(404).json({ success: false, error: 'Channel not found in workspace.' });

    const current = await getChannelAgentSettings(wsId, ch.id);
    const body = req.body || {};

    const nextMode = body.autonomy_mode ? String(body.autonomy_mode).toLowerCase() : current.autonomy_mode;
    if (!VALID_MODES.has(nextMode)) {
      return res.status(400).json({ success: false, error: `Invalid autonomy_mode "${nextMode}".` });
    }
    if (nextMode === 'autonomous' && !hasPermission(req.user, 'approve:tools') && req.user.role !== 'admin') {
      return res.status(403).json({
        success: false,
        error: 'Enabling autonomous comment reply mode requires approve:tools / admin authorization.'
      });
    }

    const next = {
      autonomy_mode: nextMode,
      confidence_threshold: Math.max(0.5, Math.min(0.99, Number(body.confidence_threshold ?? current.confidence_threshold))),
      max_daily_replies: Math.max(0, Math.min(500, Math.round(Number(body.max_daily_replies ?? current.max_daily_replies)))),
      reply_cooldown_seconds: Math.max(0, Math.min(86400, Math.round(Number(body.reply_cooldown_seconds ?? current.reply_cooldown_seconds)))),
      max_comment_age_hours: Math.max(1, Math.min(24 * 30, Math.round(Number(body.max_comment_age_hours ?? current.max_comment_age_hours ?? 72)))),
      allowed_intents: Array.isArray(body.allowed_intents) ? body.allowed_intents : current.allowed_intents,
      blocked_topics: Array.isArray(body.blocked_topics) ? body.blocked_topics : current.blocked_topics,
      supported_languages: Array.isArray(body.supported_languages) ? body.supported_languages : current.supported_languages,
      brand_voice: body.brand_voice !== undefined ? body.brand_voice : current.brand_voice,
      quiet_hours: body.quiet_hours && typeof body.quiet_hours === 'object' ? body.quiet_hours : current.quiet_hours,
      emergency_paused: body.emergency_paused !== undefined ? Boolean(body.emergency_paused) : current.emergency_paused,
      escalation_rules: body.escalation_rules && typeof body.escalation_rules === 'object' ? body.escalation_rules : current.escalation_rules
    };

    const settingId = current.id || crypto.randomUUID();
    await execute(
      `INSERT INTO comment_agent_settings (
        id, workspace_id, channel_id, autonomy_mode, confidence_threshold, max_daily_replies,
        reply_cooldown_seconds, allowed_intents, blocked_topics, supported_languages,
        brand_voice, quiet_hours, emergency_paused, escalation_rules, updated_by, max_comment_age_hours, updated_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11,$12::jsonb,$13,$14::jsonb,$15,$16,NOW())
      ON CONFLICT (workspace_id, channel_id) DO UPDATE SET
        autonomy_mode = EXCLUDED.autonomy_mode,
        confidence_threshold = EXCLUDED.confidence_threshold,
        max_daily_replies = EXCLUDED.max_daily_replies,
        reply_cooldown_seconds = EXCLUDED.reply_cooldown_seconds,
        allowed_intents = EXCLUDED.allowed_intents,
        blocked_topics = EXCLUDED.blocked_topics,
        supported_languages = EXCLUDED.supported_languages,
        brand_voice = EXCLUDED.brand_voice,
        quiet_hours = EXCLUDED.quiet_hours,
        emergency_paused = EXCLUDED.emergency_paused,
        escalation_rules = EXCLUDED.escalation_rules,
        updated_by = EXCLUDED.updated_by,
        max_comment_age_hours = EXCLUDED.max_comment_age_hours,
        updated_at = NOW()`,
      [
        settingId,
        wsId,
        ch.id,
        next.autonomy_mode,
        next.confidence_threshold,
        next.max_daily_replies,
        next.reply_cooldown_seconds,
        JSON.stringify(next.allowed_intents),
        JSON.stringify(next.blocked_topics),
        JSON.stringify(next.supported_languages),
        next.brand_voice || null,
        JSON.stringify(next.quiet_hours),
        next.emergency_paused,
        JSON.stringify(next.escalation_rules),
        req.user.id,
        next.max_comment_age_hours
      ]
    );

    const saved = await getChannelAgentSettings(wsId, ch.id);
    return res.json({ success: true, settings: saved });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.get('/analytics', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const [totals, byPlatform, byIntent, bySentiment, leadsRow, avgConfRow, gapsRows, autoRow, skipReasonRows, channelHealthRows] = await Promise.all([
      queryOne(
        `SELECT
           COUNT(*) FILTER (WHERE is_own_reply = FALSE)::int AS total_comments,
           COUNT(*) FILTER (WHERE status = 'published')::int AS published_replies,
           COUNT(*) FILTER (WHERE status = 'pending_approval')::int AS pending_approvals,
           COUNT(*) FILTER (WHERE status = 'escalated')::int AS escalated,
           COUNT(*) FILTER (WHERE status = 'ignored')::int AS ignored,
           COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
           COUNT(*) FILTER (WHERE status = 'skipped')::int AS skipped,
           COUNT(*) FILTER (WHERE status = 'deferred')::int AS deferred
         FROM social_comments
         WHERE workspace_id = $1`,
        [wsId]
      ),
      query(
        `SELECT platform, COUNT(*)::int AS count
         FROM social_comments WHERE workspace_id = $1 AND is_own_reply = FALSE GROUP BY platform`,
        [wsId]
      ),
      query(
        `SELECT intent, COUNT(*)::int AS count
         FROM comment_analysis WHERE workspace_id = $1 GROUP BY intent ORDER BY count DESC`,
        [wsId]
      ),
      query(
        `SELECT sentiment, COUNT(*)::int AS count
         FROM comment_analysis WHERE workspace_id = $1 GROUP BY sentiment`,
        [wsId]
      ),
      queryOne(
        `SELECT COUNT(*)::int AS qualified_leads FROM comment_lead_links WHERE workspace_id = $1`,
        [wsId]
      ),
      queryOne(
        `SELECT ROUND(COALESCE(AVG(confidence), 0)::numeric, 3) AS avg_confidence
         FROM comment_analysis WHERE workspace_id = $1`,
        [wsId]
      ),
      query(
        `SELECT gap, COUNT(*)::int AS count
         FROM comment_analysis ca, jsonb_array_elements_text(ca.knowledge_gaps) AS gap
         WHERE ca.workspace_id = $1
         GROUP BY gap
         ORDER BY count DESC
         LIMIT 8`,
        [wsId]
      ).catch(() => []),
      queryOne(
        `SELECT COUNT(*)::int AS autonomous_published
         FROM comment_events
         WHERE workspace_id = $1 AND event_type = 'reply_published' AND metadata_json->>'mode' = 'AUTONOMOUS'`,
        [wsId]
      ).catch(() => ({ autonomous_published: 0 })),
      query(
        `SELECT split_part(reason, ':', 1) AS reason, COUNT(*)::int AS count
         FROM social_comments sc, jsonb_array_elements_text(sc.agent_reasons) AS reason
         WHERE sc.workspace_id = $1 AND sc.status IN ('skipped', 'deferred', 'escalated')
         GROUP BY 1 ORDER BY count DESC LIMIT 10`,
        [wsId]
      ).catch(() => []),
      query(
        `SELECT c.id AS channel_id, c.platform, c.display_name, cas.autonomy_mode, cas.emergency_paused,
                cas.last_synced_at, cas.last_sync_status, cas.last_sync_error, cas.last_sync_stats
         FROM comment_agent_settings cas
         JOIN channels c ON c.id = cas.channel_id AND c.workspace_id = cas.workspace_id
         WHERE cas.workspace_id = $1
         ORDER BY c.platform, c.display_name`,
        [wsId]
      ).catch(() => [])
    ]);

    return res.json({
      success: true,
      analytics: {
        totalComments: Number(totals?.total_comments || 0),
        publishedReplies: Number(totals?.published_replies || 0),
        pendingApprovals: Number(totals?.pending_approvals || 0),
        escalated: Number(totals?.escalated || 0),
        ignored: Number(totals?.ignored || 0),
        failed: Number(totals?.failed || 0),
        skipped: Number(totals?.skipped || 0),
        deferred: Number(totals?.deferred || 0),
        autonomousPublished: Number(autoRow?.autonomous_published || 0),
        topSkipReasons: skipReasonRows,
        channelHealth: channelHealthRows.map((r) => ({
          ...r,
          last_sync_stats: parseJsonField(r.last_sync_stats, {})
        })),
        qualifiedLeads: Number(leadsRow?.qualified_leads || 0),
        avgConfidence: Number(avgConfRow?.avg_confidence || 0),
        byPlatform,
        byIntent,
        bySentiment,
        topKnowledgeGaps: gapsRows
      }
    });
  } catch (err) {
    return res.status(500).json({ success: false, error: err.message });
  }
});

router.post('/sync/:channelId', async (req, res) => {
  let syncContext = {
    workspaceId: req.user?.workspaceId || null,
    channelId: req.params.channelId
  };
  try {
    const wsId = req.user.workspaceId;
    const channelRow = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [
      req.params.channelId,
      wsId
    ]);
    if (!channelRow) {
      return res.status(404).json({ success: false, error: 'Channel not found in workspace.' });
    }
    const channel = decryptChannelRow(channelRow);
    const metadata = parseJsonField(channel.metadata, {});
    syncContext = {
      ...syncContext,
      platform: channel.platform,
      provider: metadata.provider || channel.platform,
      providerConnectionId: metadata.connectionId || null
    };
    const result = await syncCommentsForChannel({ workspaceId: wsId, channel, autoExecute: true });
    return res.json({ success: true, ...result });
  } catch (err) {
    const errorMessage = sanitizeForLogs(String(err?.message || 'Comment sync failed'))
      .replace(/([?&](?:access_token|token|api_key|key|secret)=)[^&\s]*/gi, '$1[REDACTED]')
      .slice(0, 500);
    logger.error('comment_engagement_sync_failed', {
      ...syncContext,
      stage: err?.stage || null,
      errorName: err?.name || null,
      errorCode: err?.code || null,
      providerErrorCode: err?.providerErrorCode || null,
      upstreamStatus: err?.upstreamStatus || null,
      error: errorMessage
    });
    return res.status(err?.statusCode || 500).json({ success: false, error: errorMessage });
  }
});

module.exports = router;
module.exports.handleMetaCommentWebhook = handleMetaCommentWebhook;
