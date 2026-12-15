const crypto = require('node:crypto');
const { execute, queryOne, query, withTransaction } = require('../config/postgres');
const { getSetting } = require('../db');
const { DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { logger } = require('../services/logger');
const { QUEUES, enqueueJob } = require('../jobs/boss');

function isWebhookStrictMode() {
  if (process.env.NODE_ENV === 'production') return true;
  return String(process.env.WEBHOOK_STRICT_MODE ?? 'true').trim().toLowerCase() !== 'false';
}

function safeEqualStrings(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Registers a unique webhook event key with TTL in PostgreSQL.
 * Returns true if fresh, false if replayed/duplicate.
 */
async function registerWebhookEvent(provider, eventKey, ttlMs = 60 * 60 * 1000, workspaceId = DEFAULT_WORKSPACE_ID) {
  const now = Date.now();
  const cleanProvider = String(provider || 'generic').trim().toLowerCase();
  const cleanKey = String(eventKey || '').trim();
  if (!cleanKey) return true;

  if (Math.random() < 0.05) {
    execute('DELETE FROM webhook_replay_events WHERE expires_at < $1', [now]).catch(() => {});
  }

  const compositeId = `${cleanProvider}:${cleanKey}`.slice(0, 250);
  const res = await execute(
    `INSERT INTO webhook_replay_events (id, workspace_id, provider, event_key, received_at, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO NOTHING`,
    [compositeId, workspaceId || DEFAULT_WORKSPACE_ID, cleanProvider, cleanKey.slice(0, 180), now, now + ttlMs]
  );
  return res.rowCount > 0;
}

function computeBodyHash(rawBody, bodyObj) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(JSON.stringify(bodyObj || {}));
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

function verifyMetaHmacSignature(req, secrets = []) {
  const header = String(req.headers['x-hub-signature-256'] || '').trim();
  const candidateSecrets = secrets.map((s) => String(s || '').trim()).filter(Boolean);

  if (candidateSecrets.length === 0) {
    if (isWebhookStrictMode()) {
      return { valid: false, status: 401, reason: 'Webhook App Secret is not configured for strict verification.' };
    }
    return { valid: true, unconfigured: true };
  }

  if (!header.startsWith('sha256=')) {
    return { valid: false, status: 401, reason: 'Missing X-Hub-Signature-256 header.' };
  }

  const rawBuf = Buffer.isBuffer(req.rawBody)
    ? req.rawBody
    : Buffer.from(JSON.stringify(req.body || {}), 'utf8');

  for (const secret of candidateSecrets) {
    const expected = 'sha256=' + crypto.createHmac('sha256', secret).update(rawBuf).digest('hex');
    if (safeEqualStrings(header, expected)) {
      return { valid: true };
    }
  }

  return { valid: false, status: 401, reason: 'Invalid X-Hub-Signature-256 HMAC signature.' };
}

async function verifyTelegramWebhookRequest(req, botSecret = '', workspaceId = DEFAULT_WORKSPACE_ID, { exclusive = false } = {}) {
  // exclusive: the bot has its own secret, so shared/workspace secrets are not accepted.
  const configuredSecrets = (exclusive && String(botSecret || '').trim()
    ? [botSecret]
    : [
        botSecret,
        await getSetting('TELEGRAM_WEBHOOK_SECRET', workspaceId),
        process.env.TELEGRAM_WEBHOOK_SECRET,
        process.env.WEBHOOK_SHARED_SECRET
      ]).map((s) => String(s || '').trim()).filter(Boolean);

  if (configuredSecrets.length === 0) {
    if (isWebhookStrictMode()) {
      return { valid: false, status: 401, reason: 'Telegram webhook secret token not configured.' };
    }
    return { valid: true, unconfigured: true };
  }

  const provided = String(req.headers['x-telegram-bot-api-secret-token'] || req.headers['x-webhook-secret'] || '').trim();
  if (!provided) {
    return { valid: false, status: 401, reason: 'Missing X-Telegram-Bot-Api-Secret-Token header.' };
  }

  const ok = configuredSecrets.some((s) => safeEqualStrings(provided, s));
  if (!ok) {
    return { valid: false, status: 401, reason: 'Invalid Telegram webhook secret token.' };
  }

  const updateId = req.body?.update_id;
  const replayKey = updateId !== undefined && updateId !== null
    ? `tg_${req.params?.botId || 'default'}_${updateId}`
    : `tg_hash_${computeBodyHash(req.rawBody, req.body)}`;

  const fresh = await registerWebhookEvent('telegram', replayKey, 60 * 60 * 1000, workspaceId);
  return { valid: true, isDuplicate: !fresh, replayKey };
}

async function verifyCallingWebhookRequest(req, providerId = 'vapi', workspaceId = DEFAULT_WORKSPACE_ID) {
  const provider = String(providerId || 'vapi').trim().toLowerCase();
  const wsId = workspaceId || DEFAULT_WORKSPACE_ID;
  const wsShared = (await getSetting('WEBHOOK_SHARED_SECRET', wsId)) || '';

  const wsSpecificSecrets = [];
  if (provider === 'vapi') {
    wsSpecificSecrets.push(await getSetting('VAPI_WEBHOOK_SECRET', wsId), wsShared);
  } else if (provider === 'retell') {
    wsSpecificSecrets.push(await getSetting('RETELL_WEBHOOK_SECRET', wsId), await getSetting('RETELL_API_KEY', wsId), wsShared);
  } else if (provider === 'omnidimension') {
    wsSpecificSecrets.push(await getSetting('OMNIDIMENSION_WEBHOOK_SECRET', wsId), wsShared);
  } else {
    wsSpecificSecrets.push(await getSetting('TWILIO_AUTH_TOKEN', wsId), wsShared);
  }

  let activeSecrets = wsSpecificSecrets.map((s) => String(s || '').trim()).filter(Boolean);

  // Only allow process.env fallback when this workspace has no workspace-scoped secret
  // AND is the default workspace (prevents cross-tenant spoofing using global env secrets).
  if (activeSecrets.length === 0 && wsId === DEFAULT_WORKSPACE_ID) {
    const envSecrets = [];
    if (provider === 'vapi') envSecrets.push(process.env.VAPI_WEBHOOK_SECRET);
    else if (provider === 'retell') envSecrets.push(process.env.RETELL_WEBHOOK_SECRET, process.env.RETELL_API_KEY);
    else if (provider === 'omnidimension') envSecrets.push(process.env.OMNIDIMENSION_WEBHOOK_SECRET);
    else envSecrets.push(process.env.TWILIO_AUTH_TOKEN);
    envSecrets.push(process.env.WEBHOOK_SHARED_SECRET);
    activeSecrets = envSecrets.map((s) => String(s || '').trim()).filter(Boolean);
  }

  if (activeSecrets.length === 0) {
    if (isWebhookStrictMode()) {
      return { valid: false, status: 401, reason: `Calling webhook secret for "${provider}" is not configured.` };
    }
  } else {
    const sigHeader = String(
      req.headers['x-vapi-secret'] ||
      req.headers['x-webhook-secret'] ||
      req.headers['x-retell-signature'] ||
      req.headers['x-omnidimension-signature'] ||
      req.headers['x-hub-signature-256'] ||
      ''
    ).trim();

    const authHeader = String(req.headers.authorization || '').trim();
    const bearerSecret = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';

    const rawBuf = Buffer.isBuffer(req.rawBody)
      ? req.rawBody
      : Buffer.from(JSON.stringify(req.body || {}), 'utf8');

    let verified = false;
    for (const secret of activeSecrets) {
      if (sigHeader && safeEqualStrings(sigHeader, secret)) {
        verified = true;
        break;
      }
      if (bearerSecret && safeEqualStrings(bearerSecret, secret)) {
        verified = true;
        break;
      }
      const hexHmac = crypto.createHmac('sha256', secret).update(rawBuf).digest('hex');
      if (sigHeader && (safeEqualStrings(sigHeader, hexHmac) || safeEqualStrings(sigHeader, `sha256=${hexHmac}`))) {
        verified = true;
        break;
      }
    }

    if (!verified) {
      return { valid: false, status: 401, reason: `Invalid calling webhook signature/secret for provider "${provider}".` };
    }
  }

  const callId = req.body?.message?.call?.id || req.body?.call?.call_id || req.body?.call_id || req.body?.id || '';
  const eventType = req.body?.message?.type || req.body?.event || req.body?.type || '';
  const explicitEventId = req.body?.event_id || req.body?.message?.timestamp || '';
  const replayKey = (explicitEventId || callId)
    ? `${provider}_${callId}_${eventType}_${explicitEventId || computeBodyHash(req.rawBody, req.body).slice(0, 12)}`
    : `${provider}_hash_${computeBodyHash(req.rawBody, req.body)}`;

  const fresh = await registerWebhookEvent(`calling_${provider}`, replayKey, 60 * 60 * 1000, workspaceId);
  return { valid: true, isDuplicate: !fresh, replayKey };
}

/**
 * Persists an authenticated inbound webhook event in the transactional outbox table
 * and dispatches it asynchronously to pg-boss. If duplicate (provider, eventKey),
 * returns { persisted: false, duplicate: true } idempotently.
 */
async function persistWebhookOutboxEvent({
  workspaceId = DEFAULT_WORKSPACE_ID,
  provider,
  eventType = 'inbound',
  eventKey,
  accountId = null,
  headers = {},
  payload = {},
  enqueue = true
}) {
  const safeHeaders = {};
  for (const h of ['x-hub-signature-256', 'x-vapi-secret', 'x-telegram-bot-api-secret-token', 'content-type', 'x-request-id']) {
    if (headers[h]) safeHeaders[h] = String(headers[h]).slice(0, 200);
  }

  const row = await queryOne(
    `INSERT INTO webhook_outbox_events (
      workspace_id, provider, event_type, event_key, account_id,
      signature_valid, headers_json, payload_json, status
    ) VALUES ($1,$2,$3,$4,$5,TRUE,$6::jsonb,$7::jsonb,'pending')
    ON CONFLICT (provider, event_key) DO NOTHING
    RETURNING id`,
    [
      workspaceId || DEFAULT_WORKSPACE_ID,
      String(provider).toLowerCase(),
      String(eventType || 'inbound'),
      String(eventKey).slice(0, 200),
      accountId ? String(accountId) : null,
      JSON.stringify(safeHeaders),
      JSON.stringify(payload || {})
    ]
  );

  if (!row) {
    return { persisted: false, duplicate: true, outboxId: null, jobId: null };
  }

  let jobId = null;
  if (enqueue) {
    try {
      jobId = await enqueueJob(
        QUEUES.WEBHOOK_OUTBOX,
        { outboxId: row.id, workspaceId: workspaceId || DEFAULT_WORKSPACE_ID, provider },
        { singletonKey: `outbox_${row.id}` }
      );
      await execute(
        `UPDATE webhook_outbox_events SET status = 'dispatched', job_id = $1, updated_at = NOW() WHERE id = $2`,
        [String(jobId || ''), row.id]
      );
    } catch (err) {
      // Leave status='pending' cleanly so outbox sweeper recovers it automatically
      logger.warn('outbox_enqueue_deferred', { outboxId: row.id, provider, error: err.message });
    }
  }

  return { persisted: true, duplicate: false, outboxId: row.id, jobId };
}

module.exports = {
  isWebhookStrictMode,
  safeEqualStrings,
  registerWebhookEvent,
  computeBodyHash,
  verifyMetaHmacSignature,
  verifyTelegramWebhookRequest,
  verifyCallingWebhookRequest,
  persistWebhookOutboxEvent
};
