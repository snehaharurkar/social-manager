const {
  query,
  queryOne,
  execute,
  withTransaction,
  dbHealthCheck,
  parseJsonField,
  closePool,
  getPool
} = require('./config/postgres');
const {
  DEFAULT_WORKSPACE_ID,
  getCurrentWorkspaceId
} = require('./services/requestContext');
const {
  SECRET_SETTING_KEYS,
  isEncryptedPayload,
  encryptSecret,
  decryptSecret,
  isMaskedPlaceholder,
  sanitizeForLogs
} = require('./services/cryptoVault');

const DEFAULT_WORKSPACE_SETTINGS = {
  WHATSAPP_AUTO_REPLY_ENABLED: '1',
  WHATSAPP_HUMAN_HELP_NAME: 'Support Manager',
  WHATSAPP_HUMAN_HELP_PHONE: '',
  WHATSAPP_HUMAN_HELP_EMAIL: '',
  WHATSAPP_WELCOME_MESSAGE: 'Hello {name}! Welcome! How can we assist you today?',
  WHATSAPP_KNOWLEDGE_BASE: '',
  INSTAGRAM_AUTO_REPLY_ENABLED: '1',
  INSTAGRAM_HUMAN_HELP_NAME: 'Support Manager',
  INSTAGRAM_HUMAN_HELP_PHONE: '',
  INSTAGRAM_HUMAN_HELP_EMAIL: '',
  INSTAGRAM_HUMAN_HELP_HANDLE: '',
  INSTAGRAM_WELCOME_MESSAGE: 'Hey {name}! Welcome! How can we help you today?',
  INSTAGRAM_KNOWLEDGE_BASE: '',
  TELEGRAM_AUTO_REPLY_ENABLED: '1',
  TELEGRAM_HUMAN_HELP_NAME: 'Support Manager',
  TELEGRAM_HUMAN_HELP_PHONE: '',
  TELEGRAM_HUMAN_HELP_EMAIL: '',
  TELEGRAM_HUMAN_HELP_HANDLE: '',
  TELEGRAM_WELCOME_MESSAGE: 'Hello {name}! How can we assist you today?',
  TELEGRAM_KNOWLEDGE_BASE: '',
  CALLING_MODE: 'live',
  CALLING_PROVIDER: 'vapi',
  ACTIVE_CALLING_PROVIDER: 'vapi',
  CALLING_DELAY_BETWEEN_CALLS: '8',
  CALLING_MAX_ATTEMPTS: '3',
  CALLING_BATCH_SIZE: '5',
  CALLING_CONCURRENCY_LIMIT: '1',
  CALLING_WINDOW_START: '10:00',
  CALLING_WINDOW_END: '19:00',
  CALLING_TIMEZONE: 'Asia/Kolkata',
  CALLING_RECORDING_ENABLED: '1',
  OMNIDIMENSION_BASE_URL: 'https://omnidim.io/api/v1'
};

async function seedWorkspaceDefaults(workspaceId = DEFAULT_WORKSPACE_ID) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  for (const [k, v] of Object.entries(DEFAULT_WORKSPACE_SETTINGS)) {
    await execute(
      `INSERT INTO settings (workspace_id, key, value)
       VALUES ($1, $2, $3)
       ON CONFLICT (workspace_id, key) DO NOTHING`,
      [wsId, k, String(v)]
    );
  }
}

async function getSetting(key, workspaceId = null) {
  // Explicit workspace env fallback only when row absent
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await queryOne(
    'SELECT value FROM settings WHERE workspace_id = $1 AND key = $2',
    [wsId, key]
  );

  if (row) {
    if (isEncryptedPayload(row.value)) {
      return decryptSecret(row.value);
    }
    return row.value;
  }

  if (wsId === DEFAULT_WORKSPACE_ID && process.env[key] !== undefined && process.env[key] !== '') {
    return String(process.env[key]).trim();
  }
  return null;
}

async function setSetting(key, value, workspaceId = null) {
  if (isMaskedPlaceholder(value)) {
    return;
  }
  const wsId = getCurrentWorkspaceId(workspaceId);
  let storedValue = value === undefined || value === null ? '' : String(value);
  if (SECRET_SETTING_KEYS.has(key) && storedValue.trim() !== '') {
    storedValue = encryptSecret(storedValue.trim());
  }

  await execute(
    `INSERT INTO settings (workspace_id, key, value, updated_at)
     VALUES ($1, $2, $3, NOW())
     ON CONFLICT (workspace_id, key) DO UPDATE SET
       value = excluded.value,
       updated_at = NOW()`,
    [wsId, key, storedValue]
  );
}

async function getAllSettings(workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const rows = await query('SELECT key, value FROM settings WHERE workspace_id = $1', [wsId]);
  const map = {};
  for (const row of rows) {
    if (SECRET_SETTING_KEYS.has(row.key)) {
      map[row.key] = row.value && String(row.value).trim() !== '' ? '••••••••••••••••' : '';
    } else if (isEncryptedPayload(row.value)) {
      map[row.key] = '••••••••••••••••';
    } else {
      map[row.key] = row.value;
    }
  }
  return map;
}

function encryptChannelToken(rawToken) {
  if (!rawToken || String(rawToken).trim() === '') return rawToken;
  const val = String(rawToken).trim();
  if (isEncryptedPayload(val)) return val;
  return encryptSecret(val);
}

function decryptChannelRow(channel) {
  if (!channel) return channel;
  return {
    ...channel,
    access_token: channel.access_token && isEncryptedPayload(channel.access_token)
      ? decryptSecret(channel.access_token)
      : channel.access_token,
    refresh_token: channel.refresh_token && isEncryptedPayload(channel.refresh_token)
      ? decryptSecret(channel.refresh_token)
      : channel.refresh_token
  };
}

async function logActivity(platform, eventType, status, details, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  await execute(
    `INSERT INTO activity_logs (workspace_id, platform, event_type, status, details)
     VALUES ($1, $2, $3, $4, $5)`,
    [wsId, platform, eventType, status, sanitizeForLogs(String(details || ''))]
  );
}

async function logAutomationExecution({
  workspaceId = null,
  ruleId = null,
  ruleName = null,
  platform,
  triggerType,
  inputContent = '',
  authorName = '',
  status = 'success',
  actionTaken = '',
  outputContent = '',
  executionTimeMs = 0,
  errorDetails = null
}) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await queryOne(
    `INSERT INTO automation_executions (
      workspace_id, rule_id, rule_name, platform, trigger_type, input_content, author_name,
      status, action_taken, output_content, execution_time_ms, error_details
    ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
    RETURNING id`,
    [
      wsId,
      ruleId,
      ruleName,
      platform,
      triggerType,
      sanitizeForLogs(String(inputContent || '')),
      authorName,
      status,
      actionTaken,
      sanitizeForLogs(String(outputContent || '')),
      executionTimeMs,
      errorDetails ? sanitizeForLogs(String(errorDetails)) : null
    ]
  );
  return row?.id || null;
}

async function createNotification(title, message, category = 'general', level = 'info', linkTab = null, linkId = null, metadata = null, workspaceId = null) {
  try {
    const wsId = getCurrentWorkspaceId(workspaceId);
    const metaVal = metadata ? JSON.stringify(metadata) : null;
    const row = await queryOne(
      `INSERT INTO notifications (workspace_id, title, message, category, level, link_tab, link_id, metadata_json)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
       RETURNING id`,
      [wsId, title, message, category, level, linkTab, linkId ? String(linkId) : null, metaVal]
    );
    return row?.id || null;
  } catch (err) {
    console.error('Failed to create notification:', err.message);
    return null;
  }
}

module.exports = {
  DEFAULT_WORKSPACE_ID,
  getPool,
  query,
  queryOne,
  execute,
  withTransaction,
  dbHealthCheck,
  parseJsonField,
  closePool,
  seedWorkspaceDefaults,
  getSetting,
  setSetting,
  getAllSettings,
  encryptChannelToken,
  decryptChannelRow,
  logActivity,
  logAutomationExecution,
  createNotification
};
