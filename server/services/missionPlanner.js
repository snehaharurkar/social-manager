const crypto = require('node:crypto');
const { z } = require('zod');
const { runAiTask, getAvailableAiProviders } = require('./ai');
const { getVisibleToolsForActor, getToolById } = require('./toolRegistry');
const { isActorAuthorizedForTool, getWorkspaceToolPolicy, HIGH_RISK_CATEGORIES } = require('./toolPolicy');
const { loadWorkspacePlanningContext, startAgentRun, finishAgentRun } = require('./missionContext');

const PlannedTaskSchema = z.object({
  taskKey: z.string().trim().min(1).max(64).regex(/^[a-zA-Z0-9_-]+$/),
  title: z.string().trim().min(1).max(160),
  description: z.string().trim().max(500).optional().default(''),
  taskType: z.enum(['tool', 'ai_synthesis', 'verification', 'report']).default('tool'),
  toolId: z.string().trim().nullable().optional(),
  toolInput: z.record(z.string(), z.any()).optional().default({}),
  dependencies: z.array(z.string().trim()).optional().default([]),
  parallelGroup: z.string().trim().max(64).nullable().optional(),
  priority: z.number().int().min(1).max(10).optional().default(5)
});

const PlanResponseSchema = z.object({
  needsInput: z.boolean().optional().default(false),
  questions: z.array(z.string().trim()).optional().default([]),
  summary: z.string().trim().min(1).max(1200),
  tasks: z.array(PlannedTaskSchema).optional().default([]),
  estimatedBudget: z.object({
    estimatedTokens: z.number().int().min(0).optional().default(3000),
    estimatedCostUsd: z.number().min(0).optional().default(0.02),
    estimatedActions: z.number().int().min(0).optional().default(1)
  }).optional().default({ estimatedTokens: 3000, estimatedCostUsd: 0.02, estimatedActions: 1 })
});

function validateDagAcyclic(tasks) {
  const keySet = new Set(tasks.map((t) => t.taskKey));
  const visiting = new Set();
  const visited = new Set();
  const byKey = new Map(tasks.map((t) => [t.taskKey, t]));

  for (const t of tasks) {
    for (const dep of t.dependencies) {
      if (!keySet.has(dep)) {
        throw new Error(`Task "${t.taskKey}" references unknown dependency "${dep}".`);
      }
      if (dep === t.taskKey) {
        throw new Error(`Task "${t.taskKey}" cannot depend on itself.`);
      }
    }
  }

  function dfs(key) {
    if (visiting.has(key)) throw new Error(`Cycle detected in mission task dependencies at "${key}".`);
    if (visited.has(key)) return;
    visiting.add(key);
    const node = byKey.get(key);
    for (const dep of node?.dependencies || []) {
      dfs(dep);
    }
    visiting.delete(key);
    visited.add(key);
  }

  for (const t of tasks) dfs(t.taskKey);
}

/**
 * AI-driven mission planner backed by Phase 2.1 AI Runtime & Phase 2.2 Tool Registry.
 * Discovers only authorized tools, enforces DAG integrity, estimates budgets,
 * and tags restricted high-risk actions authoritatively from server policies.
 */
async function planMission({
  mission,
  actor,
  replanContext = null,
  fetchImpl = null,
  signal = null
}) {
  const wsId = mission.workspace_id;
  const aiRequestId = crypto.randomUUID();
  const runId = await startAgentRun({
    missionId: mission.id,
    workspaceId: wsId,
    nodeName: 'planner',
    aiRequestId
  });

  try {
    const [providers, availableTools, policy, context] = await Promise.all([
      getAvailableAiProviders(wsId),
      Promise.resolve(getVisibleToolsForActor(actor)),
      getWorkspaceToolPolicy(wsId),
      loadWorkspacePlanningContext(wsId, mission.objective)
    ]);

    if (!providers.anyConfigured) {
      throw new Error('No AI provider API key is configured for this workspace. Configure an AI provider in Settings.');
    }

    const compactToolCatalog = availableTools.map((t) => ({
      id: t.id,
      category: t.category,
      riskLevel: t.riskLevel,
      approvalRequired: t.approvalRequired,
      description: t.description,
      parameters: Object.keys(t.inputSchema?.properties || {})
    }));

    const plannerPrompt = [
      'Plan the execution DAG for the following business mission using ONLY the declared authorized tools and AI synthesis/report steps.',
      `OBJECTIVE: ${mission.objective}`,
      mission.user_answers && Object.keys(mission.user_answers).length > 0
        ? `USER CLARIFICATIONS PROVIDED: ${JSON.stringify(mission.user_answers)}`
        : '',
      replanContext ? `REPLAN CONTEXT (previous error / change): ${JSON.stringify(replanContext)}` : '',
      `AUTHORIZED TOOLS CATALOG:\n${JSON.stringify(compactToolCatalog)}`,
      `RULES:
1. Never invent tool IDs outside AUTHORIZED TOOLS CATALOG. For "tool" tasks, set "toolId" to an exact ID from the catalog and valid "toolInput".
2. Use "taskType": "ai_synthesis" for drafting/analysis over dependency outputs (toolId: null), and "taskType": "report" for compiling final verified reports (toolId: null).
3. Maximize safe parallelism: independent READ tasks must have dependencies: [] and share a parallelGroup (e.g. "discovery_reads").
4. Downstream synthesis/drafting/publishing tasks must list exact upstream "taskKey" dependencies.
5. For any placeholder depending on prior task outputs (like dynamic postId/commentId/draft content), omit guesswork or set descriptive placeholder like "{{drafts.0.replyText}}".
6. Only set needsInput: true (with concise questions[]) if the objective explicitly demands sending/modifying an unspecified target that cannot be discovered via tools.
7. Return STRICT JSON only matching schema:
{
  "needsInput": false,
  "questions": [],
  "summary": "Concise plan overview",
  "tasks": [
    {
      "taskKey": "unique_snake_case_key",
      "title": "Human readable step title",
      "description": "What this step accomplishes",
      "taskType": "tool" | "ai_synthesis" | "report",
      "toolId": "exact.tool.id or null",
      "toolInput": {},
      "dependencies": [],
      "parallelGroup": "group_name_or_null",
      "priority": 5
    }
  ],
  "estimatedBudget": { "estimatedTokens": 3000, "estimatedCostUsd": 0.02, "estimatedActions": 4 }
}`
    ].filter(Boolean).join('\n\n');

    const aiRes = await runAiTask({
      requestId: aiRequestId,
      workspaceId: wsId,
      taskType: 'mission_planner',
      templateName: 'structured_agent',
      workspaceContext: context,
      userMessage: plannerPrompt,
      temperature: 0.25,
      maxTokens: 1600,
      responseMimeType: 'application/json',
      signal,
      fetchImpl,
      throwOnBudgetError: true
    });

    if (aiRes.status === 'blocked') {
      throw new Error(`Mission planning blocked by security guard: ${(aiRes.errors || []).join('; ')}`);
    }

    const rawParsed = aiRes.result && typeof aiRes.result === 'object' ? aiRes.result : null;
    if (!rawParsed) {
      throw new Error('AI planner failed to produce structured JSON plan.');
    }

    const parsedPlan = PlanResponseSchema.parse(rawParsed);

    if (parsedPlan.needsInput) {
      await finishAgentRun(runId, {
        status: 'WAITING',
        aiRequestId: aiRes.requestId,
        provider: aiRes.provider,
        model: aiRes.model,
        inputTokens: aiRes.usage.inputTokens,
        outputTokens: aiRes.usage.outputTokens,
        estimatedCostUsd: aiRes.usage.estimatedCostUsd,
        decisionSummary: { needsInput: true, questions: parsedPlan.questions, summary: parsedPlan.summary }
      });
      return {
        needsInput: true,
        questions: parsedPlan.questions,
        summary: parsedPlan.summary,
        tasks: [],
        restrictedActions: [],
        estimatedBudget: parsedPlan.estimatedBudget,
        usage: aiRes.usage
      };
    }

    if (!parsedPlan.tasks || parsedPlan.tasks.length === 0) {
      throw new Error('Planner produced zero tasks for objective.');
    }

    validateDagAcyclic(parsedPlan.tasks);

    // Enrich & validate permissions / risk classifications server-side (never trusting model-supplied risk!)
    const restrictedActions = [];
    const validatedTasks = parsedPlan.tasks.map((t) => {
      let riskLevel = 'READ';
      let requiresApproval = false;
      let cleanToolId = null;

      if (t.taskType === 'tool') {
        if (!t.toolId) {
          throw new Error(`Tool task "${t.taskKey}" is missing toolId.`);
        }
        const registered = getToolById(t.toolId);
        if (!registered) {
          throw new Error(`Planner referenced nonexistent tool "${t.toolId}".`);
        }
        if (!isActorAuthorizedForTool(actor, registered)) {
          throw new Error(`Actor is not authorized to plan tool "${t.toolId}".`);
        }
        cleanToolId = registered.id;
        riskLevel = registered.riskLevel;
        requiresApproval =
          Boolean(registered.approvalRequired) ||
          HIGH_RISK_CATEGORIES.has(registered.riskLevel) ||
          policy.requireApprovalRisks.includes(registered.riskLevel);

        if (requiresApproval) {
          restrictedActions.push({
            taskKey: t.taskKey,
            title: t.title,
            toolId: registered.id,
            riskLevel: registered.riskLevel
          });
        }
      }

      return {
        id: crypto.randomUUID(),
        taskKey: t.taskKey,
        title: t.title,
        description: t.description || '',
        taskType: t.taskType,
        toolId: cleanToolId,
        toolInput: t.toolInput || {},
        dependencies: t.dependencies || [],
        parallelGroup: t.parallelGroup || null,
        priority: t.priority || 5,
        riskLevel,
        requiresApproval,
        idempotencyKey: `mission_${mission.id}_step_${t.taskKey}_v${(mission.replan_count || 0) + 1}`
      };
    });

    const estimatedBudget = {
      estimatedTokens: Number(parsedPlan.estimatedBudget?.estimatedTokens || validatedTasks.length * 800),
      estimatedCostUsd: Number(parsedPlan.estimatedBudget?.estimatedCostUsd || 0.02),
      estimatedActions: validatedTasks.filter((t) => t.taskType === 'tool').length,
      totalTasks: validatedTasks.length
    };

    await finishAgentRun(runId, {
      status: 'COMPLETED',
      aiRequestId: aiRes.requestId,
      provider: aiRes.provider,
      model: aiRes.model,
      inputTokens: aiRes.usage.inputTokens,
      outputTokens: aiRes.usage.outputTokens,
      estimatedCostUsd: aiRes.usage.estimatedCostUsd,
      decisionSummary: {
        summary: parsedPlan.summary,
        taskCount: validatedTasks.length,
        restrictedCount: restrictedActions.length
      }
    });

    return {
      needsInput: false,
      questions: [],
      summary: parsedPlan.summary,
      tasks: validatedTasks,
      restrictedActions,
      estimatedBudget,
      usage: aiRes.usage,
      provider: aiRes.provider,
      model: aiRes.model
    };
  } catch (err) {
    await finishAgentRun(runId, {
      status: 'FAILED',
      errorMessage: err.message
    });
    throw err;
  }
}

module.exports = {
  planMission,
  validateDagAcyclic
};
