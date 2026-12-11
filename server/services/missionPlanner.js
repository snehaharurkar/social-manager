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
  unsupported: z.boolean().optional().default(false),
  missingCapabilities: z.array(z.string().trim().min(1)).optional().default([]),
  unsupportedReason: z.string().trim().max(1200).optional().default(''),
  questions: z.array(z.string().trim()).optional().default([]),
  summary: z.string().trim().min(1).max(1200),
  tasks: z.array(PlannedTaskSchema).optional().default([]),
  estimatedBudget: z.object({
    estimatedTokens: z.number().int().min(0).optional().default(3000),
    estimatedCostUsd: z.number().min(0).optional().default(0.02),
    estimatedActions: z.number().int().min(0).optional().default(1)
  }).optional().default({ estimatedTokens: 3000, estimatedCostUsd: 0.02, estimatedActions: 1 })
});

const FORBIDDEN_IDENTITY_KEYS = new Set(['workspaceId', 'workspace_id', 'permissions', 'role', 'actorId', 'actor_id']);
const TEMPLATE_PLACEHOLDER_RE = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/;

function parseJsonFlexible(raw) {
  if (!raw) return null;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  const text = String(raw || '').trim();
  if (!text) return null;

  const tryParse = (candidate) => {
    try {
      const val = JSON.parse(candidate);
      return val && typeof val === 'object' ? val : null;
    } catch {
      return null;
    }
  };

  const direct = tryParse(text);
  if (direct) return direct;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    const inside = tryParse(fenced[1].trim());
    if (inside) return inside;
  }

  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    const sliced = tryParse(text.slice(firstBrace, lastBrace + 1));
    if (sliced) return sliced;
  }

  const firstBracket = text.indexOf('[');
  const lastBracket = text.lastIndexOf(']');
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    const slicedArr = tryParse(text.slice(firstBracket, lastBracket + 1));
    if (slicedArr) return slicedArr;
  }

  return null;
}

function unwrapPlannerObject(rawObj) {
  if (!rawObj) return null;
  if (Array.isArray(rawObj)) {
    return { needsInput: false, tasks: rawObj };
  }
  if (typeof rawObj !== 'object') return null;

  for (const wrapperKey of ['plan', 'result', 'output', 'response', 'data']) {
    const inner = rawObj[wrapperKey];
    if (
      !rawObj.tasks &&
      !rawObj.summary &&
      inner &&
      typeof inner === 'object' &&
      !Array.isArray(inner) &&
      (inner.tasks || inner.summary || inner.needsInput !== undefined)
    ) {
      return inner;
    }
  }
  return rawObj;
}

function normalizePlannedTaskCandidate(rawTask, idx) {
  if (!rawTask || typeof rawTask !== 'object' || Array.isArray(rawTask)) return rawTask;
  const rawKey = rawTask.taskKey || rawTask.task_key || rawTask.key || rawTask.id || `step_${idx + 1}`;
  const cleanKey = String(rawKey)
    .trim()
    .replace(/[^a-zA-Z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || `step_${idx + 1}`;
  const rawDeps = Array.isArray(rawTask.dependencies)
    ? rawTask.dependencies
    : Array.isArray(rawTask.dependsOn)
      ? rawTask.dependsOn
      : Array.isArray(rawTask.depends_on)
        ? rawTask.depends_on
        : [];
  const rawToolId = rawTask.toolId !== undefined
    ? rawTask.toolId
    : rawTask.tool_id !== undefined
      ? rawTask.tool_id
      : rawTask.tool;
  const rawToolStr = typeof rawToolId === 'string' ? rawToolId.trim() : '';
  const cleanToolId = rawToolStr && !/^(null|none|undefined)$/i.test(rawToolStr) ? rawToolStr : null;

  const rawTaskType = rawTask.taskType || rawTask.task_type;
  const taskType = ['tool', 'ai_synthesis', 'verification', 'report'].includes(rawTaskType)
    ? rawTaskType
    : cleanToolId
      ? 'tool'
      : 'ai_synthesis';

  const parsedPriority = Number(rawTask.priority);
  const priority = Number.isFinite(parsedPriority)
    ? Math.max(1, Math.min(10, Math.round(parsedPriority)))
    : 5;

  return {
    taskKey: cleanKey,
    title: typeof rawTask.title === 'string' && rawTask.title.trim()
      ? rawTask.title.trim().slice(0, 160)
      : (typeof rawTask.name === 'string' ? rawTask.name.trim().slice(0, 160) : ''),
    description: typeof rawTask.description === 'string' ? rawTask.description.trim().slice(0, 500) : '',
    taskType,
    toolId: cleanToolId,
    toolInput: rawTask.toolInput && typeof rawTask.toolInput === 'object' && !Array.isArray(rawTask.toolInput)
      ? rawTask.toolInput
      : rawTask.tool_input && typeof rawTask.tool_input === 'object' && !Array.isArray(rawTask.tool_input)
        ? rawTask.tool_input
        : {},
    dependencies: rawDeps.map((d) => String(d || '').trim()).filter(Boolean),
    parallelGroup: typeof rawTask.parallelGroup === 'string' && rawTask.parallelGroup.trim()
      ? rawTask.parallelGroup.trim().slice(0, 64)
      : (typeof rawTask.parallel_group === 'string' && rawTask.parallel_group.trim() ? rawTask.parallel_group.trim().slice(0, 64) : null),
    priority
  };
}

function normalizePlannerOutput(aiRes, missionObjective) {
  const rawCandidate = aiRes?.result && typeof aiRes.result === 'object'
    ? aiRes.result
    : parseJsonFlexible(aiRes?.result || aiRes?.reply);
  const obj = unwrapPlannerObject(rawCandidate);
  if (!obj || typeof obj !== 'object') return null;

  const rawTasks = Array.isArray(obj.tasks)
    ? obj.tasks
    : Array.isArray(obj.steps)
      ? obj.steps
      : [];
  const normalizedTasks = rawTasks.map((t, idx) => normalizePlannedTaskCandidate(t, idx));
  const rawQuestions = Array.isArray(obj.questions) ? obj.questions.map((q) => String(q || '').trim()).filter(Boolean) : [];
  const rawMissing = Array.isArray(obj.missingCapabilities ?? obj.missing_capabilities)
    ? (obj.missingCapabilities ?? obj.missing_capabilities).map((c) => String(c || '').trim()).filter(Boolean)
    : typeof (obj.missingCapabilities ?? obj.missing_capabilities) === 'string' && (obj.missingCapabilities ?? obj.missing_capabilities).trim()
      ? [String(obj.missingCapabilities ?? obj.missing_capabilities).trim()]
      : [];
  const unsupportedReason = typeof (obj.unsupportedReason ?? obj.unsupported_reason ?? obj.reason) === 'string'
    ? String(obj.unsupportedReason ?? obj.unsupported_reason ?? obj.reason).trim().slice(0, 1200)
    : '';
  const unsupported =
    Boolean(obj.unsupported ?? obj.cannotFulfill ?? obj.cannot_fulfill ?? obj.capabilityMissing ?? obj.capability_missing) ||
    (rawMissing.length > 0 && normalizedTasks.length === 0);
  const needsInput = !unsupported && (Boolean(obj.needsInput ?? obj.needs_input) || (rawQuestions.length > 0 && normalizedTasks.length === 0));

  let cleanSummary = [
    obj.summary,
    obj.planSummary,
    obj.plan_summary,
    obj.overview,
    obj.description,
    obj.objectiveSummary
  ].find((v) => typeof v === 'string' && v.trim().length > 0);

  if (cleanSummary) {
    cleanSummary = cleanSummary.trim().slice(0, 1200);
  } else if (unsupported) {
    cleanSummary = unsupportedReason || (rawMissing.length > 0
      ? `Missing required capabilities: ${rawMissing.join(', ')}`
      : `Capability unavailable for: ${String(missionObjective || '').trim().slice(0, 140)}`);
  } else if (normalizedTasks.length > 0) {
    const stepTitles = normalizedTasks
      .map((t) => t.title)
      .filter(Boolean)
      .slice(0, 3);
    cleanSummary = stepTitles.length > 0
      ? `Execution plan (${normalizedTasks.length} step${normalizedTasks.length === 1 ? '' : 's'}): ${stepTitles.join('; ')}`
      : `Execution plan with ${normalizedTasks.length} step(s) for: ${String(missionObjective || '').trim().slice(0, 140)}`;
  } else if (needsInput && rawQuestions.length > 0) {
    cleanSummary = `Clarification needed before executing: ${String(missionObjective || '').trim().slice(0, 180)}`;
  }

  return {
    needsInput,
    unsupported,
    missingCapabilities: rawMissing,
    unsupportedReason,
    questions: rawQuestions,
    ...(cleanSummary !== undefined ? { summary: cleanSummary } : {}),
    tasks: normalizedTasks,
    estimatedBudget: obj.estimatedBudget || obj.estimated_budget || undefined
  };
}

function formatPlannerValidationError(zodError) {
  const issues = Array.isArray(zodError?.issues) ? zodError.issues : [];
  if (issues.length === 0) {
    return 'The AI planner returned an invalid plan format. Try running Replan Remaining Tasks.';
  }
  const readable = issues.slice(0, 3).map((issue) => {
    const path = Array.isArray(issue.path) && issue.path.length > 0 ? issue.path.join('.') : 'plan';
    if (issue.code === 'invalid_type' && /received undefined/i.test(String(issue.message || ''))) {
      return `missing required field "${path}"`;
    }
    return `${path}: ${issue.message || 'invalid value'}`;
  });
  return `The AI planner returned an incomplete plan (${readable.join('; ')}). Please retry or click Replan Remaining Tasks.`;
}

function formatMissingCapabilityError(plan) {
  const missing = Array.isArray(plan?.missingCapabilities)
    ? plan.missingCapabilities.map((s) => String(s || '').trim()).filter(Boolean)
    : [];
  const reason = String(plan?.unsupportedReason || plan?.summary || '').trim();
  if (missing.length > 0 && reason) {
    return `Missing required capability (${missing.join('; ')}): ${reason}`;
  }
  if (missing.length > 0) {
    return `Mission cannot be completed because the Tool Gateway does not support: ${missing.join('; ')}.`;
  }
  if (reason) {
    return `Mission cannot be completed with currently registered tools: ${reason}`;
  }
  return 'Mission cannot be completed because no suitable registered tool exists in the Tool Gateway.';
}

function validateDagAcyclic(tasks, { completedTaskKeys = new Set() } = {}) {
  const completedSet = completedTaskKeys instanceof Set
    ? completedTaskKeys
    : new Set(Array.isArray(completedTaskKeys) ? completedTaskKeys : []);
  const keySet = new Set();
  for (const t of tasks) {
    if (keySet.has(t.taskKey)) {
      throw new Error(`Duplicate taskKey "${t.taskKey}" in mission plan.`);
    }
    keySet.add(t.taskKey);
  }

  const visiting = new Set();
  const visited = new Set();
  const byKey = new Map(tasks.map((t) => [t.taskKey, t]));

  for (const t of tasks) {
    for (const dep of t.dependencies || []) {
      if (dep === t.taskKey) {
        throw new Error(`Task "${t.taskKey}" cannot depend on itself.`);
      }
      if (!keySet.has(dep) && !completedSet.has(dep)) {
        throw new Error(`Task "${t.taskKey}" references unknown dependency "${dep}".`);
      }
    }
  }

  function dfs(key) {
    if (completedSet.has(key) && !byKey.has(key)) return;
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

function hasTemplateOnPathOrAncestor(obj, pathSegments = []) {
  let cur = obj;
  if (typeof cur === 'string' && TEMPLATE_PLACEHOLDER_RE.test(cur)) return true;
  for (const seg of pathSegments) {
    if (cur === null || cur === undefined || typeof cur !== 'object') break;
    cur = cur[seg];
    if (typeof cur === 'string' && TEMPLATE_PLACEHOLDER_RE.test(cur)) return true;
  }
  return false;
}

function validatePlannedToolInput(toolDef, rawInput) {
  if (rawInput === undefined || rawInput === null) {
    rawInput = {};
  }
  if (typeof rawInput !== 'object' || Array.isArray(rawInput)) {
    return { valid: false, error: 'toolInput must be a JSON object.' };
  }

  for (const key of Object.keys(rawInput)) {
    if (FORBIDDEN_IDENTITY_KEYS.has(key)) {
      return { valid: false, error: `Forbidden parameter "${key}" cannot be supplied by planner.` };
    }
  }

  if (!toolDef?.inputSchema || typeof toolDef.inputSchema.safeParse !== 'function') {
    return { valid: true, error: null };
  }

  const parsed = toolDef.inputSchema.safeParse(rawInput);
  if (parsed.success) {
    return { valid: true, error: null };
  }

  const realIssues = [];
  for (const issue of parsed.error?.issues || []) {
    const issuePath = Array.isArray(issue.path) ? issue.path : [];
    if (issue.code !== 'unrecognized_keys' && hasTemplateOnPathOrAncestor(rawInput, issuePath)) {
      continue;
    }
    const loc = issuePath.length > 0 ? issuePath.join('.') : '$';
    realIssues.push(`${loc}: ${issue.message}`);
  }

  if (realIssues.length > 0) {
    return { valid: false, error: realIssues.slice(0, 3).join('; ') };
  }

  return { valid: true, error: null };
}

function validatePlanTasks({
  tasks,
  availableTools = null,
  actor = null,
  completedTaskKeys = new Set(),
  validateToolInputs = true
} = {}) {
  if (!Array.isArray(tasks) || tasks.length === 0) {
    throw new Error('Planner produced zero executable tasks for this objective.');
  }

  const normalized = tasks.map((t) => ({
    ...t,
    taskKey: t.taskKey || t.task_key,
    taskType: t.taskType || t.task_type || 'tool',
    toolId: t.toolId !== undefined ? t.toolId : (t.tool_id ?? null),
    toolInput: t.toolInput !== undefined ? t.toolInput : (t.tool_input || {}),
    dependencies: Array.isArray(t.dependencies) ? t.dependencies : []
  }));

  validateDagAcyclic(normalized, { completedTaskKeys });

  const visibleToolMap = Array.isArray(availableTools)
    ? new Map(availableTools.map((t) => [t.id, t]))
    : null;

  for (const t of normalized) {
    if (t.taskType === 'tool') {
      if (!t.toolId) {
        throw new Error(`Tool task "${t.taskKey}" is missing toolId.`);
      }
      const registered = getToolById(t.toolId);
      if (!registered) {
        throw new Error(`Planner referenced nonexistent tool "${t.toolId}".`);
      }
      if (visibleToolMap && !visibleToolMap.has(registered.id)) {
        throw new Error(`Actor is not authorized to plan tool "${t.toolId}".`);
      }
      if (actor && !isActorAuthorizedForTool(actor, registered)) {
        throw new Error(`Actor is not authorized to plan tool "${t.toolId}".`);
      }
      if (validateToolInputs) {
        const inputCheck = validatePlannedToolInput(registered, t.toolInput);
        if (!inputCheck.valid) {
          throw new Error(`Invalid toolInput for "${registered.id}" in task "${t.taskKey}": ${inputCheck.error}`);
        }
      }
    } else if (t.toolId) {
      const registered = getToolById(t.toolId);
      if (!registered) {
        throw new Error(`Planner referenced nonexistent tool "${t.toolId}". Non-tool "${t.taskType}" tasks must set "toolId": null.`);
      }
      throw new Error(`Task "${t.taskKey}" has taskType "${t.taskType}" so "toolId" must be null (got "${t.toolId}").`);
    }
  }

  return normalized;
}

function stripSchemaNoise(schema) {
  if (!schema || typeof schema !== 'object') return { type: 'object', properties: {} };
  if (Array.isArray(schema)) return schema.map(stripSchemaNoise);
  const out = {};
  for (const [k, v] of Object.entries(schema)) {
    if (k === '$schema') continue;
    out[k] = v && typeof v === 'object' ? stripSchemaNoise(v) : v;
  }
  return out;
}

function buildPlannerToolCatalog(availableTools = []) {
  return availableTools.map((t) => ({
    id: t.id,
    name: t.name,
    category: t.category,
    riskLevel: t.riskLevel,
    approvalRequired: Boolean(t.approvalRequired),
    description: t.description,
    inputSchema: stripSchemaNoise(t.inputSchema)
  }));
}

function buildPlannerPrompts({ mission, availableTools, replanContext = null }) {
  const toolCatalog = buildPlannerToolCatalog(availableTools);
  const allowedToolIds = toolCatalog.map((t) => t.id);

  const systemInstructions = [
    'Plan a verified execution DAG for the business mission using ONLY the registered tools in AUTHORIZED TOOLS CATALOG and native non-tool AI synthesis/report steps.',
    `ALLOWED TOOL IDS (EXACT MATCH REQUIRED):\n${allowedToolIds.join(', ')}`,
    `AUTHORIZED TOOLS CATALOG:\n${JSON.stringify(toolCatalog)}`,
    `RULES:
1. NEVER invent, guess, or synthesize tool IDs. Every "tool" task MUST set "toolId" to an exact ID from ALLOWED TOOL IDS and supply "toolInput" conforming strictly to that tool's inputSchema (respecting types, enums, and additionalProperties: false).
2. NEVER reference nonexistent AI/report tools such as "ai.synthesize.report", "ai.report.generate", or "social.analytics.get". There is NO tool for AI synthesis or report compilation. Use "taskType": "ai_synthesis" ("toolId": null, "toolInput": {}) to analyze dependency outputs or draft content, and "taskType": "report" ("toolId": null, "toolInput": {}) to compile a final verified report.
3. Maximize safe parallelism: independent READ tasks must have "dependencies": [] and share a "parallelGroup" (e.g. "discovery_reads"). When multiple registered tools together satisfy the objective, combine them into a valid DAG.
4. Downstream "ai_synthesis", "report", or action tasks must list exact upstream "taskKey" dependencies.
5. For values produced by an upstream task (like dynamic postId/commentId/replyText), reference them with "{{upstream_taskKey.fieldPath}}" matching an upstream taskKey.
6. If the objective requires a platform or capability NOT supported by any tool in AUTHORIZED TOOLS CATALOG, DO NOT invent a tool and DO NOT fabricate a report. Set "unsupported": true, list missing capabilities in "missingCapabilities", explain why in "unsupportedReason", and return "tasks": [].
7. Only set "needsInput": true (with concise "questions": []) if the objective explicitly demands sending/modifying an unspecified target that cannot be discovered via tools.
8. Return STRICT JSON only matching schema:
{
  "needsInput": false,
  "unsupported": false,
  "missingCapabilities": [],
  "unsupportedReason": "",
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
  ].join('\n\n');

  const userMessage = [
    `OBJECTIVE: ${mission.objective}`,
    mission.user_answers && Object.keys(mission.user_answers).length > 0
      ? `USER CLARIFICATIONS PROVIDED: ${JSON.stringify(mission.user_answers)}`
      : '',
    replanContext
      ? `REPLAN CONTEXT (previous error / change): ${JSON.stringify(replanContext)}\nReplan using ONLY tools from AUTHORIZED TOOLS CATALOG (and "ai_synthesis" / "report" with "toolId": null for analysis/reporting), or set "unsupported": true if a required capability is missing.`
      : ''
  ].filter(Boolean).join('\n\n');

  return { systemInstructions, userMessage, allowedToolIds };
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

    if (!Array.isArray(availableTools) || availableTools.length === 0) {
      throw new Error('Cannot plan mission: no authorized tools are available in the Tool Gateway for your role or API key scopes.');
    }

    const completedTaskKeys = new Set(
      Array.isArray(replanContext?.alreadyCompletedTaskKeys)
        ? replanContext.alreadyCompletedTaskKeys.map(String)
        : []
    );

    const { systemInstructions, userMessage, allowedToolIds } = buildPlannerPrompts({
      mission,
      availableTools,
      replanContext
    });

    let parsedPlan = null;
    let lastAiRes = null;
    let lastValidationError = null;

    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const userPromptForAttempt = attempt === 1
        ? userMessage
        : [
            userMessage,
            `PREVIOUS OUTPUT WAS INVALID (${lastValidationError}).`,
            `Retry and output STRICT valid JSON using ONLY exact tool IDs from [${allowedToolIds.join(', ')}], "toolId": null for "ai_synthesis"/"report" steps, or "unsupported": true with "missingCapabilities" if no suitable registered tool exists.`
          ].join('\n\n');

      const aiRes = await runAiTask({
        requestId: attempt === 1 ? aiRequestId : crypto.randomUUID(),
        workspaceId: wsId,
        taskType: 'mission_planner',
        templateName: 'structured_agent',
        workspaceContext: context,
        systemInstructions,
        userMessage: userPromptForAttempt,
        maxContextChars: 60000,
        temperature: attempt === 1 ? 0.2 : 0.1,
        maxTokens: 2200,
        responseMimeType: 'application/json',
        signal,
        fetchImpl,
        throwOnBudgetError: true
      });
      lastAiRes = aiRes;

      if (aiRes.status === 'blocked') {
        throw new Error(`Mission planning blocked by security guard: ${(aiRes.errors || []).join('; ')}`);
      }
      if (aiRes.status === 'error') {
        throw new Error((aiRes.errors || []).join('; ') || 'AI planner provider call failed.');
      }

      const candidate = normalizePlannerOutput(aiRes, mission.objective);
      if (!candidate) {
        lastValidationError = 'Planner response did not contain a valid JSON plan object.';
        continue;
      }

      const validated = PlanResponseSchema.safeParse(candidate);
      if (!validated.success) {
        lastValidationError = formatPlannerValidationError(validated.error);
        continue;
      }

      if (validated.data.unsupported) {
        const missingErr = new Error(formatMissingCapabilityError(validated.data));
        missingErr.code = 'MISSING_CAPABILITY';
        missingErr.missingCapabilities = validated.data.missingCapabilities || [];
        throw missingErr;
      }

      if (validated.data.needsInput) {
        parsedPlan = validated.data;
        break;
      }

      if (!validated.data.tasks || validated.data.tasks.length === 0) {
        lastValidationError = 'Planner produced zero executable tasks for this objective.';
        continue;
      }

      try {
        validatePlanTasks({
          tasks: validated.data.tasks,
          availableTools,
          actor,
          completedTaskKeys,
          validateToolInputs: true
        });
      } catch (planValidationErr) {
        lastValidationError = planValidationErr.message;
        continue;
      }

      parsedPlan = validated.data;
      break;
    }

    if (!parsedPlan) {
      throw new Error(lastValidationError || 'AI planner failed to produce a valid execution plan.');
    }

    const aiRes = lastAiRes;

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

    validatePlanTasks({
      tasks: parsedPlan.tasks,
      availableTools,
      actor,
      completedTaskKeys,
      validateToolInputs: true
    });

    // Enrich & validate permissions / risk classifications server-side (never trusting model-supplied risk!)
    const restrictedActions = [];
    const validatedTasks = parsedPlan.tasks.map((t) => {
      let riskLevel = 'READ';
      let requiresApproval = false;
      let cleanToolId = null;

      if (t.taskType === 'tool') {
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
  validateDagAcyclic,
  validatePlannedToolInput,
  validatePlanTasks,
  buildPlannerToolCatalog,
  buildPlannerPrompts,
  normalizePlannerOutput,
  formatPlannerValidationError,
  formatMissingCapabilityError
};
