const crypto = require('node:crypto');
const { query, queryOne, execute } = require('../config/postgres');
const { getSetting } = require('../db');
const { getCurrentWorkspaceId } = require('./requestContext');
const { redactAuditPayload } = require('./toolAudit');
const { sanitizeForLogs } = require('./cryptoVault');

async function saveMissionMemory({
  workspaceId,
  missionId = null,
  memoryType = 'mission_summary',
  title,
  summary,
  tags = [],
  relevanceScore = 1.0,
  metadata = {}
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const id = crypto.randomUUID();
  const cleanTitle = sanitizeForLogs(String(title || 'Mission Insight')).slice(0, 200);
  const cleanSummary = sanitizeForLogs(String(summary || '')).slice(0, 2000);
  const cleanTags = Array.isArray(tags) ? tags.map((t) => String(t).trim().toLowerCase()).filter(Boolean).slice(0, 12) : [];
  const cleanMeta = redactAuditPayload(metadata || {});

  await execute(
    `INSERT INTO mission_memories (
      id, workspace_id, mission_id, memory_type, title, summary, tags, relevance_score, metadata_json
    ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9::jsonb)`,
    [
      id,
      wsId,
      missionId || null,
      String(memoryType || 'mission_summary').slice(0, 60),
      cleanTitle,
      cleanSummary,
      JSON.stringify(cleanTags),
      Number(relevanceScore || 1.0),
      JSON.stringify(cleanMeta)
    ]
  );
  return { id, workspaceId: wsId, missionId, memoryType, title: cleanTitle, summary: cleanSummary };
}

async function getRelevantMissionMemories(workspaceId, objectiveText = '', limit = 6) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const rows = await query(
    `SELECT id, mission_id, memory_type, title, summary, tags, relevance_score, created_at
     FROM mission_memories
     WHERE workspace_id = $1
     ORDER BY relevance_score DESC, created_at DESC
     LIMIT $2`,
    [wsId, Math.min(20, Math.max(1, limit * 2))]
  );

  const tokens = String(objectiveText || '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 4);

  if (tokens.length === 0 || rows.length <= limit) {
    return rows.slice(0, limit);
  }

  const scored = rows.map((r) => {
    const hay = `${r.title} ${r.summary} ${JSON.stringify(r.tags || [])}`.toLowerCase();
    let hits = 0;
    for (const tk of tokens) {
      if (hay.includes(tk)) hits += 1;
    }
    return { row: r, score: Number(r.relevance_score || 1) + hits * 0.5 };
  });

  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, limit).map((s) => s.row);
}

async function loadWorkspacePlanningContext(workspaceId, objectiveText = '') {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const [brandName, brandDesc, brandTone, channels, knowledge, memories] = await Promise.all([
    getSetting('BRAND_NAME', wsId),
    getSetting('BRAND_DESCRIPTION', wsId),
    getSetting('BRAND_TONE', wsId),
    query(
      "SELECT id, platform, COALESCE(NULLIF(custom_label, ''), display_name) AS name, status FROM channels WHERE workspace_id = $1 AND status = 'active' LIMIT 20",
      [wsId]
    ),
    query(
      'SELECT id, title, category FROM brand_knowledge WHERE workspace_id = $1 AND is_active = 1 ORDER BY id DESC LIMIT 10',
      [wsId]
    ),
    getRelevantMissionMemories(wsId, objectiveText, 6)
  ]);

  const waAccounts = await query(
    "SELECT id, account_name, connection_type, status FROM whatsapp_accounts WHERE workspace_id = $1 AND status = 'active' LIMIT 10",
    [wsId]
  ).catch(() => []);

  const emailAccounts = await query(
    "SELECT id, email_address, provider, status FROM email_accounts WHERE workspace_id = $1 AND status = 'active' LIMIT 10",
    [wsId]
  ).catch(() => []);

  return {
    workspaceId: wsId,
    brand: {
      name: brandName || 'SocialManager Workspace',
      description: brandDesc || '',
      tone: brandTone || 'professional, helpful'
    },
    connectedCapabilities: {
      socialChannels: channels,
      whatsappAccounts: waAccounts,
      emailAccounts: emailAccounts,
      knowledgeTopics: knowledge
    },
    memories
  };
}

async function recordMissionEvent({
  missionId,
  workspaceId,
  taskId = null,
  eventType,
  fromState = null,
  toState = null,
  actorId = null,
  message,
  metadata = {}
}) {
  const cleanMsg = sanitizeForLogs(String(message || eventType)).slice(0, 600);
  const cleanMeta = redactAuditPayload(metadata || {});
  await execute(
    `INSERT INTO mission_events (
      mission_id, workspace_id, task_id, event_type, from_state, to_state, actor_id, message, metadata_json
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb)`,
    [
      missionId,
      workspaceId,
      taskId || null,
      String(eventType).slice(0, 64),
      fromState,
      toState,
      actorId ? String(actorId) : null,
      cleanMsg,
      JSON.stringify(cleanMeta)
    ]
  );
}

async function saveMissionCheckpoint({
  missionId,
  workspaceId,
  nodeName,
  missionStatus,
  stateSnapshot = {}
}) {
  const stepRow = await queryOne(
    'SELECT COALESCE(MAX(step_number), 0)::int AS max_step FROM mission_checkpoints WHERE mission_id = $1',
    [missionId]
  );
  const stepNumber = Number(stepRow?.max_step || 0) + 1;
  const id = crypto.randomUUID();
  const cleanSnap = redactAuditPayload(stateSnapshot);

  await execute(
    `INSERT INTO mission_checkpoints (
      id, mission_id, workspace_id, node_name, step_number, mission_status, state_snapshot
    ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)`,
    [id, missionId, workspaceId, nodeName, stepNumber, missionStatus, JSON.stringify(cleanSnap)]
  );
  return { id, stepNumber };
}

async function getLatestMissionCheckpoint(missionId, workspaceId) {
  return await queryOne(
    `SELECT * FROM mission_checkpoints
     WHERE mission_id = $1 AND workspace_id = $2
     ORDER BY step_number DESC, created_at DESC
     LIMIT 1`,
    [missionId, workspaceId]
  );
}

async function startAgentRun({ missionId, taskId = null, workspaceId, nodeName, aiRequestId = null }) {
  const id = crypto.randomUUID();
  await execute(
    `INSERT INTO agent_runs (id, mission_id, task_id, workspace_id, node_name, status, ai_request_id)
     VALUES ($1,$2,$3,$4,$5,'RUNNING',$6)`,
    [id, missionId, taskId, workspaceId, nodeName, aiRequestId]
  );
  return id;
}

async function finishAgentRun(runId, {
  status = 'COMPLETED',
  aiRequestId = null,
  provider = null,
  model = null,
  inputTokens = 0,
  outputTokens = 0,
  estimatedCostUsd = 0,
  decisionSummary = {},
  errorMessage = null
} = {}) {
  await execute(
    `UPDATE agent_runs
     SET status = $1,
         ai_request_id = $2,
         provider = $3,
         model = $4,
         input_tokens = $5,
         output_tokens = $6,
         estimated_cost_usd = $7,
         decision_summary = $8::jsonb,
         error_message = $9,
         completed_at = NOW()
     WHERE id = $10`,
    [
      status,
      aiRequestId,
      provider,
      model,
      Math.max(0, Math.round(Number(inputTokens || 0))),
      Math.max(0, Math.round(Number(outputTokens || 0))),
      Number(estimatedCostUsd || 0),
      JSON.stringify(redactAuditPayload(decisionSummary || {})),
      errorMessage ? sanitizeForLogs(String(errorMessage)).slice(0, 400) : null,
      runId
    ]
  );
}

module.exports = {
  saveMissionMemory,
  getRelevantMissionMemories,
  loadWorkspacePlanningContext,
  recordMissionEvent,
  saveMissionCheckpoint,
  getLatestMissionCheckpoint,
  startAgentRun,
  finishAgentRun
};
