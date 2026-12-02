const { db, getSetting, logActivity, logAutomationExecution } = require('../db');
const { ensureExtendedSchema } = require('./schemaUpgrades');
const { sendRichTelegramMessage } = require('./telegram');

ensureExtendedSchema();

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
 * Never throws unhandled errors so primary workflows (publishing, CRM lead capture) keep running.
 */
async function triggerNotificationEvent(eventType, payload = {}, options = {}) {
  const rules = options.ruleId
    ? db.prepare('SELECT * FROM telegram_notification_rules WHERE id = ?').all(options.ruleId)
    : db.prepare('SELECT * FROM telegram_notification_rules WHERE event_type = ? AND is_enabled = 1').all(eventType);

  if (rules.length === 0) {
    return { triggered: 0, results: [] };
  }

  const botToken = (getSetting('TELEGRAM_BOT_TOKEN') || '').trim();
  const defaultChatId = (getSetting('TELEGRAM_DEFAULT_NOTIFY_CHAT_ID') || getSetting('TELEGRAM_CHANNEL_ID') || '').trim();

  const results = [];
  for (const rule of rules) {
    const dedupKey = options.dedupKey ? `${rule.id}:${options.dedupKey}` : null;
    if (dedupKey) {
      const existing = db.prepare('SELECT id FROM telegram_notification_logs WHERE event_dedup_key = ?').get(dedupKey);
      if (existing) {
        results.push({ ruleId: rule.id, status: 'deduplicated' });
        continue;
      }
    }

    const targetChat = (rule.chat_id || options.chatId || defaultChatId || '').trim();
    const messageText = renderNotificationTemplate(rule.template, payload);

    if (!botToken || !targetChat) {
      const reason = !botToken ? 'Telegram Bot Token is not configured.' : 'No destination Telegram Chat/Channel ID configured.';
      db.prepare(`
        INSERT INTO telegram_notification_logs (rule_id, event_type, chat_id, message_text, payload_json, status, error_message, event_dedup_key)
        VALUES (?, ?, ?, ?, ?, 'skipped', ?, ?)
      `).run(rule.id, eventType, targetChat || null, messageText, JSON.stringify(payload), reason, dedupKey);

      db.prepare(`
        UPDATE telegram_notification_rules
        SET last_triggered_at = CURRENT_TIMESTAMP, last_status = 'skipped', last_error = ?, updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(reason, rule.id);

      results.push({ ruleId: rule.id, status: 'skipped', reason });
      continue;
    }

    try {
      const sendRes = await sendRichTelegramMessage({
        chatId: targetChat,
        messageType: 'text',
        content: messageText,
        disableLinkPreview: !rule.include_link_preview,
        recordInMessages: false,
        senderName: 'Automation Alert',
        rawHtml: true
      });

      db.prepare(`
        INSERT INTO telegram_notification_logs (rule_id, event_type, chat_id, message_text, payload_json, status, telegram_message_id, event_dedup_key)
        VALUES (?, ?, ?, ?, ?, 'sent', ?, ?)
      `).run(rule.id, eventType, targetChat, messageText, JSON.stringify(payload), sendRes.messageId, dedupKey);

      db.prepare(`
        UPDATE telegram_notification_rules
        SET trigger_count = COALESCE(trigger_count, 0) + 1,
            last_triggered_at = CURRENT_TIMESTAMP,
            last_status = 'sent',
            last_error = NULL,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(rule.id);

      logActivity('telegram', 'notification_sent', 'success', `Sent "${rule.name}" alert (${eventType}) to ${targetChat}`);
      logAutomationExecution({
        rule_name: `Telegram Alert: ${rule.name}`,
        platform: 'telegram',
        trigger_type: eventType,
        input_content: JSON.stringify(payload).slice(0, 200),
        author_name: 'System Event',
        output_content: messageText,
        action_taken: 'telegram_notification',
        status: 'success'
      });

      results.push({ ruleId: rule.id, status: 'sent', messageId: sendRes.messageId });
    } catch (err) {
      db.prepare(`
        INSERT INTO telegram_notification_logs (rule_id, event_type, chat_id, message_text, payload_json, status, error_message, event_dedup_key)
        VALUES (?, ?, ?, ?, ?, 'failed', ?, ?)
      `).run(rule.id, eventType, targetChat, messageText, JSON.stringify(payload), err.message, dedupKey);

      db.prepare(`
        UPDATE telegram_notification_rules
        SET last_triggered_at = CURRENT_TIMESTAMP,
            last_status = 'failed',
            last_error = ?,
            updated_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).run(err.message, rule.id);

      logActivity('telegram', 'notification_failed', 'failed', `Alert "${rule.name}" failed: ${err.message}`);
      results.push({ ruleId: rule.id, status: 'failed', error: err.message });
    }
  }

  // Forward live system events (new_lead, calling_outcome, form_submission, etc.) into native Email & WhatsApp Automation Engines
  if (!options.ruleId) {
    try {
      const { triggerEmailEvent } = require('./emailAutomationEngine');
      triggerEmailEvent(eventType, {
        ...payload,
        email: payload.email || (typeof payload.contact === 'string' && payload.contact.includes('@') ? payload.contact : undefined)
      }).catch(() => {});
    } catch {}

    if (!options.skipWhatsapp) {
      try {
        const { triggerApplicationEvent } = require('./whatsappAutomationEngine');
        triggerApplicationEvent({
          accountId: payload.whatsappAccountId || '',
          eventType,
          payload: {
            ...payload,
            phone_number: payload.phone_number || payload.phone || (typeof payload.contact === 'string' && !payload.contact.includes('@') ? payload.contact : undefined)
          }
        }).catch(() => {});
      } catch {}
    }
  }

  return { triggered: rules.length, results };
}

/**
 * Retries a previously failed or skipped notification log item.
 */
async function retryNotificationLog(logId) {
  const row = db.prepare('SELECT * FROM telegram_notification_logs WHERE id = ?').get(logId);
  if (!row) {
    throw new Error('Notification log entry not found.');
  }
  let payload = {};
  try { payload = JSON.parse(row.payload_json || '{}'); } catch {}
  return await triggerNotificationEvent(row.event_type, payload, {
    ruleId: row.rule_id || undefined,
    chatId: row.chat_id || undefined
  });
}

module.exports = {
  renderNotificationTemplate,
  triggerNotificationEvent,
  retryNotificationLog
};
