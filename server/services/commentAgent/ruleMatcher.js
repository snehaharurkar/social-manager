/**
 * Comment Automation Rule Matcher & Delivery Capability Resolver.
 *
 * Matches incoming social comments against workspace `comment_automation_rules`
 * (`link_automation` and `ai_reply`) using semantic LLM intent detection +
 * trigger phrases, scoped by connected social account and post selection.
 */

const { query, parseJsonField } = require('../../db');
const { getPlatformCommentCapabilities } = require('./platformCapabilities');

function normalizeIdList(val) {
  const arr = Array.isArray(val) ? val : parseJsonField(val, []);
  return Array.isArray(arr)
    ? arr.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
}

function normalizeTextList(val) {
  const arr = Array.isArray(val) ? val : parseJsonField(val, []);
  return Array.isArray(arr)
    ? arr.map((item) => String(item || '').trim()).filter(Boolean)
    : [];
}

function parseRuleRow(row) {
  if (!row) return null;
  return {
    ...row,
    channel_ids: normalizeIdList(row.channel_ids),
    post_ids: normalizeIdList(row.post_ids),
    trigger_phrases: normalizeTextList(row.trigger_phrases),
    trigger_intents: normalizeTextList(row.trigger_intents),
    knowledge_source_ids: normalizeIdList(row.knowledge_source_ids)
  };
}

function ruleAppliesToTarget(rule, { channelId, postId }) {
  if (!rule || !rule.enabled) return false;
  const chList = rule.channel_ids || [];
  if (chList.length > 0 && (!channelId || !chList.includes(String(channelId)))) {
    return false;
  }
  if (rule.post_scope === 'specific') {
    const postList = rule.post_ids || [];
    if (postList.length === 0 || !postId || !postList.includes(String(postId))) {
      return false;
    }
  }
  return true;
}

async function getMatchingRulesForComment({ workspaceId, channelId, postId }) {
  const rows = await query(
    `SELECT * FROM comment_automation_rules
     WHERE workspace_id = $1 AND enabled = TRUE
     ORDER BY CASE WHEN post_scope = 'specific' THEN 0 ELSE 1 END ASC,
              CASE WHEN rule_type = 'link_automation' THEN 0 ELSE 1 END ASC,
              created_at ASC`,
    [workspaceId]
  ).catch(() => []);

  return rows
    .map(parseRuleRow)
    .filter((rule) => ruleAppliesToTarget(rule, { channelId, postId }));
}

function renderLinkReplyTemplate({ template, destinationUrl, authorName }) {
  const safeName = String(authorName || 'there').replace(/^@/, '').trim() || 'there';
  const cleanUrl = String(destinationUrl || '').trim();
  const base = String(template || '').trim() || `Hi {name}! Here is the link you asked for: {url}`;

  let rendered = base.replace(/\{name\}/gi, safeName);
  if (/\{url\}|\{link\}/i.test(rendered)) {
    rendered = rendered.replace(/\{url\}|\{link\}/gi, cleanUrl);
  } else if (cleanUrl && !rendered.includes(cleanUrl)) {
    rendered = `${rendered} ${cleanUrl}`;
  }
  return rendered.trim().slice(0, 600);
}

function evaluateLinkRuleMatch(rule, { commentText, analysis }) {
  if (!rule || rule.rule_type !== 'link_automation' || !rule.destination_url) {
    return { matched: false, matchReason: null };
  }

  const intent = String(analysis?.intent || '').trim();
  const triggerIntents = rule.trigger_intents?.length > 0
    ? rule.trigger_intents
    : ['link_request'];

  if (intent && triggerIntents.includes(intent)) {
    return { matched: true, matchReason: `intent:${intent}` };
  }

  const lowerComment = String(commentText || '').toLowerCase();
  for (const phrase of rule.trigger_phrases || []) {
    const cleanPhrase = String(phrase || '').trim().toLowerCase();
    if (!cleanPhrase) continue;
    if (lowerComment.includes(cleanPhrase)) {
      return { matched: true, matchReason: `phrase:${phrase}` };
    }
  }

  return { matched: false, matchReason: null };
}

function resolveRuleDeliveryChannel({ deliveryMode = 'public_reply', channel }) {
  const caps = getPlatformCommentCapabilities(channel);
  const mode = String(deliveryMode || 'public_reply').toLowerCase();

  if (mode === 'private_dm') {
    if (caps.privateDm) {
      return {
        deliveryChannel: 'private_dm',
        fallbackUsed: false,
        supported: true,
        unsupportedReason: null,
        capabilities: caps
      };
    }
    return {
      deliveryChannel: 'private_dm',
      fallbackUsed: false,
      supported: false,
      unsupportedReason: caps.privateDmReason || 'Private DM is unsupported on this platform/account.',
      capabilities: caps
    };
  }

  if (mode === 'dm_with_public_fallback') {
    if (caps.privateDm) {
      return {
        deliveryChannel: 'private_dm',
        fallbackUsed: false,
        supported: true,
        unsupportedReason: null,
        capabilities: caps
      };
    }
    if (caps.publicReply) {
      return {
        deliveryChannel: 'public_reply',
        fallbackUsed: true,
        supported: true,
        unsupportedReason: caps.privateDmReason,
        capabilities: caps
      };
    }
    return {
      deliveryChannel: 'public_reply',
      fallbackUsed: false,
      supported: false,
      unsupportedReason: caps.publicReplyReason || caps.privateDmReason,
      capabilities: caps
    };
  }

  if (caps.publicReply) {
    return {
      deliveryChannel: 'public_reply',
      fallbackUsed: false,
      supported: true,
      unsupportedReason: null,
      capabilities: caps
    };
  }
  return {
    deliveryChannel: 'public_reply',
    fallbackUsed: false,
    supported: false,
    unsupportedReason: caps.publicReplyReason || 'Public comment reply is unsupported on this platform/account.',
    capabilities: caps
  };
}

function matchAutomationRules({ rules = [], commentText, analysis, authorName, channel }) {
  for (const rule of rules) {
    const linkMatch = evaluateLinkRuleMatch(rule, { commentText, analysis });
    if (linkMatch.matched) {
      const renderedReply = renderLinkReplyTemplate({
        template: rule.reply_template,
        destinationUrl: rule.destination_url,
        authorName
      });
      const delivery = resolveRuleDeliveryChannel({
        deliveryMode: rule.delivery_mode,
        channel
      });
      return {
        matchedRule: rule,
        ruleType: 'link_automation',
        matchReason: linkMatch.matchReason,
        renderedReply,
        delivery
      };
    }
  }

  const aiRule = rules.find((r) => r.rule_type === 'ai_reply');
  if (aiRule) {
    const delivery = resolveRuleDeliveryChannel({
      deliveryMode: aiRule.delivery_mode,
      channel
    });
    return {
      matchedRule: aiRule,
      ruleType: 'ai_reply',
      matchReason: 'ai_reply_rule',
      renderedReply: null,
      delivery
    };
  }

  return {
    matchedRule: null,
    ruleType: null,
    matchReason: null,
    renderedReply: null,
    delivery: resolveRuleDeliveryChannel({ deliveryMode: 'public_reply', channel })
  };
}

module.exports = {
  parseRuleRow,
  ruleAppliesToTarget,
  getMatchingRulesForComment,
  renderLinkReplyTemplate,
  evaluateLinkRuleMatch,
  resolveRuleDeliveryChannel,
  matchAutomationRules
};
