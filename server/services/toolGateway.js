const crypto = require('node:crypto');
const { queryOne, execute } = require('../config/postgres');
const { getCurrentWorkspaceId } = require('./requestContext');
const { hasPermission } = require('../middleware/auth');
const { getToolById, getVisibleToolsForActor, serializeToolMetadata } = require('./toolRegistry');
const { validateToolInput, validateToolOutput } = require('./toolSchemas');
const {
  getWorkspaceToolPolicy,
  updateWorkspaceToolPolicy,
  evaluateToolAuthorization,
  enforceToolRateAndBudget,
  generateApprovalRef
} = require('./toolPolicy');
const {
  createToolExecutionRecord,
  updateToolExecutionRecord,
  findByIdempotencyKey,
  getToolExecutionById,
  listToolExecutions
} = require('./toolAudit');
const { sanitizeForLogs } = require('./cryptoVault');

class ToolGatewayError extends Error {
  constructor(message, { statusCode = 400, code = 'TOOL_ERROR', details = null, executionId = null } = {}) {
    super(message);
    this.name = 'ToolGatewayError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.executionId = executionId;
  }
}

const activeToolExecutions = new Map();

function canonicalizeForHash(value) {
  if (value === null || value === undefined || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(canonicalizeForHash);
  const out = {};
  for (const key of Object.keys(value).sort()) {
    out[key] = canonicalizeForHash(value[key]);
  }
  return out;
}

function computeRequestHash(toolId, validatedInput) {
  const payload = JSON.stringify({ toolId, input: canonicalizeForHash(validatedInput) });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function detectUntrustedIdentityOverride(rawInput) {
  if (!rawInput || typeof rawInput !== 'object' || Array.isArray(rawInput)) return null;
  for (const forbidden of ['workspaceId', 'workspace_id', 'permissions', 'role', 'actorId', 'actor_id']) {
    if (Object.prototype.hasOwnProperty.call(rawInput, forbidden)) {
      return `Security policy violation: parameter "${forbidden}" cannot be supplied by caller or model.`;
    }
  }
  return null;
}

async function runWithTimeoutAndRetry(tool, input, ctx, { timeoutMs, signal }) {
  const maxAttempts = tool.retryable ? 2 : 1;
  let lastErr = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Tool execution cancelled by caller'), { code: 'CANCELLED', statusCode: 499 });
    }

    const attemptController = new AbortController();
    const timer = timeoutMs > 0
      ? setTimeout(() => {
          attemptController.abort(
            Object.assign(new Error(`Tool "${tool.id}" timed out after ${timeoutMs}ms`), { code: 'TIMEOUT', statusCode: 504 })
          );
        }, timeoutMs)
      : null;

    const onParentAbort = () => {
      attemptController.abort(signal.reason || Object.assign(new Error('Tool execution cancelled'), { code: 'CANCELLED', statusCode: 499 }));
    };
    if (signal) signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const execPromise = tool.execute(input, { ...ctx, signal: attemptController.signal });
      const abortPromise = new Promise((_, reject) => {
        if (attemptController.signal.aborted) {
          reject(attemptController.signal.reason || new Error('Aborted'));
          return;
        }
        attemptController.signal.addEventListener(
          'abort',
          () => reject(attemptController.signal.reason || new Error('Aborted')),
          { once: true }
        );
      });

      const result = await Promise.race([execPromise, abortPromise]);
      return { result, attempts: attempt };
    } catch (err) {
      lastErr = err;
      const isCancelled = signal?.aborted || err?.code === 'CANCELLED';
      const isTimeout = err?.code === 'TIMEOUT' || err?.name === 'TimeoutError';
      const isTransient = isTimeout || /ETIMEDOUT|ECONNRESET|429|503/i.test(err?.message || '');

      if (isCancelled || !tool.retryable || !isTransient || attempt >= maxAttempts) {
        if (isTimeout && !err.code) err.code = 'TIMEOUT';
        throw Object.assign(err, { attempts: attempt });
      }
      await new Promise((r) => setTimeout(r, 100 * attempt));
    } finally {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onParentAbort);
    }
  }

  throw lastErr;
}

async function recordDeniedAttempt({ tool, actor, workspaceId, mode, idempotencyKey, requestHash, input, reason, approvalRef }) {
  try {
    if (!actor?.id || !workspaceId) return null;
    const execId = crypto.randomUUID();
    await createToolExecutionRecord({
      id: execId,
      toolId: tool?.id || 'unknown',
      workspaceId,
      actorType: actor.authType === 'api_key' ? 'api_key' : 'user',
      actorId: actor.id,
      actorRole: actor.role || 'unknown',
      riskLevel: tool?.riskLevel || 'READ',
      executionMode: mode || 'MANUAL',
      status: 'denied',
      idempotencyKey: null, // Do not lock idempotency keys on rejected validation/auth attempts
      requestHash: requestHash || 'invalid',
      approvalRef: null,
      input: input || {}
    });
    await updateToolExecutionRecord(execId, workspaceId, {
      status: 'denied',
      failureReason: reason,
      completed: true
    });
    return execId;
  } catch {
    return null;
  }
}

async function validateToolCallRequest({
  toolId,
  actor,
  input = {},
  mode = null,
  approvalRef = null
}) {
  const tool = getToolById(toolId);
  if (!tool) {
    throw new ToolGatewayError(`Unknown tool "${toolId}".`, { statusCode: 404, code: 'TOOL_NOT_FOUND' });
  }

  if (!actor || !actor.id || !actor.workspaceId) {
    throw new ToolGatewayError('Authenticated server actor context is required.', {
      statusCode: 401,
      code: 'UNAUTHENTICATED'
    });
  }

  const wsId = getCurrentWorkspaceId(actor.workspaceId);

  const overrideMsg = detectUntrustedIdentityOverride(input);
  if (overrideMsg) {
    await recordDeniedAttempt({
      tool,
      actor,
      workspaceId: wsId,
      mode,
      input,
      reason: overrideMsg,
      approvalRef
    });
    throw new ToolGatewayError(overrideMsg, { statusCode: 403, code: 'UNTRUSTED_IDENTITY_OVERRIDE' });
  }

  const validation = validateToolInput(tool, input, { allowPromptLikeContent: false });
  if (!validation.valid) {
    const reason = validation.errors.join('; ');
    await recordDeniedAttempt({
      tool,
      actor,
      workspaceId: wsId,
      mode,
      input,
      reason,
      approvalRef
    });
    throw new ToolGatewayError(`Tool input validation failed: ${reason}`, {
      statusCode: 400,
      code: validation.injectionBlocked ? 'PROMPT_INJECTION_BLOCKED' : 'VALIDATION_ERROR',
      details: validation.errors
    });
  }

  const requestHash = computeRequestHash(tool.id, validation.data);
  const authz = await evaluateToolAuthorization({
    tool,
    actor,
    requestedMode: mode,
    approvalRef,
    requestHash,
    validatedInput: validation.data,
    workspaceId: wsId
  });

  if (!authz.allowed) {
    await recordDeniedAttempt({
      tool,
      actor,
      workspaceId: wsId,
      mode,
      requestHash,
      input: validation.data,
      reason: authz.reason,
      approvalRef
    });
    throw new ToolGatewayError(authz.reason, {
      statusCode: authz.statusCode || 403,
      code: authz.code || 'FORBIDDEN'
    });
  }

  return {
    valid: true,
    tool,
    workspaceId: wsId,
    validatedInput: validation.data,
    requestHash,
    authz
  };
}

async function executeTool({
  toolId,
  actor,
  input = {},
  mode = null,
  idempotencyKey = null,
  approvalRef = null,
  timeoutMs = null,
  signal = null
}) {
  const prep = await validateToolCallRequest({ toolId, actor, input, mode, approvalRef });
  const { tool, workspaceId: wsId, validatedInput, requestHash, authz } = prep;
  const resolvedMode = authz.mode;
  const cleanIdemKey = idempotencyKey ? String(idempotencyKey).trim().slice(0, 128) : null;

  // Enforce rate limit & action budgets
  const budgetCheck = await enforceToolRateAndBudget(wsId, tool, authz.policy);
  if (!budgetCheck.ok) {
    const execId = await recordDeniedAttempt({
      tool,
      actor,
      workspaceId: wsId,
      mode: resolvedMode,
      requestHash,
      input: validatedInput,
      reason: budgetCheck.reason,
      approvalRef
    });
    throw new ToolGatewayError(budgetCheck.reason, {
      statusCode: budgetCheck.statusCode || 429,
      code: budgetCheck.code || 'TOOL_BUDGET_EXCEEDED',
      executionId: execId
    });
  }

  // Require idempotency key for live mutating/outbound operations
  if (tool.idempotencyRequired && resolvedMode !== 'DRY_RUN' && !cleanIdemKey) {
    throw new ToolGatewayError(
      `Idempotency key is required for "${tool.id}" (${tool.riskLevel}) in ${resolvedMode} mode.`,
      { statusCode: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' }
    );
  }

  // Check duplicate / idempotent replays before creating new record
  let reusableExecutionId = null;
  if (cleanIdemKey && resolvedMode !== 'DRY_RUN') {
    const existing = await findByIdempotencyKey(wsId, tool.id, cleanIdemKey);
    // A previous attempt that FAILED with a confirmed error (the provider rejected it, so nothing was
    // published) may be re-attempted under the same idempotency key: the audit row is reused.
    // Timed-out / cancelled attempts have an unknown outcome and are never reused automatically.
    if (existing && existing.status === 'failed' && authz.action === 'execute') {
      if (existing.request_hash !== requestHash) {
        await execute(
          'UPDATE tool_executions SET request_hash = $1 WHERE id = $2 AND workspace_id = $3',
          [requestHash, existing.id, wsId]
        );
      }
      reusableExecutionId = existing.id;
    } else if (existing) {
      if (existing.request_hash !== requestHash) {
        throw new ToolGatewayError(
          `Idempotency key "${cleanIdemKey}" already used with different arguments.`,
          { statusCode: 409, code: 'IDEMPOTENCY_CONFLICT', executionId: existing.id }
        );
      }
      if (existing.status === 'completed') {
        return {
          success: true,
          deduplicated: true,
          executionId: existing.id,
          toolId: tool.id,
          riskLevel: tool.riskLevel,
          mode: resolvedMode,
          status: 'completed',
          result: existing.result_summary,
          audit: existing
        };
      }
      if (existing.status === 'running') {
        throw new ToolGatewayError(
          `Tool execution "${existing.id}" is already running for this idempotency key.`,
          { statusCode: 409, code: 'EXECUTION_IN_PROGRESS', executionId: existing.id }
        );
      }
      if (existing.status === 'pending_approval' && !approvalRef) {
        return {
          success: true,
          deduplicated: true,
          approvalRequired: true,
          executionId: existing.id,
          toolId: tool.id,
          riskLevel: tool.riskLevel,
          mode: resolvedMode,
          status: 'pending_approval',
          approvalRef: existing.approval_ref,
          result: null,
          audit: existing
        };
      }
      if (existing.status === 'approved' || (existing.status === 'pending_approval' && authz.approvedRow)) {
        reusableExecutionId = existing.id;
      }
    }
  }

  // Handle approval gating BEFORE execution
  if (authz.action === 'queue_for_approval') {
    const execId = crypto.randomUUID();
    const pendingRef = generateApprovalRef();
    const record = await createToolExecutionRecord({
      id: execId,
      toolId: tool.id,
      workspaceId: wsId,
      actorType: actor.authType === 'api_key' ? 'api_key' : 'user',
      actorId: actor.id,
      actorRole: actor.role,
      riskLevel: tool.riskLevel,
      executionMode: resolvedMode,
      status: 'pending_approval',
      idempotencyKey: cleanIdemKey,
      requestHash,
      approvalRef: pendingRef,
      input: validatedInput
    });
    return {
      success: true,
      approvalRequired: true,
      executionId: execId,
      toolId: tool.id,
      riskLevel: tool.riskLevel,
      mode: resolvedMode,
      status: 'pending_approval',
      approvalRef: record.approval_ref,
      reason: authz.reason,
      result: null,
      audit: record
    };
  }

  // DRY_RUN execution
  if (authz.action === 'dry_run' || resolvedMode === 'DRY_RUN') {
    const started = Date.now();
    const execId = crypto.randomUUID();
    await createToolExecutionRecord({
      id: execId,
      toolId: tool.id,
      workspaceId: wsId,
      actorType: actor.authType === 'api_key' ? 'api_key' : 'user',
      actorId: actor.id,
      actorRole: actor.role,
      riskLevel: tool.riskLevel,
      executionMode: 'DRY_RUN',
      status: 'running',
      idempotencyKey: null,
      requestHash,
      input: validatedInput
    });

    try {
      const { result, attempts } = await runWithTimeoutAndRetry(
        tool,
        validatedInput,
        { workspaceId: wsId, actor, dryRun: true, executionId: execId },
        { timeoutMs: timeoutMs || tool.timeoutMs || 15000, signal }
      );
      const checkedOut = validateToolOutput(tool, result);
      const finalRecord = await updateToolExecutionRecord(execId, wsId, {
        status: 'dry_run',
        result: checkedOut.data,
        durationMs: Date.now() - started,
        attempts,
        completed: true
      });
      return {
        success: true,
        dryRun: true,
        executionId: execId,
        toolId: tool.id,
        riskLevel: tool.riskLevel,
        mode: 'DRY_RUN',
        status: 'dry_run',
        result: checkedOut.data,
        audit: finalRecord
      };
    } catch (err) {
      const finalRecord = await updateToolExecutionRecord(execId, wsId, {
        status: err.code === 'TIMEOUT' ? 'timed_out' : 'failed',
        failureReason: err.message,
        durationMs: Date.now() - started,
        completed: true
      });
      throw new ToolGatewayError(sanitizeForLogs(err.message), {
        statusCode: err.statusCode || 400,
        code: err.code || 'DRY_RUN_FAILED',
        executionId: finalRecord?.id || execId
      });
    }
  }

  // Real execution path (create or transition approved execution row)
  const started = Date.now();
  const execId = reusableExecutionId || authz.approvedRow?.id || crypto.randomUUID();

  if (reusableExecutionId || authz.approvedRow?.id) {
    await updateToolExecutionRecord(execId, wsId, {
      status: 'running',
      approvalRef: authz.approvalRef || authz.approvedRow?.approval_ref || approvalRef || null,
      approvedBy: authz.approvedBy || actor.id,
      approvedAt: new Date().toISOString()
    });
  } else {
    await createToolExecutionRecord({
      id: execId,
      toolId: tool.id,
      workspaceId: wsId,
      actorType: actor.authType === 'api_key' ? 'api_key' : 'user',
      actorId: actor.id,
      actorRole: actor.role,
      riskLevel: tool.riskLevel,
      executionMode: resolvedMode,
      status: 'running',
      idempotencyKey: cleanIdemKey,
      requestHash,
      approvalRef: authz.approvalRef || approvalRef || null,
      approvedBy: authz.approvedBy || null,
      approvedAt: authz.approvedBy ? new Date().toISOString() : null,
      input: validatedInput
    });
  }

  const combinedController = new AbortController();
  const onExternalAbort = () => combinedController.abort(signal?.reason || Object.assign(new Error('Cancelled by caller'), { code: 'CANCELLED', statusCode: 499 }));
  if (signal) {
    if (signal.aborted) onExternalAbort();
    else signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  activeToolExecutions.set(execId, { controller: combinedController, workspaceId: wsId });

  try {
    const { result, attempts } = await runWithTimeoutAndRetry(
      tool,
      validatedInput,
      { workspaceId: wsId, actor, dryRun: false, executionId: execId },
      { timeoutMs: timeoutMs || tool.timeoutMs || 15000, signal: combinedController.signal }
    );
    const outCheck = validateToolOutput(tool, result);
    const finalRecord = await updateToolExecutionRecord(execId, wsId, {
      status: 'completed',
      result: outCheck.data,
      durationMs: Date.now() - started,
      attempts,
      completed: true
    });

    return {
      success: true,
      executionId: execId,
      toolId: tool.id,
      riskLevel: tool.riskLevel,
      mode: resolvedMode,
      status: 'completed',
      result: outCheck.data,
      audit: finalRecord
    };
  } catch (err) {
    const status = err.code === 'CANCELLED' ? 'cancelled' : err.code === 'TIMEOUT' ? 'timed_out' : 'failed';
    await updateToolExecutionRecord(execId, wsId, {
      status,
      failureReason: err.message,
      durationMs: Date.now() - started,
      attempts: err.attempts || 1,
      completed: true
    });
    throw new ToolGatewayError(sanitizeForLogs(err.message), {
      statusCode: err.statusCode || (status === 'timed_out' ? 504 : 500),
      code: err.code || 'EXECUTION_FAILED',
      executionId: execId
    });
  } finally {
    activeToolExecutions.delete(execId);
    if (signal) signal.removeEventListener('abort', onExternalAbort);
  }
}

async function approveToolExecution(executionId, approverActor) {
  if (!approverActor || !approverActor.id || !approverActor.workspaceId) {
    throw new ToolGatewayError('Authentication required.', { statusCode: 401, code: 'UNAUTHENTICATED' });
  }
  if (approverActor.role !== 'admin' && !hasPermission(approverActor, 'approve:tools')) {
    throw new ToolGatewayError('Administrator privileges are required to approve pending tool executions.', {
      statusCode: 403,
      code: 'FORBIDDEN'
    });
  }

  const wsId = getCurrentWorkspaceId(approverActor.workspaceId);
  const existing = await getToolExecutionById(executionId, wsId);
  if (!existing) {
    throw new ToolGatewayError('Tool execution not found in your workspace.', { statusCode: 404, code: 'NOT_FOUND' });
  }
  if (existing.status !== 'pending_approval' && existing.status !== 'approved') {
    throw new ToolGatewayError(`Cannot approve execution in "${existing.status}" status.`, {
      statusCode: 409,
      code: 'INVALID_STATUS'
    });
  }

  const approvalRef = existing.approval_ref || generateApprovalRef();
  const updated = await updateToolExecutionRecord(existing.id, wsId, {
    status: 'approved',
    approvalRef,
    approvedBy: approverActor.id,
    approvedAt: new Date().toISOString()
  });

  return {
    success: true,
    executionId: updated.id,
    toolId: updated.tool_id,
    status: updated.status,
    approvalRef: updated.approval_ref,
    approvedBy: updated.approved_by
  };
}

function cancelToolExecution(executionId, workspaceId) {
  const entry = activeToolExecutions.get(String(executionId || ''));
  if (!entry) return { cancelled: false, executionId };
  if (workspaceId && String(entry.workspaceId) !== String(workspaceId)) {
    throw new ToolGatewayError('Access denied: cannot cancel tool execution belonging to another workspace.', {
      statusCode: 403,
      code: 'WORKSPACE_MISMATCH'
    });
  }
  entry.controller.abort(Object.assign(new Error('Cancelled by user'), { code: 'CANCELLED', statusCode: 499 }));
  return { cancelled: true, executionId };
}

module.exports = {
  ToolGatewayError,
  getVisibleToolsForActor,
  getToolById,
  serializeToolMetadata,
  getWorkspaceToolPolicy,
  updateWorkspaceToolPolicy,
  validateToolCallRequest,
  executeTool,
  approveToolExecution,
  cancelToolExecution,
  getToolExecutionById,
  listToolExecutions
};
