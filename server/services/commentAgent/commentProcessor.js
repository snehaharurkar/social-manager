/**
 * Central AI Comment Engagement Orchestrator for SocialManager.
 *
 * Pipeline:
 * 1. Normalize platform comment + self-reply loop detection + duplicate suppression
 * 2. Thread & conversation state tracking (`comment_conversations`, `social_comments`, `comments`)
 * 3. Context assembly + centralized grounded business knowledge retrieval
 * 4. Semantic understanding & reply drafting via Phase 2.1 AI Runtime (`runAiTask`)
 * 5. Deterministic grounding & safety guards (with single style-variance rewrite when clean)
 * 6. Policy & autonomy evaluation (`disabled`, `suggestions_only`, `approval_required`, `autonomous`)
 * 7. CRM lead qualification & duplicate-safe sync (`instagram_leads`, `comment_lead_links`)
 * 8. Verified outbound execution strictly through Tool Gateway (`commentReplyWorker.js` / `pg-boss`)
 */

const crypto = require('node:crypto');
const { queryOne, execute, parseJsonField } = require('../../db');
const { runWithContext, getCurrentWorkspaceId } = require('../requestContext');
const { enqueueJob } = require('../../jobs/boss');
const { QUEUES } = require('../../jobs/queues');
const { buildCommentConversationContext } = require('./conversationContext');
const { retrieveBusinessKnowledge } = require('./knowledgeRetriever');
const { analyzeAndDraftCommentReply, rewriteCommentReply } = require('./conversationEngine');
const { runReplyGroundingAndSafetyGuards } = require('./responseGenerator');
const { evaluateCommentEngagementPolicy } = require('./responsePolicy');
const { qualifyAndSyncCommentLead } = require('./leadQualification');
const { executeCommentReplyDraft } = require('./commentReplyWorker');
const { getMatchingRulesForComment, matchAutomationRules } = require('./ruleMatcher');

function checkIsOwnAccountReply({ normalizedComment, channel, existingProviderReplyIds = [] }) {
  const authorId = String(normalizedComment.authorId || '').trim();
  const authorUser = String(normalizedComment.authorUsername || '').trim().toLowerCase().replace(/^@/, '');
  const meta = parseJsonField(channel.metadata, {});

  const ownIds = new Set(
    [channel.platform_id, meta.igUserId, meta.pageId, meta.channelId]
      .filter(Boolean)
      .map((v) => String(v).trim())
  );
  if (authorId && ownIds.has(authorId)) return true;

  const ownUsernames = new Set(
    [channel.username, meta.username]
      .filter(Boolean)
      .map((v) => String(v).trim().toLowerCase().replace(/^@/, ''))
  );
  if (authorUser && ownUsernames.has(authorUser)) return true;

  if (existingProviderReplyIds.includes(String(normalizedComment.platformCommentId))) {
    return true;
  }

  return false;
}

async function resolveOrCreateConversation({ workspaceId, channel, normalizedComment }) {
  const participantId = normalizedComment.authorId ? String(normalizedComment.authorId) : null;
  const participantUsername = normalizedComment.authorUsername
    ? String(normalizedComment.authorUsername).replace(/^@/, '')
    : null;
  const participantName = String(normalizedComment.authorName || participantUsername || 'User');
  const postId = String(normalizedComment.postId || '');

  // Check if replying under a parent comment conversation first
  if (normalizedComment.parentCommentId) {
    const parentRow = await queryOne(
      `SELECT conversation_id FROM social_comments
       WHERE workspace_id = $1 AND channel_id = $2 AND platform_comment_id = $3 AND conversation_id IS NOT NULL
       LIMIT 1`,
      [workspaceId, channel.id, String(normalizedComment.parentCommentId)]
    );
    if (parentRow?.conversation_id) {
      const existing = await queryOne(
        `UPDATE comment_conversations
         SET turn_count = turn_count + 1, last_message_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2
         RETURNING *`,
        [parentRow.conversation_id, workspaceId]
      );
      if (existing) return existing;
    }
  }

  const lookup = await queryOne(
    `SELECT * FROM comment_conversations
     WHERE workspace_id = $1 AND channel_id = $2 AND platform = $3 AND post_id = $4
       AND (
         ($5 <> '' AND participant_id = $5)
         OR ($6 <> '' AND LOWER(participant_username) = LOWER($6))
         OR (participant_id IS NULL AND participant_username IS NULL AND LOWER(participant_name) = LOWER($7))
       )
     ORDER BY updated_at DESC
     LIMIT 1`,
    [
      workspaceId,
      channel.id,
      channel.platform,
      postId,
      participantId || '',
      participantUsername || '',
      participantName
    ]
  );

  if (lookup) {
    return await queryOne(
      `UPDATE comment_conversations
       SET turn_count = turn_count + 1, last_message_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND workspace_id = $2
       RETURNING *`,
      [lookup.id, workspaceId]
    );
  }

  const convId = crypto.randomUUID();
  return await queryOne(
    `INSERT INTO comment_conversations (
      id, workspace_id, channel_id, platform, post_id, participant_id, participant_username, participant_name, turn_count, last_message_at
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,NOW())
    RETURNING *`,
    [convId, workspaceId, channel.id, channel.platform, postId, participantId, participantUsername, participantName]
  );
}

/**
 * Full pipeline ingestion for an Instagram, Facebook, or YouTube comment.
 */
async function ingestAndProcessComment({
  workspaceId,
  channel,
  normalizedComment,
  autoExecute = true,
  queueReplyExecution = false,
  actor = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId || channel?.workspace_id);

  return await runWithContext({ workspaceId: wsId }, async () => {
    const platformCommentId = String(normalizedComment.platformCommentId || '').trim();
    if (!platformCommentId) {
      throw new Error('Normalized comment missing platformCommentId.');
    }

    // 1. Deduplication check
    const existingComment = await queryOne(
      `SELECT * FROM social_comments WHERE workspace_id = $1 AND platform = $2 AND platform_comment_id = $3`,
      [wsId, channel.platform, platformCommentId]
    );
    const latestAnalysisEvent = existingComment?.status === 'failed'
      ? await queryOne(
          `SELECT event_type FROM comment_events
           WHERE workspace_id = $1 AND social_comment_id = $2
             AND event_type IN ('analysis_failed', 'analysis_completed')
           ORDER BY created_at DESC LIMIT 1`,
          [wsId, existingComment.id]
        )
      : null;
    const retryableAnalysisFailure = latestAnalysisEvent?.event_type === 'analysis_failed';
    if (existingComment && !retryableAnalysisFailure) {
      const updatedExisting = await queryOne(
        `UPDATE social_comments SET duplicate_count = duplicate_count + 1, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [existingComment.id]
      );
      await execute(
        `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
         VALUES ($1, $2, 'duplicate_comment_suppressed', 'comment_agent', 'Duplicate comment delivery suppressed cleanly.', '{}'::jsonb)`,
        [wsId, existingComment.id]
      ).catch(() => {});
      return {
        deduplicated: true,
        socialComment: updatedExisting || existingComment,
        decision: 'duplicate_suppressed'
      };
    }

    // 2. Check own-account self-reply loop guard
    const recentProviderIdsRows = await queryOne(
      `SELECT ARRAY_AGG(provider_reply_id) AS ids
       FROM comment_reply_drafts
       WHERE workspace_id = $1 AND channel_id = $2 AND provider_reply_id IS NOT NULL`,
      [wsId, channel.id]
    ).catch(() => null);
    const isOwnReply =
      Boolean(normalizedComment.isOwnReply) ||
      checkIsOwnAccountReply({
        normalizedComment,
        channel,
        existingProviderReplyIds: recentProviderIdsRows?.ids || []
      });

    // 3. Conversation upsert + store `social_comments` + mirror to legacy `comments` table
    const conversation = existingComment?.conversation_id
      ? await queryOne('SELECT * FROM comment_conversations WHERE id = $1 AND workspace_id = $2', [existingComment.conversation_id, wsId])
      : await resolveOrCreateConversation({ workspaceId: wsId, channel, normalizedComment });
    const socialCommentId = existingComment?.id || crypto.randomUUID();

    const socialComment = existingComment
      ? await queryOne(
          `UPDATE social_comments SET status = 'analyzing', duplicate_count = duplicate_count + 1, updated_at = NOW()
           WHERE id = $1 AND workspace_id = $2 RETURNING *`,
          [existingComment.id, wsId]
        )
      : await queryOne(
      `INSERT INTO social_comments (
        id, workspace_id, channel_id, platform, platform_comment_id, parent_comment_id, root_comment_id,
        post_id, post_title, post_caption, author_id, author_username, author_name,
        comment_text, commented_at, conversation_id, status, is_own_reply, raw_metadata
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19::jsonb)
      RETURNING *`,
      [
        socialCommentId,
        wsId,
        channel.id,
        channel.platform,
        platformCommentId,
        normalizedComment.parentCommentId || null,
        normalizedComment.rootCommentId || normalizedComment.parentCommentId || platformCommentId,
        String(normalizedComment.postId || ''),
        normalizedComment.postTitle || null,
        normalizedComment.postCaption || null,
        normalizedComment.authorId || null,
        normalizedComment.authorUsername ? String(normalizedComment.authorUsername).replace(/^@/, '') : null,
        String(normalizedComment.authorName || normalizedComment.authorUsername || 'User'),
        String(normalizedComment.commentText || ''),
        normalizedComment.commentedAt || new Date().toISOString(),
        conversation.id,
        isOwnReply ? 'ignored' : 'analyzing',
        isOwnReply,
        JSON.stringify(normalizedComment.rawMetadata || {})
      ]
    );

    // Sync into legacy comments table for backward-compatible Inbox/Tool Gateway queries
    await execute(
      `INSERT INTO comments (
        id, workspace_id, channel_id, platform, post_id, post_title,
        author_name, author_avatar, text, published_at, replied, reply_text
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,'',$8,$9,$10,NULL)
      ON CONFLICT (id) DO NOTHING`,
      [
        platformCommentId,
        wsId,
        channel.id,
        channel.platform,
        String(normalizedComment.postId || ''),
        normalizedComment.postTitle || normalizedComment.postCaption || `${channel.platform} post`,
        String(normalizedComment.authorName || normalizedComment.authorUsername || 'User'),
        String(normalizedComment.commentText || ''),
        normalizedComment.commentedAt || new Date().toISOString(),
        isOwnReply ? 1 : 0
      ]
    ).catch(() => {});

    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
       VALUES ($1, $2, $3, 'comment_agent', $4, $5::jsonb)`,
      [
        wsId,
        socialComment.id,
        existingComment ? 'analysis_retry_started' : 'comment_received',
        isOwnReply
          ? 'Ignored own account reply (loop guard).'
          : existingComment
            ? 'Retrying analysis for a comment whose previous AI analysis failed.'
            : 'Comment persisted and queued for AI analysis.',
        JSON.stringify({ platform: channel.platform, platformCommentId, isOwnReply, retry: Boolean(existingComment) })
      ]
    ).catch(() => {});

    if (isOwnReply) {
      return {
        deduplicated: false,
        socialComment,
        conversation,
        decision: 'ignore',
        reasons: ['own_account_reply']
      };
    }

    // 4. Context assembly, matching automation rules & knowledge retrieval
    const context = await buildCommentConversationContext({ workspaceId: wsId, socialComment, channel });
    const matchingRules = await getMatchingRulesForComment({
      workspaceId: wsId,
      channelId: channel.id,
      postId: socialComment.post_id
    });
    if (context.settings.autonomy_mode === 'disabled' && matchingRules.length === 0) {
      const disabledComment = await queryOne(
        `UPDATE social_comments SET status = 'ignored', updated_at = NOW() WHERE id = $1 RETURNING *`,
        [socialComment.id]
      );
      return {
        deduplicated: false,
        socialComment: disabledComment,
        conversation,
        decision: 'disabled',
        reasons: ['account_agent_disabled']
      };
    }

    // Mode 4: never spend an LLM call (or reply) on comments older than the autonomy window.
    // This keeps the first sync after enabling Mode 4 from answering months-old comments.
    const maxAgeHours = Number(context.settings.max_comment_age_hours ?? 72);
    if (
      context.settings.autonomy_mode === 'autonomous' &&
      matchingRules.length === 0 &&
      maxAgeHours > 0 &&
      Number.isFinite(context.commentAgeHours) &&
      context.commentAgeHours > maxAgeHours
    ) {
      const reasons = [`comment_too_old:${Math.round(context.commentAgeHours)}h>${maxAgeHours}h`];
      const skippedComment = await queryOne(
        `UPDATE social_comments
         SET status = 'skipped', agent_decision = 'skip', agent_reasons = $2::jsonb, updated_at = NOW()
         WHERE id = $1 RETURNING *`,
        [socialComment.id, JSON.stringify(reasons)]
      );
      await execute(
        `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
         VALUES ($1, $2, 'policy_skip', 'comment_agent', $3, $4::jsonb)`,
        [wsId, socialComment.id, 'Skipped without analysis: older than the Mode 4 reply window.', JSON.stringify({ reasons })]
      ).catch(() => {});
      return { deduplicated: false, socialComment: skippedComment, conversation, decision: 'skip', reasons };
    }

    const configuredSourceIds = Array.from(
      new Set(matchingRules.flatMap((r) => (Array.isArray(r.knowledge_source_ids) ? r.knowledge_source_ids : [])))
    );

    const knowledgeResult = await retrieveBusinessKnowledge({
      workspaceId: wsId,
      queryText: `${socialComment.comment_text} ${context.postContext.postTitle || ''} ${context.postContext.postCaption || ''}`,
      sourceIds: configuredSourceIds.length > 0 ? configuredSourceIds : null
    });
    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
       VALUES ($1, $2, 'knowledge_retrieved', 'comment_agent', $3, $4::jsonb)`,
      [
        wsId,
        socialComment.id,
        `Retrieved ${knowledgeResult.sources.length} business knowledge source(s).`,
        JSON.stringify({ sourceCount: knowledgeResult.sources.length, hasRelevantCoverage: knowledgeResult.hasRelevantCoverage })
      ]
    );

    // 5. Semantic AI analysis + draft generation via Phase 2.1 AI Runtime
    const aiOut = await analyzeAndDraftCommentReply({
      workspaceId: wsId,
      comment: socialComment,
      context,
      knowledgeResult
    });
    if (!aiOut.ok && !aiOut.blockedByGuard) {
      const errorMessage = String(aiOut.error || 'AI Runtime did not return a valid analysis.').slice(0, 500);
      const failedComment = await queryOne(
        `UPDATE social_comments SET status = 'failed', updated_at = NOW() WHERE id = $1 AND workspace_id = $2 RETURNING *`,
        [socialComment.id, wsId]
      );
      await execute(
        `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
         VALUES ($1, $2, 'analysis_failed', 'comment_agent', $3, $4::jsonb)`,
        [
          wsId,
          socialComment.id,
          `Comment analysis failed: ${errorMessage}`,
          JSON.stringify({ requestId: aiOut.requestId || null, provider: aiOut.provider || null, model: aiOut.model || null })
        ]
      );
      throw Object.assign(new Error(`Comment analysis failed: ${errorMessage}`), {
        statusCode: 502,
        code: 'COMMENT_ANALYSIS_UNAVAILABLE',
        socialComment: failedComment || socialComment
      });
    }

    const analysis = { ...aiOut.analysis };

    // 5b. Check configured Link Automation & AI Reply rules
    const ruleMatch = matchAutomationRules({
      rules: matchingRules,
      commentText: socialComment.comment_text,
      analysis,
      authorName: socialComment.author_name,
      channel
    });
    const allowedUrls = [];
    if (ruleMatch.matchedRule && ruleMatch.ruleType === 'link_automation' && ruleMatch.renderedReply) {
      analysis.suggested_response = ruleMatch.renderedReply;
      analysis.knowledge_gaps = [];
      analysis.escalation_reason = null;
      if (ruleMatch.matchedRule.destination_url) {
        allowedUrls.push(ruleMatch.matchedRule.destination_url);
      }
      await execute(
        `UPDATE comment_automation_rules
         SET match_count = match_count + 1, last_triggered_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [ruleMatch.matchedRule.id, wsId]
      ).catch(() => {});
    } else if (ruleMatch.matchedRule && ruleMatch.ruleType === 'ai_reply') {
      await execute(
        `UPDATE comment_automation_rules
         SET match_count = match_count + 1, last_triggered_at = NOW(), updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [ruleMatch.matchedRule.id, wsId]
      ).catch(() => {});
    }

    // 6. Grounding & safety verification (and one clean rewrite if repetitive/AI-tell)
    let guards = runReplyGroundingAndSafetyGuards({
      replyText: analysis.suggested_response,
      factsBlock: knowledgeResult.factsBlock,
      postContextText: `${context.postContext.postTitle || ''}\n${context.postContext.postCaption || ''}`,
      recentReplies: context.recentAiReplies,
      allowedUrls
    });

    if (
      guards.ok &&
      !ruleMatch.renderedReply &&
      (guards.repetitive || guards.aiTellHits.length > 0 || guards.excessiveEmojis) &&
      analysis.suggested_response
    ) {
      const rewritten = await rewriteCommentReply({
        workspaceId: wsId,
        draftReply: guards.sanitizedReply,
        comment: socialComment,
        context,
        knowledgeResult,
        rewriteReasons: guards.reasons.length > 0 ? guards.reasons : ['ai_tell_phrasing']
      });
      if (rewritten && rewritten !== guards.sanitizedReply) {
        analysis.suggested_response = rewritten;
        guards = runReplyGroundingAndSafetyGuards({
          replyText: rewritten,
          factsBlock: knowledgeResult.factsBlock,
          postContextText: `${context.postContext.postTitle || ''}\n${context.postContext.postCaption || ''}`,
          recentReplies: context.recentAiReplies,
          allowedUrls
        });
      }
    }

    // 7. Policy & autonomy evaluation
    const policy = evaluateCommentEngagementPolicy({
      commentText: socialComment.comment_text,
      analysis,
      guards,
      knowledgeResult,
      context: {
        ...context,
        isOwnReply,
        ruleOverride: ruleMatch.matchedRule,
        deliveryCheck: ruleMatch.delivery
      }
    });

    // 8. Save analysis
    const analysisId = crypto.randomUUID();
    const savedAnalysis = await queryOne(
      `INSERT INTO comment_analysis (
        id, workspace_id, social_comment_id, intent, sentiment, language, confidence,
        risk_level, recommended_action, requires_approval, escalation_reason,
        knowledge_sources, knowledge_gaps, guard_findings, ai_request_id, provider, model
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,$13::jsonb,$14::jsonb,$15,$16,$17)
      RETURNING *`,
      [
        analysisId,
        wsId,
        socialComment.id,
        analysis.intent,
        analysis.sentiment,
        analysis.language,
        Number(analysis.confidence || 0),
        policy.riskLevel,
        policy.recommendedAction,
        Boolean(policy.requiresApproval),
        analysis.escalation_reason || (policy.decision === 'escalate' ? policy.reasons.join(', ') : null),
        JSON.stringify(
          analysis.knowledge_sources.length > 0
            ? analysis.knowledge_sources
            : knowledgeResult.sources.map((s) => `${s.source}:${s.title}`)
        ),
        JSON.stringify(analysis.knowledge_gaps || []),
        JSON.stringify(guards),
        aiOut.requestId || null,
        aiOut.provider || null,
        aiOut.model || null
      ]
    );
    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
       VALUES ($1, $2, 'analysis_completed', 'comment_agent', $3, $4::jsonb)`,
      [
        wsId,
        socialComment.id,
        `Comment analysis completed with intent "${analysis.intent}".`,
        JSON.stringify({ requestId: aiOut.requestId || null, provider: aiOut.provider || null, model: aiOut.model || null })
      ]
    );

    // 9. CRM lead qualification & duplicate-safe sync
    const leadLink = await qualifyAndSyncCommentLead({
      workspaceId: wsId,
      channel,
      socialComment,
      conversation,
      analysis
    }).catch((err) => {
      console.warn('[CommentAgent] Lead qualification failed:', err.message);
      return null;
    });

    // 10. Persist draft + status transitions
    let nextCommentStatus = 'analyzed';
    let draftStatus = 'draft';
    let approvedBy = null;
    let approvedAt = null;

    if (policy.decision === 'ignore') {
      nextCommentStatus = 'ignored';
    } else if (policy.decision === 'escalate') {
      nextCommentStatus = 'escalated';
      draftStatus = 'escalated';
    } else if (policy.decision === 'suggest_only') {
      nextCommentStatus = 'analyzed';
      draftStatus = 'draft';
    } else if (policy.decision === 'require_approval') {
      nextCommentStatus = 'pending_approval';
      draftStatus = 'pending_approval';
    } else if (policy.decision === 'auto_publish_candidate') {
      nextCommentStatus = 'approved';
      draftStatus = 'approved';
      approvedBy = context.settings.updated_by || 'autonomous_policy';
      approvedAt = new Date().toISOString();
    } else if (policy.decision === 'skip') {
      // Mode 4: not eligible for an autonomous reply. Keep the draft as a plain suggestion
      // (a human may still send it manually), but never put it in the approval queue.
      nextCommentStatus = 'skipped';
      draftStatus = 'draft';
    } else if (policy.decision === 'defer') {
      // Mode 4: temporarily blocked (cooldown, daily limit, quiet hours, pause). Retried automatically.
      nextCommentStatus = 'deferred';
      draftStatus = 'draft';
    }

    let draft = null;
    if (policy.decision !== 'ignore') {
      const draftId = crypto.randomUUID();
      const draftText = guards.sanitizedReply || analysis.suggested_response || 'Escalated for human review — please respond manually.';
      const idempotencyKey = `comment_reply:${wsId}:${channel.platform}:${platformCommentId}`;
      const deliveryChannel = ruleMatch.delivery?.deliveryChannel || 'public_reply';
      const deliveryFallbackUsed = Boolean(ruleMatch.delivery?.fallbackUsed);
      draft = await queryOne(
        `INSERT INTO comment_reply_drafts (
          id, workspace_id, social_comment_id, channel_id, platform,
          draft_text, status, idempotency_key, approved_by, approved_at,
          matched_rule_id, delivery_channel, delivery_fallback_used
        ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
        RETURNING *`,
        [
          draftId,
          wsId,
          socialComment.id,
          channel.id,
          channel.platform,
          draftText,
          draftStatus,
          idempotencyKey,
          approvedBy,
          approvedAt,
          ruleMatch.matchedRule?.id || null,
          deliveryChannel,
          deliveryFallbackUsed
        ]
      );
      await execute(
        `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message, metadata_json)
         VALUES ($1, $2, $3, 'reply_generated', 'comment_agent', $4, $5::jsonb)`,
        [
          wsId,
          socialComment.id,
          draft.id,
          ruleMatch.matchedRule
            ? `Reply generated via rule "${ruleMatch.matchedRule.name}" (${ruleMatch.matchReason}).`
            : 'Grounded reply draft generated.',
          JSON.stringify({
            decision: policy.decision,
            matchedRuleId: ruleMatch.matchedRule?.id || null,
            deliveryChannel,
            deliveryFallbackUsed,
            unsupportedReason: ruleMatch.delivery?.unsupportedReason || null
          })
        ]
      );
    }

    const updatedComment = await queryOne(
      `UPDATE social_comments
       SET status = $1,
           agent_decision = $3,
           agent_reasons = $4::jsonb,
           next_attempt_at = $5,
           process_attempts = process_attempts + 1,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $2 RETURNING *`,
      [
        nextCommentStatus,
        socialComment.id,
        policy.decision,
        JSON.stringify(policy.reasons || []),
        policy.decision === 'defer' ? policy.retryAt || null : null
      ]
    );

    await execute(
      `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message, metadata_json)
       VALUES ($1, $2, $3, $4, 'comment_agent', $5, $6::jsonb)`,
      [
        wsId,
        socialComment.id,
        draft?.id || null,
        `policy_${policy.decision}`,
        `AI classified intent="${analysis.intent}" (${Math.round(Number(analysis.confidence || 0) * 100)}%); policy=${policy.decision}.`,
        JSON.stringify({ decision: policy.decision, reasons: policy.reasons, riskLevel: policy.riskLevel })
      ]
    ).catch(() => {});

    // 11. Bounded Autonomous execution strictly through Tool Gateway (or via pg-boss queue)
    let deliveryResult = null;
    if (policy.decision === 'auto_publish_candidate' && draft && autoExecute) {
      if (queueReplyExecution) {
        await enqueueJob(QUEUES.COMMENT_ENGAGEMENT, {
          action: 'publish_draft',
          workspaceId: wsId,
          draftId: draft.id,
          actor: actor || {
            id: context.settings.updated_by || 'comment_agent_worker',
            username: 'comment_agent_worker',
            role: 'admin',
            workspaceId: wsId,
            authType: 'jwt',
            permissions: ['read:crm', 'write:crm', 'approve:tools']
          },
          mode: 'AUTONOMOUS'
        });
      } else {
        const autonomousActor = actor || {
          id: context.settings.updated_by || 'comment_agent_worker',
          username: 'comment_agent_worker',
          role: 'admin',
          workspaceId: wsId,
          authType: 'jwt',
          permissions: ['read:crm', 'write:crm', 'approve:tools']
        };
        deliveryResult = await executeCommentReplyDraft({
          workspaceId: wsId,
          draftId: draft.id,
          actor: autonomousActor,
          mode: 'AUTONOMOUS'
        });
      }
    }

    const finalComment = await queryOne(`SELECT * FROM social_comments WHERE id = $1`, [socialComment.id]);
    const finalDraft = draft ? await queryOne(`SELECT * FROM comment_reply_drafts WHERE id = $1`, [draft.id]) : null;

    return {
      deduplicated: false,
      socialComment: finalComment || updatedComment,
      conversation,
      analysis: savedAnalysis,
      guards,
      policy,
      draft: finalDraft || draft,
      leadLink,
      deliveryResult
    };
  });
}

module.exports = {
  checkIsOwnAccountReply,
  resolveOrCreateConversation,
  ingestAndProcessComment
};
