const { query, queryOne, execute, getSetting, logActivity, logAutomationExecution, parseJsonField } = require('../db');
const { getCurrentWorkspaceId, getContext } = require('./requestContext');
const { ensureExtendedSchema } = require('./schemaUpgrades');

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function renderNotificationTemplate(template, payload = {}) {
  const safePayload = {
    timestamp: new Date().toISOString(),
    ...payload
  };
  return String(template || '').replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key) => {
    if (safePayload[key] === undefined || safePayload[key] === null) return '';
    return escapeHtml(safePayload[key]);
  });
}

/**
 * Triggers matching enabled Telegram notification rules for an application event.
 */
async function triggerNotificationEvent(eventType, payload = {}, options = {}) {
  const wsId = getCurrentWorkspaceId(options.workspaceId || payload.workspaceId);
  const eventPayload = {
    ...payload,
    eventType,
    jobId: payload.jobId || getContext().jobId || null
  };
  const eventDedupKey = options.dedupKey || (
    eventPayload.postId ? `${eventType}:post:${eventPayload.postId}` : null
  );
  await ensureExtendedSchema(wsId);

  const rules = options.ruleId
    ? await query('SELECT * FROM telegram_notification_rules WHERE id = $1 AND workspace_id = $2', [options.ruleId, wsId])
    : await query('SELECT * FROM telegram_notification_rules WHERE event_type = $1 AND is_enabled = 1 AND workspace_id = $2', [eventType, wsId]);

  if (rules.length === 0) {
    return { triggered: 0, results: [] };
  }

  const botToken = ((await getSetting('TELEGRAM_BOT_TOKEN', wsId)) || '').trim();
  const defaultChatId = ((await getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID', wsId)) || '').trim();

  // Lazy require avoids circular load with telegram.js
  const { sendRichTelegramMessage } = require('./telegram');

  const results = [];
  for (const rule of rules) {
    const dedupKey = eventDedupKey ? `${wsId}:${rule.id}:${eventDedupKey}` : null;
    if (dedupKey) {
      const existing = await queryOne(
        'SELECT id, status FROM telegram_notification_logs WHERE event_dedup_key = $1 AND workspace_id = $2',
        [dedupKey, wsId]
      );
      if (existing && !options.forceRetry) {
        results.push({ ruleId: rule.id, status: 'deduplicated' });
        continue;
      }
    }

    const targetChat = (rule.chat_id || options.chatId || defaultChatId || '').trim();
    const messageText = renderNotificationTemplate(rule.template, eventPayload);

    if (!botToken || !targetChat) {
      const reason = !botToken ? 'Telegram Bot Token is not configured.' : 'No destination Telegram Chat/Channel ID configured.';
      await execute(
        `INSERT INTO telegram_notification_logs (workspace_id, rule_id, event_type, chat_id, message_text, payload_json, status, error_message, event_dedup_key)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'skipped', $7, $8)`,
        [wsId, rule.id, eventType, targetChat || null, messageText, JSON.stringify(eventPayload), reason, dedupKey]
      );

      await execute(
        `UPDATE telegram_notification_rules
         SET last_triggered_at = NOW(), last_status = 'skipped', last_error = $1, updated_at = NOW()
         WHERE id = $2 AND workspace_id = $3`,
        [reason, rule.id, wsId]
      );

      results.push({ ruleId: rule.id, status: 'skipped', reason });
      continue;
    }

    try {
      const sendRes = await sendRichTelegramMessage({
        workspaceId: wsId,
        chatId: targetChat,
        messageType: 'text',
        content: messageText,
        disableLinkPreview: !rule.include_link_preview,
        recordInMessages: false,
        senderName: 'Automation Alert',
        rawHtml: true
      });

      await execute(
        `INSERT INTO telegram_notification_logs (workspace_id, rule_id, event_type, chat_id, message_text, payload_json, status, telegram_message_id, event_dedup_key)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'sent', $7, $8)`,
        [wsId, rule.id, eventType, targetChat, messageText, JSON.stringify(eventPayload), sendRes.messageId, dedupKey]
      );

      await execute(
        `UPDATE telegram_notification_rules
         SET trigger_count = COALESCE(trigger_count, 0) + 1,
             last_triggered_at = NOW(),
             last_status = 'sent',
             last_error = NULL,
             updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2`,
        [rule.id, wsId]
      );

      await logActivity('telegram', 'notification_sent', 'success', `Sent "${rule.name}" alert (${eventType}) to ${targetChat}`, wsId);
      await logAutomationExecution({
        workspaceId: wsId,
        ruleName: `Telegram Alert: ${rule.name}`,
        platform: 'telegram',
        triggerType: eventType,
        inputContent: JSON.stringify(payload).slice(0, 200),
        authorName: 'System Event',
        outputContent: messageText,
        actionTaken: 'telegram_notification',
        status: 'success'
      });

      results.push({ ruleId: rule.id, status: 'sent', messageId: sendRes.messageId });
    } catch (err) {
      await execute(
        `INSERT INTO telegram_notification_logs (workspace_id, rule_id, event_type, chat_id, message_text, payload_json, status, error_message, event_dedup_key)
         VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'failed', $7, $8)`,
        [wsId, rule.id, eventType, targetChat, messageText, JSON.stringify(eventPayload), err.message, dedupKey]
      );

      await execute(
        `UPDATE telegram_notification_rules
         SET last_triggered_at = NOW(),
             last_status = 'failed',
             last_error = $1,
             updated_at = NOW()
         WHERE id = $2 AND workspace_id = $3`,
        [err.message, rule.id, wsId]
      );

      await logActivity('telegram', 'notification_failed', 'failed', `Alert "${rule.name}" failed: ${err.message}`, wsId);
      results.push({ ruleId: rule.id, status: 'failed', error: err.message });
    }
  }

  if (!options.ruleId) {
    try {
      const { triggerEmailEvent } = require('./emailAutomationEngine');
      triggerEmailEvent(eventType, {
        ...eventPayload,
        workspaceId: wsId,
        email: eventPayload.email || (typeof eventPayload.contact === 'string' && eventPayload.contact.includes('@') ? eventPayload.contact : undefined)
      }).catch(() => {});
    } catch {}

    if (!options.skipWhatsapp) {
      try {
        const { triggerApplicationEvent } = require('./whatsappAutomationEngine');
        triggerApplicationEvent({
          workspaceId: wsId,
          accountId: eventPayload.whatsappAccountId || '',
          eventType,
          payload: {
            ...eventPayload,
            phone_number: eventPayload.phone_number || eventPayload.phone || (typeof eventPayload.contact === 'string' && !eventPayload.contact.includes('@') ? eventPayload.contact : undefined)
          }
        }).catch(() => {});
      } catch {}
    }
  }

  return { triggered: rules.length, results };
}

async function retryNotificationLog(logId, workspaceId = null) {
  const wsId = getCurrentWorkspaceId(workspaceId);
  const row = await queryOne(
    'SELECT * FROM telegram_notification_logs WHERE id = $1 AND workspace_id = $2',
    [logId, wsId]
  );
  if (!row) {
    throw new Error('Notification log entry not found.');
  }
  const payload = parseJsonField(row.payload_json, {});
  return await triggerNotificationEvent(row.event_type, payload, {
    workspaceId: wsId,
    ruleId: row.rule_id || undefined,
    chatId: row.chat_id || undefined,
    forceRetry: row.status !== 'sent'
  });
}

module.exports = {
  renderNotificationTemplate,
  triggerNotificationEvent,
  retryNotificationLog
};
