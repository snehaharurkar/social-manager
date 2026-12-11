/**
 * CRM Lead Qualification & Duplicate-Safe Sync Service for Comment Engagement Agent.
 *
 * Syncs qualified commenters (pricing/course/curriculum/eligibility/enrolment/purchase intent)
 * into SocialManager CRM (`instagram_leads` for Instagram, `comment_lead_links` surfaced in `/api/crm/leads` for FB/YT)
 * without ever duplicating records or fabricating unverified phone/email contact info.
 */

const crypto = require('node:crypto');
const { queryOne, execute } = require('../../db');
const { getCurrentWorkspaceId } = require('../requestContext');
const { formatInstagramUsername } = require('../instagram_leads');

const QUALIFIABLE_INTENTS = new Set([
  'pricing_enquiry',
  'product_enquiry',
  'course_enquiry',
  'curriculum_enquiry',
  'eligibility_enquiry',
  'enrolment_intent',
  'purchase_intent'
]);

const INTENT_BASE_SCORES = {
  enrolment_intent: 90,
  purchase_intent: 88,
  pricing_enquiry: 78,
  eligibility_enquiry: 74,
  course_enquiry: 70,
  curriculum_enquiry: 68,
  product_enquiry: 68
};

function computeLeadScore(analysis) {
  const base = INTENT_BASE_SCORES[analysis.intent] || 60;
  const aiSuggested = Number(analysis.lead_signals?.suggested_score || base);
  const blended = Math.round(base * 0.65 + aiSuggested * 0.35);
  return Math.max(40, Math.min(99, blended));
}

function buildParticipantKey(channelPlatform, socialComment) {
  const raw =
    socialComment.author_id ||
    socialComment.author_username ||
    socialComment.author_name ||
    socialComment.platform_comment_id;
  return `${channelPlatform}:${String(raw).trim().toLowerCase()}`;
}

async function qualifyAndSyncCommentLead({
  workspaceId,
  channel,
  socialComment,
  conversation,
  analysis
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const intent = String(analysis?.intent || 'unknown');
  const blockedForLead = new Set(['spam', 'irrelevant_content', 'refund_request', 'complaint', 'negative_feedback']);

  const isInterested =
    !blockedForLead.has(intent) &&
    (QUALIFIABLE_INTENTS.has(intent) || Boolean(analysis?.lead_signals?.interested));

  if (!isInterested || socialComment.is_own_reply) {
    return null;
  }

  const score = computeLeadScore(analysis);
  const participantKey = buildParticipantKey(channel.platform, socialComment);
  const noteSnippet = `[${channel.platform.toUpperCase()} Comment | ${intent}]: ${String(socialComment.comment_text || '').slice(0, 300)}`;
  const sourceLabel =
    channel.platform === 'instagram'
      ? 'Instagram Comment'
      : channel.platform === 'facebook'
      ? 'Facebook Comment'
      : 'YouTube Comment';

  let crmTable = 'comment_lead_links';
  let crmRecordId = null;

  if (channel.platform === 'instagram') {
    const cleanHandle = formatInstagramUsername(
      socialComment.author_username || socialComment.author_name || socialComment.author_id
    );
    const existingIg = await queryOne(
      `SELECT id, status, tags, notes FROM instagram_leads
       WHERE workspace_id = $1 AND LOWER(ig_username) = LOWER($2)
       LIMIT 1`,
      [wsId, cleanHandle]
    );

    if (existingIg) {
      const mergedNotes = existingIg.notes && existingIg.notes.includes(socialComment.comment_text.slice(0, 80))
        ? existingIg.notes
        : [existingIg.notes, noteSnippet].filter(Boolean).join('\n');
      const existingTags = new Set(
        String(existingIg.tags || '')
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean)
      );
      existingTags.add('instagram');
      existingTags.add('comment');
      existingTags.add('ai-qualified');

      const nextStatus = existingIg.status === 'new' ? 'interested' : existingIg.status;
      await execute(
        `UPDATE instagram_leads
         SET full_name = COALESCE(NULLIF(full_name, ''), $1),
             status = $2,
             tags = $3,
             notes = $4,
             updated_at = NOW()
         WHERE id = $5 AND workspace_id = $6`,
        [socialComment.author_name || cleanHandle, nextStatus, Array.from(existingTags).join(','), mergedNotes, existingIg.id, wsId]
      );
      crmTable = 'instagram_leads';
      crmRecordId = String(existingIg.id);
    } else {
      const inserted = await queryOne(
        `INSERT INTO instagram_leads (workspace_id, ig_username, full_name, source, status, tags, notes)
         VALUES ($1, $2, $3, $4, 'interested', 'instagram,comment,ai-qualified', $5)
         RETURNING id`,
        [wsId, cleanHandle, socialComment.author_name || cleanHandle, sourceLabel, noteSnippet]
      );
      crmTable = 'instagram_leads';
      crmRecordId = String(inserted.id);
    }

    if (crmRecordId && /^\d+$/.test(crmRecordId)) {
      await execute(
        `UPDATE comment_conversations SET lead_id = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3`,
        [Number(crmRecordId), conversation.id, wsId]
      );
      await execute(
        `UPDATE social_comments SET lead_id = $1, updated_at = NOW() WHERE id = $2 AND workspace_id = $3`,
        [Number(crmRecordId), socialComment.id, wsId]
      );
    }
  }

  const linkId = crypto.randomUUID();
  const existingLink = await queryOne(
    `SELECT * FROM comment_lead_links WHERE workspace_id = $1 AND channel_id = $2 AND participant_key = $3`,
    [wsId, channel.id, participantKey]
  );

  const finalRecordId = crmRecordId || existingLink?.crm_record_id || existingLink?.id || linkId;
  const qualifierSummary = analysis?.lead_signals?.qualifier_reason
    ? `${analysis.lead_signals.qualifier_reason} — ${noteSnippet}`
    : noteSnippet;

  const upsertedLink = await queryOne(
    `INSERT INTO comment_lead_links (
      id, workspace_id, channel_id, platform, participant_key, conversation_id, last_comment_id,
      crm_table, crm_record_id, crm_path, qualification_status, intent, lead_score, follow_up_required, follow_up_notes
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'crm','interested',$10,$11,TRUE,$12)
    ON CONFLICT (workspace_id, channel_id, participant_key) DO UPDATE SET
      conversation_id = EXCLUDED.conversation_id,
      last_comment_id = EXCLUDED.last_comment_id,
      crm_table = EXCLUDED.crm_table,
      crm_record_id = EXCLUDED.crm_record_id,
      intent = EXCLUDED.intent,
      lead_score = GREATEST(comment_lead_links.lead_score, EXCLUDED.lead_score),
      follow_up_required = TRUE,
      follow_up_notes = CASE
        WHEN comment_lead_links.follow_up_notes IS NULL OR comment_lead_links.follow_up_notes = '' THEN EXCLUDED.follow_up_notes
        ELSE LEFT(comment_lead_links.follow_up_notes || E'\n' || EXCLUDED.follow_up_notes, 2000)
      END,
      updated_at = NOW()
    RETURNING *`,
    [
      linkId,
      wsId,
      channel.id,
      channel.platform,
      participantKey,
      conversation.id,
      socialComment.id,
      crmTable,
      finalRecordId,
      intent,
      score,
      qualifierSummary
    ]
  );

  await execute(
    `INSERT INTO comment_events (workspace_id, social_comment_id, event_type, actor_id, message, metadata_json)
     VALUES ($1, $2, 'lead_qualified', 'comment_agent', $3, $4::jsonb)`,
    [
      wsId,
      socialComment.id,
      `Lead qualified (${intent}, score ${score}) and synced to ${crmTable}`,
      JSON.stringify({ crmTable, crmRecordId: finalRecordId, score, intent, participantKey })
    ]
  );

  return upsertedLink;
}

module.exports = {
  QUALIFIABLE_INTENTS,
  qualifyAndSyncCommentLead
};
