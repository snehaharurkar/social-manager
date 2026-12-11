const { processCampaignNext } = require('../../services/campaignRunner');
const { syncCallDetails } = require('../../services/vapi');

async function handleCallingCampaignJob(job) {
  const { type, campaignId, callId, workspaceId = null } = job.data || {};

  if (type === 'calling_sync_call' && callId) {
    return await syncCallDetails(callId, workspaceId);
  }

  if (campaignId) {
    return await processCampaignNext(campaignId, workspaceId);
  }

  return { skipped: true, reason: 'No campaignId or callId provided' };
}

module.exports = {
  handleCallingCampaignJob
};
