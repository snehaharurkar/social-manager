const { runMissionCycle } = require('../../services/missionEngine');
const { recoverStalledMissions } = require('../../services/missionRecovery');
const { logger } = require('../../services/logger');

/**
 * pg-boss handler for QUEUES.AGENT_MISSIONS ('agent.missions').
 * Executes autonomous mission cycles and scheduled stalled-mission crash recovery.
 */
async function handleMissionJob(job) {
  const data = job?.data || {};

  if (data.cronSweep || data.action === 'recover_stalled') {
    const recovery = await recoverStalledMissions({ staleMinutes: 2, limit: 20, enqueue: true });
    if (recovery.recoveredCount > 0) {
      logger?.info?.('mission.worker.recovered', recovery);
    }
    return recovery;
  }

  const { missionId, workspaceId } = data;
  if (!missionId || !workspaceId) {
    return { skipped: true, reason: 'Missing missionId or workspaceId' };
  }

  const details = await runMissionCycle(missionId, workspaceId);
  return {
    missionId,
    workspaceId,
    status: details?.mission?.status || 'UNKNOWN'
  };
}

module.exports = {
  handleMissionJob
};
