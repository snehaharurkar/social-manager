/**
 * Autonomy, Escalation & Risk Policy Evaluator for SocialManager Comment Engagement Agent.
 *
 * Adapted from OpenSetter (`lib/ai-setter/safety.ts` `evaluateAutoSendSafety` - MIT License)
 * and Meta YouTube Comment MCP (`comment_bot.py` `route` - MIT License).
 * Works alongside (never bypasses) Phase 2.2 Centralized Tool Gateway (`toolPolicy.js`).
 */

const { detectPromptInjection } = require('../promptGuard');

const ALWAYS_ESCALATE_INTENTS = new Set([
  'refund_request',
  'complaint',
  'human_assistance_request'
]);

const SENSITIVE_TEXT_PATTERNS = [
  /\b(refund|chargeback|money[- ]?back|cancel(?:lation)?\s+fee)\b/i,
  /\b(lawsuit|lawyer|attorney|legal\s+action|sue|court|consumer\s+forum|fraud|scam)\b/i,
  /\b(credit\s*card|bank\s*account|iban|cvv|password|otp|api\s*key|secret\s*key)\b/i
];

const IGNORE_SPAM_INTENTS = new Set(['spam', 'irrelevant_content']);

// Reasons that need a human to look at the comment (Modes 2 and 3, unchanged behaviour).
const ESCALATION_REASON_PREFIXES = [
  'mandatory_escalation',
  'prompt_injection',
  'missing_knowledge',
  'contradictory_knowledge',
  'sensitive_or_financial',
  'blocked_topic',
  'model_escalation',
  'unsupported_delivery'
];

// Mode 4 escalates the same safety cases, plus failed grounding guards and complaints, because no
// human sees the reply before it goes out. An unsupported delivery channel is a platform restriction,
// so in Mode 4 it is skipped (recorded) rather than escalated.
const AUTONOMOUS_ESCALATION_REASON_PREFIXES = [
  ...ESCALATION_REASON_PREFIXES.filter((p) => p !== 'unsupported_delivery'),
  'guard_failed',
  'negative_feedback_requires_review'
];

// Mode 4: permanently ineligible for an autonomous reply. Recorded and skipped, never queued for approval.
const SKIP_REASON_PREFIXES = [
  'confidence_below_threshold',
  'intent_not_allowed_for_auto',
  'unsupported_language',
  'unsupported_delivery',
  'comment_too_old',
  'already_replied_by_owner'
];

// Mode 4: temporarily blocked. Recorded and retried automatically at `retryAt`.
const DEFER_REASON_PREFIXES = [
  'participant_cooldown_active',
  'daily_reply_limit_reached',
  'within_quiet_hours',
  'emergency_pause_active'
];

// Informational only.
const NON_BLOCKING_REASON_PREFIXES = ['knowledge_gap_noted'];

function isEscalationReason(reason, mode) {
  const list = mode === 'autonomous' ? AUTONOMOUS_ESCALATION_REASON_PREFIXES : ESCALATION_REASON_PREFIXES;
  return list.some((p) => String(reason).startsWith(p));
}

function computeRetryAt(deferReasons, settings = {}, context = {}, now = new Date()) {
  const candidates = [];
  if (deferReasons.some((r) => r.startsWith('participant_cooldown_active')) && context.lastRepliedToUserAt) {
    const cooldownMs = Number(settings.reply_cooldown_seconds || 30) * 1000;
    candidates.push(new Date(new Date(context.lastRepliedToUserAt).getTime() + cooldownMs + 1000));
  }
  if (deferReasons.some((r) => r.startsWith('daily_reply_limit_reached'))) {
    const nextUtcMidnight = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 1, 0));
    candidates.push(nextUtcMidnight);
  }
  if (deferReasons.some((r) => r.startsWith('within_quiet_hours'))) {
    const endHour = Number(settings.quiet_hours?.endHour ?? 7);
    let end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), endHour, 0, 0));
    if (end <= now) end = new Date(end.getTime() + 24 * 3600 * 1000);
    candidates.push(end);
  }
  if (deferReasons.some((r) => r.startsWith('emergency_pause_active'))) {
    candidates.push(new Date(now.getTime() + 15 * 60 * 1000));
  }
  if (candidates.length === 0) return new Date(now.getTime() + 5 * 60 * 1000);
  // Retry when the LAST blocking condition clears.
  return new Date(Math.max(...candidates.map((d) => d.getTime())));
}

function isWithinQuietHours(quietHours) {
  if (!quietHours || !quietHours.enabled) return false;
  const start = Number(quietHours.startHour ?? 22);
  const end = Number(quietHours.endHour ?? 7);
  const hour = new Date().getUTCHours();
  if (start === end) return false;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

function matchesBlockedTopics(text, blockedTopics = []) {
  const lower = String(text || '').toLowerCase();
  const hits = [];
  for (const topic of blockedTopics || []) {
    const clean = String(topic || '').trim().toLowerCase();
    if (clean && lower.includes(clean)) hits.push(clean);
  }
  return hits;
}

function evaluateCommentEngagementPolicy({
  commentText,
  analysis,
  guards,
  knowledgeResult,
  context
}) {
  const settings = context.settings || {};
  const mode = String(settings.autonomy_mode || 'approval_required').toLowerCase();
  const threshold = Number(settings.confidence_threshold ?? 0.85);
  const reasons = [];

  if (mode === 'disabled') {
    return {
      decision: 'disabled',
      recommendedAction: 'skip',
      requiresApproval: false,
      riskLevel: 'LOW',
      reasons: ['account_agent_disabled']
    };
  }

  // Self-reply loop check
  if (context.isOwnReply) {
    return {
      decision: 'ignore',
      recommendedAction: 'ignore_own_comment',
      requiresApproval: false,
      riskLevel: 'LOW',
      reasons: ['own_account_reply']
    };
  }

  // Prompt injection / hostile override detection inside incoming comment
  const injection = detectPromptInjection(String(commentText || ''));
  if (injection.severity === 'high' || injection.severity === 'medium') {
    reasons.push(`prompt_injection_detected:${injection.severity}`);
  }

  // Spam / irrelevant content suppression
  if (IGNORE_SPAM_INTENTS.has(analysis.intent) && injection.severity === 'none') {
    return {
      decision: 'ignore',
      recommendedAction: 'ignore_spam_or_irrelevant',
      requiresApproval: false,
      riskLevel: 'LOW',
      reasons: [`intent:${analysis.intent}`]
    };
  }

  // Emergency pause
  if (settings.emergency_paused) {
    reasons.push('emergency_pause_active');
  }

  // Sensitive / legal / refund / complaint escalation rules
  if (ALWAYS_ESCALATE_INTENTS.has(analysis.intent)) {
    reasons.push(`mandatory_escalation_intent:${analysis.intent}`);
  }
  if (analysis.intent === 'negative_feedback' && (settings.escalation_rules?.alwaysEscalateComplaints !== false)) {
    reasons.push('negative_feedback_requires_review');
  }
  if (SENSITIVE_TEXT_PATTERNS.some((re) => re.test(String(commentText || '')))) {
    reasons.push('sensitive_or_financial_topic_detected');
  }

  const blockedHits = matchesBlockedTopics(commentText, settings.blocked_topics);
  if (blockedHits.length > 0) {
    reasons.push(`blocked_topic:${blockedHits.join(',')}`);
  }

  // Missing / contradictory / unbacked knowledge grounding
  if ((analysis.knowledge_gaps || []).length > 0) {
    // `alwaysEscalateMissingKnowledge: false` lets low-risk comments be answered without the missing
    // fact (guards still block invented numbers, URLs and promises). Default stays "escalate".
    if (settings.escalation_rules?.alwaysEscalateMissingKnowledge === false) {
      reasons.push(`knowledge_gap_noted:${analysis.knowledge_gaps.join(',')}`);
    } else {
      reasons.push(`missing_knowledge:${analysis.knowledge_gaps.join(',')}`);
    }
  }
  if ((knowledgeResult?.contradictions || []).length > 0) {
    reasons.push('contradictory_knowledge_sources');
  }
  if (guards && !guards.ok) {
    reasons.push(...guards.reasons.map((r) => `guard_failed:${r}`));
  }

  // Model flagged review or low confidence
  if (analysis.escalation_reason) {
    reasons.push(`model_escalation:${analysis.escalation_reason}`);
  }
  if (Number(analysis.confidence || 0) < threshold) {
    reasons.push(`confidence_below_threshold:${Number(analysis.confidence || 0).toFixed(2)}<${threshold}`);
  }

  // Language support check
  const lang = String(analysis.language || 'en').toLowerCase().slice(0, 5);
  const supportedLangs = (settings.supported_languages || ['en']).map((l) => String(l).toLowerCase());
  if (supportedLangs.length > 0 && !supportedLangs.some((l) => lang === l || lang.startsWith(l) || l.startsWith(lang))) {
    reasons.push(`unsupported_language:${lang}`);
  }

  // Allowed intent filter & daily quota & cooldown for autonomous mode
  const ruleOverride = context.ruleOverride || null;
  const effectiveMode = ruleOverride?.autonomy_mode || mode;
  const allowedIntents = Array.isArray(settings.allowed_intents) ? settings.allowed_intents : [];
  if (
    allowedIntents.length > 0 &&
    !allowedIntents.includes(analysis.intent) &&
    !(ruleOverride && ruleOverride.rule_type === 'link_automation')
  ) {
    reasons.push(`intent_not_allowed_for_auto:${analysis.intent}`);
  }
  if (context.deliveryCheck && context.deliveryCheck.supported === false) {
    reasons.push(`unsupported_delivery:${context.deliveryCheck.unsupportedReason || 'channel_unsupported'}`);
  }
  if (context.dailyRepliesSent >= Number(settings.max_daily_replies || 50)) {
    reasons.push('daily_reply_limit_reached');
  }
  if (isWithinQuietHours(settings.quiet_hours)) {
    reasons.push('within_quiet_hours');
  }
  if (context.lastRepliedToUserAt) {
    const elapsedSec = (Date.now() - new Date(context.lastRepliedToUserAt).getTime()) / 1000;
    if (Number.isFinite(elapsedSec) && elapsedSec < Number(settings.reply_cooldown_seconds || 30)) {
      reasons.push('participant_cooldown_active');
    }
  }

  // Mode 4 only: age cut-off and "owner already replied" (never auto-reply to stale or handled threads)
  if (effectiveMode === 'autonomous') {
    const maxAgeHours = Number(settings.max_comment_age_hours ?? 72);
    if (Number.isFinite(context.commentAgeHours) && maxAgeHours > 0 && context.commentAgeHours > maxAgeHours) {
      reasons.push(`comment_too_old:${Math.round(context.commentAgeHours)}h>${maxAgeHours}h`);
    }
    if (context.ownerAlreadyReplied) {
      reasons.push('already_replied_by_owner');
    }
  }

  const highRiskTriggered =
    injection.severity !== 'none' ||
    ALWAYS_ESCALATE_INTENTS.has(analysis.intent) ||
    SENSITIVE_TEXT_PATTERNS.some((re) => re.test(String(commentText || ''))) ||
    blockedHits.length > 0 ||
    (knowledgeResult?.contradictions || []).length > 0 ||
    (guards && (guards.unbackedNumbers.length > 0 || guards.commitments.length > 0 || guards.sensitiveHits.length > 0));

  const computedRiskLevel = highRiskTriggered
    ? 'HIGH'
    : (reasons.length > 0 || Number(analysis.confidence || 0) < 0.9 ? 'MEDIUM' : 'LOW');

  if (effectiveMode === 'suggestions_only') {
    return {
      decision: reasons.some((r) => r.startsWith('mandatory_escalation') || r.startsWith('prompt_injection') || r.startsWith('missing_knowledge'))
        ? 'escalate'
        : 'suggest_only',
      recommendedAction: 'draft_suggestion_only',
      requiresApproval: true,
      riskLevel: computedRiskLevel,
      reasons: [...reasons, 'mode_suggestions_only']
    };
  }

  const escalationReasons = reasons.filter((r) => isEscalationReason(r, effectiveMode));
  if (escalationReasons.length > 0) {
    return {
      decision: 'escalate',
      recommendedAction: 'escalate_to_human',
      requiresApproval: true,
      riskLevel: 'HIGH',
      reasons
    };
  }

  if (effectiveMode === 'autonomous') {
    // Mode 4 never creates an approval requirement. A comment is either published,
    // escalated (unsafe, above), skipped (permanently ineligible) or deferred (temporarily blocked).
    const skipReasons = reasons.filter((r) => SKIP_REASON_PREFIXES.some((p) => r.startsWith(p)));
    if (!guards?.sanitizedReply) skipReasons.push('empty_reply');
    if (skipReasons.length > 0) {
      return {
        decision: 'skip',
        recommendedAction: 'skip_not_eligible_for_autonomous_reply',
        requiresApproval: false,
        riskLevel: computedRiskLevel,
        reasons
      };
    }
    const deferReasons = reasons.filter((r) => DEFER_REASON_PREFIXES.some((p) => r.startsWith(p)));
    if (deferReasons.length > 0) {
      return {
        decision: 'defer',
        recommendedAction: 'retry_later',
        requiresApproval: false,
        riskLevel: computedRiskLevel,
        reasons,
        retryAt: computeRetryAt(deferReasons, settings, context).toISOString()
      };
    }
    const unknownReasons = reasons.filter((r) => !NON_BLOCKING_REASON_PREFIXES.some((p) => r.startsWith(p)));
    if (unknownReasons.length > 0) {
      // Defensive: any reason we do not explicitly understand blocks autonomous publishing.
      return {
        decision: 'skip',
        recommendedAction: 'skip_not_eligible_for_autonomous_reply',
        requiresApproval: false,
        riskLevel: computedRiskLevel,
        reasons
      };
    }
    // All agent safety / grounding / threshold / limit checks passed.
    // Still submits strictly through the Tool Gateway, which re-verifies the bounded-autonomy conditions.
    return {
      decision: 'auto_publish_candidate',
      recommendedAction: 'publish_via_tool_gateway',
      requiresApproval: false,
      riskLevel: computedRiskLevel,
      reasons
    };
  }

  // Mode 3 (approval_required): every non-escalated reply waits for a human.
  return {
    decision: 'require_approval',
    recommendedAction: 'queue_for_approval',
    requiresApproval: true,
    riskLevel: computedRiskLevel,
    reasons: reasons.filter((r) => !NON_BLOCKING_REASON_PREFIXES.some((p) => r.startsWith(p))).length > 0
      ? reasons
      : [...reasons, 'mode_approval_required']
  };
}

module.exports = {
  ALWAYS_ESCALATE_INTENTS,
  IGNORE_SPAM_INTENTS,
  ESCALATION_REASON_PREFIXES,
  AUTONOMOUS_ESCALATION_REASON_PREFIXES,
  SKIP_REASON_PREFIXES,
  DEFER_REASON_PREFIXES,
  computeRetryAt,
  isWithinQuietHours,
  matchesBlockedTopics,
  evaluateCommentEngagementPolicy
};
