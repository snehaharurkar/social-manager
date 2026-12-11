/**
 * pg-boss Job Handler for SocialManager Comment Engagement Agent (`QUEUES.COMMENT_ENGAGEMENT`).
 */

const { query, queryOne } = require('../../db');
const { runWithContext } = require('../../services/requestContext');
const { ingestAndProcessComment } = require('../../services/commentAgent/commentProcessor');
const { executeCommentReplyDraft } = require('../../services/commentAgent/commentReplyWorker');
const { syncInstagramChannelComments } = require('../../services/commentAgent/platforms/instagramAdapter');

async function syncCommentsForChannel({ workspaceId, channel, autoExecute = true }) {
  let comments = [];
  if (channel.platform === 'instagram') {
    comments = await syncInstagramChannelComments({ workspaceId, channel });
  } else if (channel.platform === 'facebook') {
    const { syncFacebookChannelComments } = require('../../services/commentAgent/platforms/facebookAdapter');
    comments = await syncFacebookChannelComments({ workspaceId, channel });
  } else if (channel.platform === 'youtube') {
    const { syncYouTubeChannelComments } = require('../../services/commentAgent/platforms/youtubeAdapter');
    comments = await syncYouTubeChannelComments({ workspaceId, channel });
  } else {
    return { synced: 0, processed: 0, skipped: true };
  }

  const results = [];
  for (const norm of comments) {
    try {
      const r = await ingestAndProcessComment({
        workspaceId,
        channel,
        normalizedComment: norm,
        autoExecute
      });
      results.push({ id: norm.platformCommentId, deduplicated: r.deduplicated, decision: r.decision || r.policy?.decision });
    } catch (err) {
      results.push({ id: norm.platformCommentId, error: err.message });
    }
  }
  return { synced: comments.length, processed: results.length, results };
}

async function handleCommentEngagementJob(job) {
  const data = job?.data || {};
  const action = data.action || (data.cronSweep ? 'cron_sweep' : 'unknown');

  if (action === 'process_webhook_comment' && data.workspaceId && data.channelId && data.normalizedComment) {
    return await runWithContext({ workspaceId: data.workspaceId }, async () => {
      const channel = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [
        data.channelId,
        data.workspaceId
      ]);
      if (!channel) throw new Error(`Channel ${data.channelId} not found in workspace.`);
      return await ingestAndProcessComment({
        workspaceId: data.workspaceId,
        channel,
        normalizedComment: data.normalizedComment,
        autoExecute: data.autoExecute !== false,
        actor: data.actor || null
      });
    });
  }

  if (action === 'publish_draft' && data.workspaceId && data.draftId) {
    return await runWithContext({ workspaceId: data.workspaceId }, async () => {
      return await executeCommentReplyDraft({
        workspaceId: data.workspaceId,
        draftId: data.draftId,
        actor: data.actor,
        mode: data.mode || 'AUTONOMOUS',
        manualText: data.manualText || null,
        approvalRef: data.approvalRef || null
      });
    });
  }

  if (action === 'sync_channel' && data.workspaceId && data.channelId) {
    return await runWithContext({ workspaceId: data.workspaceId }, async () => {
      const channel = await queryOne(`SELECT * FROM channels WHERE id = $1 AND workspace_id = $2`, [
        data.channelId,
        data.workspaceId
      ]);
      if (!channel) throw new Error(`Channel ${data.channelId} not found.`);
      return await syncCommentsForChannel({ workspaceId: data.workspaceId, channel, autoExecute: true });
    });
  }

  if (action === 'cron_sweep') {
    const enabledChannels = await query(
      `SELECT c.*
       FROM channels c
       JOIN comment_agent_settings cas
         ON cas.workspace_id = c.workspace_id AND cas.channel_id = c.id
       WHERE c.status = 'active'
         AND c.platform IN ('instagram', 'facebook', 'youtube')
         AND cas.autonomy_mode <> 'disabled'
         AND cas.emergency_paused = FALSE
       LIMIT 25`
    ).catch(() => []);

    const summaries = [];
    for (const ch of enabledChannels) {
      try {
        const res = await runWithContext({ workspaceId: ch.workspace_id }, () =>
          syncCommentsForChannel({ workspaceId: ch.workspace_id, channel: ch, autoExecute: true })
        );
        summaries.push({ channelId: ch.id, platform: ch.platform, ...res });
      } catch (err) {
        summaries.push({ channelId: ch.id, platform: ch.platform, error: err.message });
      }
    }
    return { swept: summaries.length, summaries };
  }

  return { skipped: true, reason: `Unsupported action "${action}"` };
}

module.exports = {
  syncCommentsForChannel,
  handleCommentEngagementJob
};
