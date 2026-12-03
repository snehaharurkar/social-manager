const {
  dispatchScheduledTelegramMessageById,
  processScheduledTelegramMessages
} = require('../../services/telegram');

async function handleTelegramScheduledJob(job) {
  const { scheduledMessageId, force = false, workspaceId = null } = job.data || {};
  if (scheduledMessageId) {
    return await dispatchScheduledTelegramMessageById(scheduledMessageId, { force: Boolean(force), workspaceId });
  }
  return await processScheduledTelegramMessages();
}

module.exports = {
  handleTelegramScheduledJob
};
