const crypto = require('node:crypto');
const { db, getSetting } = require('../db');

let replaySchemaReady = false;

function ensureWebhookReplaySchema() {
  if (replaySchemaReady) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS webhook_replay_events (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      event_key TEXT NOT NULL,
      received_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    )
  `);
  db.exec('CREATE INDEX IF NOT EXISTS idx_webhook_replay_exp ON webhook_replay_events(expires_at)');
  replaySchemaReady = true;
}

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
 * Registers a unique webhook event key with TTL. Returns true if fresh, false if replayed/duplicate.
 */
function registerWebhookEvent(provider, eventKey, ttlMs = 60 * 60 * 1000) {
  ensureWebhookReplaySchema();
  const now = Date.now();
  const cleanProvider = String(provider || 'generic').trim().toLowerCase();
  const cleanKey = String(eventKey || '').trim();
  if (!cleanKey) return true;

  // Periodic expiry cleanup
  if (Math.random() < 0.05) {
    try {
      db.prepare('DELETE FROM webhook_replay_events WHERE expires_at < ?').run(now);
    } catch {}
  }

  const compositeId = `${cleanProvider}:${cleanKey}`.slice(0, 250);
  const info = db.prepare(`
    INSERT OR IGNORE INTO webhook_replay_events (id, provider, event_key, received_at, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(compositeId, cleanProvider, cleanKey.slice(0, 180), now, now + ttlMs);

  return info.changes > 0;
}

function computeBodyHash(rawBody, bodyObj) {
  const buf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(JSON.stringify(bodyObj || {}));
  return crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
}

/**
 * Verifies Meta X-Hub-Signature-256 against an app secret list.
 */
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

/**
 * Verifies Telegram secret token header X-Telegram-Bot-Api-Secret-Token.
 */
function verifyTelegramWebhookRequest(req, botSecret = '') {
  const configuredSecrets = [
    botSecret,
    getSetting('TELEGRAM_WEBHOOK_SECRET'),
    process.env.TELEGRAM_WEBHOOK_SECRET,
    process.env.WEBHOOK_SHARED_SECRET
  ].map((s) => String(s || '').trim()).filter(Boolean);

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

  const fresh = registerWebhookEvent('telegram', replayKey);
  return { valid: true, isDuplicate: !fresh, replayKey };
}

/**
 * Verifies Calling provider webhook signature/secret and prevents replay.
 */
function verifyCallingWebhookRequest(req, providerId = 'vapi') {
  const provider = String(providerId || 'vapi').trim().toLowerCase();
  const sharedFallback = process.env.WEBHOOK_SHARED_SECRET || getSetting('WEBHOOK_SHARED_SECRET') || '';

  const candidateSecrets = [];
  if (provider === 'vapi') {
    candidateSecrets.push(process.env.VAPI_WEBHOOK_SECRET, getSetting('VAPI_WEBHOOK_SECRET'), sharedFallback);
  } else if (provider === 'retell') {
    candidateSecrets.push(process.env.RETELL_WEBHOOK_SECRET, getSetting('RETELL_API_KEY'), process.env.RETELL_API_KEY, sharedFallback);
  } else if (provider === 'omnidimension') {
    candidateSecrets.push(process.env.OMNIDIMENSION_WEBHOOK_SECRET, getSetting('OMNIDIMENSION_WEBHOOK_SECRET'), sharedFallback);
  } else {
    candidateSecrets.push(process.env.TWILIO_AUTH_TOKEN, getSetting('TWILIO_AUTH_TOKEN'), sharedFallback);
  }

  const activeSecrets = candidateSecrets.map((s) => String(s || '').trim()).filter(Boolean);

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

  const fresh = registerWebhookEvent(`calling_${provider}`, replayKey);
  return { valid: true, isDuplicate: !fresh, replayKey };
}

module.exports = {
  ensureWebhookReplaySchema,
  isWebhookStrictMode,
  registerWebhookEvent,
  computeBodyHash,
  verifyMetaHmacSignature,
  verifyTelegramWebhookRequest,
  verifyCallingWebhookRequest
};
