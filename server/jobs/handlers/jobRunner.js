const { runWithContext, DEFAULT_WORKSPACE_ID } = require('../../services/requestContext');
const { recordJobExecution } = require('../boss');
const { logger } = require('../../services/logger');

/**
 * Registers a pg-boss v10 worker (batch array contract) with workspace context,
 * execution timing, and structured logging.
 */
function registerQueueHandler(boss, queueName, optionsOrFn, maybeFn) {
  const opts = typeof optionsOrFn === 'function' ? { batchSize: 1 } : (optionsOrFn || { batchSize: 1 });
  const handlerFn = typeof optionsOrFn === 'function' ? optionsOrFn : maybeFn;

  return boss.work(queueName, opts, async (jobs) => {
    const jobList = Array.isArray(jobs) ? jobs : [jobs];
    for (const job of jobList) {
      if (!job) continue;
      const startedAt = Date.now();
      const wsId = job.data?.workspaceId || DEFAULT_WORKSPACE_ID;

      await runWithContext(
        {
          workspaceId: wsId,
          userId: job.data?.userId || null,
          jobId: String(job.id || '')
        },
        async () => {
          try {
            const result = await handlerFn(job);
            const durationMs = Date.now() - startedAt;
            await recordJobExecution({
              workspaceId: wsId,
              queueName,
              jobId: job.id,
              singletonKey: job.singletonKey || null,
              status: 'completed',
              attempt: (job.retryCount || 0) + 1,
              durationMs,
              payloadSummary: job.data || {},
              resultSummary: result || { ok: true }
            });
          } catch (err) {
            const durationMs = Date.now() - startedAt;
            logger.error('pgboss_job_failed', {
              queueName,
              jobId: job.id,
              workspaceId: wsId,
              error: err.message
            });
            await recordJobExecution({
              workspaceId: wsId,
              queueName,
              jobId: job.id,
              singletonKey: job.singletonKey || null,
              status: 'failed',
              attempt: (job.retryCount || 0) + 1,
              durationMs,
              payloadSummary: job.data || {},
              errorMessage: err.message
            });
            throw err;
          }
        }
      );
    }
  });
}

module.exports = {
  registerQueueHandler
};
