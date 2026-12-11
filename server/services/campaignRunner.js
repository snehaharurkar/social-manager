const { queryOne, execute, getSetting, logActivity } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { isNumberSuppressed } = require('./vapi');
const providerManager = require('./calling/providerManager');
const { QUEUES, enqueueJob } = require('../jobs/boss');

// Retained for API compatibility; active state is persisted in PostgreSQL + pg-boss
const activeCampaigns = new Map();

/**
 * Verify if the current local time falls within permitted calling hours
 */
function isWithinCallingHours(windowStart = '10:00', windowEnd = '19:00', timeZone = 'Asia/Kolkata') {
  try {
    const now = new Date();
    const formattedTime = new Intl.DateTimeFormat('en-GB', {
      timeZone,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false
    }).format(now);

    const [curH, curM] = formattedTime.split(':').map(Number);
    const [startH, startM] = windowStart.split(':').map(Number);
    const [endH, endM] = windowEnd.split(':').map(Number);

    const currentMins = curH * 60 + curM;
    const startMins = startH * 60 + startM;
    const endMins = endH * 60 + endM;

    return currentMins >= startMins && currentMins <= endMins;
  } catch (e) {
    return true;
  }
}

/**
 * Start or resume an automated calling campaign via durable pg-boss jobs
 */
async function startCampaign(campaignId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, wsId]);
  if (!campaign) {
    throw new Error(`Campaign #${campaignId} not found.`);
  }

  const wasPaused = campaign.status === 'paused';
  await execute("UPDATE calling_campaigns SET status = 'calling', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campaignId, wsId]);
  activeCampaigns.set(Number(campaignId), { campaignId: Number(campaignId), workspaceId: wsId, isRunning: true, isPaused: false });

  await logActivity(
    'calling',
    wasPaused ? 'campaign_resumed' : 'campaign_started',
    'success',
    `${wasPaused ? 'Resumed' : 'Started'} automated calling queue for "${campaign.title}"`,
    wsId
  );

  const jobId = await enqueueJob(
    QUEUES.CALLING_CAMPAIGN,
    { type: 'calling_campaign_step', campaignId: Number(campaignId), workspaceId: wsId },
    { singletonKey: `calling_step_${wsId}_${campaignId}`, singletonSeconds: 2 }
  );

  return {
    success: true,
    queued: true,
    jobId,
    message: wasPaused ? 'Campaign resumed' : 'Campaign started',
    campaignId
  };
}

/**
 * Pause an active campaign
 */
async function pauseCampaign(campaignId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  activeCampaigns.delete(Number(campaignId));
  await execute("UPDATE calling_campaigns SET status = 'paused', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campaignId, wsId]);
  await logActivity('calling', 'campaign_paused', 'success', `Paused automated calling for Campaign #${campaignId}`, wsId);
  return { success: true, message: 'Campaign paused', campaignId };
}

/**
 * Stop a campaign completely
 */
async function stopCampaign(campaignId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  activeCampaigns.delete(Number(campaignId));
  await execute("UPDATE calling_campaigns SET status = 'completed', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campaignId, wsId]);
  await logActivity('calling', 'campaign_stopped', 'success', `Stopped Campaign #${campaignId}`, wsId);
  return { success: true, message: 'Campaign stopped', campaignId };
}

/**
 * Worker step: picks the next eligible pending lead, dispatches a call, and schedules the next step via pg-boss
 */
async function processCampaignNext(campaignId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const campaign = await queryOne('SELECT * FROM calling_campaigns WHERE id = $1 AND workspace_id = $2', [campaignId, wsId]);
  if (!campaign || campaign.status !== 'calling') {
    activeCampaigns.delete(Number(campaignId));
    return { stopped: true, reason: 'Campaign not in calling state' };
  }

  // 1. Verify Calling Window
  const windowStart = campaign.calling_window_start || (await getSetting('CALLING_WINDOW_START', wsId)) || '10:00';
  const windowEnd = campaign.calling_window_end || (await getSetting('CALLING_WINDOW_END', wsId)) || '19:00';
  const timeZone = campaign.timezone || (await getSetting('CALLING_TIMEZONE', wsId)) || 'Asia/Kolkata';

  if (!isWithinCallingHours(windowStart, windowEnd, timeZone)) {
    await enqueueJob(
      QUEUES.CALLING_CAMPAIGN,
      { type: 'calling_campaign_step', campaignId: Number(campaignId), workspaceId: wsId },
      { startAfter: 300, singletonKey: `calling_step_${wsId}_${campaignId}`, singletonSeconds: 60 }
    );
    return { deferred: true, reason: 'Outside calling hours' };
  }

  // 2. Fetch the next eligible lead
  const maxAttempts = campaign.max_attempts || Number(await getSetting('CALLING_MAX_ATTEMPTS', wsId)) || 3;
  const lead = await queryOne(
    `SELECT * FROM calling_leads
     WHERE campaign_id = $1
       AND workspace_id = $2
       AND call_status = 'pending'
       AND do_not_contact = 0
       AND call_attempts < $3
     ORDER BY id ASC
     LIMIT 1`,
    [campaignId, wsId, maxAttempts]
  );

  if (!lead) {
    await execute("UPDATE calling_campaigns SET status = 'completed', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [campaignId, wsId]);
    activeCampaigns.delete(Number(campaignId));
    await logActivity('calling', 'campaign_finished', 'success', `Campaign "${campaign.title}" has processed all eligible leads.`, wsId);
    return { completed: true };
  }

  // 3. Check DND suppression
  if (await isNumberSuppressed(lead.phone_number, wsId)) {
    await execute(
      "UPDATE calling_leads SET call_status = 'dnc', do_not_contact = 1, last_call_outcome = 'Suppressed via DNC list', updated_at = NOW() WHERE id = $1 AND workspace_id = $2",
      [lead.id, wsId]
    );
    return await processCampaignNext(campaignId, wsId);
  }

  try {
    await providerManager.dispatchCall({
      leadId: lead.id,
      campaignId,
      providerId: lead.provider || campaign.provider,
      assistantId: campaign.assistant_id,
      workspaceId: wsId
    });
  } catch (callErr) {
    console.warn(`[Campaign #${campaignId}] Call dispatch error on lead #${lead.id}:`, callErr.message);
    await execute(
      `UPDATE calling_leads
       SET call_status = 'failed',
           last_call_outcome = $1,
           updated_at = NOW()
       WHERE id = $2 AND workspace_id = $3`,
      [callErr.message, lead.id, wsId]
    );
  }

  // 4. Re-enqueue next step with durable pg-boss delay
  const delaySeconds = Math.max(Number(campaign.delay_seconds || (await getSetting('CALLING_DELAY_BETWEEN_CALLS', wsId)) || 8), 4);
  await enqueueJob(
    QUEUES.CALLING_CAMPAIGN,
    { type: 'calling_campaign_step', campaignId: Number(campaignId), workspaceId: wsId },
    { startAfter: delaySeconds, singletonKey: `calling_step_${wsId}_${campaignId}`, singletonSeconds: 2 }
  );

  return { dispatchedLeadId: lead.id, nextInSeconds: delaySeconds };
}

/**
 * Retry a failed or missed call for an individual lead
 */
async function retryLead(leadId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const lead = await queryOne('SELECT * FROM calling_leads WHERE id = $1 AND workspace_id = $2', [leadId, wsId]);
  if (!lead) throw new Error(`Lead #${leadId} not found.`);

  if (lead.do_not_contact === 1 || (await isNumberSuppressed(lead.phone_number, wsId))) {
    throw new Error('Cannot retry: Lead has opted out or is on the Do Not Contact list.');
  }

  await execute("UPDATE calling_leads SET call_status = 'pending', updated_at = NOW() WHERE id = $1 AND workspace_id = $2", [leadId, wsId]);
  return await providerManager.dispatchCall({
    leadId,
    providerId: lead.provider,
    campaignId: lead.campaign_id,
    workspaceId: wsId
  });
}

module.exports = {
  isWithinCallingHours,
  startCampaign,
  pauseCampaign,
  stopCampaign,
  processCampaignNext,
  retryLead,
  activeCampaigns
};
