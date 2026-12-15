/**
 * Comment Reply Execution Worker for SocialManager Comment Engagement Agent.
 *
 * Adapted from OpenReply (`lib/queue/comment-delivery.ts`, `lib/instagram/delivery-errors.ts` - MIT License):
 * - Atomic pre-send delivery claim prevents race-condition duplicate public replies
 * - Separates confirmed 4xx platform rejections from ambiguous network/timeout delivery failures
 * - Routes 100% of external comment replies strictly through Phase 2.2 Centralized Tool Gateway (`executeTool`).
 */

const { queryOne, execute, parseJsonField } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const { guardAiOutput } = require('../promptGuard');
const { executeTool } = require('../toolGateway');
const { runReplyGroundingAndSafetyGuards } = require('./responseGenerator');
const { buildCommentConversationContext } = require('./conversationContext');
const { retrieveBusinessKnowledge } = require('./knowledgeRetriever');

function classifyDeliveryError(err) {
  const status = Number(err?.statusCode || err?.status || 0);
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();

  // Our own limits / provider rate limits / daily API quota: nothing was published, safe to retry later.
  if (
    code === 'TOOL_BUDGET_EXCEEDED' ||
    code === 'OUTBOUND_BUDGET_EXCEEDED' ||
    code === 'TOOL_RATE_LIMITED' ||
    code === 'YOUTUBE_QUOTA_EXCEEDED' ||
    status === 429 ||
    (status === 403 && /quota|rate ?limit/.test(msg))
  ) {
    return { kind: 'rate_limited', retryable: true, unconfirmed: false };
  }

  // Expired / revoked OAuth token. The tool already tried a refresh; the account must be reconnected.
  if (
    status === 401 ||
    code === 'AUTH_EXPIRED' ||
    code === 'META_TOKEN_EXPIRED' ||
    /invalid authentication credentials|access token|session has expired|token has expired/.test(msg)
  ) {
    return { kind: 'auth_expired', retryable: false, unconfirmed: false };
  }

  // Provider answered "temporarily unavailable": the request was not processed.
  if (status === 503) {
    return { kind: 'provider_unavailable', retryable: true, unconfirmed: false };
  }

  if (
    status === 400 ||
    status === 403 ||
    status === 404 ||
    code === 'FORBIDDEN' ||
    code === 'INVALID_APPROVAL_REF' ||
    code === 'VALIDATION_ERROR' ||
    code === 'PROMPT_INJECTION_BLOCKED' ||
    code === 'PRIVATE_DM_UNSUPPORTED' ||
    msg.includes('expired') ||
    msg.includes('permission') ||
    msg.includes('not found') ||
    msg.includes('quota')
  ) {
    return { kind: 'confirmed_rejection', retryable: false, unconfirmed: false };
  }

  // Timeout, socket hang-up, connection reset, 500/502/504 after the HTTP write could have already
  // published the comment: never retried automatically (prevents duplicate public replies).
  return { kind: 'delivery_unconfirmed', retryable: false, unconfirmed: true };
}

function computeDeliveryRetryAt(classification, attempts, now = Date.now()) {
  if (!classification.retryable) return null;
  const base = classification.kind === 'rate_limited' ? 15 * 60 * 1000 : 2 * 60 * 1000;
  const delay = Math.min(base * 2 ** Math.max(0, Number(attempts || 1) - 1), 6 * 60 * 60 * 1000);
  return new Date(now + delay).toISOString();
}

async function logCommentEvent({ workspaceId, socialCommentId, draftId = null, eventType, actorId = 'system', message, metadata = {} }) {
  await execute(
    `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message, metadata_json)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [workspaceId, socialCommentId, draftId, eventType, actorId, message, JSON.stringify(metadata)]
  ).catch(() => {});
}

/**
 * Executes an approved or autonomous comment reply strictly through Tool Gateway `social.comments.reply`.
 */
async function executeCommentReplyDraft({
  workspaceId,
  draftId,
  actor,
  mode = 'MANUAL',
  manualText = null,
  approvalRef = null,
  forceRetryUnconfirmed = false
}) {
  const wsId = getCurrentWorkspaceId(workspaceId || actor?.workspaceId);

  const draft = await queryOne(
    `SELECT * FROM comment_reply_drafts WHERE id = $1 AND workspace_id = $2`,
    [draftId, wsId]
  );
  if (!draft) {
    throw Object.assign(new Error('Comment reply draft not found in workspace.'), { statusCode: 404 });
  }

  if (draft.status === 'published' && draft.provider_reply_id) {
    return {
      ok: true,
      deduplicated: true,
      status: 'published',
      providerReplyId: draft.provider_reply_id,
      draft
    };
  }

  if (draft.status === 'delivery_unconfirmed' && !forceRetryUnconfirmed) {
    return {
      ok: false,
      status: 'delivery_unconfirmed',
      error: 'Previous delivery outcome could not be confirmed. Verify thread before retrying to prevent duplicate replies.',
      draft
    };
  }

  const socialComment = await queryOne(
    `SELECT * FROM social_comments WHERE id = $1 AND workspace_id = $2`,
    [draft.social_comment_id, wsId]
  );
  if (!socialComment) {
    throw Object.assign(new Error('Associated comment not found.'), { statusCode: 404 });
  }

  if (socialComment.is_own_reply) {
    throw Object.assign(new Error('Refusing to reply to own account comment (self-reply loop guard).'), { statusCode: 400 });
  }

  const candidateText = String(manualText || draft.edited_text || draft.draft_text || '').trim();
  if (!candidateText) {
    throw Object.assign(new Error('Reply text cannot be empty.'), { statusCode: 400 });
  }

  // Always scrub runtime secrets before outbound transmission
  let finalReplyText = guardAiOutput(candidateText);

  // In AUTONOMOUS mode, enforce strict runtime safety & grounding verification before claiming delivery
  if (mode === 'AUTONOMOUS') {
    if (draft.status === 'rejected' || draft.status === 'escalated') {
      throw Object.assign(new Error(`Cannot autonomously publish draft in "${draft.status}" status.`), { statusCode: 403 });
    }
    const channel = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [draft.channel_id, wsId]);
    if (!channel) throw Object.assign(new Error('Connected channel not found.'), { statusCode: 404 });

    const ctx = await buildCommentConversationContext({ workspaceId: wsId, socialComment, channel });
    const ruleRow = draft.matched_rule_id
      ? await queryOne(
          `SELECT * FROM comment_automation_rules WHERE id = $1 AND workspace_id = $2 AND enabled = TRUE`,
          [draft.matched_rule_id, wsId]
        ).catch(() => null)
      : null;

    if (
      ctx.settings.emergency_paused ||
      (ctx.settings.autonomy_mode !== 'autonomous' && ruleRow?.autonomy_mode !== 'autonomous')
    ) {
      return {
        ok: false,
        status: 'pending_approval',
        reason: ctx.settings.emergency_paused ? 'emergency_pause_active' : 'not_in_autonomous_mode',
        draft
      };
    }

    const allowedUrls = ruleRow?.destination_url ? [ruleRow.destination_url] : [];
    const ruleSourceIds = Array.isArray(parseJsonField(ruleRow?.knowledge_source_ids, []))
      ? parseJsonField(ruleRow?.knowledge_source_ids, [])
      : [];
    const kb = await retrieveBusinessKnowledge({
      workspaceId: wsId,
      queryText: `${socialComment.comment_text} ${ctx.postContext.postCaption || ''}`,
      sourceIds: ruleSourceIds.length > 0 ? ruleSourceIds : null
    });
    const guards = runReplyGroundingAndSafetyGuards({
      replyText: finalReplyText,
      factsBlock: kb.factsBlock,
      postContextText: `${ctx.postContext.postTitle || ''}\n${ctx.postContext.postCaption || ''}`,
      recentReplies: ctx.recentAiReplies,
      allowedUrls
    });
    if (!guards.ok) {
      await execute(
        `UPDATE comment_reply_drafts SET status = 'escalated', failure_reason = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3`,
        [guards.reasons.join(', '), draft.id, wsId]
      );
      await execute(
        `UPDATE social_comments SET status = 'escalated', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
        [socialComment.id, wsId]
      );
      return {
        ok: false,
        status: 'escalated',
        reasons: guards.reasons,
        draft
      };
    }
    finalReplyText = guards.sanitizedReply;
  }

  // OpenReply Atomic Pre-Send Delivery Claim
  const allowedClaimStatuses = forceRetryUnconfirmed
    ? `('draft', 'pending_approval', 'approved', 'failed', 'delivery_unconfirmed')`
    : `('draft', 'pending_approval', 'approved', 'failed')`;

  const claimed = await queryOne(
    `UPDATE comment_reply_drafts
     SET status = 'publishing',
         edited_text = COALESCE($3, edited_text),
         final_text = $4,
         delivery_attempts = delivery_attempts + 1,
         updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2 AND status IN ${allowedClaimStatuses}
     RETURNING *`,
    [draft.id, wsId, manualText ? finalReplyText : null, finalReplyText]
  );

  if (!claimed) {
    const fresh = await queryOne(`SELECT * FROM comment_reply_drafts WHERE id = $1 AND workspace_id = $2`, [draft.id, wsId]);
    return {
      ok: fresh?.status === 'published',
      deduplicated: true,
      status: fresh?.status || 'conflict',
      providerReplyId: fresh?.provider_reply_id || null,
      draft: fresh
    };
  }

  await execute(
    `UPDATE social_comments SET status = 'publishing', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
    [socialComment.id, wsId]
  );

  try {
    const targetToolId = draft.delivery_channel === 'private_dm'
      ? 'social.comments.private_dm'
      : 'social.comments.reply';
    const toolRes = await executeTool({
      toolId: targetToolId,
      actor,
      input: {
        commentId: socialComment.platform_comment_id,
        replyText: finalReplyText
      },
      mode,
      idempotencyKey: claimed.idempotency_key,
      approvalRef: approvalRef || claimed.approval_ref || null
    });

    if (toolRes.status === 'pending_approval' || toolRes.approvalRequired) {
      const updated = await queryOne(
        `UPDATE comment_reply_drafts
         SET status = 'pending_approval',
             tool_execution_id = COALESCE($1, tool_execution_id),
             approval_ref = COALESCE($2, approval_ref),
             updated_at = NOW()
         WHERE id = $3 AND workspace_id = $4
         RETURNING *`,
        [toolRes.executionId || null, toolRes.approvalRef || null, draft.id, wsId]
      );
      await execute(
        `UPDATE social_comments SET status = 'pending_approval', updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
        [socialComment.id, wsId]
      );
      await logCommentEvent({
        workspaceId: wsId,
        socialCommentId: socialComment.id,
        draftId: draft.id,
        eventType: 'queued_in_tool_gateway',
        actorId: actor?.id || 'system',
        message: 'Reply held in Tool Gateway pending approval.',
        metadata: { toolExecutionId: toolRes.executionId, approvalRef: toolRes.approvalRef }
      });
      return {
        ok: false,
        status: 'pending_approval',
        approvalRequired: true,
        toolExecutionId: toolRes.executionId,
        approvalRef: toolRes.approvalRef,
        draft: updated
      };
    }

    const providerReplyId = toolRes.result?.replyId || null;
    if (!toolRes.result?.replied || !providerReplyId) {
      throw Object.assign(new Error('Platform API did not confirm reply creation with a reply ID.'), {
        statusCode: 502,
        code: 'DELIVERY_UNCONFIRMED'
      });
    }

    const publishedDraft = await queryOne(
      `UPDATE comment_reply_drafts
       SET status = 'published',
           final_text = $1,
           provider_reply_id = $2,
           tool_execution_id = COALESCE($3, tool_execution_id),
           approval_ref = COALESCE($4, approval_ref),
           verified_at = NOW(),
           failure_reason = NULL,
           next_retry_at = NULL,
           last_error_kind = NULL,
           updated_at = NOW()
       WHERE id = $5 AND workspace_id = $6
       RETURNING *`,
      [finalReplyText, String(providerReplyId), toolRes.executionId || null, toolRes.audit?.approval_ref || approvalRef || null, draft.id, wsId]
    );

    await execute(
      `UPDATE social_comments SET status = 'published', last_error = NULL, next_attempt_at = NULL, updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [socialComment.id, wsId]
    );

    await execute(
      `UPDATE comment_conversations SET turn_count = turn_count + 1, last_message_at = NOW(), updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [socialComment.conversation_id, wsId]
    ).catch(() => {});

    await logCommentEvent({
      workspaceId: wsId,
      socialCommentId: socialComment.id,
      draftId: draft.id,
      eventType: 'reply_published',
      actorId: actor?.id || 'system',
      message: `${draft.delivery_channel === 'private_dm' ? 'Verified private DM sent' : 'Verified public reply published'} (${providerReplyId}).`,
      metadata: {
        providerReplyId,
        toolExecutionId: toolRes.executionId,
        deliveryChannel: draft.delivery_channel || 'public_reply',
        mode
      }
    });

    return {
      ok: true,
      status: 'published',
      providerReplyId: String(providerReplyId),
      toolExecutionId: toolRes.executionId,
      draft: publishedDraft
    };
  } catch (err) {
    const classification = classifyDeliveryError(err);
    const nextDraftStatus = classification.unconfirmed ? 'delivery_unconfirmed' : 'failed';
    // Only autonomous deliveries are retried automatically; manual ones are retried by the human.
    const nextRetryAt = mode === 'AUTONOMOUS'
      ? computeDeliveryRetryAt(classification, claimed.delivery_attempts)
      : null;
    const failureReason = classification.kind === 'auth_expired'
      ? `Account authorization expired or was revoked. Reconnect the ${socialComment.platform} account. (${err.message})`
      : String(err.message || 'Reply delivery failed');

    await execute(
      `UPDATE comment_reply_drafts
       SET status = $1, failure_reason = $2, next_retry_at = $5, last_error_kind = $6, updated_at = NOW()
       WHERE id = $3 AND workspace_id = $4`,
      [nextDraftStatus, failureReason.slice(0, 500), draft.id, wsId, nextRetryAt, classification.kind]
    );

    await execute(
      `UPDATE social_comments SET status = 'failed', last_error = $3, updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [socialComment.id, wsId, failureReason.slice(0, 500)]
    );

    await logCommentEvent({
      workspaceId: wsId,
      socialCommentId: socialComment.id,
      draftId: draft.id,
      eventType: nextDraftStatus,
      actorId: actor?.id || 'system',
      message: `Reply delivery error (${classification.kind}): ${err.message}${nextRetryAt ? ` Retry scheduled at ${nextRetryAt}.` : ''}`,
      metadata: { classification, statusCode: err.statusCode, code: err.code, nextRetryAt }
    });

    return {
      ok: false,
      status: nextDraftStatus,
      classification,
      nextRetryAt,
      error: failureReason
    };
  }
}

module.exports = {
  classifyDeliveryError,
  computeDeliveryRetryAt,
  executeCommentReplyDraft
};
