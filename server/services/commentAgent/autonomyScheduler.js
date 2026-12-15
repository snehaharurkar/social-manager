/**
 * Bounded Autonomous (Mode 4) follow-up processing.
 *
 * `ingestAndProcessComment` handles a comment the first time it is seen. This module handles
 * everything that has to happen *later*, without a human clicking anything:
 *
 *  1. `deferred` comments whose `next_attempt_at` has passed (cooldown / daily limit / quiet hours /
 *     emergency pause cleared) are re-evaluated and published if they are now eligible.
 *  2. `pending_approval` comments on channels that are now in Mode 4 (for example drafted while the
 *     channel was still in Mode 3) are re-evaluated under Mode 4 rules, inside the age window.
 *  3. Failed reply deliveries with a scheduled `next_retry_at` (transient API errors) are retried.
 *
 * Re-evaluation re-uses the stored LLM analysis and draft (no second LLM call), re-runs the
 * deterministic grounding/safety guards and the policy, and publishes only through the Tool Gateway.
 */

const { query, queryOne, execute, parseJsonField } = require('../../db');
const { runWithContext } = require('../requestContext');
const { buildCommentConversationContext } = require('./conversationContext');
const { retrieveBusinessKnowledge } = require('./knowledgeRetriever');
const { runReplyGroundingAndSafetyGuards } = require('./responseGenerator');
const { evaluateCommentEngagementPolicy } = require('./responsePolicy');
const { executeCommentReplyDraft } = require('./commentReplyWorker');
const { getPlatformCommentCapabilities } = require('./platformCapabilities');

const MAX_DELIVERY_ATTEMPTS = 4;

function buildAutonomousActor(workspaceId, settings) {
  return {
    id: settings?.updated_by || 'comment_agent_worker',
    username: 'comment_agent_worker',
    role: 'admin',
    workspaceId,
    authType: 'jwt',
    permissions: ['read:crm', 'write:crm', 'approve:tools']
  };
}

async function logEvent(workspaceId, socialCommentId, draftId, eventType, message, metadata = {}) {
  await execute(
    `INSERT INTO comment_events (workspace_id, social_comment_id, draft_id, event_type, actor_id, message, metadata_json)
     VALUES ($1, $2, $3, $4, 'comment_agent', $5, $6::jsonb)`,
    [workspaceId, socialCommentId, draftId, eventType, message, JSON.stringify(metadata)]
  ).catch(() => {});
}

/**
 * Re-evaluates one stored comment under the channel's current autonomy settings.
 * Returns { decision, reasons, deliveryResult }.
 */
async function reevaluateCommentForAutonomy({ workspaceId, socialCommentId }) {
  const comment = await queryOne(`SELECT * FROM social_comments WHERE id = $1 AND workspace_id = $2`, [
    socialCommentId,
    workspaceId
  ]);
  if (!comment || comment.is_own_reply) return { decision: 'not_found' };
  if (!['deferred', 'pending_approval'].includes(comment.status)) {
    return { decision: 'not_applicable', status: comment.status };
  }

  const channel = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [
    comment.channel_id,
    workspaceId
  ]);
  const analysisRow = await queryOne(
    `SELECT * FROM comment_analysis WHERE social_comment_id = $1 AND workspace_id = $2`,
    [comment.id, workspaceId]
  );
  const draft = await queryOne(
    `SELECT * FROM comment_reply_drafts
     WHERE social_comment_id = $1 AND workspace_id = $2
       AND status IN ('draft', 'pending_approval', 'approved')
     ORDER BY created_at DESC LIMIT 1`,
    [comment.id, workspaceId]
  );
  if (!channel || !analysisRow || !draft) {
    return { decision: 'not_applicable', reason: 'missing_channel_analysis_or_draft' };
  }

  const context = await buildCommentConversationContext({ workspaceId, socialComment: comment, channel });
  const ruleRow = draft.matched_rule_id
    ? await queryOne(
        `SELECT * FROM comment_automation_rules WHERE id = $1 AND workspace_id = $2 AND enabled = TRUE`,
        [draft.matched_rule_id, workspaceId]
      ).catch(() => null)
    : null;
  const rule = ruleRow
    ? { ...ruleRow, knowledge_source_ids: parseJsonField(ruleRow.knowledge_source_ids, []) }
    : null;

  const sourceIds = Array.isArray(rule?.knowledge_source_ids) && rule.knowledge_source_ids.length > 0
    ? rule.knowledge_source_ids
    : null;
  const knowledgeResult = await retrieveBusinessKnowledge({
    workspaceId,
    queryText: `${comment.comment_text} ${context.postContext.postTitle || ''} ${context.postContext.postCaption || ''}`,
    sourceIds
  });

  const replyText = String(draft.edited_text || draft.draft_text || '').trim();
  const guards = runReplyGroundingAndSafetyGuards({
    replyText,
    factsBlock: knowledgeResult.factsBlock,
    postContextText: `${context.postContext.postTitle || ''}\n${context.postContext.postCaption || ''}`,
    // Exclude this draft itself from the anti-repetition corpus.
    recentReplies: context.recentAiReplies.filter((r) => r !== replyText),
    allowedUrls: rule?.destination_url ? [rule.destination_url] : []
  });

  const caps = getPlatformCommentCapabilities(channel);
  const deliveryCheck = draft.delivery_channel === 'private_dm'
    ? { supported: caps.privateDm, unsupportedReason: caps.privateDm ? null : 'private_dm_not_permitted' }
    : { supported: caps.publicReply, unsupportedReason: caps.publicReply ? null : 'public_reply_not_permitted' };

  // Only the model's own escalation flag is an input here; policy reasons stored in the same column
  // by an earlier decision must not be fed back in.
  const modelEscalation = analysisRow.recommended_action === 'escalate_to_human' ? analysisRow.escalation_reason : null;
  const analysis = {
    intent: analysisRow.intent,
    sentiment: analysisRow.sentiment,
    language: analysisRow.language,
    confidence: Number(analysisRow.confidence || 0),
    knowledge_gaps: parseJsonField(analysisRow.knowledge_gaps, []),
    knowledge_sources: parseJsonField(analysisRow.knowledge_sources, []),
    escalation_reason: modelEscalation,
    suggested_response: replyText
  };

  const policy = evaluateCommentEngagementPolicy({
    commentText: comment.comment_text,
    analysis,
    guards,
    knowledgeResult,
    context: { ...context, isOwnReply: false, ruleOverride: rule, deliveryCheck }
  });

  const effectiveMode = rule?.autonomy_mode || context.settings.autonomy_mode;
  if (effectiveMode !== 'autonomous') {
    return { decision: 'not_autonomous', reasons: policy.reasons };
  }

  const statusByDecision = {
    auto_publish_candidate: ['approved', 'approved'],
    escalate: ['escalated', 'escalated'],
    skip: ['skipped', 'draft'],
    defer: ['deferred', 'draft'],
    ignore: ['ignored', 'draft']
  };
  const [commentStatus, draftStatus] = statusByDecision[policy.decision] || ['skipped', 'draft'];

  await execute(
    `UPDATE comment_analysis
     SET requires_approval = $1, recommended_action = $2, risk_level = $3
     WHERE id = $4 AND workspace_id = $5`,
    [Boolean(policy.requiresApproval), policy.recommendedAction, policy.riskLevel, analysisRow.id, workspaceId]
  );
  await execute(
    `UPDATE comment_reply_drafts
     SET status = $1,
         approved_by = CASE WHEN $1 = 'approved' THEN COALESCE(approved_by, $4) ELSE approved_by END,
         approved_at = CASE WHEN $1 = 'approved' THEN COALESCE(approved_at, NOW()) ELSE approved_at END,
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [draftStatus, draft.id, workspaceId, context.settings.updated_by || 'autonomous_policy']
  );
  await execute(
    `UPDATE social_comments
     SET status = $1, agent_decision = $2, agent_reasons = $3::jsonb, next_attempt_at = $4,
         process_attempts = process_attempts + 1, updated_at = NOW()
     WHERE id = $5 AND workspace_id = $6`,
    [
      commentStatus,
      policy.decision,
      JSON.stringify(policy.reasons || []),
      policy.decision === 'defer' ? policy.retryAt || null : null,
      comment.id,
      workspaceId
    ]
  );
  await logEvent(
    workspaceId,
    comment.id,
    draft.id,
    `autonomy_reevaluated_${policy.decision}`,
    `Mode 4 re-evaluation (previous status "${comment.status}"): ${policy.decision}.`,
    { reasons: policy.reasons, previousStatus: comment.status, retryAt: policy.retryAt || null }
  );

  let deliveryResult = null;
  if (policy.decision === 'auto_publish_candidate') {
    deliveryResult = await executeCommentReplyDraft({
      workspaceId,
      draftId: draft.id,
      actor: buildAutonomousActor(workspaceId, context.settings),
      mode: 'AUTONOMOUS'
    });
  }
  return { decision: policy.decision, reasons: policy.reasons, deliveryResult };
}

/**
 * Retries a reply whose delivery failed with a retryable error (rate limit, 5xx before send,
 * refreshed token). Ambiguous outcomes (`delivery_unconfirmed`) are never retried automatically.
 */
async function retryFailedDelivery({ workspaceId, draft }) {
  const settings = await queryOne(
    `SELECT * FROM comment_agent_settings WHERE workspace_id = $1 AND channel_id = $2`,
    [workspaceId, draft.channel_id]
  );
  if (!settings || settings.autonomy_mode !== 'autonomous' || settings.emergency_paused) {
    return { skipped: true, reason: 'channel_not_autonomous' };
  }
  if (Number(draft.delivery_attempts || 0) >= MAX_DELIVERY_ATTEMPTS) {
    await execute(
      `UPDATE comment_reply_drafts SET next_retry_at = NULL, updated_at = NOW() WHERE id = $1 AND workspace_id = $2`,
      [draft.id, workspaceId]
    );
    await logEvent(workspaceId, draft.social_comment_id, draft.id, 'delivery_retries_exhausted',
      `Gave up after ${draft.delivery_attempts} delivery attempts. Last error: ${draft.failure_reason || 'unknown'}.`);
    return { skipped: true, reason: 'max_attempts' };
  }
  // Restore the bounded-autonomy approval state the Tool Gateway re-verifies.
  await execute(
    `UPDATE comment_reply_drafts SET status = 'approved', next_retry_at = NULL, updated_at = NOW()
     WHERE id = $1 AND workspace_id = $2 AND status = 'failed'`,
    [draft.id, workspaceId]
  );
  await logEvent(workspaceId, draft.social_comment_id, draft.id, 'delivery_retry_started',
    `Retrying reply delivery (attempt ${Number(draft.delivery_attempts || 0) + 1}).`);
  return await executeCommentReplyDraft({
    workspaceId,
    draftId: draft.id,
    actor: buildAutonomousActor(workspaceId, settings),
    mode: 'AUTONOMOUS'
  });
}

/**
 * Worker entry point (called from the `comment.engagement` cron sweep).
 */
async function processDueAutonomousComments({ limit = 25 } = {}) {
  const due = await query(
    `SELECT sc.id, sc.workspace_id
     FROM social_comments sc
     JOIN comment_agent_settings cas
       ON cas.workspace_id = sc.workspace_id AND cas.channel_id = sc.channel_id
     JOIN channels c ON c.id = sc.channel_id AND c.workspace_id = sc.workspace_id
     WHERE c.status = 'active'
       AND cas.autonomy_mode = 'autonomous'
       AND cas.emergency_paused = FALSE
       AND sc.is_own_reply = FALSE
       AND COALESCE(sc.commented_at, sc.created_at) >= NOW() - make_interval(hours => GREATEST(cas.max_comment_age_hours, 1))
       AND (
         (sc.status = 'deferred' AND (sc.next_attempt_at IS NULL OR sc.next_attempt_at <= NOW()))
         OR (sc.status = 'pending_approval' AND EXISTS (
           SELECT 1 FROM comment_reply_drafts d
           WHERE d.social_comment_id = sc.id AND d.workspace_id = sc.workspace_id
             AND d.status = 'pending_approval' AND d.tool_execution_id IS NULL
         ))
       )
     ORDER BY COALESCE(sc.next_attempt_at, sc.created_at) ASC
     LIMIT $1`,
    [limit]
  ).catch(() => []);

  const results = [];
  for (const row of due) {
    try {
      const r = await runWithContext({ workspaceId: row.workspace_id }, () =>
        reevaluateCommentForAutonomy({ workspaceId: row.workspace_id, socialCommentId: row.id })
      );
      results.push({ id: row.id, decision: r.decision, published: r.deliveryResult?.ok === true });
    } catch (err) {
      await execute(
        `UPDATE social_comments SET last_error = $1, next_attempt_at = NOW() + INTERVAL '10 minutes', updated_at = NOW()
         WHERE id = $2 AND workspace_id = $3`,
        [String(err.message || err).slice(0, 500), row.id, row.workspace_id]
      ).catch(() => {});
      results.push({ id: row.id, error: err.message });
    }
  }

  const dueDrafts = await query(
    `SELECT d.*
     FROM comment_reply_drafts d
     JOIN comment_agent_settings cas ON cas.workspace_id = d.workspace_id AND cas.channel_id = d.channel_id
     WHERE d.status = 'failed' AND d.next_retry_at IS NOT NULL AND d.next_retry_at <= NOW()
       AND cas.autonomy_mode = 'autonomous' AND cas.emergency_paused = FALSE
     ORDER BY d.next_retry_at ASC
     LIMIT $1`,
    [limit]
  ).catch(() => []);
  const retries = [];
  for (const d of dueDrafts) {
    try {
      const r = await runWithContext({ workspaceId: d.workspace_id }, () =>
        retryFailedDelivery({ workspaceId: d.workspace_id, draft: d })
      );
      retries.push({ draftId: d.id, status: r.status || (r.skipped ? 'skipped' : null), ok: r.ok === true });
    } catch (err) {
      retries.push({ draftId: d.id, error: err.message });
    }
  }

  return { reevaluated: results.length, results, deliveryRetries: retries.length, retries };
}

module.exports = {
  MAX_DELIVERY_ATTEMPTS,
  reevaluateCommentForAutonomy,
  retryFailedDelivery,
  processDueAutonomousComments
};
