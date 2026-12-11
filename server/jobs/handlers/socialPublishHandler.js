const { publishScheduledPostById, processScheduledPosts } = require('../../services/scheduler');
const { QUEUE_DEFINITIONS, QUEUES } = require('../queues');

async function handleSocialPublishJob(job) {
  const { postId, workspaceId } = job.data || {};
  if (postId) {
    const retryLimit = QUEUE_DEFINITIONS.find((queue) => queue.name === QUEUES.SOCIAL_PUBLISH)?.options.retryLimit || 0;
    return await publishScheduledPostById(postId, workspaceId, {
      retryCount: job.retryCount || 0,
      retryLimit
    });
  }
  return await processScheduledPosts();
}

module.exports = {
  handleSocialPublishJob
};
