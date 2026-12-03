const { queryOne } = require('../../config/postgres');
const {
  launchWhatsAppCampaign,
  executeScheduledWhatsAppRow,
  processDueScheduledWhatsAppMessages
} = require('../../services/whatsappCampaigns');
const { processDueFollowups } = require('../../services/whatsappAutomationEngine');

async function handleWhatsAppCampaignJob(job) {
  const { kind, campaignId, scheduledMessageId, allowSimulated = false, retryFailedOnly = false, workspaceId = null } = job.data || {};

  if (kind === 'campaign' && campaignId) {
    return await launchWhatsAppCampaign(campaignId, {
      retryFailedOnly: Boolean(retryFailedOnly),
      allowSimulated: Boolean(allowSimulated),
      workspaceId
    });
  }

  if (kind === 'scheduled_message' && scheduledMessageId) {
    const row = await queryOne('SELECT * FROM whatsapp_scheduled_messages WHERE id = $1', [scheduledMessageId]);
    if (!row || row.status !== 'pending') {
      return { skipped: true, scheduledMessageId, status: row?.status || 'missing' };
    }
    return await executeScheduledWhatsAppRow(row, { allowSimulated: Boolean(allowSimulated) });
  }

  const scheduled = await processDueScheduledWhatsAppMessages();
  const followups = await processDueFollowups({ allowSimulated: Boolean(allowSimulated) });
  return { scheduled, followups };
}

module.exports = {
  handleWhatsAppCampaignJob
};
