const { runCampaignDispatch, processDueEmailCampaigns } = require('../../services/emailCampaigns');
const {
  executeAutomationRun,
  triggerEmailEvent,
  processDueAutomationRuns,
  processDueSequenceEnrollments,
  processSmartFollowUpRules
} = require('../../services/emailAutomationEngine');

async function handleEmailCampaignJob(job) {
  const { campaignId, batchSize = 50, onlyFailed = false, workspaceId = null } = job.data || {};
  if (campaignId) {
    return await runCampaignDispatch(campaignId, { batchSize, onlyFailed: Boolean(onlyFailed), workspaceId });
  }
  return await processDueEmailCampaigns();
}

async function handleEmailAutomationJob(job) {
  const { type, runId, eventType, payload, workspaceId } = job.data || {};
  if (type === 'run' && runId) {
    return await executeAutomationRun(runId, workspaceId || null);
  }
  if (type === 'event' && eventType) {
    return await triggerEmailEvent(eventType, payload || {}, workspaceId || null);
  }

  const c = await processDueEmailCampaigns();
  const a = await processDueAutomationRuns();
  const s = await processDueSequenceEnrollments();
  const f = await processSmartFollowUpRules();
  return { c, a, s, f };
}

module.exports = {
  handleEmailCampaignJob,
  handleEmailAutomationJob
};
