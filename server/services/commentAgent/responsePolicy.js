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
    reasons.push(`missing_knowledge:${analysis.knowledge_gaps.join(',')}`);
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

  if (
    reasons.some(
      (r) =>
        r.startsWith('mandatory_escalation') ||
        r.startsWith('prompt_injection') ||
        r.startsWith('missing_knowledge') ||
        r.startsWith('contradictory_knowledge') ||
        r.startsWith('sensitive_or_financial') ||
        r.startsWith('blocked_topic') ||
        r.startsWith('model_escalation') ||
        r.startsWith('unsupported_delivery')
    )
  ) {
    return {
      decision: 'escalate',
      recommendedAction: 'escalate_to_human',
      requiresApproval: true,
      riskLevel: 'HIGH',
      reasons
    };
  }

  if (effectiveMode === 'approval_required' || reasons.length > 0 || !guards?.sanitizedReply) {
    return {
      decision: 'require_approval',
      recommendedAction: 'queue_for_approval',
      requiresApproval: true,
      riskLevel: computedRiskLevel,
      reasons: reasons.length > 0 ? reasons : ['mode_approval_required']
    };
  }

  // Mode 4 ('autonomous') and ALL agent safety/grounding/threshold/limit checks passed!
  // Still submits strictly through Centralized Tool Gateway, which enforces HIGH_RISK/workspace policies.
  return {
    decision: 'auto_publish_candidate',
    recommendedAction: 'publish_via_tool_gateway',
    requiresApproval: false,
    riskLevel: computedRiskLevel,
    reasons: []
  };
}

module.exports = {
  ALWAYS_ESCALATE_INTENTS,
  IGNORE_SPAM_INTENTS,
  isWithinQuietHours,
  matchesBlockedTopics,
  evaluateCommentEngagementPolicy
};
