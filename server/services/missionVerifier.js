const { query, execute } = require('../config/postgres');
const { recordMissionEvent, saveMissionMemory } = require('./missionContext');

/**
 * Verifies mission completion against actual task rows and tool_executions audit state.
 * Never marks a mission complete solely because jobs were queued.
 */
async function verifyMissionExecution({ mission, actor }) {
  const tasks = await query(
    `SELECT mt.*,
            te.status AS gateway_status,
            te.risk_level AS gateway_risk_level,
            te.execution_mode AS gateway_mode,
            te.result_summary AS gateway_result
     FROM mission_tasks mt
     LEFT JOIN tool_executions te ON te.id = mt.tool_execution_id
     WHERE mt.mission_id = $1 AND mt.workspace_id = $2
     ORDER BY mt.created_at ASC`,
    [mission.id, mission.workspace_id]
  );

  if (tasks.length === 0) {
    return { verified: false, reason: 'Mission has zero persisted execution tasks.' };
  }

  const incomplete = tasks.filter(
    (t) => t.status !== 'COMPLETED' && t.status !== 'SKIPPED'
  );
  if (incomplete.length > 0) {
    return {
      verified: false,
      reason: `Cannot complete mission: ${incomplete.length} task(s) remain in non-terminal state (${incomplete.map((t) => `${t.task_key}:${t.status}`).join(', ')}).`
    };
  }

  // Verify every tool task actually has a verified completed/dry_run tool_execution audit record
  const unverifiedTools = tasks.filter(
    (t) =>
      t.task_type === 'tool' &&
      (!t.tool_execution_id || !['completed', 'dry_run'].includes(String(t.gateway_status || '').toLowerCase()))
  );
  if (unverifiedTools.length > 0) {
    return {
      verified: false,
      reason: `Tool verification failed for: ${unverifiedTools.map((t) => t.task_key).join(', ')} (missing verified tool_executions record).`
    };
  }

  const reportTasks = tasks.filter((t) => t.task_type === 'report' || t.task_type === 'ai_synthesis');
  const lastReportTask = [...tasks].reverse().find((t) => t.task_type === 'report');

  const agentTotals = await query(
    `SELECT COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
            COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
            COALESCE(SUM(estimated_cost_usd), 0)::numeric AS total_cost
     FROM agent_runs
     WHERE mission_id = $1`,
    [mission.id]
  );

  const completedTools = tasks.filter((t) => t.task_type === 'tool' && t.status === 'COMPLETED');
  const finalReport = {
    missionId: mission.id,
    title: mission.title,
    objective: mission.objective,
    executionMode: mission.execution_mode,
    verifiedAt: new Date().toISOString(),
    summary:
      lastReportTask?.output_summary?.executiveSummary ||
      lastReportTask?.output_summary?.summaryText ||
      mission.plan_summary?.summary ||
      `Verified completion of ${tasks.length} task(s).`,
    reportDetails: lastReportTask?.output_summary || null,
    taskResults: tasks.map((t) => ({
      taskKey: t.task_key,
      title: t.title,
      taskType: t.task_type,
      toolId: t.tool_id,
      status: t.status,
      gatewayStatus: t.gateway_status || null,
      executionId: t.tool_execution_id || null,
      outputSummary: t.output_summary || null
    })),
    metrics: {
      totalTasks: tasks.length,
      completedTasks: tasks.filter((t) => t.status === 'COMPLETED').length,
      toolExecutionsVerified: completedTools.length,
      aiSynthesisSteps: reportTasks.length,
      inputTokens: Number(agentTotals[0]?.input_tokens || 0),
      outputTokens: Number(agentTotals[0]?.output_tokens || 0),
      estimatedCostUsd: Number(agentTotals[0]?.total_cost || 0)
    }
  };

  await execute(
    `UPDATE missions
     SET final_report = $1::jsonb,
         updated_at = NOW()
     WHERE id = $2 AND workspace_id = $3`,
    [JSON.stringify(finalReport), mission.id, mission.workspace_id]
  );

  // Persist verified execution memory for future missions
  await saveMissionMemory({
    workspaceId: mission.workspace_id,
    missionId: mission.id,
    memoryType: 'mission_summary',
    title: mission.title,
    summary: String(finalReport.summary).slice(0, 1200),
    tags: completedTools.map((t) => t.tool_id).filter(Boolean).slice(0, 8),
    relevanceScore: 1.5,
    metadata: {
      executionMode: mission.execution_mode,
      completedTasks: finalReport.metrics.completedTasks,
      toolsUsed: completedTools.map((t) => t.tool_id)
    }
  }).catch(() => {});

  await recordMissionEvent({
    missionId: mission.id,
    workspaceId: mission.workspace_id,
    eventType: 'mission_verified',
    fromState: 'VERIFYING',
    toState: 'COMPLETED',
    actorId: actor?.id || mission.created_by,
    message: `Verified ${finalReport.metrics.completedTasks} task(s) and ${finalReport.metrics.toolExecutionsVerified} tool audit record(s).`,
    metadata: finalReport.metrics
  });

  return { verified: true, finalReport };
}

module.exports = {
  verifyMissionExecution
};
