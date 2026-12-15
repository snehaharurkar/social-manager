/**
 * pg-boss Job Handler for SocialManager Comment Engagement Agent (`QUEUES.COMMENT_ENGAGEMENT`).
 */

const { query, queryOne, execute } = require('../../db');
const { getPool } = require('../../config/postgres');
const { runWithContext } = require('../../services/requestContext');
const { ingestAndProcessComment } = require('../../services/commentAgent/commentProcessor');
const { executeCommentReplyDraft } = require('../../services/commentAgent/commentReplyWorker');
const { syncInstagramChannelComments } = require('../../services/commentAgent/platforms/instagramAdapter');

const MAX_NEW_COMMENTS_PER_SYNC = Number(process.env.COMMENT_AGENT_MAX_NEW_PER_SYNC || 20);

async function fetchNormalizedComments({ workspaceId, channel }) {
  if (channel.platform === 'instagram') {
    return await syncInstagramChannelComments({ workspaceId, channel });
  }
  if (channel.platform === 'facebook') {
    const { syncFacebookChannelComments } = require('../../services/commentAgent/platforms/facebookAdapter');
    return await syncFacebookChannelComments({ workspaceId, channel });
  }
  if (channel.platform === 'youtube') {
    const { syncYouTubeChannelComments } = require('../../services/commentAgent/platforms/youtubeAdapter');
    return await syncYouTubeChannelComments({ workspaceId, channel });
  }
  return null;
}

async function recordSyncHealth({ workspaceId, channelId, status, error = null, stats = {} }) {
  // Only channels with saved agent settings get a health row (no settings row is ever created here).
  await execute(
    `UPDATE comment_agent_settings
     SET last_synced_at = NOW(), last_sync_status = $1, last_sync_error = $2, last_sync_stats = $3::jsonb
     WHERE workspace_id = $4 AND channel_id = $5`,
    [status, error ? String(error).slice(0, 500) : null, JSON.stringify(stats), workspaceId, channelId]
  ).catch(() => {});
}

/**
 * Fetches a channel's recent comments and runs each new one through the agent pipeline.
 * A PostgreSQL advisory lock per channel guarantees that the two scheduled sweeps, a manual
 * "Sync" click and an embedded worker never process the same channel concurrently.
 */
async function syncCommentsForChannel({ workspaceId, channel, autoExecute = true, maxNew = MAX_NEW_COMMENTS_PER_SYNC }) {
  const client = await getPool().connect();
  let locked = false;
  try {
    const lockRes = await client.query('SELECT pg_try_advisory_lock(hashtext($1)) AS locked', [`comment_sync:${channel.id}`]);
    locked = Boolean(lockRes.rows[0]?.locked);
    if (!locked) {
      return { synced: 0, processed: 0, skipped: true, reason: 'sync_already_running_for_channel' };
    }

    let comments;
    try {
      comments = await fetchNormalizedComments({ workspaceId, channel });
    } catch (err) {
      await recordSyncHealth({ workspaceId, channelId: channel.id, status: 'error', error: err.message });
      throw err;
    }
    if (comments === null) {
      return { synced: 0, processed: 0, skipped: true };
    }

    // Newest first, so a fresh comment is answered quickly even when a backlog exists.
    const ordered = [...comments].sort(
      (a, b) => new Date(b.commentedAt || 0).getTime() - new Date(a.commentedAt || 0).getTime()
    );

    const results = [];
    let newlyProcessed = 0;
    let deferredToNextSync = 0;
    for (const norm of ordered) {
      try {
        const known = await queryOne(
          `SELECT status FROM social_comments WHERE workspace_id = $1 AND platform = $2 AND platform_comment_id = $3`,
          [workspaceId, channel.platform, String(norm.platformCommentId || '')]
        );
        if (!known || known.status === 'failed') {
          if (newlyProcessed >= maxNew) {
            deferredToNextSync += 1; // not stored yet; picked up by the next sweep
            continue;
          }
          newlyProcessed += 1;
        }
        const r = await ingestAndProcessComment({
          workspaceId,
          channel,
          normalizedComment: norm,
          autoExecute
        });
        results.push({
          id: norm.platformCommentId,
          deduplicated: r.deduplicated,
          decision: r.decision || r.policy?.decision,
          published: r.deliveryResult?.ok === true
        });
      } catch (err) {
        results.push({ id: norm.platformCommentId, error: err.message });
      }
    }

    const stats = {
      fetched: comments.length,
      newlyProcessed,
      deferredToNextSync,
      published: results.filter((r) => r.published).length,
      errors: results.filter((r) => r.error).length
    };
    await recordSyncHealth({
      workspaceId,
      channelId: channel.id,
      status: stats.errors > 0 ? 'partial' : 'ok',
      error: results.find((r) => r.error)?.error || null,
      stats
    });
    return { synced: comments.length, processed: results.length, results, ...stats };
  } finally {
    if (locked) {
      await client.query('SELECT pg_advisory_unlock(hashtext($1))', [`comment_sync:${channel.id}`]).catch(() => {});
    }
    client.release();
  }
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
    // Mode 4 follow-ups: deferred comments now due, comments left in the approval queue from an
    // earlier mode, and transient delivery failures scheduled for retry.
    const { processDueAutonomousComments } = require('../../services/commentAgent/autonomyScheduler');
    const autonomy = await processDueAutonomousComments({ limit: 25 }).catch((err) => ({ error: err.message }));
    return { swept: summaries.length, summaries, autonomy };
  }

  return { skipped: true, reason: `Unsupported action "${action}"` };
}

module.exports = {
  syncCommentsForChannel,
  handleCommentEngagementJob
};
