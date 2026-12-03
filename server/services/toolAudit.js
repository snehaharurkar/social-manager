const { query, queryOne, execute } = require('../config/postgres');
const { sanitizeForLogs } = require('./cryptoVault');

const REDACT_SECRET_KEYS =
  /(password|passwd|pass|secret|token|apikey|api_key|authorization|signature|private_key|oauth|cookie|smtp_pass|imap_pass|rawkey|cipher|webhook_secret)/i;

const REDACT_SENSITIVE_PII_KEYS =
  /(ssn|passport|credit_?card|card_?number|cvv|bank_?account|tax_?id|dob|date_?of_?birth)/i;

const PARTIAL_MASK_PII_KEYS =
  /^(phone|phone_number|phonenumber|tophone|mobile|whatsapp_number)$/i;

function maskPhonePartial(raw) {
  const s = String(raw || '').replace(/\s+/g, '');
  if (s.length <= 4) return '****';
  return `${s.startsWith('+') ? '+' : ''}***${s.slice(-4)}`;
}

function redactAuditPayload(value, keyHint = '', depth = 0) {
  if (depth > 8) return '[TRUNCATED]';
  if (value === null || value === undefined) return value;

  if (REDACT_SECRET_KEYS.test(keyHint)) {
    return '[REDACTED]';
  }
  if (REDACT_SENSITIVE_PII_KEYS.test(keyHint)) {
    return '[REDACTED_PII]';
  }
  if (PARTIAL_MASK_PII_KEYS.test(keyHint) && typeof value === 'string') {
    return maskPhonePartial(value);
  }

  if (typeof value === 'string') {
    let scrubbed = sanitizeForLogs(value)
      .replace(/\b(smk|sk|gsk|xoxb|AIza)[A-Za-z0-9_-]{8,}\b/g, '[REDACTED_KEY]')
      .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, '[REDACTED_JWT]');
    if (scrubbed.length > 600) {
      scrubbed = `${scrubbed.slice(0, 600)}…`;
    }
    return scrubbed;
  }

  if (Array.isArray(value)) {
    return value.slice(0, 25).map((item) => redactAuditPayload(item, keyHint, depth + 1));
  }

  if (typeof value === 'object') {
    const out = {};
    const entries = Object.entries(value).slice(0, 40);
    for (const [k, v] of entries) {
      out[k] = redactAuditPayload(v, k, depth + 1);
    }
    return out;
  }

  return value;
}

function summarizeForJsonb(obj) {
  const redacted = redactAuditPayload(obj);
  const str = JSON.stringify(redacted ?? {});
  if (str.length <= 4000) return redacted ?? {};
  return { truncated: true, preview: str.slice(0, 3800) };
}

async function createToolExecutionRecord({
  id,
  toolId,
  workspaceId,
  actorType = 'user',
  actorId,
  actorRole,
  riskLevel,
  executionMode,
  status,
  idempotencyKey = null,
  requestHash,
  approvalRef = null,
  approvedBy = null,
  approvedAt = null,
  input = {}
}) {
  const inputSummary = summarizeForJsonb(input);
  await execute(
    `INSERT INTO tool_executions (
      id, tool_id, workspace_id, actor_type, actor_id, actor_role, risk_level, execution_mode,
      status, idempotency_key, request_hash, approval_ref, approved_by, approved_at, input_summary
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb)`,
    [
      id,
      toolId,
      workspaceId,
      actorType,
      String(actorId),
      String(actorRole),
      riskLevel,
      executionMode,
      status,
      idempotencyKey || null,
      requestHash,
      approvalRef || null,
      approvedBy || null,
      approvedAt || null,
      JSON.stringify(inputSummary)
    ]
  );
  return getToolExecutionById(id, workspaceId);
}

async function updateToolExecutionRecord(id, workspaceId, patch = {}) {
  const sets = [];
  const params = [];
  let idx = 1;

  if (patch.status !== undefined) {
    sets.push(`status = $${idx++}`);
    params.push(patch.status);
  }
  if (patch.result !== undefined) {
    sets.push(`result_summary = $${idx++}::jsonb`);
    params.push(JSON.stringify(summarizeForJsonb(patch.result)));
  }
  if (patch.failureReason !== undefined) {
    sets.push(`failure_reason = $${idx++}`);
    params.push(patch.failureReason ? String(sanitizeForLogs(patch.failureReason)).slice(0, 500) : null);
  }
  if (patch.durationMs !== undefined) {
    sets.push(`duration_ms = $${idx++}`);
    params.push(Math.max(0, Math.round(Number(patch.durationMs || 0))));
  }
  if (patch.attempts !== undefined) {
    sets.push(`attempts = $${idx++}`);
    params.push(Math.max(1, Math.round(Number(patch.attempts || 1))));
  }
  if (patch.approvalRef !== undefined) {
    sets.push(`approval_ref = $${idx++}`);
    params.push(patch.approvalRef);
  }
  if (patch.approvedBy !== undefined) {
    sets.push(`approved_by = $${idx++}`);
    params.push(patch.approvedBy);
  }
  if (patch.approvedAt !== undefined) {
    sets.push(`approved_at = $${idx++}`);
    params.push(patch.approvedAt);
  }
  if (patch.completed) {
    sets.push('completed_at = NOW()');
  }

  if (sets.length === 0) return getToolExecutionById(id, workspaceId);

  params.push(id, workspaceId);
  await execute(
    `UPDATE tool_executions SET ${sets.join(', ')} WHERE id = $${idx++} AND workspace_id = $${idx}`,
    params
  );
  return getToolExecutionById(id, workspaceId);
}

async function findByIdempotencyKey(workspaceId, toolId, idempotencyKey) {
  if (!idempotencyKey) return null;
  return await queryOne(
    `SELECT * FROM tool_executions
     WHERE workspace_id = $1 AND tool_id = $2 AND idempotency_key = $3
     LIMIT 1`,
    [workspaceId, toolId, String(idempotencyKey)]
  );
}

async function getToolExecutionById(id, workspaceId) {
  return await queryOne(
    'SELECT * FROM tool_executions WHERE id::text = $1 AND workspace_id = $2',
    [String(id), workspaceId]
  );
}

async function listToolExecutions(workspaceId, { toolId = null, status = null, riskLevel = null, limit = 50 } = {}) {
  let sql = 'SELECT * FROM tool_executions WHERE workspace_id = $1';
  const params = [workspaceId];
  let idx = 2;

  if (toolId) {
    sql += ` AND tool_id = $${idx++}`;
    params.push(String(toolId));
  }
  if (status) {
    sql += ` AND status = $${idx++}`;
    params.push(String(status));
  }
  if (riskLevel) {
    sql += ` AND risk_level = $${idx++}`;
    params.push(String(riskLevel));
  }

  sql += ` ORDER BY created_at DESC LIMIT $${idx}`;
  params.push(Math.min(200, Math.max(1, Number(limit || 50))));
  return await query(sql, params);
}

module.exports = {
  redactAuditPayload,
  summarizeForJsonb,
  createToolExecutionRecord,
  updateToolExecutionRecord,
  findByIdempotencyKey,
  getToolExecutionById,
  listToolExecutions
};
