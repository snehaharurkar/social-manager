const express = require('express');
const router = express.Router();
const {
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
} = require('../services/toolGateway');
const { isActorAuthorizedForTool } = require('../services/toolPolicy');
const { hasPermission } = require('../middleware/auth');

function handleToolError(res, err) {
  if (err instanceof ToolGatewayError) {
    return res.status(err.statusCode || 400).json({
      success: false,
      code: err.code,
      error: err.message,
      ...(err.details ? { details: err.details } : {}),
      ...(err.executionId ? { executionId: err.executionId } : {})
    });
  }
  return res.status(500).json({ success: false, error: err?.message || 'Tool Gateway error' });
}

// ============================================================================
// TOOL DISCOVERY & WORKSPACE AUTONOMY POLICY
// ============================================================================
router.get('/', async (req, res) => {
  try {
    const { category = null, riskLevel = null } = req.query;
    const tools = getVisibleToolsForActor(req.user, { category, riskLevel });
    const policy = await getWorkspaceToolPolicy(req.user.workspaceId);
    res.json({ success: true, total: tools.length, policy, tools });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.get('/policy', async (req, res) => {
  try {
    const policy = await getWorkspaceToolPolicy(req.user.workspaceId);
    res.json({ success: true, policy });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.put('/policy', async (req, res) => {
  try {
    if (!hasPermission(req.user, 'admin:settings')) {
      return res.status(403).json({ success: false, error: 'Administrator privileges are required to update tool policy.' });
    }
    const policy = await updateWorkspaceToolPolicy(req.user.workspaceId, req.body || {});
    res.json({ success: true, policy });
  } catch (err) {
    handleToolError(res, err);
  }
});

// ============================================================================
// UNIFIED AUDIT LEDGER & APPROVAL ENDPOINTS
// (Must be registered BEFORE /:id routes!)
// ============================================================================
router.get('/executions', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const { toolId = null, status = null, riskLevel = null, limit = 50 } = req.query;
    const allRows = await listToolExecutions(wsId, { toolId, status, riskLevel, limit });

    // Hide audit logs for tools the actor is not authorized to view unless admin/audit reader
    const canViewAll = req.user.role === 'admin' || hasPermission(req.user, 'read:audit');
    const filtered = canViewAll
      ? allRows
      : allRows.filter((r) => {
          if (r.actor_id === req.user.id) return true;
          const t = getToolById(r.tool_id);
          return t ? isActorAuthorizedForTool(req.user, t) : false;
        });

    res.json({ success: true, total: filtered.length, executions: filtered });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.get('/executions/:id', async (req, res) => {
  try {
    const wsId = req.user.workspaceId;
    const row = await getToolExecutionById(req.params.id, wsId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Tool execution record not found.' });
    }
    if (req.user.role !== 'admin' && row.actor_id !== req.user.id) {
      const t = getToolById(row.tool_id);
      if (!t || !isActorAuthorizedForTool(req.user, t)) {
        return res.status(403).json({ success: false, error: 'Insufficient permissions to view this tool execution.' });
      }
    }
    res.json({ success: true, execution: row });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.post('/executions/:id/approve', async (req, res) => {
  try {
    const out = await approveToolExecution(req.params.id, req.user);
    res.json(out);
  } catch (err) {
    handleToolError(res, err);
  }
});

router.post('/executions/:id/cancel', async (req, res) => {
  try {
    const row = await getToolExecutionById(req.params.id, req.user.workspaceId);
    if (!row) {
      return res.status(404).json({ success: false, error: 'Tool execution not found.' });
    }
    if (req.user.role !== 'admin' && row.actor_id !== req.user.id) {
      return res.status(403).json({ success: false, error: 'Insufficient permissions to cancel this execution.' });
    }
    const out = cancelToolExecution(req.params.id, req.user.workspaceId);
    res.json({ success: true, ...out });
  } catch (err) {
    handleToolError(res, err);
  }
});

// ============================================================================
// PER-TOOL INSPECTION, VALIDATION & EXECUTION
// ============================================================================
router.get('/:id', async (req, res) => {
  try {
    const tool = getToolById(req.params.id);
    if (!tool) {
      return res.status(404).json({ success: false, error: `Unknown tool "${req.params.id}".` });
    }
    if (!isActorAuthorizedForTool(req.user, tool)) {
      return res.status(403).json({ success: false, error: `Insufficient permissions to access tool "${tool.id}".` });
    }
    res.json({ success: true, tool: serializeToolMetadata(tool) });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.post('/:id/validate', async (req, res) => {
  try {
    const body = req.body || {};
    const prep = await validateToolCallRequest({
      toolId: req.params.id,
      actor: req.user,
      input: body.input ?? body,
      mode: body.mode || null,
      approvalRef: body.approvalRef || null
    });
    res.json({
      success: true,
      valid: true,
      toolId: prep.tool.id,
      riskLevel: prep.tool.riskLevel,
      mode: prep.authz.mode,
      action: prep.authz.action,
      validatedInput: prep.validatedInput,
      requestHash: prep.requestHash
    });
  } catch (err) {
    handleToolError(res, err);
  }
});

router.post('/:id/execute', async (req, res) => {
  try {
    const body = req.body || {};
    const idempotencyKey = req.headers['x-idempotency-key'] || body.idempotencyKey || null;
    const out = await executeTool({
      toolId: req.params.id,
      actor: req.user,
      input: body.input ?? {},
      mode: body.mode || null,
      idempotencyKey,
      approvalRef: body.approvalRef || null,
      timeoutMs: body.timeoutMs ? Number(body.timeoutMs) : null
    });
    const statusCode = out.status === 'pending_approval' ? 202 : 200;
    res.status(statusCode).json(out);
  } catch (err) {
    handleToolError(res, err);
  }
});

module.exports = router;
