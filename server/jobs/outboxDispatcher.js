const { query, queryOne, execute } = require('../config/postgres');
const { parseJsonField } = require('../db');
const { runWithContext, DEFAULT_WORKSPACE_ID } = require('../services/requestContext');
const { logger } = require('../services/logger');
const { QUEUES, enqueueJob } = require('./boss');

async function dispatchSingleOutboxPayload(event) {
  const provider = String(event.provider || '').toLowerCase();
  const payload = parseJsonField(event.payload_json, {});
  const headers = parseJsonField(event.headers_json, {});
  const wsId = event.workspace_id || DEFAULT_WORKSPACE_ID;

  if (provider === 'whatsapp') {
    const { handleIncomingWhatsAppMessage, handleWhatsAppStatusWebhook } = require('../services/whatsapp');
    if (payload.kind === 'status' && payload.statusObj) {
      return await handleWhatsAppStatusWebhook(payload.statusObj);
    }
    if (payload.kind === 'message' && payload.messagePayload) {
      return await handleIncomingWhatsAppMessage({
        ...payload.messagePayload,
        workspaceId: wsId
      });
    }
    return { handled: true, kind: payload.kind || 'raw' };
  }

  if (provider === 'instagram_comment') {
    const {
      resolveInstagramChannelByAccountId,
      extractInstagramWebhookComments
    } = require('../services/commentAgent/platforms/instagramAdapter');
    const { ingestAndProcessComment } = require('../services/commentAgent/commentProcessor');
    const extracted = extractInstagramWebhookComments(payload);
    const results = [];
    for (const norm of extracted) {
      const ch = await resolveInstagramChannelByAccountId(norm.accountId || event.account_id);
      if (!ch || String(ch.workspace_id) !== String(wsId)) continue;
      const r = await ingestAndProcessComment({
        workspaceId: wsId,
        channel: ch,
        normalizedComment: norm,
        autoExecute: true
      });
      results.push({ id: norm.platformCommentId, deduplicated: r.deduplicated, decision: r.decision || r.policy?.decision });
    }
    return { processed: results.length, results };
  }

  if (provider === 'facebook_comment') {
    const {
      resolveFacebookChannelByPageId,
      extractFacebookWebhookComments
    } = require('../services/commentAgent/platforms/facebookAdapter');
    const { ingestAndProcessComment } = require('../services/commentAgent/commentProcessor');
    const extracted = extractFacebookWebhookComments(payload);
    const results = [];
    for (const norm of extracted) {
      const ch = await resolveFacebookChannelByPageId(norm.accountId || event.account_id);
      if (!ch || String(ch.workspace_id) !== String(wsId)) continue;
      const r = await ingestAndProcessComment({
        workspaceId: wsId,
        channel: ch,
        normalizedComment: norm,
        autoExecute: true
      });
      results.push({ id: norm.platformCommentId, deduplicated: r.deduplicated, decision: r.decision || r.policy?.decision });
    }
    return { processed: results.length, results };
  }

  if (provider === 'instagram') {
    const { handleIncomingInstagramMessage } = require('../services/instagram_leads');
    const results = [];
    for (const entry of payload.entry || []) {
      for (const msgEvent of entry.messaging || []) {
        if (msgEvent?.message?.text && msgEvent?.sender?.id) {
          const r = await handleIncomingInstagramMessage({
            username: msgEvent.sender.id,
            fullName: '',
            text: msgEvent.message.text,
            messageId: msgEvent.message.mid,
            source: 'instagram_webhook',
            workspaceId: wsId
          });
          results.push(r);
        }
      }
    }
    return { processed: results.length };
  }

  if (provider === 'telegram') {
    const { processTelegramUpdate } = require('../services/telegram');
    return await processTelegramUpdate(
      payload.update || payload,
      payload.botId || event.account_id || '',
      null,
      null,
      wsId
    );
  }

  if (provider === 'email') {
    const { triggerEmailEvent } = require('../services/emailAutomationEngine');
    return await triggerEmailEvent(
      payload.eventType || event.event_type || 'webhook_event',
      payload,
      wsId
    );
  }

  if (provider === 'calling' || provider.startsWith('calling_')) {
    const providerManager = require('../services/calling/providerManager');
    const subProvider = provider === 'calling' ? 'vapi' : provider.replace(/^calling_/, '');
    return await providerManager.processWebhook(subProvider, payload, headers, wsId);
  }

  logger.warn('outbox_unknown_provider', { outboxId: event.id, provider });
  return { skipped: true, reason: `Unknown provider: ${provider}` };
}

/**
 * Processes one transactional webhook outbox event idempotently with retry/dead-letter transitions.
 */
async function processOutboxEventById(outboxId) {
  const event = await queryOne('SELECT * FROM webhook_outbox_events WHERE id = $1', [outboxId]);
  if (!event) return null;
  if (event.status === 'completed') {
    return { alreadyCompleted: true, outboxId };
  }

  await execute(
    `UPDATE webhook_outbox_events
     SET status = 'processing',
         attempts = attempts + 1,
         updated_at = NOW()
     WHERE id = $1`,
    [outboxId]
  );

  const wsId = event.workspace_id || DEFAULT_WORKSPACE_ID;

  try {
    const result = await runWithContext({ workspaceId: wsId }, () => dispatchSingleOutboxPayload(event));
    await execute(
      `UPDATE webhook_outbox_events
       SET status = 'completed',
           processed_at = NOW(),
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1`,
      [outboxId]
    );
    return { completed: true, outboxId, result };
  } catch (err) {
    const nextAttempt = (event.attempts || 0) + 1;
    const maxAttempts = event.max_attempts || 5;
    const isDead = nextAttempt >= maxAttempts;
    const backoffSeconds = Math.min(3600, Math.pow(2, nextAttempt) * 5);

    await execute(
      `UPDATE webhook_outbox_events
       SET status = $1,
           last_error = $2,
           next_retry_at = CASE WHEN $1 = 'failed' THEN NOW() + ($3 * INTERVAL '1 second') ELSE NULL END,
           updated_at = NOW()
       WHERE id = $4`,
      [isDead ? 'dead_letter' : 'failed', String(err.message || err).slice(0, 1000), backoffSeconds, outboxId]
    );
    throw err;
  }
}

/**
 * Sweeps pending / due retry outbox rows so no verified webhook event is ever lost across restarts.
 */
async function sweepPendingOutboxEvents({ limit = 50, enqueue = true } = {}) {
  const dueRows = await query(
    `SELECT id, workspace_id, provider
     FROM webhook_outbox_events
     WHERE (
       (status = 'pending' AND received_at <= NOW() - INTERVAL '3 seconds')
       OR (status = 'failed' AND attempts < max_attempts AND (next_retry_at IS NULL OR next_retry_at <= NOW()))
     )
     ORDER BY received_at ASC
     LIMIT $1`,
    [limit]
  );

  let processed = 0;
  for (const row of dueRows) {
    if (enqueue) {
      const jobId = await enqueueJob(
        QUEUES.WEBHOOK_OUTBOX,
        { outboxId: row.id, workspaceId: row.workspace_id || DEFAULT_WORKSPACE_ID, provider: row.provider },
        { singletonKey: `outbox_${row.id}` }
      ).catch(() => null);
      if (jobId) {
        await execute(
          `UPDATE webhook_outbox_events SET status = 'dispatched', job_id = $1, updated_at = NOW() WHERE id = $2`,
          [String(jobId), row.id]
        );
        processed++;
      }
    } else {
      await processOutboxEventById(row.id).catch(() => {});
      processed++;
    }
  }

  return { swept: dueRows.length, dispatched: processed };
}

module.exports = {
  processOutboxEventById,
  sweepPendingOutboxEvents
};
