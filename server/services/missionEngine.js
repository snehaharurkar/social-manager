const crypto = require('node:crypto');
const { query, queryOne, execute } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');
const { hasPermission, resolveLiveWorkspaceActor } = require('../middleware/auth');
const { cancelAiRequest } = require('./ai');
const { enqueueJob } = require('../jobs/boss');
const { QUEUES } = require('../jobs/queues');
const { approveToolExecution, cancelToolExecution } = require('./toolGateway');
const { planMission, validatePlanTasks } = require('./missionPlanner');
const { executeMissionReadyBatch, abortActiveMissionExecution } = require('./missionExecutor');
const { verifyMissionExecution } = require('./missionVerifier');
const { attemptTaskRecovery } = require('./missionRecovery');
const {
  recordMissionEvent,
  saveMissionCheckpoint,
  getLatestMissionCheckpoint,
  getRelevantMissionMemories
} = require('./missionContext');
const { sanitizeForLogs } = require('./cryptoVault');

const ALLOWED_TRANSITIONS = {
  SUBMITTED: new Set(['PLANNING', 'FAILED', 'CANCELLED']),
  PLANNING: new Set(['PLAN_READY', 'WAITING_FOR_INPUT', 'SUBMITTED', 'FAILED', 'CANCELLED']),
  PLAN_READY: new Set(['APPROVAL_PENDING', 'EXECUTING', 'PAUSED', 'PLANNING', 'FAILED', 'CANCELLED']),
  WAITING_FOR_INPUT: new Set(['SUBMITTED', 'PLANNING', 'FAILED', 'CANCELLED']),
  APPROVAL_PENDING: new Set(['EXECUTING', 'PAUSED', 'PLANNING', 'FAILED', 'CANCELLED']),
  EXECUTING: new Set(['APPROVAL_PENDING', 'VERIFYING', 'PAUSED', 'WAITING_FOR_INPUT', 'NEEDS_ATTENTION', 'PLANNING', 'FAILED', 'CANCELLED']),
  VERIFYING: new Set(['COMPLETED', 'NEEDS_ATTENTION', 'FAILED', 'CANCELLED']),
  PAUSED: new Set(['EXECUTING', 'APPROVAL_PENDING', 'PLAN_READY', 'PLANNING', 'CANCELLED']),
  NEEDS_ATTENTION: new Set(['EXECUTING', 'PLANNING', 'FAILED', 'CANCELLED']),
  FAILED: new Set(['PLANNING']),
  COMPLETED: new Set([]),
  CANCELLED: new Set([])
};

class MissionError extends Error {
  constructor(message, { statusCode = 400, code = 'MISSION_ERROR', details = null } = {}) {
    super(message);
    this.name = 'MissionError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}

async function resolveVerifiedMissionActor(mission, requiredPermission = 'run:copilot') {
  return await resolveLiveWorkspaceActor({
    userId: mission.created_by,
    workspaceId: mission.workspace_id,
    authType: mission.created_by_auth_type || 'jwt',
    apiKeyId: mission.created_by_api_key_id || null,
    persistedScopes: mission.created_by_scopes || null,
    requiredPermission
  });
}

async function transitionMissionStatus(mission, toState, {
  actorId = null,
  eventType = 'state_transition',
  message = null,
  metadata = {},
  extraFields = {}
} = {}) {
  const fromState = mission.status;
  if (fromState === toState) return mission;

  const allowed = ALLOWED_TRANSITIONS[fromState];
  if (!allowed || !allowed.has(toState)) {
    throw new MissionError(`Invalid mission state transition: ${fromState} -> ${toState}.`, {
      statusCode: 409,
      code: 'INVALID_STATE_TRANSITION'
    });
  }

  const sets = ['status = $1', 'updated_at = NOW()'];
  const params = [toState];

  if (Object.prototype.hasOwnProperty.call(extraFields, 'errorMessage')) {
    params.push(extraFields.errorMessage);
    sets.push(`error_message = $${params.length}`);
  }
  if (extraFields.startedNow) {
    sets.push('started_at = COALESCE(started_at, NOW())');
  }
  if (extraFields.completedNow) {
    sets.push('completed_at = NOW()');
  }

  params.push(mission.id, mission.workspace_id, fromState);
  const updated = await queryOne(
    `UPDATE missions
     SET ${sets.join(', ')}
     WHERE id = $${params.length - 2}
       AND workspace_id = $${params.length - 1}
       AND status = $${params.length}
     RETURNING *`,
    params
  );

  if (!updated) {
    throw new MissionError(`Mission state changed concurrently before ${fromState} -> ${toState}.`, {
      statusCode: 409,
      code: 'CONCURRENT_STATE_CHANGE'
    });
  }

  await recordMissionEvent({
    missionId: mission.id,
    workspaceId: mission.workspace_id,
    eventType,
    fromState,
    toState,
    actorId: actorId || mission.created_by,
    message: message || `Mission moved from ${fromState} to ${toState}`,
    metadata
  });

  return updated;
}

async function persistPlannedTasks(mission, planResult, { existingCompletedKeys = new Set(), replanSuffix = null } = {}) {
  try {
    validatePlanTasks({
      tasks: planResult?.tasks,
      completedTaskKeys: existingCompletedKeys,
      validateToolInputs: true
    });
  } catch (validationErr) {
    throw new MissionError(validationErr.message, {
      statusCode: 400,
      code: 'INVALID_PLAN'
    });
  }

  const createdTasks = [];
  const replanGen = Number(mission.replan_count || 0);

  for (const t of planResult.tasks) {
    let taskKey = t.taskKey;
    if (existingCompletedKeys.has(taskKey)) {
      if (!replanSuffix) continue;
      taskKey = `${taskKey}_${replanSuffix}`;
    }

    const id = crypto.randomUUID();
    const idempotencyKey = `mission:${mission.id}:${taskKey}:r${replanGen}`;
    const executionMode = mission.execution_mode || 'AUTONOMOUS';
    const maxRetries = ['OUTBOUND_MESSAGE', 'BULK_CAMPAIGN', 'VOICE_CALL', 'DESTRUCTIVE'].includes(t.riskLevel)
      ? 0
      : 2;

    await execute(
      `INSERT INTO mission_tasks (
        id, mission_id, workspace_id, task_key, title, description, task_type,
        tool_id, tool_input, dependencies, parallel_group, priority,
        risk_level, requires_approval, execution_mode, status,
        idempotency_key, max_retries
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,
        $8,$9::jsonb,$10::jsonb,$11,$12,
        $13,$14,$15,'PENDING',
        $16,$17
      )`,
      [
        id,
        mission.id,
        mission.workspace_id,
        taskKey,
        t.title,
        t.description || '',
        t.taskType,
        t.toolId || null,
        JSON.stringify(t.toolInput || {}),
        JSON.stringify(t.dependencies || []),
        t.parallelGroup || null,
        Number(t.priority || 5),
        t.riskLevel || 'READ',
        Boolean(t.requiresApproval),
        executionMode,
        idempotencyKey,
        maxRetries
      ]
    );
    createdTasks.push({ id, taskKey, riskLevel: t.riskLevel, requiresApproval: t.requiresApproval });
  }

  return createdTasks;
}

async function createMission({
  objective,
  title = null,
  executionMode = 'AUTONOMOUS',
  actor,
  priority = 5,
  budgetOverrides = {},
  userAnswers = {},
  autoEnqueue = true
}) {
  if (!actor || !actor.id || !actor.workspaceId) {
    throw new MissionError('Authenticated workspace user is required.', { statusCode: 401, code: 'UNAUTHENTICATED' });
  }
  const cleanObjective = sanitizeForLogs(String(objective || '').trim());
  if (cleanObjective.length < 8) {
    throw new MissionError('Mission objective must be at least 8 characters.', { statusCode: 400, code: 'INVALID_OBJECTIVE' });
  }

  const wsId = getCurrentWorkspaceId(actor.workspaceId);
  const allowedModes = new Set(['DRY_RUN', 'MANUAL', 'APPROVAL_REQUIRED', 'AUTONOMOUS']);
  const mode = allowedModes.has(executionMode) ? executionMode : 'AUTONOMOUS';
  const id = crypto.randomUUID();
  const derivedTitle = sanitizeForLogs(String(title || cleanObjective).trim()).slice(0, 110);

  const initialBudget = {
    maxTokenBudget: Number(budgetOverrides?.maxTokenBudget || 120000),
    maxCostUsd: Number(budgetOverrides?.maxCostUsd || 5.0),
    maxActionBudget: Number(budgetOverrides?.maxActionBudget || 30)
  };

  const authType = actor.authType === 'api_key' ? 'api_key' : 'jwt';
  const apiKeyId = actor.apiKeyId || null;
  const persistedScopes = Array.isArray(actor.scopes) && actor.scopes.length > 0 ? actor.scopes : null;

  const row = await queryOne(
    `INSERT INTO missions (
      id, workspace_id, title, objective, status, execution_mode,
      created_by, created_by_role, created_by_auth_type, created_by_api_key_id, created_by_scopes,
      budget_estimate, user_answers, priority
    ) VALUES (
      $1,$2,$3,$4,'SUBMITTED',$5,
      $6,$7,$8,$9,$10::jsonb,
      $11::jsonb,$12::jsonb,$13
    ) RETURNING *`,
    [
      id,
      wsId,
      derivedTitle,
      cleanObjective,
      mode,
      String(actor.id),
      String(actor.role || 'operator'),
      authType,
      apiKeyId,
      persistedScopes ? JSON.stringify(persistedScopes) : null,
      JSON.stringify(initialBudget),
      JSON.stringify(userAnswers || {}),
      Math.max(1, Math.min(10, Number(priority || 5)))
    ]
  );

  await recordMissionEvent({
    missionId: id,
    workspaceId: wsId,
    eventType: 'mission_created',
    fromState: null,
    toState: 'SUBMITTED',
    actorId: actor.id,
    message: `Mission submitted: "${derivedTitle}" (${mode})`,
    metadata: { executionMode: mode, priority: row.priority }
  });

  await saveMissionCheckpoint({
    missionId: id,
    workspaceId: wsId,
    nodeName: 'submitted',
    missionStatus: 'SUBMITTED',
    stateSnapshot: { executionMode: mode, priority: row.priority }
  });

  if (autoEnqueue) {
    await enqueueJob(
      QUEUES.AGENT_MISSIONS,
      { missionId: id, workspaceId: wsId, action: 'run_mission' },
      { singletonKey: `mission:run:${id}`, priority: row.priority }
    );
  }

  return row;
}

async function runMissionCycle(missionId, workspaceId, {
  actor = null,
  fetchImpl = null,
  maxIterations = 25
} = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let mission = await queryOne(
    'SELECT * FROM missions WHERE id = $1 AND workspace_id = $2',
    [missionId, wsId]
  );

  if (!mission) {
    throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });
  }

  for (let step = 0; step < maxIterations; step += 1) {
    mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
    if (!mission) break;

    if (
      mission.status === 'COMPLETED' ||
      mission.status === 'FAILED' ||
      mission.status === 'CANCELLED' ||
      mission.status === 'PAUSED' ||
      mission.status === 'WAITING_FOR_INPUT' ||
      mission.status === 'NEEDS_ATTENTION' ||
      mission.status === 'APPROVAL_PENDING'
    ) {
      break;
    }

    let effectiveActor;
    try {
      effectiveActor = await resolveVerifiedMissionActor(mission, 'run:copilot');
    } catch (authErr) {
      const reason = sanitizeForLogs(authErr.message || 'Mission authorization revoked or downgraded.');
      await transitionMissionStatus(mission, 'FAILED', {
        actorId: mission.created_by,
        eventType: 'authorization_blocked',
        message: reason,
        extraFields: { errorMessage: reason.slice(0, 500) }
      }).catch(() => {});
      break;
    }

    if (mission.status === 'SUBMITTED') {
      mission = await transitionMissionStatus(mission, 'PLANNING', {
        actorId: effectiveActor.id,
        eventType: 'planning_started',
        message: 'Generating persistent execution DAG plan'
      });

      try {
        const plan = await planMission({ mission, actor: effectiveActor, fetchImpl });

        const latestDuringPlan = await queryOne('SELECT status FROM missions WHERE id = $1', [mission.id]);
        if (!latestDuringPlan || latestDuringPlan.status === 'CANCELLED') {
          break;
        }

        const mergedBudget = {
          ...(mission.budget_estimate || {}),
          ...(plan.estimatedBudget || {})
        };

        await execute(
          `UPDATE missions
           SET plan_summary = $1::jsonb,
               budget_estimate = $2::jsonb,
               restricted_actions = $3::jsonb,
               questions = $4::jsonb,
               updated_at = NOW()
           WHERE id = $5`,
          [
            JSON.stringify({ summary: plan.summary, taskCount: plan.tasks.length }),
            JSON.stringify(mergedBudget),
            JSON.stringify(plan.restrictedActions || []),
            JSON.stringify(plan.questions || []),
            mission.id
          ]
        );

        if (plan.needsInput) {
          mission = await transitionMissionStatus(mission, 'WAITING_FOR_INPUT', {
            actorId: effectiveActor.id,
            eventType: 'input_requested',
            message: 'Mission requires clarification before executing',
            metadata: { questions: plan.questions }
          });
          await saveMissionCheckpoint({
            missionId: mission.id,
            workspaceId: wsId,
            nodeName: 'waiting_for_input',
            missionStatus: 'WAITING_FOR_INPUT',
            stateSnapshot: { questions: plan.questions }
          });
          break;
        }

        const existingCompleted = await query(
          "SELECT task_key FROM mission_tasks WHERE mission_id = $1 AND status = 'COMPLETED'",
          [mission.id]
        );
        const completedKeys = new Set(existingCompleted.map((r) => r.task_key));
        await persistPlannedTasks(mission, plan, {
          existingCompletedKeys: completedKeys,
          replanSuffix: Number(mission.replan_count || 0) > 0 ? `r${mission.replan_count}` : null
        });

        mission = await transitionMissionStatus(mission, 'PLAN_READY', {
          actorId: effectiveActor.id,
          eventType: 'plan_ready',
          message: `Execution DAG ready (${plan.tasks.length} task(s), ${plan.restrictedActions.length} restricted action(s))`,
          metadata: { taskCount: plan.tasks.length, restrictedCount: plan.restrictedActions.length }
        });

        await saveMissionCheckpoint({
          missionId: mission.id,
          workspaceId: wsId,
          nodeName: 'plan_ready',
          missionStatus: 'PLAN_READY',
          stateSnapshot: { taskCount: plan.tasks.length, restrictedActions: plan.restrictedActions }
        });
        continue;
      } catch (planErr) {
        const cleanErr = sanitizeForLogs(planErr.message || 'Planning failed');
        mission = await transitionMissionStatus(mission, 'FAILED', {
          actorId: effectiveActor.id,
          eventType: 'planning_failed',
          message: `Planning failed: ${cleanErr}`,
          extraFields: { errorMessage: cleanErr.slice(0, 500) }
        });
        break;
      }
    }

    if (mission.status === 'PLAN_READY') {
      if ((mission.execution_mode === 'APPROVAL_REQUIRED' || mission.execution_mode === 'MANUAL') && !mission.approved_by) {
        mission = await transitionMissionStatus(mission, 'APPROVAL_PENDING', {
          actorId: effectiveActor.id,
          eventType: 'plan_approval_requested',
          message: `Mission paused at APPROVAL_PENDING (${mission.execution_mode} mode requires plan approval before execution)`
        });
        await saveMissionCheckpoint({
          missionId: mission.id,
          workspaceId: wsId,
          nodeName: 'approval_pending_plan',
          missionStatus: 'APPROVAL_PENDING',
          stateSnapshot: { restrictedActions: mission.restricted_actions || [] }
        });
        break;
      }

      mission = await transitionMissionStatus(mission, 'EXECUTING', {
        actorId: effectiveActor.id,
        eventType: 'execution_started',
        message: 'Starting DAG task execution',
        extraFields: { startedNow: true }
      });
      await saveMissionCheckpoint({
        missionId: mission.id,
        workspaceId: wsId,
        nodeName: 'execution_started',
        missionStatus: 'EXECUTING',
        stateSnapshot: { executionMode: mission.execution_mode }
      });
      continue;
    }

    if (mission.status === 'EXECUTING') {
      const batch = await executeMissionReadyBatch({
        mission,
        actor: effectiveActor,
        resolveActorFn: (m) => resolveVerifiedMissionActor(m, 'run:copilot'),
        concurrency: 3,
        fetchImpl,
        attemptRecoveryFn: attemptTaskRecovery
      });

      const latestAfterBatch = await queryOne('SELECT status FROM missions WHERE id = $1', [mission.id]);
      if (!latestAfterBatch || latestAfterBatch.status === 'CANCELLED' || latestAfterBatch.status === 'PAUSED') {
        break;
      }

      await saveMissionCheckpoint({
        missionId: mission.id,
        workspaceId: wsId,
        nodeName: 'execution_step',
        missionStatus: mission.status,
        stateSnapshot: { outcome: batch.outcome, batchCount: batch.batchCount || 0 }
      });

      if (
        batch.outcome === 'AUTHORIZATION_BLOCKED' ||
        batch.outcome === 'BUDGET_EXCEEDED' ||
        batch.outcome === 'FAILED' ||
        batch.outcome === 'STALLED'
      ) {
        const reason = sanitizeForLogs(batch.reason || 'Mission execution stopped due to task failure.');
        mission = await transitionMissionStatus(mission, 'FAILED', {
          actorId: effectiveActor.id,
          eventType: batch.outcome === 'AUTHORIZATION_BLOCKED' ? 'authorization_blocked' : 'execution_failed',
          message: reason,
          extraFields: { errorMessage: reason.slice(0, 500) }
        });
        break;
      }

      if (batch.outcome === 'APPROVAL_PENDING') {
        mission = await transitionMissionStatus(mission, 'APPROVAL_PENDING', {
          actorId: effectiveActor.id,
          eventType: 'mission_awaiting_approval',
          message: `Paused execution: ${batch.approvalWaitingCount} restricted action(s) require admin approval`,
          metadata: { approvalWaitingCount: batch.approvalWaitingCount }
        });
        await saveMissionCheckpoint({
          missionId: mission.id,
          workspaceId: wsId,
          nodeName: 'approval_pending_task',
          missionStatus: 'APPROVAL_PENDING',
          stateSnapshot: { approvalWaitingCount: batch.approvalWaitingCount }
        });
        break;
      }

      if (batch.outcome === 'ALL_TASKS_FINISHED') {
        mission = await transitionMissionStatus(mission, 'VERIFYING', {
          actorId: effectiveActor.id,
          eventType: 'verification_started',
          message: 'All tasks completed; verifying execution audit trail and compiling report'
        });
        continue;
      }

      continue;
    }

    if (mission.status === 'VERIFYING') {
      const verification = await verifyMissionExecution({ mission, actor: effectiveActor });
      if (verification.verified) {
        mission = await transitionMissionStatus(mission, 'COMPLETED', {
          actorId: effectiveActor.id,
          eventType: 'mission_completed',
          message: 'Mission verified and completed',
          extraFields: { completedNow: true }
        });
        await saveMissionCheckpoint({
          missionId: mission.id,
          workspaceId: wsId,
          nodeName: 'completed',
          missionStatus: 'COMPLETED',
          stateSnapshot: { metrics: verification.finalReport.metrics }
        });
      } else {
        mission = await transitionMissionStatus(mission, 'NEEDS_ATTENTION', {
          actorId: effectiveActor.id,
          eventType: 'verification_failed',
          message: verification.reason,
          extraFields: { errorMessage: verification.reason }
        });
      }
      break;
    }
  }

  return await getMissionDetails(missionId, wsId);
}

async function approveMissionPlan(missionId, approverActor, {
  taskIds = null,
  autoResume = true,
  enqueue = true,
  fetchImpl = null
} = {}) {
  if (!approverActor || !approverActor.id || !approverActor.workspaceId) {
    throw new MissionError('Authentication required.', { statusCode: 401, code: 'UNAUTHENTICATED' });
  }
  if (approverActor.role !== 'admin' && !hasPermission(approverActor, 'approve:tools')) {
    throw new MissionError('Administrator or approve:tools permission is required to approve mission plans.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }

  const wsId = getCurrentWorkspaceId(approverActor.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) {
    throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (!['APPROVAL_PENDING', 'PLAN_READY', 'PAUSED'].includes(mission.status)) {
    throw new MissionError(`Mission cannot be approved in "${mission.status}" status.`, {
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  }

  const approvalTasks = await query(
    `SELECT * FROM mission_tasks
     WHERE mission_id = $1 AND workspace_id = $2 AND status = 'APPROVAL_REQUIRED'`,
    [missionId, wsId]
  );

  const selectedIds = Array.isArray(taskIds) && taskIds.length > 0 ? new Set(taskIds.map(String)) : null;
  const approvedTaskKeys = [];

  for (const task of approvalTasks) {
    if (selectedIds && !selectedIds.has(task.id) && !selectedIds.has(task.task_key)) {
      continue;
    }
    let approvalRef = task.approval_ref;
    if (task.tool_execution_id) {
      const approvedGw = await approveToolExecution(task.tool_execution_id, approverActor);
      approvalRef = approvedGw.approvalRef || approvalRef;
    }
    await execute(
      `UPDATE mission_tasks
       SET status = 'READY',
           approval_ref = $1,
           updated_at = NOW()
       WHERE id = $2`,
      [approvalRef, task.id]
    );
    approvedTaskKeys.push(task.task_key);

    await recordMissionEvent({
      missionId: mission.id,
      workspaceId: wsId,
      taskId: task.id,
      eventType: 'task_approved',
      fromState: 'APPROVAL_REQUIRED',
      toState: 'READY',
      actorId: approverActor.id,
      message: `Approved restricted task "${task.title}" (${task.tool_id})`,
      metadata: { approvalRef, executionId: task.tool_execution_id }
    });
  }

  await execute(
    `UPDATE missions
     SET approved_by = $1,
         approved_at = NOW(),
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [String(approverActor.id), missionId, wsId]
  );

  await recordMissionEvent({
    missionId: mission.id,
    workspaceId: wsId,
    eventType: 'plan_approved',
    fromState: mission.status,
    toState: autoResume ? 'EXECUTING' : mission.status,
    actorId: approverActor.id,
    message: approvedTaskKeys.length > 0
      ? `Approved ${approvedTaskKeys.length} pending restricted task(s): ${approvedTaskKeys.join(', ')}`
      : 'Approved mission execution plan',
    metadata: { approvedTaskKeys }
  });

  if (autoResume) {
    const refreshed = await queryOne('SELECT * FROM missions WHERE id = $1', [missionId]);
    await transitionMissionStatus(refreshed, 'EXECUTING', {
      actorId: approverActor.id,
      eventType: 'resumed_after_approval',
      message: 'Resuming mission execution after approval',
      extraFields: { startedNow: true }
    });

    if (enqueue) {
      await enqueueJob(
        QUEUES.AGENT_MISSIONS,
        { missionId, workspaceId: wsId, action: 'resume_after_approval' },
        { singletonKey: `mission:run:${missionId}:${Date.now()}` }
      );
    } else if (fetchImpl) {
      return await runMissionCycle(missionId, wsId, { fetchImpl });
    }
  }

  return await getMissionDetails(missionId, wsId);
}

async function pauseMission(missionId, actor) {
  const wsId = getCurrentWorkspaceId(actor?.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });

  const updated = await transitionMissionStatus(mission, 'PAUSED', {
    actorId: actor?.id,
    eventType: 'mission_paused',
    message: 'Mission paused by operator'
  });

  await saveMissionCheckpoint({
    missionId: updated.id,
    workspaceId: wsId,
    nodeName: 'paused',
    missionStatus: 'PAUSED',
    stateSnapshot: { previousStatus: mission.status }
  });

  return await getMissionDetails(missionId, wsId);
}

async function resumeMission(missionId, actor, { enqueue = true, fetchImpl = null } = {}) {
  const wsId = getCurrentWorkspaceId(actor?.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });

  if (mission.status !== 'PAUSED' && mission.status !== 'NEEDS_ATTENTION') {
    throw new MissionError(`Mission cannot be resumed from "${mission.status}" status.`, {
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  }

  await transitionMissionStatus(mission, 'EXECUTING', {
    actorId: actor?.id,
    eventType: 'mission_resumed',
    message: `Mission resumed from ${mission.status}`,
    extraFields: { errorMessage: null, startedNow: true }
  });

  if (enqueue) {
    await enqueueJob(
      QUEUES.AGENT_MISSIONS,
      { missionId, workspaceId: wsId, action: 'resume' },
      { singletonKey: `mission:run:${missionId}:${Date.now()}` }
    );
  } else if (fetchImpl) {
    return await runMissionCycle(missionId, wsId, { fetchImpl });
  }

  return await getMissionDetails(missionId, wsId);
}

async function cancelMission(missionId, actor) {
  const wsId = getCurrentWorkspaceId(actor?.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });

  if (['COMPLETED', 'CANCELLED', 'FAILED'].includes(mission.status)) {
    throw new MissionError(`Mission is already terminal (${mission.status}).`, {
      statusCode: 409,
      code: 'ALREADY_TERMINAL'
    });
  }

  // Abort local in-flight execution signals & active AI runtime requests
  abortActiveMissionExecution(missionId, 'Cancelled with mission');

  const activeRuns = await query(
    `SELECT id, ai_request_id FROM agent_runs
     WHERE mission_id = $1 AND workspace_id = $2 AND status = 'RUNNING'`,
    [missionId, wsId]
  );

  for (const run of activeRuns) {
    if (run.ai_request_id) {
      try {
        cancelAiRequest(run.ai_request_id, wsId);
      } catch {}
    }
  }

  await execute(
    `UPDATE agent_runs
     SET status = 'CANCELLED',
         error_message = 'Cancelled with mission',
         completed_at = NOW()
     WHERE mission_id = $1 AND workspace_id = $2 AND status = 'RUNNING'`,
    [missionId, wsId]
  );

  const activeTasks = await query(
    `SELECT id, tool_execution_id FROM mission_tasks
     WHERE mission_id = $1 AND workspace_id = $2
       AND status IN ('PENDING', 'READY', 'RUNNING', 'APPROVAL_REQUIRED', 'WAITING_FOR_INPUT')`,
    [missionId, wsId]
  );

  for (const t of activeTasks) {
    if (t.tool_execution_id) {
      await cancelToolExecution(t.tool_execution_id, wsId).catch(() => {});
    }
  }

  await execute(
    `UPDATE mission_tasks
     SET status = 'CANCELLED',
         error_message = 'Cancelled with mission',
         completed_at = NOW(),
         updated_at = NOW()
     WHERE mission_id = $1
       AND workspace_id = $2
       AND status IN ('PENDING', 'READY', 'RUNNING', 'APPROVAL_REQUIRED', 'WAITING_FOR_INPUT')`,
    [missionId, wsId]
  );

  await transitionMissionStatus(mission, 'CANCELLED', {
    actorId: actor?.id,
    eventType: 'mission_cancelled',
    message: `Mission cancelled (${activeTasks.length} active/pending task(s) cancelled)`,
    extraFields: { completedNow: true }
  });

  await saveMissionCheckpoint({
    missionId,
    workspaceId: wsId,
    nodeName: 'cancelled',
    missionStatus: 'CANCELLED',
    stateSnapshot: { cancelledTaskCount: activeTasks.length }
  });

  return await getMissionDetails(missionId, wsId);
}

async function submitMissionInput(missionId, actor, answers = {}, { enqueue = true } = {}) {
  const wsId = getCurrentWorkspaceId(actor?.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });
  if (mission.status !== 'WAITING_FOR_INPUT') {
    throw new MissionError('Mission is not waiting for user input.', { statusCode: 409, code: 'INVALID_STATUS' });
  }

  const mergedAnswers = { ...(mission.user_answers || {}), ...(answers || {}) };
  await execute(
    'UPDATE missions SET user_answers = $1::jsonb, updated_at = NOW() WHERE id = $2',
    [JSON.stringify(mergedAnswers), missionId]
  );

  await transitionMissionStatus(mission, 'SUBMITTED', {
    actorId: actor?.id,
    eventType: 'input_submitted',
    message: 'User clarifications submitted; re-entering planning'
  });

  if (enqueue) {
    await enqueueJob(
      QUEUES.AGENT_MISSIONS,
      { missionId, workspaceId: wsId, action: 'input_submitted' },
      { singletonKey: `mission:run:${missionId}:${Date.now()}` }
    );
  }

  return await getMissionDetails(missionId, wsId);
}

async function replanMission(missionId, actor, {
  instructions = '',
  fetchImpl = null,
  enqueue = false
} = {}) {
  const wsId = getCurrentWorkspaceId(actor?.workspaceId);
  const mission = await queryOne('SELECT * FROM missions WHERE id = $1 AND workspace_id = $2', [missionId, wsId]);
  if (!mission) throw new MissionError('Mission not found in workspace.', { statusCode: 404, code: 'NOT_FOUND' });

  const allowed = ALLOWED_TRANSITIONS[mission.status];
  if (!allowed || !allowed.has('PLANNING')) {
    throw new MissionError(`Mission in "${mission.status}" status cannot be replanned.`, {
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  }

  const nextReplan = Number(mission.replan_count || 0) + 1;
  const tasksBefore = await query(
    'SELECT * FROM mission_tasks WHERE mission_id = $1 AND workspace_id = $2 ORDER BY created_at ASC',
    [missionId, wsId]
  );
  const completedTasks = tasksBefore.filter((t) => t.status === 'COMPLETED');
  const completedKeys = new Set(completedTasks.map((t) => t.task_key));

  // Mark unfinished prior tasks SKIPPED so completed progress stays preserved
  await execute(
    `UPDATE mission_tasks
     SET status = 'SKIPPED',
         error_message = 'Superseded by dynamic replan',
         updated_at = NOW()
     WHERE mission_id = $1
       AND workspace_id = $2
       AND status IN ('PENDING', 'READY', 'FAILED', 'APPROVAL_REQUIRED', 'WAITING_FOR_INPUT')`,
    [missionId, wsId]
  );

  await execute(
    `UPDATE missions
     SET replan_count = $1,
         error_message = NULL,
         updated_at = NOW()
     WHERE id = $2`,
    [nextReplan, missionId]
  );

  let updated = await queryOne('SELECT * FROM missions WHERE id = $1', [missionId]);
  const verifiedActor = await resolveLiveWorkspaceActor({
    userId: actor?.id || updated.created_by,
    workspaceId: wsId,
    authType: actor?.authType || updated.created_by_auth_type || 'jwt',
    apiKeyId: actor?.apiKeyId || updated.created_by_api_key_id || null,
    persistedScopes: actor?.scopes || updated.created_by_scopes || null,
    requiredPermission: 'run:copilot'
  });

  updated = await transitionMissionStatus(updated, 'PLANNING', {
    actorId: verifiedActor.id,
    eventType: 'replan_started',
    message: `Dynamic replan #${nextReplan} started${instructions ? `: ${sanitizeForLogs(instructions).slice(0, 120)}` : ''}`
  });

  let plan;
  try {
    plan = await planMission({
      mission: updated,
      actor: verifiedActor,
      replanContext: {
        replanCount: nextReplan,
        instructions: sanitizeForLogs(String(instructions || '')),
        previousError: mission.error_message || null,
        alreadyCompletedTaskKeys: Array.from(completedKeys)
      },
      fetchImpl
    });
  } catch (planErr) {
    const cleanErr = sanitizeForLogs(planErr.message || 'Replanning failed');
    await transitionMissionStatus(updated, 'FAILED', {
      actorId: verifiedActor.id,
      eventType: 'planning_failed',
      message: `Replanning failed: ${cleanErr}`,
      extraFields: { errorMessage: cleanErr.slice(0, 500) }
    });
    return await getMissionDetails(missionId, wsId);
  }

  await execute(
    `UPDATE missions
     SET plan_summary = $1::jsonb,
         restricted_actions = $2::jsonb,
         questions = $3::jsonb,
         updated_at = NOW()
     WHERE id = $4`,
    [
      JSON.stringify({ summary: plan.summary, taskCount: plan.tasks.length, replanCount: nextReplan }),
      JSON.stringify(plan.restrictedActions || []),
      JSON.stringify(plan.questions || []),
      missionId
    ]
  );

  if (plan.needsInput) {
    await transitionMissionStatus(updated, 'WAITING_FOR_INPUT', {
      actorId: verifiedActor.id,
      eventType: 'input_requested',
      message: 'Replan requires clarification before executing',
      metadata: { questions: plan.questions, replanCount: nextReplan }
    });
    await saveMissionCheckpoint({
      missionId: updated.id,
      workspaceId: wsId,
      nodeName: 'replan_waiting_for_input',
      missionStatus: 'WAITING_FOR_INPUT',
      stateSnapshot: { questions: plan.questions, replanCount: nextReplan }
    });
    return await getMissionDetails(missionId, wsId);
  }

  await persistPlannedTasks(updated, plan, {
    existingCompletedKeys: completedKeys,
    replanSuffix: `r${nextReplan}`
  });

  await transitionMissionStatus(updated, 'PLAN_READY', {
    actorId: verifiedActor.id,
    eventType: 'replan_ready',
    message: `Dynamic replan #${nextReplan} ready (${plan.tasks.length} planned step(s))`
  });

  if (enqueue) {
    await enqueueJob(
      QUEUES.AGENT_MISSIONS,
      { missionId, workspaceId: wsId, action: 'replan_ready' },
      { singletonKey: `mission:run:${missionId}:r${nextReplan}` }
    );
  }

  return await getMissionDetails(missionId, wsId);
}

async function listMissions(workspaceId, { status = null, limit = 30 } = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const params = [wsId];
  let where = 'WHERE workspace_id = $1';
  if (status) {
    params.push(String(status).toUpperCase());
    where += ` AND status = $${params.length}`;
  }
  params.push(Math.max(1, Math.min(100, Number(limit || 30))));

  const rows = await query(
    `SELECT * FROM missions
     ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length}`,
    params
  );

  const missionIds = rows.map((r) => r.id);
  const taskCountsByMission = new Map();
  if (missionIds.length > 0) {
    const counts = await query(
      `SELECT mission_id,
              COUNT(*)::int AS total_tasks,
              COUNT(*) FILTER (WHERE status = 'COMPLETED')::int AS completed_tasks,
              COUNT(*) FILTER (WHERE status = 'APPROVAL_REQUIRED')::int AS approval_tasks,
              COUNT(*) FILTER (WHERE status = 'FAILED')::int AS failed_tasks
       FROM mission_tasks
       WHERE workspace_id = $1 AND mission_id = ANY($2::uuid[])
       GROUP BY mission_id`,
      [wsId, missionIds]
    );
    for (const c of counts) {
      taskCountsByMission.set(c.mission_id, c);
    }
  }

  return rows.map((m) => ({
    ...m,
    taskSummary: taskCountsByMission.get(m.id) || {
      total_tasks: 0,
      completed_tasks: 0,
      approval_tasks: 0,
      failed_tasks: 0
    }
  }));
}

async function getMissionTasks(missionId, workspaceId) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  return await query(
    `SELECT mt.*,
            te.status AS gateway_status,
            te.duration_ms AS gateway_duration_ms
     FROM mission_tasks mt
     LEFT JOIN tool_executions te ON te.id = mt.tool_execution_id
     WHERE mt.mission_id = $1 AND mt.workspace_id = $2
     ORDER BY mt.created_at ASC, mt.priority DESC`,
    [missionId, wsId]
  );
}

async function getMissionEvents(missionId, workspaceId, limit = 100) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  return await query(
    `SELECT * FROM mission_events
     WHERE mission_id = $1 AND workspace_id = $2
     ORDER BY id ASC
     LIMIT $3`,
    [missionId, wsId, Math.max(1, Math.min(300, Number(limit || 100)))]
  );
}

async function getMissionDetails(missionId, workspaceId) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const mission = await queryOne(
    'SELECT * FROM missions WHERE id = $1 AND workspace_id = $2',
    [missionId, wsId]
  );
  if (!mission) return null;

  const [tasks, events, agentRuns, latestCheckpoint] = await Promise.all([
    getMissionTasks(missionId, wsId),
    getMissionEvents(missionId, wsId, 120),
    query(
      'SELECT * FROM agent_runs WHERE mission_id = $1 AND workspace_id = $2 ORDER BY started_at ASC',
      [missionId, wsId]
    ),
    getLatestMissionCheckpoint(missionId, wsId)
  ]);

  return {
    mission,
    tasks,
    events,
    agentRuns,
    latestCheckpoint
  };
}

module.exports = {
  ALLOWED_TRANSITIONS,
  MissionError,
  createMission,
  runMissionCycle,
  approveMissionPlan,
  pauseMission,
  resumeMission,
  cancelMission,
  submitMissionInput,
  replanMission,
  listMissions,
  getMissionTasks,
  getMissionEvents,
  getMissionDetails,
  getRelevantMissionMemories
};
