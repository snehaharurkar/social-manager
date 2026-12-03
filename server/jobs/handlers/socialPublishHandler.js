const { publishScheduledPostById, processScheduledPosts } = require('../../services/scheduler');

async function handleSocialPublishJob(job) {
  const { postId, workspaceId } = job.data || {};
  if (postId) {
    return await publishScheduledPostById(postId, workspaceId);
  }
  return await processScheduledPosts();
}

module.exports = {
  handleSocialPublishJob
};
