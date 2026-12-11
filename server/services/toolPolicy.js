const crypto = require('node:crypto');
const { queryOne, execute } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');
const { hasPermission } = require('../middleware/auth');
const { consumeRateLimit } = require('../middleware/security');
const { RISK_LEVELS, EXECUTION_MODES } = require('./toolSchemas');

const HIGH_RISK_CATEGORIES = new Set([
  'OUTBOUND_MESSAGE',
  'BULK_CAMPAIGN',
  'VOICE_CALL',
  'ADMIN_CONFIGURATION',
  'DESTRUCTIVE'
]);

const DEFAULT_ALLOWED_AUTONOMOUS_RISKS = ['READ', 'DRAFT'];
const DEFAULT_REQUIRE_APPROVAL_RISKS = [
  'OUTBOUND_MESSAGE',
  'BULK_CAMPAIGN',
  'VOICE_CALL',
  'ADMIN_CONFIGURATION',
  'DESTRUCTIVE'
];

function parseStringList(raw, fallback) {
  if (Array.isArray(raw)) return raw.map((x) => String(x).trim()).filter(Boolean);
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
    } catch {}
  }
  return fallback;
}

async function getWorkspaceToolPolicy(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  let row = null;
  try {
    row = await queryOne('SELECT * FROM tool_workspace_policies WHERE workspace_id = $1', [wsId]);
  } catch {}

  const allowedAuton = parseStringList(row?.allowed_autonomous_risks, DEFAULT_ALLOWED_AUTONOMOUS_RISKS)
    .filter((r) => RISK_LEVELS.includes(r));
  const reqApproval = new Set([
    ...DEFAULT_REQUIRE_APPROVAL_RISKS,
    ...parseStringList(row?.require_approval_risks, DEFAULT_REQUIRE_APPROVAL_RISKS)
  ]);

  return {
    workspaceId: wsId,
    defaultExecutionMode: EXECUTION_MODES.includes(row?.default_execution_mode)
      ? row.default_execution_mode
      : 'APPROVAL_REQUIRED',
    allowedAutonomousRisks: allowedAuton,
    requireApprovalRisks: Array.from(reqApproval),
    maxExecutionsPerMinute: Number(row?.max_executions_per_minute ?? (process.env.RATE_LIMIT_TOOLS_MAX || 60)),
    dailyActionBudget: Number(row?.daily_action_budget ?? 500),
    dailyOutboundLimit: Number(row?.daily_outbound_limit ?? 200),
    dailyVoiceCallLimit: Number(row?.daily_voice_call_limit ?? 50)
  };
}

async function updateWorkspaceToolPolicy(workspaceId, patch = {}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const current = await getWorkspaceToolPolicy(wsId);

  const nextDefaultMode = EXECUTION_MODES.includes(patch.defaultExecutionMode)
    ? patch.defaultExecutionMode
    : current.defaultExecutionMode;

  const nextAllowedAutonomous = Array.isArray(patch.allowedAutonomousRisks)
    ? patch.allowedAutonomousRisks
        .map((r) => String(r).trim().toUpperCase())
        .filter((r) => RISK_LEVELS.includes(r) && !HIGH_RISK_CATEGORIES.has(r))
    : current.allowedAutonomousRisks;

  const nextRequireApproval = Array.isArray(patch.requireApprovalRisks)
    ? Array.from(
        new Set([
          ...DEFAULT_REQUIRE_APPROVAL_RISKS,
          ...patch.requireApprovalRisks.map((r) => String(r).trim().toUpperCase()).filter((r) => RISK_LEVELS.includes(r))
        ])
      )
    : current.requireApprovalRisks;

  const next = {
    defaultExecutionMode: nextDefaultMode,
    allowedAutonomousRisks: nextAllowedAutonomous,
    requireApprovalRisks: nextRequireApproval,
    maxExecutionsPerMinute: Math.max(1, Math.round(Number(patch.maxExecutionsPerMinute ?? current.maxExecutionsPerMinute))),
    dailyActionBudget: Math.max(1, Math.round(Number(patch.dailyActionBudget ?? current.dailyActionBudget))),
    dailyOutboundLimit: Math.max(0, Math.round(Number(patch.dailyOutboundLimit ?? current.dailyOutboundLimit))),
    dailyVoiceCallLimit: Math.max(0, Math.round(Number(patch.dailyVoiceCallLimit ?? current.dailyVoiceCallLimit)))
  };

  await execute(
    `INSERT INTO tool_workspace_policies (
      workspace_id, default_execution_mode, allowed_autonomous_risks, require_approval_risks,
      max_executions_per_minute, daily_action_budget, daily_outbound_limit, daily_voice_call_limit, updated_at
    ) VALUES ($1,$2,$3::jsonb,$4::jsonb,$5,$6,$7,$8,NOW())
    ON CONFLICT (workspace_id) DO UPDATE SET
      default_execution_mode = EXCLUDED.default_execution_mode,
      allowed_autonomous_risks = EXCLUDED.allowed_autonomous_risks,
      require_approval_risks = EXCLUDED.require_approval_risks,
      max_executions_per_minute = EXCLUDED.max_executions_per_minute,
      daily_action_budget = EXCLUDED.daily_action_budget,
      daily_outbound_limit = EXCLUDED.daily_outbound_limit,
      daily_voice_call_limit = EXCLUDED.daily_voice_call_limit,
      updated_at = NOW()`,
    [
      wsId,
      next.defaultExecutionMode,
      JSON.stringify(next.allowedAutonomousRisks),
      JSON.stringify(next.requireApprovalRisks),
      next.maxExecutionsPerMinute,
      next.dailyActionBudget,
      next.dailyOutboundLimit,
      next.dailyVoiceCallLimit
    ]
  );

  return { workspaceId: wsId, ...next };
}

function isActorAuthorizedForTool(actor, tool) {
  if (!actor || !actor.id || !actor.workspaceId) return false;
  const reqPerms = Array.isArray(tool.requiredPermissions) ? tool.requiredPermissions : [];
  if (reqPerms.length === 0) return true;
  return reqPerms.every((perm) => hasPermission(actor, perm));
}

async function resolveVerifiedApproval(approvalRef, workspaceId, toolId, requestHash) {
  if (!approvalRef || typeof approvalRef !== 'string') return null;
  const cleanRef = approvalRef.trim();
  if (!cleanRef) return null;

  // Approval reference matches an approved (or pending being approved by reviewer) execution row in the SAME workspace
  const row = await queryOne(
    `SELECT id, workspace_id, tool_id, request_hash, status, approved_by, approved_at
     FROM tool_executions
     WHERE workspace_id = $1
       AND (id::text = $2 OR approval_ref = $2)
       AND tool_id = $3
       AND status = 'approved'
     ORDER BY approved_at DESC NULLS LAST
     LIMIT 1`,
    [workspaceId, cleanRef, toolId]
  );

  if (!row) return null;
  if (row.status !== 'approved') return null;
  if (row.request_hash && requestHash && row.request_hash !== requestHash) {
    return null;
  }
  return row;
}

async function resolveBoundedAutonomousCommentApproval(workspaceId, input) {
  const commentId = String(input?.commentId || '').trim();
  const replyText = String(input?.replyText || '').trim();
  if (!commentId || !replyText) return null;

  try {
    return await queryOne(
      `SELECT d.id AS draft_id, COALESCE(s.updated_by, d.approved_by) AS updated_by
       FROM social_comments sc
       JOIN comment_reply_drafts d
         ON d.social_comment_id = sc.id AND d.workspace_id = sc.workspace_id
       LEFT JOIN comment_agent_settings s
         ON s.workspace_id = sc.workspace_id AND s.channel_id = sc.channel_id
       LEFT JOIN comment_automation_rules r
         ON r.id = d.matched_rule_id AND r.workspace_id = sc.workspace_id
       LEFT JOIN comment_analysis ca
         ON ca.social_comment_id = sc.id AND ca.workspace_id = sc.workspace_id
       WHERE sc.workspace_id = $1
         AND (sc.platform_comment_id = $2 OR sc.id::text = $2)
         AND sc.is_own_reply = FALSE
         AND COALESCE(s.emergency_paused, FALSE) = FALSE
         AND (s.autonomy_mode = 'autonomous' OR (r.enabled = TRUE AND r.autonomy_mode = 'autonomous'))
         AND d.status IN ('approved', 'publishing')
         AND COALESCE(ca.requires_approval, TRUE) = FALSE
         AND COALESCE(d.final_text, d.draft_text) = $3
       LIMIT 1`,
      [workspaceId, commentId, replyText]
    );
  } catch {
    return null;
  }
}

async function evaluateToolAuthorization({
  tool,
  actor,
  requestedMode = null,
  approvalRef = null,
  requestHash = null,
  validatedInput = null,
  workspaceId = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId || actor?.workspaceId);

  if (!actor || !actor.id || !actor.workspaceId) {
    return { allowed: false, statusCode: 401, code: 'UNAUTHENTICATED', reason: 'Authenticated actor context is required.' };
  }

  if (String(actor.workspaceId) !== String(wsId)) {
    return { allowed: false, statusCode: 403, code: 'WORKSPACE_MISMATCH', reason: 'Cross-workspace tool execution denied.' };
  }

  if (!isActorAuthorizedForTool(actor, tool)) {
    return {
      allowed: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      reason: `Insufficient permissions or API key scopes for tool "${tool.id}". Required: ${tool.requiredPermissions.join(', ')}.`
    };
  }

  const policy = await getWorkspaceToolPolicy(wsId);
  const mode = EXECUTION_MODES.includes(requestedMode) ? requestedMode : policy.defaultExecutionMode;

  if (Array.isArray(tool.supportedModes) && !tool.supportedModes.includes(mode)) {
    return {
      allowed: false,
      statusCode: 400,
      code: 'UNSUPPORTED_MODE',
      reason: `Execution mode "${mode}" is not supported by tool "${tool.id}". Supported: ${tool.supportedModes.join(', ')}.`
    };
  }

  if (mode === 'DRY_RUN') {
    return { allowed: true, action: 'dry_run', mode, policy, approvedBy: null };
  }

  const needsApproval =
    Boolean(tool.approvalRequired) ||
    HIGH_RISK_CATEGORIES.has(tool.riskLevel) ||
    policy.requireApprovalRisks.includes(tool.riskLevel);

  // Explicit human approval reference unlocks approved execution cleanly
  if (approvalRef) {
    const approvedRow = await resolveVerifiedApproval(approvalRef, wsId, tool.id, requestHash);
    if (!approvedRow) {
      return {
        allowed: false,
        statusCode: 403,
        code: 'INVALID_APPROVAL_REF',
        reason: 'Provided approvalRef is invalid, unapproved, belongs to another workspace, or mismatches input arguments.'
      };
    }
    return {
      allowed: true,
      action: 'execute',
      mode,
      policy,
      approvedRow,
      approvedBy: approvedRow.approved_by,
      approvalRef: approvedRow.approval_ref || approvedRow.id
    };
  }

  if (mode === 'AUTONOMOUS') {
    if ((tool.id === 'social.comments.reply' || tool.id === 'social.comments.private_dm') && validatedInput) {
      const bounded = await resolveBoundedAutonomousCommentApproval(wsId, validatedInput);
      if (bounded) {
        return {
          allowed: true,
          action: 'execute',
          mode,
          policy,
          approvedBy: bounded.updated_by || 'comment_agent_autonomous_policy'
        };
      }
    }
    // High-risk actions can NEVER bypass approval requirements in autonomous mode
    if (needsApproval || !policy.allowedAutonomousRisks.includes(tool.riskLevel)) {
      return {
        allowed: true,
        action: 'queue_for_approval',
        mode,
        policy,
        reason: `Tool "${tool.id}" (${tool.riskLevel}) requires explicit human approval and cannot execute autonomously.`
      };
    }
    return { allowed: true, action: 'execute', mode, policy, approvedBy: null };
  }

  if (mode === 'APPROVAL_REQUIRED') {
    if (needsApproval) {
      return {
        allowed: true,
        action: 'queue_for_approval',
        mode,
        policy,
        reason: `Execution paused pending human approval (${tool.riskLevel}).`
      };
    }
    return { allowed: true, action: 'execute', mode, policy, approvedBy: null };
  }

  // MANUAL mode: interactive human session (jwt) can execute non-irreversible or explicitly invoked actions;
  // API keys / non-human callers still cannot bypass approval on high-risk actions without approvalRef!
  if (mode === 'MANUAL') {
    if (needsApproval && actor.authType === 'api_key') {
      return {
        allowed: true,
        action: 'queue_for_approval',
        mode,
        policy,
        reason: `API key callers must obtain explicit approvalRef before executing ${tool.riskLevel} tools.`
      };
    }
    return { allowed: true, action: 'execute', mode, policy, approvedBy: actor.id };
  }

  return { allowed: true, action: 'queue_for_approval', mode, policy };
}

async function enforceToolRateAndBudget(workspaceId, tool, policy) {
  const rateDecision = await consumeRateLimit({
    bucketKey: `tool_gateway:${workspaceId}`,
    category: 'tool_gateway',
    workspaceId,
    windowMs: 60_000,
    maxRequests: policy.maxExecutionsPerMinute || 60
  });
  if (!rateDecision.allowed) {
    return {
      ok: false,
      statusCode: 429,
      code: 'TOOL_RATE_LIMITED',
      reason: 'Workspace tool execution rate limit exceeded.',
      retryAfterSec: rateDecision.retryAfterSec
    };
  }

  const dailyRow = await queryOne(
    `SELECT COUNT(*)::int AS total_actions,
            SUM(CASE WHEN risk_level IN ('OUTBOUND_MESSAGE', 'BULK_CAMPAIGN') THEN 1 ELSE 0 END)::int AS outbound_actions,
            SUM(CASE WHEN risk_level = 'VOICE_CALL' THEN 1 ELSE 0 END)::int AS voice_actions
     FROM tool_executions
     WHERE workspace_id = $1
       AND status IN ('completed', 'running')
       AND created_at >= DATE_TRUNC('day', NOW() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [workspaceId]
  );

  const totalActions = Number(dailyRow?.total_actions || 0);
  const outboundActions = Number(dailyRow?.outbound_actions || 0);
  const voiceActions = Number(dailyRow?.voice_actions || 0);

  if (totalActions >= policy.dailyActionBudget) {
    return {
      ok: false,
      statusCode: 429,
      code: 'TOOL_BUDGET_EXCEEDED',
      reason: `Daily workspace tool action budget reached (${totalActions}/${policy.dailyActionBudget}).`
    };
  }

  if (
    (tool.riskLevel === 'OUTBOUND_MESSAGE' || tool.riskLevel === 'BULK_CAMPAIGN') &&
    outboundActions >= policy.dailyOutboundLimit
  ) {
    return {
      ok: false,
      statusCode: 429,
      code: 'OUTBOUND_BUDGET_EXCEEDED',
      reason: `Daily outbound communication limit reached (${outboundActions}/${policy.dailyOutboundLimit}).`
    };
  }

  if (tool.riskLevel === 'VOICE_CALL' && voiceActions >= policy.dailyVoiceCallLimit) {
    return {
      ok: false,
      statusCode: 429,
      code: 'VOICE_CALL_BUDGET_EXCEEDED',
      reason: `Daily autonomous/tool voice call limit reached (${voiceActions}/${policy.dailyVoiceCallLimit}).`
    };
  }

  return { ok: true };
}

function generateApprovalRef() {
  return `appr_${crypto.randomBytes(12).toString('hex')}`;
}

module.exports = {
  HIGH_RISK_CATEGORIES,
  getWorkspaceToolPolicy,
  updateWorkspaceToolPolicy,
  isActorAuthorizedForTool,
  evaluateToolAuthorization,
  enforceToolRateAndBudget,
  generateApprovalRef
};
