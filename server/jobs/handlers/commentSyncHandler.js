const { pollAllActiveSocialChannels } = require('../../services/scheduler');

async function handleCommentSyncJob() {
  return await pollAllActiveSocialChannels();
}

module.exports = {
  handleCommentSyncJob
};
