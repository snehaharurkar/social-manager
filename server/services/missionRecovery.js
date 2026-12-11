const { query, execute } = require('../config/postgres');
const { findByIdempotencyKey } = require('./toolAudit');
const { resolveLiveWorkspaceActor } = require('../middleware/auth');
const { enqueueJob } = require('../jobs/boss');
const { QUEUES } = require('../jobs/queues');
const { recordMissionEvent } = require('./missionContext');
const { logger } = require('./logger');

const NON_IDEMPOTENT_OUTBOUND_RISKS = new Set(['OUTBOUND_MESSAGE', 'BULK_CAMPAIGN', 'VOICE_CALL', 'DESTRUCTIVE']);

/**
 * Attempts safe recovery for a failed mission task.
 * - First checks tool_executions idempotency audit table to restore already-completed side effects after crashes.
 * - Never blindly retries non-idempotent outbound/campaign/call actions on failure.
 * - Retries safe READ / AI / DRAFT tasks within max_retries bounds.
 */
async function attemptTaskRecovery({ mission, task, error, actor = null }) {
  const wsId = mission.workspace_id;

  // 1. Check idempotency ledger in case crash happened after external call finished
  if (task.task_type === 'tool' && task.tool_id && task.idempotency_key) {
    const existingExec = await findByIdempotencyKey(wsId, task.tool_id, task.idempotency_key);
    if (existingExec && (existingExec.status === 'completed' || existingExec.status === 'dry_run')) {
      const outputSummary = existingExec.result_summary || { restored: true };
      await execute(
        `UPDATE mission_tasks
         SET status = 'COMPLETED',
             tool_execution_id = $1,
             output_summary = $2::jsonb,
             completed_at = NOW(),
             updated_at = NOW(),
             error_message = NULL
         WHERE id = $3`,
        [existingExec.id, JSON.stringify(outputSummary), task.id]
      );

      await recordMissionEvent({
        missionId: mission.id,
        workspaceId: wsId,
        taskId: task.id,
        eventType: 'task_recovered_from_audit',
        fromState: 'RUNNING',
        toState: 'COMPLETED',
        actorId: actor?.id || mission.created_by,
        message: `Restored completed tool execution for "${task.title}" via idempotency key.`,
        metadata: { executionId: existingExec.id }
      });

      return { action: 'RESTORED_FROM_IDEMPOTENCY', status: 'COMPLETED', executionId: existingExec.id };
    }
  }

  // 2. Never blindly retry non-idempotent outbound actions
  if (NON_IDEMPOTENT_OUTBOUND_RISKS.has(String(task.risk_level || '').toUpperCase())) {
    await recordMissionEvent({
      missionId: mission.id,
      workspaceId: wsId,
      taskId: task.id,
      eventType: 'recovery_skipped_outbound',
      fromState: 'RUNNING',
      toState: 'FAILED',
      actorId: actor?.id || mission.created_by,
      message: `Skipped automatic retry for non-idempotent ${task.risk_level} task "${task.title}"`,
      metadata: { error: error?.message || null }
    });
    return { action: 'UNRECOVERABLE', reason: 'Non-idempotent outbound task cannot be retried automatically.' };
  }

  // 3. Do not retry explicit policy/validation/auth failures
  const nonRetryableCodes = new Set(['FORBIDDEN', 'UNAUTHENTICATED', 'VALIDATION_ERROR', 'WORKSPACE_MISMATCH', 'INVALID_APPROVAL_REF', 'TOOL_NOT_FOUND']);
  if (error?.code && nonRetryableCodes.has(error.code)) {
    return { action: 'UNRECOVERABLE', reason: `Permanent error code: ${error.code}` };
  }

  const nextRetryCount = Number(task.retry_count || 0) + 1;
  const maxRetries = Number(task.max_retries ?? 2);
  if (nextRetryCount > maxRetries) {
    return { action: 'UNRECOVERABLE', reason: `Exhausted retry budget (${maxRetries}).` };
  }

  await execute(
    `UPDATE mission_tasks
     SET status = 'READY',
         retry_count = $1,
         error_message = $2,
         updated_at = NOW()
     WHERE id = $3`,
    [nextRetryCount, String(error?.message || 'Retrying after transient failure').slice(0, 400), task.id]
  );

  await recordMissionEvent({
    missionId: mission.id,
    workspaceId: wsId,
    taskId: task.id,
    eventType: 'recovery_scheduled',
    fromState: 'RUNNING',
    toState: 'READY',
    actorId: actor?.id || mission.created_by,
    message: `Scheduled retry ${nextRetryCount}/${maxRetries} for "${task.title}"`,
    metadata: { retryCount: nextRetryCount, maxRetries }
  });

  return { action: 'RETRY_SCHEDULED', status: 'READY', retryCount: nextRetryCount };
}

/**
 * Recovers missions left mid-flight after a worker crash or process restart.
 * Resets safely stalled RUNNING tasks back to READY (or restores completed ones via idempotency)
 * and re-enqueues them onto QUEUES.AGENT_MISSIONS.
 */
async function recoverStalledMissions({ staleMinutes = 2, limit = 20, enqueue = true } = {}) {
  const stalledMissions = await query(
    `SELECT DISTINCT m.*
     FROM missions m
     LEFT JOIN mission_tasks mt ON mt.mission_id = m.id AND mt.status = 'RUNNING'
     WHERE m.status IN ('PLANNING', 'EXECUTING', 'VERIFYING')
       AND (
         m.updated_at < NOW() - ($1::int * INTERVAL '1 minute')
         OR mt.started_at < NOW() - ($1::int * INTERVAL '1 minute')
       )
     ORDER BY m.updated_at ASC
     LIMIT $2`,
    [Math.max(0, Number(staleMinutes || 0)), Math.max(1, limit)]
  );

  const recovered = [];

  for (const mission of stalledMissions) {
    // Clean up orphaned in-flight agent_runs stuck in RUNNING across crash boundary
    await execute(
      `UPDATE agent_runs
       SET status = 'FAILED',
           error_message = 'Worker interrupted before agent run completed',
           completed_at = NOW()
       WHERE mission_id = $1 AND status = 'RUNNING'`,
      [mission.id]
    );

    let verifiedActor = {
      id: mission.created_by,
      workspaceId: mission.workspace_id,
      role: mission.created_by_role,
      authType: mission.created_by_auth_type || 'jwt'
    };
    let actorAuthError = null;
    try {
      verifiedActor = await resolveLiveWorkspaceActor({
        userId: mission.created_by,
        workspaceId: mission.workspace_id,
        authType: mission.created_by_auth_type || 'jwt',
        apiKeyId: mission.created_by_api_key_id || null,
        persistedScopes: mission.created_by_scopes || null,
        requiredPermission: 'run:copilot'
      });
    } catch (authErr) {
      actorAuthError = authErr;
    }

    if (actorAuthError) {
      await execute(
        `UPDATE mission_tasks
         SET status = 'FAILED',
             error_message = $1,
             completed_at = NOW(),
             updated_at = NOW()
         WHERE mission_id = $2 AND status = 'RUNNING'`,
        [String(actorAuthError.message).slice(0, 500), mission.id]
      );
      await execute(
        `UPDATE missions
         SET status = 'FAILED',
             error_message = $1,
             updated_at = NOW()
         WHERE id = $2 AND status NOT IN ('COMPLETED', 'CANCELLED', 'NEEDS_ATTENTION')`,
        [String(actorAuthError.message).slice(0, 500), mission.id]
      );
      await recordMissionEvent({
        missionId: mission.id,
        workspaceId: mission.workspace_id,
        eventType: 'authorization_blocked',
        fromState: mission.status,
        toState: 'FAILED',
        actorId: 'system:recovery',
        message: actorAuthError.message
      });
      recovered.push(mission.id);
      continue;
    }

    const runningTasks = await query(
      `SELECT * FROM mission_tasks WHERE mission_id = $1 AND status = 'RUNNING'`,
      [mission.id]
    );

    for (const task of runningTasks) {
      // Check idempotency ledger before deciding to re-run
      const res = await attemptTaskRecovery({
        mission,
        task,
        error: { message: 'Worker interrupted before task completion' },
        actor: verifiedActor
      });

      if (res.action === 'UNRECOVERABLE') {
        await execute(
          `UPDATE mission_tasks
           SET status = 'FAILED',
               error_message = 'Worker crashed during non-idempotent outbound action; manual review required before re-sending.',
               completed_at = NOW(),
               updated_at = NOW()
           WHERE id = $1`,
          [task.id]
        );
        await execute(
          `UPDATE missions
           SET status = 'NEEDS_ATTENTION',
               error_message = 'Worker interrupted during outbound action; please inspect audit logs before approving/retrying.',
               updated_at = NOW()
           WHERE id = $1`,
          [mission.id]
        );
      }
    }

    if (mission.status === 'PLANNING') {
      await execute("UPDATE missions SET status = 'SUBMITTED', updated_at = NOW() WHERE id = $1 AND status = 'PLANNING'", [mission.id]);
    }

    await recordMissionEvent({
      missionId: mission.id,
      workspaceId: mission.workspace_id,
      eventType: 'mission_recovered',
      fromState: mission.status,
      toState: mission.status === 'PLANNING' ? 'SUBMITTED' : mission.status,
      actorId: 'system:recovery',
      message: `Recovered stalled mission "${mission.title}" after worker interruption (${runningTasks.length} running task(s) inspected).`,
      metadata: { runningTasksInspected: runningTasks.length }
    });

    if (enqueue) {
      const updated = await query('SELECT status FROM missions WHERE id = $1', [mission.id]);
      if (['SUBMITTED', 'PLAN_READY', 'EXECUTING', 'VERIFYING'].includes(updated[0]?.status)) {
        await enqueueJob(
          QUEUES.AGENT_MISSIONS,
          { missionId: mission.id, workspaceId: mission.workspace_id, action: 'recover_and_run' },
          { singletonKey: `mission:run:${mission.id}` }
        ).catch((err) => {
          logger?.warn?.('mission.recovery.enqueue_failed', { missionId: mission.id, error: err.message });
        });
      }
    }

    recovered.push(mission.id);
  }

  return { recoveredCount: recovered.length, missionIds: recovered };
}

module.exports = {
  attemptTaskRecovery,
  recoverStalledMissions
};
